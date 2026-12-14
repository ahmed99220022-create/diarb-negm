// RLS-at-boot unit tests (Round 4, 2026-12-09; deny-all fix
// 2026-12-14). Pure, no DB boot: the enforcer runs against a fake
// DataSource that records the SQL.
//
// Deny-all root-cause fix: the posture (ENABLE RLS + REVOKE from
// PUBLIC/anon/authenticated + deny_anon_authenticated policy) must
// cover EVERY public table present in the database — entity,
// sensitive, non-entity backup/archive, and any future table —
// discovered from pg_tables at boot, never a hardcoded list. The
// defect this pins: the deny DO-block hardcoded
// coupons/platform_backups/platform_backup_chunks and silently
// omitted auth_sessions/auth_refresh_tokens while the boot log
// claimed all five.
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  enforceRlsOnAllTables, assertRlsEnforcedForBoot,
  buildRlsDenyPostureSql,
  RLS_DENY_POLICY_TABLES, type RlsEnforcementResult,
} from './rls';

function fakeDs(tables: string[], enabled: Set<string>, failAlter: Set<string> = new Set()) {
  const alters: string[] = [];
  const queries: string[] = [];
  const present = [...new Set(tables)].filter((t) => t !== 'ghost_table').sort();
  const ds = {
    entityMetadatas: tables.map((tableName) => ({ tableName })),
    query: async (sql: string, params?: unknown[]) => {
      queries.push(sql);
      if (sql.includes('FROM pg_tables')) {
        // Discovery query: every public table actually present.
        if (sql.includes('ORDER BY tablename')) {
          return present.map((tablename) => ({ tablename }));
        }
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
      if (sql.includes('deny_anon_authenticated')) return [];
      throw new Error('unexpected query: ' + sql);
    },
  } as any;
  return { ds, alters, queries };
}

describe('enforceRlsOnAllTables (RLS at boot, Round 4)', () => {
  it('enables RLS once per distinct table and skips already-enabled ones', async () => {
    const { ds, alters } = fakeDs(
      ['orders', 'vendors', 'orders', 'delivery_fee_matrix'],
      new Set(['vendors']),
    );
    const r = await enforceRlsOnAllTables(ds);
    expect(r).toEqual({
      tables: 3, alreadyEnabled: 1, enabled: 2,
      denyPolicies: [], nonEntityProtected: [],
      protectedTables: ['delivery_fee_matrix', 'orders', 'vendors'],
      failed: [],
    });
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

  // THE defect (2026-12-14): every RLS_DENY_POLICY_TABLES entry —
  // auth_sessions/auth_refresh_tokens included — must appear in the
  // executed deny SQL, and so must ordinary and unknown tables:
  // the posture is for ALL public tables, discovered, not listed.
  it('ALL present public tables get deny policy + revokes, auth tables included', async () => {
    const entityTables = [
      'coupons', 'platform_backups', 'platform_backup_chunks',
      'auth_sessions', 'auth_refresh_tokens', 'orders', 'users',
    ];
    const present = [...entityTables, 'schema_migrations', 'some_future_table'].sort();
    const queries: string[] = [];
    const ds = {
      entityMetadatas: entityTables.map((tableName) => ({ tableName })),
      query: async (sql: string) => {
        queries.push(sql);
        if (sql.includes('ORDER BY tablename')) {
          return present.map((tablename) => ({ tablename }));
        }
        if (sql.includes('FROM pg_tables')) return [{ rowsecurity: true }];
        return [];
      },
    } as any;
    const r = await enforceRlsOnAllTables(ds);
    expect(r.failed).toEqual([]);
    // Log honesty: denyPolicies is exactly the sensitive subset
    // that was actually in the executed SQL.
    expect(r.denyPolicies).toEqual([...RLS_DENY_POLICY_TABLES]);
    expect(r.protectedTables).toEqual(present);
    expect(r.nonEntityProtected).toEqual(['schema_migrations']);
    const block = queries.find((q) => q.includes('deny_anon_authenticated'))!;
    for (const t of present) {
      expect(block).toContain(`'${t}'`);
    }
    expect(block).toContain('ENABLE ROW LEVEL SECURITY');
    expect(block).toContain('REVOKE ALL ON TABLE public.%I FROM PUBLIC');
    expect(block).toContain('REVOKE ALL ON TABLE public.%I FROM %s');
    expect(block).toContain('USING (false) WITH CHECK (false)');
    expect(block).toContain("'anon', 'authenticated'");
    // No FORCE: the backend owner role must keep bypassing RLS.
    expect(block).not.toContain('FORCE');
  });

  it('sensitive table absent from DB is not claimed in denyPolicies', async () => {
    const { ds } = fakeDs(['coupons', 'orders'], new Set(['coupons', 'orders']));
    const r = await enforceRlsOnAllTables(ds);
    expect(r.denyPolicies).toEqual(['coupons']);
    expect(r.protectedTables).toEqual(['coupons', 'orders']);
    // Production gate must refuse: the other sensitive tables have
    // no proven deny posture.
    expect(() => assertRlsEnforcedForBoot(r, { NODE_ENV: 'production' }))
      .toThrow(/deny policy not enforced for: platform_backups/);
  });

  // Phase2 track C: the r35 backup tables copy live receipt/order/
  // booking rows but have no entity. Discovery covers them (and
  // any other non-entity table) without a maintained list.
  it('present non-entity backup tables get RLS + revoke + deny policy at boot', async () => {
    const queries: string[] = [];
    const ds = {
      entityMetadatas: [{ tableName: 'orders' }],
      query: async (sql: string) => {
        queries.push(sql);
        if (sql.includes('ORDER BY tablename')) {
          return [
            { tablename: 'orders' },
            { tablename: 'orders_r35_backup_20261202' },
            { tablename: 'payment_receipts_r35_backup_20261202' },
            { tablename: 'schema_migrations' },
          ];
        }
        if (sql.includes('FROM pg_tables')) return [{ rowsecurity: true }];
        return [];
      },
    } as any;
    const r = await enforceRlsOnAllTables(ds);
    expect(r.failed).toEqual([]);
    expect(r.nonEntityProtected).toEqual([
      'orders_r35_backup_20261202',
      'payment_receipts_r35_backup_20261202',
      'schema_migrations',
    ]);
    expect(r.protectedTables).toEqual([
      'orders',
      'orders_r35_backup_20261202',
      'payment_receipts_r35_backup_20261202',
      'schema_migrations',
    ]);
    const block = queries.find((q) => q.includes('payment_receipts_r35_backup_20261202'))!;
    expect(block).toContain('ENABLE ROW LEVEL SECURITY');
    expect(block).toContain('REVOKE ALL ON TABLE public.%I FROM PUBLIC');
    expect(block).toContain('deny_anon_authenticated');
    expect(block).not.toContain('FORCE');
  });

  it('discovery failure is reported, entity tables still protected, prod gate trips', async () => {
    const queries: string[] = [];
    const ds = {
      entityMetadatas: [{ tableName: 'orders' }, { tableName: 'coupons' }],
      query: async (sql: string) => {
        queries.push(sql);
        if (sql.includes('ORDER BY tablename')) throw new Error('permission denied');
        if (sql.includes('FROM pg_tables')) return [{ rowsecurity: true }];
        return [];
      },
    } as any;
    const r = await enforceRlsOnAllTables(ds);
    expect(r.failed).toEqual(['discover-public-tables: permission denied']);
    expect(r.protectedTables).toEqual(['coupons', 'orders']);
    expect(() => assertRlsEnforcedForBoot(r, { NODE_ENV: 'production' }))
      .toThrow(/discover-public-tables: permission denied/);
  });

  it('deny-posture SQL failure claims nothing and trips the production gate', async () => {
    const ds = {
      entityMetadatas: [{ tableName: 'coupons' }],
      query: async (sql: string) => {
        if (sql.includes('ORDER BY tablename')) return [{ tablename: 'coupons' }];
        if (sql.includes('FROM pg_tables')) return [{ rowsecurity: true }];
        if (sql.includes('deny_anon_authenticated')) throw new Error('boom');
        return [];
      },
    } as any;
    const r = await enforceRlsOnAllTables(ds);
    expect(r.failed).toEqual(['deny-policies: boom']);
    expect(r.denyPolicies).toEqual([]);
    expect(r.protectedTables).toEqual([]);
    expect(() => assertRlsEnforcedForBoot(r, { NODE_ENV: 'production' }))
      .toThrow(/deny-policies: boom/);
  });

  it('a table synchronize has not created yet is reported, not altered', async () => {
    const { ds, alters } = fakeDs(['ghost_table', 'orders'], new Set());
    const r = await enforceRlsOnAllTables(ds);
    expect(r.failed).toEqual(['ghost_table: missing']);
    expect(r.protectedTables).toEqual(['orders']);
    expect(alters).toEqual(['ALTER TABLE "orders" ENABLE ROW LEVEL SECURITY']);
  });
});

describe('buildRlsDenyPostureSql (shared boot/migration posture)', () => {
  it('escapes table-name literals and never emits FORCE', () => {
    const sql = buildRlsDenyPostureSql(['auth_sessions', "we'ird"]);
    expect(sql).toContain("'auth_sessions'");
    expect(sql).toContain("'we''ird'");
    expect(sql).toContain('REVOKE ALL ON TABLE public.%I FROM PUBLIC');
    expect(sql).toContain('deny_anon_authenticated');
    expect(sql).not.toContain('FORCE');
  });
});

// Migration path (synchronize-off deploys never run boot code
// before the chain): the chain must END with a dynamic all-tables
// deny migration — applied files are checksum-immutable, so the
// fix is a new final file, wired into run-all + verify-chain +
// README together. A future table created by an earlier chain
// file is covered by this final sweep; a future table created
// after it must ship its own RLS in its own file (AGENTS.md) and
// boot discovery covers it on the next boot regardless.
describe('migration chain deny-all sweep', () => {
  const read = (...p: string[]) => readFileSync(join(__dirname, ...p), 'utf8');
  const sweep = read('..', 'migrations', 'rls-deny-all-tables.sql');
  const runAll = read('..', 'migrations', 'run-all.sh');
  const verify = read('..', 'migrations', 'verify-chain.sh');
  const readme = read('..', 'migrations', 'README.md');

  it('sweep is dynamic over pg_tables, not a hardcoded table list', () => {
    expect(sweep).toMatch(/FROM pg_tables/);
    expect(sweep).toContain('ENABLE ROW LEVEL SECURITY');
    expect(sweep).toContain('REVOKE ALL ON TABLE public.%I FROM PUBLIC');
    expect(sweep).toContain('deny_anon_authenticated');
    expect(sweep).toContain('USING (false) WITH CHECK (false)');
    expect(sweep).not.toContain('FORCE ROW LEVEL SECURITY');
    expect(sweep).not.toMatch(/DROP TABLE|DELETE FROM|TRUNCATE/i);
  });

  it('sweep is the last chain file everywhere it must be wired', () => {
    const chain = runAll.slice(runAll.indexOf('FILES=('), runAll.indexOf('CONVERGENT=('));
    const files = [...chain.matchAll(/^\s+([\w.-]+\.sql)\s*$/gm)].map((m) => m[1]);
    expect(files[files.length - 1]).toBe('rls-deny-all-tables.sql');
    expect(verify).toContain('rls-deny-all-tables.sql');
    expect(readme).toContain('rls-deny-all-tables.sql');
  });
});

// Launch-gate audit: RLS boot failure was non-fatal everywhere —
// production could serve with a table missing RLS. The gate now
// fails closed in production-like envs (main.ts rethrows before
// listen); local dev still logs and boots.
describe('assertRlsEnforcedForBoot (fail closed in production)', () => {
  const clean: RlsEnforcementResult = {
    tables: 60, alreadyEnabled: 57, enabled: 3,
    denyPolicies: [...RLS_DENY_POLICY_TABLES], nonEntityProtected: [],
    protectedTables: ['coupons', 'orders'],
    failed: [],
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

  it('zero protected tables refuses the production boot', () => {
    expect(() => assertRlsEnforcedForBoot(
      { ...clean, protectedTables: [] }, prod,
    )).toThrow(/no tables received the deny posture/);
  });

  it('checking zero tables refuses the production boot', () => {
    expect(() => assertRlsEnforcedForBoot(
      { tables: 0, alreadyEnabled: 0, enabled: 0, denyPolicies: [], nonEntityProtected: [], protectedTables: [], failed: [] },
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
    const broken = { ...clean, failed: ['orders: boom'], denyPolicies: [], protectedTables: [] };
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
