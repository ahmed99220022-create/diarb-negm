// Casts + dnPick sweep (2026-12-22) over e727ade5.
//
// Table-by-table inventory (entities.ts 98 tables / 1,384 columns;
// migrated chain 105 tables; id-like columns 292 = 138 uuid +
// 154 varchar; 9 columns diverge entity-varchar vs migrated-uuid:
// commission_statements.vendorId, recurring_orders.{userId,vendorId},
// recurring_order_drafts.{recurringOrderId,userId,vendorId},
// vendor_recruiter_history.{vendorId,employeeId,createdById}).
// Relation FKs are uuid even though declared @Column() string:
// vendors.ownerId, products.vendorId, addresses.userId,
// order_items.orderId, order_status_history.orderId — the
// abdaa000 one-sided casts on products.vendorId (admin x5) and
// order_items.orderId (commerce) were live text=uuid / uuid=text
// 500s, as were ou.id = notifications."userId" (people),
// res.id = bookings."resourceId" (finance) and the catalog
// order_items/order_status_history "orderId" IN (SELECT id::text).
// Rule pinned here: every column-column id comparison in src is
// symmetric ::text on both sides, so it is safe under BOTH the
// synchronize schema and the migrated schema. Migrations keep
// their applied form (checksum immutability); the one exception
// edited is coverage-service-20261221.sql, which is not in the
// live 731ab7e2 tree.
import * as fs from 'fs';
import * as path from 'path';

const src = (rel: string) => fs.readFileSync(path.join(__dirname, rel), 'utf8');
const root = path.join(__dirname, '..', '..');

const SRC_FILES = [
  'admin/admin.module.ts',
  'audit-hash-chain.ts',
  'catalog/catalog.module.ts',
  'commerce/commerce.module.ts',
  'finance/finance.module.ts',
  'jobs/jobs.module.ts',
  'ops/ops.module.ts',
  'people/people.module.ts',
  'reset/reset.module.ts',
  'reviews/reviews.module.ts',
];

describe('casts sweep: symmetric ::text on column-column id comparisons', () => {
  it('no one-sided id::text = "xId" remains in swept files', () => {
    for (const f of SRC_FILES) {
      const bad = src(f)
        .split('\n')
        .filter((l) =>
          /\w+\.id::text\s*=\s*\w+\."[a-zA-Z]+Id"(?!::text)/.test(l),
        );
      expect({ file: f, bad }).toEqual({ file: f, bad: [] });
    }
  });

  it('no one-sided "xId" = id::text remains in swept files', () => {
    for (const f of SRC_FILES) {
      const bad = src(f)
        .split('\n')
        .filter((l) =>
          /(?<!::text)\w+\."[a-zA-Z]+Id"(?!::text)\s*=\s*\w+\.id::text/.test(l),
        );
      expect({ file: f, bad }).toEqual({ file: f, bad: [] });
    }
  });

  it('the live 500 patterns are symmetric now', () => {
    const admin = src('admin/admin.module.ts');
    expect(admin.match(/pv\.id = p\."vendorId"/g)).toHaveLength(5);
    expect(admin).not.toContain('pv.id::text = p."vendorId")');
    expect(src('commerce/commerce.module.ts')).toContain(
      'i."orderId" = o.id',
    );
    expect(src('people/people.module.ts')).toContain(
      'ou.id::text = n2."userId"::text',
    );
    expect(src('finance/finance.module.ts')).toContain(
      '\'res.id::text = b."resourceId"::text\'',
    );
    expect(src('reviews/reviews.module.ts')).toContain(
      '\'r.id::text = b."resourceId"::text\'',
    );
    const catalog = src('catalog/catalog.module.ts');
    expect(catalog).toContain(
      'DELETE FROM order_items WHERE "orderId" IN (SELECT id',
    );
    expect(catalog).toContain(
      'DELETE FROM order_status_history WHERE "orderId" IN (SELECT id',
    );
    // uuid=uuid tables must not regress to ::text (index loss);
    // varchar deliveries/payment_confirmations keep symmetric
    // ::text below, so scope the ban to the two uuid tables.
    expect(catalog).not.toContain(
      'DELETE FROM order_items WHERE "orderId"::text',
    );
    expect(catalog).not.toContain(
      'DELETE FROM order_status_history WHERE "orderId"::text',
    );
    expect(catalog).toContain(
      'DELETE FROM deliveries WHERE "orderId"::text IN (SELECT id::text',
    );
  });

  it('ownerId direct form (uuid=uuid both schemas, index-usable)', () => {
    const people = src('people/people.module.ts');
    expect(people.match(/u\.id = v\."ownerId"/g)).toHaveLength(2);
    expect(src('catalog/catalog.module.ts')).toContain(
      'u.id = v."ownerId"',
    );
  });
});

describe('dnPick/DICT sweep', () => {
  const html = fs.readFileSync(
    path.join(root, 'frontend', 'index.html'),
    'utf8',
  );
  const dm = html.match(/var DICT = (\{[\s\S]*?\n\});/);
  if (!dm) throw new Error('DICT not found');
  const entries: Array<[string, string]> = [];
  for (const km of dm[1].matchAll(
    /"((?:\\"|[^"])*)"\s*:\s*"((?:\\"|[^"])*)"|'((?:\\'|[^'])*)'\s*:\s*'((?:\\'|[^'])*)'/g,
  )) {
    const un = (s: string) => s.replace(/\\(.)/g, '$1');
    entries.push([un(km[1] ?? km[3]), un(km[2] ?? km[4])]);
  }
  const DICT = new Map(entries);

  it('DICT has no duplicate keys, empty values or Arabic values', () => {
    expect(entries.length).toBe(DICT.size);
    expect(entries.filter(([, v]) => !v.trim())).toEqual([]);
    expect(entries.filter(([, v]) => /[\u0600-\u06FF]/.test(v))).toEqual([]);
    expect(entries.filter(([k]) => !/[\u0600-\u06FF]/.test(k))).toEqual([]);
  });

  it('every literal dnPick pair has a DICT entry (1 documented exception)', () => {
    const missing: string[] = [];
    let bothLiteral = 0;
    for (const m of html.matchAll(
      /\bdnPick\(\s*'((?:\\'|[^'])*)'\s*,\s*'((?:\\'|[^'])*)'\s*\)/g,
    )) {
      bothLiteral++;
      const ar = m[1].trim();
      if (!DICT.has(ar)) missing.push(ar);
    }
    expect(bothLiteral).toBeGreaterThan(400);
    // 'يا' is a sentence fragment (Either …) and a documented
    // i18n-coverage exclusion; it must NOT become a DICT entry.
    expect([...new Set(missing)]).toEqual(['يا']);
  });
});
