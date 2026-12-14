// Partial restore foundation (Phase 5 team B): selected tables go
// to a fresh restore_* staging schema only, never public/live;
// partial media restore selects exact/prefix objects and refuses
// unmatched selectors before any write. Pure helpers + in-memory
// media stores; the live-PG proof is the Phase 5 exercise script.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const partial = require('../../tools/partial-restore.js');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const media = require('../../tools/lib/offsite-media.js');

const doc = {
  manifest: {
    tables: [
      {
        name: 'users', row_count: 2, content_sha256: 'a'.repeat(64),
        constraints: [],
      },
      {
        name: 'orders', row_count: 3, content_sha256: 'b'.repeat(64),
        constraints: [
          { name: 'fk_orders_user', kind: 'fk', definition: 'FOREIGN KEY ("userId") REFERENCES users(id)' },
          { name: 'fk_orders_vendor', kind: 'fk', definition: 'FOREIGN KEY ("vendorId") REFERENCES public."vendors"(id)' },
          { name: 'uq_orders_code', kind: 'unique', definition: 'UNIQUE (code)' },
          { name: 'ex_orders_slot', kind: 'exclusion', definition: 'EXCLUDE USING gist (slot WITH &&)' },
        ],
        triggers: ['CREATE TRIGGER trg_orders BEFORE INSERT ON public.orders FOR EACH ROW EXECUTE FUNCTION f()'],
      },
    ],
  },
};

describe('partial table restore — selection and staging safety', () => {
  it('parses table lists and refuses empty/duplicate', () => {
    expect(partial.parseTableList('orders, users')).toEqual(['orders', 'users']);
    expect(() => partial.parseTableList('')).toThrow(/at least one/);
    expect(() => partial.parseTableList('orders,orders')).toThrow(/duplicate/);
  });

  it('staging schema must be restore_* (public/live unreachable)', () => {
    expect(partial.validateStagingSchema('restore_20261214')).toBe('restore_20261214');
    for (const bad of ['public', 'pg_catalog', 'restore', 'Restore_x', 'restore_x; DROP TABLE users', 'restore_' + 'x'.repeat(60)]) {
      expect(() => partial.validateStagingSchema(bad)).toThrow(/restore_/);
    }
  });

  it('unknown table refuses instead of silently restoring a subset', () => {
    expect(partial.selectTables(doc, ['orders']).map((t: any) => t.name)).toEqual(['orders']);
    expect(() => partial.selectTables(doc, ['orders', 'nope'])).toThrow(/not in this backup/);
  });

  it('FK plan: both-ends-selected included, others skipped AND named', () => {
    const both = partial.constraintPlan(partial.selectTables(doc, ['users', 'orders']));
    expect(both.included.map((c: any) => c.name)).toEqual(['fk_orders_user', 'uq_orders_code']);
    expect(both.skipped.map((c: any) => c.name)).toEqual(
      expect.arrayContaining(['fk_orders_vendor', 'ex_orders_slot']));
    expect(both.skipped.some((c: any) => c.kind === 'trigger')).toBe(true);
    const ordersOnly = partial.constraintPlan(partial.selectTables(doc, ['orders']));
    expect(ordersOnly.included.map((c: any) => c.name)).toEqual(['uq_orders_code']);
    expect(ordersOnly.skipped.find((c: any) => c.name === 'fk_orders_user').reason)
      .toMatch(/unselected table users/);
  });

  it('rewrites staging types, sequence defaults, FK and index targets', () => {
    const types = new Set(['order_status']);
    expect(partial.stagingType('order_status', types, 'restore_x'))
      .toBe('"restore_x"."order_status"');
    expect(partial.stagingType('public.order_status[]', types, 'restore_x'))
      .toBe('"restore_x"."order_status"[]');
    expect(partial.stagingType('numeric(12,2)', types, 'restore_x')).toBe('numeric(12,2)');
    const seqs = new Map([['audit_log_id_seq', {}]]);
    expect(partial.stagingDefault("nextval('public.audit_log_id_seq'::regclass)", seqs, 'restore_x'))
      .toBe("nextval('restore_x.audit_log_id_seq'::regclass)");
    expect(partial.stagingDefault("nextval('other_seq'::regclass)", seqs, 'restore_x'))
      .toBe("nextval('other_seq'::regclass)");
    expect(partial.stagingDefault("'paid'::order_status", seqs, 'restore_x', types))
      .toBe(`'paid'::"restore_x"."order_status"`);
    expect(partial.stagingDefault("'paid'::public.order_status", seqs, 'restore_x', types))
      .toBe(`'paid'::"restore_x"."order_status"`);
    expect(partial.stagingFkDefinition(
      'FOREIGN KEY ("userId") REFERENCES public."users"(id)', 'restore_x'))
      .toBe('FOREIGN KEY ("userId") REFERENCES "restore_x"."users"(id)');
    expect(partial.stagingIndexDefinition(
      'CREATE INDEX idx_orders_user ON public.orders USING btree ("userId")',
      'restore_x', 'orders'))
      .toBe('CREATE INDEX idx_orders_user ON "restore_x"."orders" USING btree ("userId")');
  });
});

describe('partial media restore — only selectors', () => {
  const seed = () => new media.MemoryBucketStore({
    photos: { 'product/a.jpg': Buffer.from('aaa'), 'product/b.jpg': Buffer.from('bbb') },
    'photos-private': { 'receipt/r.jpg': Buffer.from('rrr') },
  });

  it('exact + prefix selectors restore only the selection, reconcile scoped', async () => {
    const dest = new media.MemoryOffsiteStore();
    await media.backupBuckets({ source: seed(), dest, prefix: 'run1', dryRun: false });
    const target = new media.MemoryBucketStore();
    const res = await media.restoreBuckets({
      source: dest, target, prefix: 'run1', dryRun: false,
      only: ['photos/product/a.jpg'],
    });
    expect(res.ok).toBe(true);
    expect(res.selected_count).toBe(1);
    expect(res.restored).toEqual(['photos/product/a.jpg']);
    expect(res.reconciliation.ok).toBe(true);
    expect(await target.getObject('photos', 'product/b.jpg')).toBeNull();
    expect(await target.getObject('photos-private', 'receipt/r.jpg')).toBeNull();

    const prefixRes = await media.restoreBuckets({
      source: dest, target, prefix: 'run1', dryRun: false,
      only: ['photos/product/'],
    });
    expect(prefixRes.ok).toBe(true);
    expect(prefixRes.selected_count).toBe(2);
    expect((await target.getObject('photos', 'product/b.jpg')).body.toString()).toBe('bbb');
  });

  it('unmatched or empty selector refuses before any write', async () => {
    const dest = new media.MemoryOffsiteStore();
    await media.backupBuckets({ source: seed(), dest, prefix: 'run1', dryRun: false });
    const target = new media.MemoryBucketStore();
    await expect(media.restoreBuckets({
      source: dest, target, prefix: 'run1', dryRun: false,
      only: ['photos/product/nope.jpg'],
    })).rejects.toThrow(/matches no object/);
    await expect(media.restoreBuckets({
      source: dest, target, prefix: 'run1', dryRun: false, only: [],
    })).rejects.toThrow(/non-empty/);
    await expect(media.restoreBuckets({
      source: dest, target, prefix: 'run1', dryRun: false,
      only: ['../escape'],
    })).rejects.toThrow();
    expect(await target.getObject('photos', 'product/a.jpg')).toBeNull();
  });
});
