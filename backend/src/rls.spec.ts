// RLS-at-boot unit tests (Round 4, 2026-12-09). Pure, no DB boot:
// the enforcer runs against a fake DataSource that records the SQL.
import { enforceRlsOnAllTables } from './rls';

function fakeDs(tables: string[], enabled: Set<string>, failAlter: Set<string> = new Set()) {
  const alters: string[] = [];
  const ds = {
    entityMetadatas: tables.map((tableName) => ({ tableName })),
    query: async (sql: string, params?: unknown[]) => {
      if (sql.includes('FROM pg_tables')) {
        const name = params![1] as string;
        // A table synchronize has not created yet has no pg_tables row.
        if (name === 'ghost_table') return [];
        return enabled.has(name) ? [{ rowsecurity: true }] : [{ rowsecurity: false }];
      }
      if (sql.startsWith('ALTER TABLE')) {
        const m = sql.match(/ALTER TABLE "([^"]+)"/);
        const t = m![1];
        if (failAlter.has(t)) throw new Error('boom');
        alters.push(sql);
        return [];
      }
      throw new Error('unexpected query: ' + sql);
    },
  } as any;
  return { ds, alters };
}

describe('enforceRlsOnAllTables (RLS at boot, Round 4)', () => {
  it('enables RLS once per distinct table and skips already-enabled ones', async () => {
    const { ds, alters } = fakeDs(
      ['orders', 'vendors', 'orders', 'delivery_fee_matrix'],
      new Set(['vendors']),
    );
    const r = await enforceRlsOnAllTables(ds);
    expect(r).toEqual({ tables: 3, alreadyEnabled: 1, enabled: 2, denyPolicies: [], failed: [] });
    expect(alters).toEqual([
      'ALTER TABLE "delivery_fee_matrix" ENABLE ROW LEVEL SECURITY',
      'ALTER TABLE "orders" ENABLE ROW LEVEL SECURITY',
    ]);
  });

  it('a failing ALTER is reported and does not stop the rest', async () => {
    const { ds, alters } = fakeDs(['a_table', 'b_table', 'c_table'], new Set(), new Set(['b_table']));
    const r = await enforceRlsOnAllTables(ds);
    expect(r.enabled).toBe(2);
    expect(r.failed).toEqual(['b_table: boom']);
    expect(alters).toEqual([
      'ALTER TABLE "a_table" ENABLE ROW LEVEL SECURITY',
      'ALTER TABLE "c_table" ENABLE ROW LEVEL SECURITY',
    ]);
  });

  it('coupons + backup tables get explicit deny policy + revokes at boot', async () => {
    const queries: string[] = [];
    const ds = {
      entityMetadatas: ['coupons', 'platform_backups', 'platform_backup_chunks', 'orders']
        .map((tableName) => ({ tableName })),
      query: async (sql: string) => {
        queries.push(sql);
        if (sql.includes('FROM pg_tables')) return [{ rowsecurity: true }];
        return [];
      },
    } as any;
    const r = await enforceRlsOnAllTables(ds);
    expect(r.denyPolicies).toEqual(['coupons', 'platform_backups', 'platform_backup_chunks']);
    expect(r.failed).toEqual([]);
    const block = queries.find((q) => q.includes('deny_anon_authenticated'))!;
    expect(block).toContain('REVOKE ALL ON TABLE public.%I FROM PUBLIC');
    expect(block).toContain('USING (false) WITH CHECK (false)');
    expect(block).toContain("'anon', 'authenticated'");
    // No FORCE: the backend owner role must keep bypassing RLS.
    expect(block).not.toContain('FORCE');
  });

  it('a table synchronize has not created yet is reported, not altered', async () => {
    const { ds, alters } = fakeDs(['ghost_table', 'orders'], new Set());
    const r = await enforceRlsOnAllTables(ds);
    expect(r.failed).toEqual(['ghost_table: missing']);
    expect(alters).toEqual(['ALTER TABLE "orders" ENABLE ROW LEVEL SECURITY']);
  });
});
