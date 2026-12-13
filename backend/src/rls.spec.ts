// RLS-at-boot unit tests (Round 4, 2026-12-09). Pure, no DB boot:
// the enforcer runs against a fake DataSource that records the SQL.
import {
  enforceRlsOnAllTables, assertRlsEnforcedForBoot,
  RLS_DENY_POLICY_TABLES, type RlsEnforcementResult,
} from './rls';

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

// Launch-gate audit: RLS boot failure was non-fatal everywhere —
// production could serve with a table missing RLS. The gate now
// fails closed in production-like envs (main.ts rethrows before
// listen); local dev still logs and boots.
describe('assertRlsEnforcedForBoot (fail closed in production)', () => {
  const clean: RlsEnforcementResult = {
    tables: 60, alreadyEnabled: 57, enabled: 3,
    denyPolicies: [...RLS_DENY_POLICY_TABLES], failed: [],
  };
  const prod = { NODE_ENV: 'production' };

  it('clean result boots in production', () => {
    expect(() => assertRlsEnforcedForBoot(clean, prod)).not.toThrow();
  });

  it('any per-table failure refuses the production boot', () => {
    expect(() => assertRlsEnforcedForBoot(
      { ...clean, failed: ['orders: permission denied'] }, prod,
    )).toThrow(/RLS enforcement incomplete.*orders: permission denied/);
  });

  it('a missing table refuses the production boot', () => {
    expect(() => assertRlsEnforcedForBoot(
      { ...clean, failed: ['ghost_table: missing'] }, prod,
    )).toThrow(/ghost_table: missing/);
  });

  it('deny-policy failure / missing sensitive table refuses boot', () => {
    expect(() => assertRlsEnforcedForBoot(
      { ...clean, failed: ['deny-policies: boom'] }, prod,
    )).toThrow(/deny-policies: boom/);
    expect(() => assertRlsEnforcedForBoot(
      { ...clean, denyPolicies: ['coupons'] }, prod,
    )).toThrow(/deny policy not enforced for: platform_backups, platform_backup_chunks/);
  });

  it('checking zero tables refuses the production boot', () => {
    expect(() => assertRlsEnforcedForBoot(
      { tables: 0, alreadyEnabled: 0, enabled: 0, denyPolicies: [], failed: [] },
      prod,
    )).toThrow(/no entity tables/);
  });

  it('Railway markers alone trigger the gate (NODE_ENV forgotten)', () => {
    expect(() => assertRlsEnforcedForBoot(
      { ...clean, failed: ['orders: boom'] },
      { RAILWAY_DEPLOYMENT_ID: 'd' },
    )).toThrow(/RLS enforcement incomplete/);
  });

  it('outside production-like the gate is a no-op (log + boot)', () => {
    const broken = { ...clean, failed: ['orders: boom'], denyPolicies: [] };
    for (const env of [{}, { NODE_ENV: 'test' }, { NODE_ENV: 'development' }]) {
      expect(() => assertRlsEnforcedForBoot(broken, env)).not.toThrow();
    }
  });

  it('end to end: enforcer failure result trips the production gate', async () => {
    const { ds } = fakeDs(['orders', 'vendors'], new Set(), new Set(['orders']));
    const r = await enforceRlsOnAllTables(ds);
    expect(r.failed).toEqual(['orders: boom']);
    expect(() => assertRlsEnforcedForBoot(r, prod)).toThrow(/orders: boom/);
    expect(() => assertRlsEnforcedForBoot(r, { NODE_ENV: 'test' })).not.toThrow();
  });
});
