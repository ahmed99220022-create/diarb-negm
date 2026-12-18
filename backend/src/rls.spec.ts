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
import type { DataSource } from 'typeorm';
import {
  enforceRlsOnAllTables,
  assertRlsEnforcedForBoot,
  buildRlsDenyPostureSql,
  buildRlsDefaultPrivilegesSql,
  RLS_DENY_POLICY_TABLES,
  type RlsEnforcementResult,
} from './rls';

function fakeDs(
  tables: string[],
  enabled: Set<string>,
  failAlter: Set<string> = new Set(),
) {
  const alters: string[] = [];
  const queries: string[] = [];
  const present = [...new Set(tables)]
    .filter((t) => t !== 'ghost_table')
    .sort();
  const ds = {
    entityMetadatas: tables.map((tableName) => ({ tableName })),
    query: (sql: string, params?: unknown[]) => {
      queries.push(sql);
      if (sql.includes('ALTER DEFAULT PRIVILEGES')) return Promise.resolve([]);
      if (sql.includes("'supabase_admin'")) {
        return Promise.resolve([{ currentUser: 'backend_owner', roles: [] }]);
      }
      if (sql.includes('FROM pg_tables')) {
        // Discovery query: every public table actually present.
        if (sql.includes('ORDER BY tablename')) {
          return Promise.resolve(present.map((tablename) => ({ tablename })));
        }
        const name = params![1] as string;
        // A table synchronize has not created yet has no pg_tables row.
        if (name === 'ghost_table') return Promise.resolve([]);
        return Promise.resolve(
          enabled.has(name)
            ? [{ rowsecurity: true }]
            : [{ rowsecurity: false }],
        );
      }
      if (sql.startsWith('ALTER TABLE')) {
        const m = sql.match(/ALTER TABLE "([^"]+)"/);
        const t = m![1];
        if (failAlter.has(t)) return Promise.reject(new Error('boom'));
        alters.push(sql);
        return Promise.resolve([]);
      }
      if (sql.includes('deny_anon_authenticated')) return Promise.resolve([]);
      return Promise.reject(new Error('unexpected query: ' + sql));
    },
  } as unknown as DataSource;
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
      tables: 3,
      alreadyEnabled: 1,
      enabled: 2,
      denyPolicies: [],
      nonEntityProtected: [],
      protectedTables: ['delivery_fee_matrix', 'orders', 'vendors'],
      defaultPrivilegesRevokedFor: ['backend_owner'],
      defaultPrivilegesSkipped: [],
      defaultPrivilegeApiRoles: [],
      failed: [],
    });
    expect(alters).toEqual([
      'ALTER TABLE "delivery_fee_matrix" ENABLE ROW LEVEL SECURITY',
      'ALTER TABLE "orders" ENABLE ROW LEVEL SECURITY',
    ]);
  });

  it('a failing ALTER is reported and does not stop the rest', async () => {
    const { ds, alters } = fakeDs(
      ['a_table', 'b_table', 'c_table'],
      new Set(),
      new Set(['b_table']),
    );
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
      'coupons',
      'platform_backups',
      'platform_backup_chunks',
      'auth_sessions',
      'auth_refresh_tokens',
      'orders',
      'users',
    ];
    const present = [
      ...entityTables,
      'schema_migrations',
      'some_future_table',
    ].sort();
    const queries: string[] = [];
    const ds = {
      entityMetadatas: entityTables.map((tableName) => ({ tableName })),
      query: (sql: string) => {
        queries.push(sql);
        if (sql.includes("'supabase_admin'"))
          return Promise.resolve([
            {
              currentUser: 'backend_owner',
              roles: ['anon', 'authenticated', 'postgres'],
            },
          ]);
        if (sql.includes('ALTER DEFAULT PRIVILEGES'))
          return Promise.resolve([]);
        if (sql.includes('ORDER BY tablename')) {
          return Promise.resolve(present.map((tablename) => ({ tablename })));
        }
        if (sql.includes('FROM pg_tables'))
          return Promise.resolve([{ rowsecurity: true }]);
        return Promise.resolve([]);
      },
    } as unknown as DataSource;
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
    const { ds } = fakeDs(
      ['coupons', 'orders'],
      new Set(['coupons', 'orders']),
    );
    const r = await enforceRlsOnAllTables(ds);
    expect(r.denyPolicies).toEqual(['coupons']);
    expect(r.protectedTables).toEqual(['coupons', 'orders']);
    // Production gate must refuse: the other sensitive tables have
    // no proven deny posture.
    expect(() =>
      assertRlsEnforcedForBoot(r, { NODE_ENV: 'production' }),
    ).toThrow(/deny policy not enforced for: platform_backups/);
  });

  // Phase2 track C: the r35 backup tables copy live receipt/order/
  // booking rows but have no entity. Discovery covers them (and
  // any other non-entity table) without a maintained list.
  it('present non-entity backup tables get RLS + revoke + deny policy at boot', async () => {
    const queries: string[] = [];
    const ds = {
      entityMetadatas: [{ tableName: 'orders' }],
      query: (sql: string) => {
        queries.push(sql);
        if (sql.includes("'supabase_admin'"))
          return Promise.resolve([{ currentUser: 'backend_owner', roles: [] }]);
        if (sql.includes('ALTER DEFAULT PRIVILEGES'))
          return Promise.resolve([]);
        if (sql.includes('ORDER BY tablename')) {
          return Promise.resolve([
            { tablename: 'orders' },
            { tablename: 'orders_r35_backup_20261202' },
            { tablename: 'payment_receipts_r35_backup_20261202' },
            { tablename: 'schema_migrations' },
          ]);
        }
        if (sql.includes('FROM pg_tables'))
          return Promise.resolve([{ rowsecurity: true }]);
        return Promise.resolve([]);
      },
    } as unknown as DataSource;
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
    const block = queries.find((q) =>
      q.includes('payment_receipts_r35_backup_20261202'),
    )!;
    expect(block).toContain('ENABLE ROW LEVEL SECURITY');
    expect(block).toContain('REVOKE ALL ON TABLE public.%I FROM PUBLIC');
    expect(block).toContain('deny_anon_authenticated');
    expect(block).not.toContain('FORCE');
  });

  it('discovery failure is reported, entity tables still protected, prod gate trips', async () => {
    const queries: string[] = [];
    const ds = {
      entityMetadatas: [{ tableName: 'orders' }, { tableName: 'coupons' }],
      query: (sql: string) => {
        queries.push(sql);
        if (sql.includes("'supabase_admin'"))
          return Promise.resolve([{ currentUser: 'backend_owner', roles: [] }]);
        if (sql.includes('ALTER DEFAULT PRIVILEGES'))
          return Promise.resolve([]);
        if (sql.includes('ORDER BY tablename'))
          return Promise.reject(new Error('permission denied'));
        if (sql.includes('FROM pg_tables'))
          return Promise.resolve([{ rowsecurity: true }]);
        return Promise.resolve([]);
      },
    } as unknown as DataSource;
    const r = await enforceRlsOnAllTables(ds);
    expect(r.failed).toEqual(['discover-public-tables: permission denied']);
    expect(r.protectedTables).toEqual(['coupons', 'orders']);
    expect(() =>
      assertRlsEnforcedForBoot(r, { NODE_ENV: 'production' }),
    ).toThrow(/discover-public-tables: permission denied/);
  });

  it('deny-posture SQL failure claims nothing and trips the production gate', async () => {
    const ds = {
      entityMetadatas: [{ tableName: 'coupons' }],
      query: (sql: string) => {
        if (sql.includes("'supabase_admin'"))
          return Promise.resolve([{ currentUser: 'backend_owner', roles: [] }]);
        if (sql.includes('ALTER DEFAULT PRIVILEGES'))
          return Promise.resolve([]);
        if (sql.includes('ORDER BY tablename'))
          return Promise.resolve([{ tablename: 'coupons' }]);
        if (sql.includes('FROM pg_tables'))
          return Promise.resolve([{ rowsecurity: true }]);
        if (sql.includes('deny_anon_authenticated'))
          return Promise.reject(new Error('boom'));
        return Promise.resolve([]);
      },
    } as unknown as DataSource;
    const r = await enforceRlsOnAllTables(ds);
    expect(r.failed).toEqual(['deny-policies: boom']);
    expect(r.denyPolicies).toEqual([]);
    expect(r.protectedTables).toEqual([]);
    expect(() =>
      assertRlsEnforcedForBoot(r, { NODE_ENV: 'production' }),
    ).toThrow(/deny-policies: boom/);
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
    const chain = runAll.slice(
      runAll.indexOf('FILES=('),
      runAll.indexOf('CONVERGENT=('),
    );
    const files = [...chain.matchAll(/^\s+([\w.-]+\.sql)\s*$/gm)].map(
      (m) => m[1],
    );
    expect(files[files.length - 2]).toBe('rls-deny-all-tables.sql');
    expect(files[files.length - 1]).toBe('rls-default-privileges.sql');
    // Every table-creating file must precede the sweep so the
    // REVOKE + deny policy actually covers its table in the
    // chain-only path (translation-lifecycle shipped after the
    // sweep once: content_translations had same-file RLS but no
    // sweep posture until the next boot).
    expect(files.indexOf('translation-lifecycle.sql')).toBeLessThan(
      files.indexOf('rls-deny-all-tables.sql'),
    );
    expect(verify).toContain('rls-deny-all-tables.sql');
    expect(verify).toContain('rls-default-privileges.sql');
    expect(verify.indexOf('translation-lifecycle.sql')).toBeLessThan(
      verify.indexOf('rls-deny-all-tables.sql'),
    );
    expect(verify.indexOf('rls-deny-all-tables.sql')).toBeLessThan(
      verify.indexOf('rls-default-privileges.sql'),
    );
    expect(readme).toContain('rls-deny-all-tables.sql');
    expect(readme).toContain('rls-default-privileges.sql');
    expect(readme.indexOf('translation-lifecycle.sql')).toBeLessThan(
      readme.indexOf('rls-deny-all-tables.sql'),
    );
  });
});

// Launch-gate audit: RLS boot failure was non-fatal everywhere —
// production could serve with a table missing RLS. The gate now
// fails closed in production-like envs (main.ts rethrows before
// listen); local dev still logs and boots.
describe('assertRlsEnforcedForBoot (fail closed in production)', () => {
  const clean: RlsEnforcementResult = {
    tables: 60,
    alreadyEnabled: 57,
    enabled: 3,
    denyPolicies: [...RLS_DENY_POLICY_TABLES],
    nonEntityProtected: [],
    protectedTables: ['coupons', 'orders'],
    defaultPrivilegesRevokedFor: ['postgres'],
    defaultPrivilegesSkipped: [],
    defaultPrivilegeApiRoles: ['anon', 'authenticated'],
    failed: [],
  };
  const prod = { NODE_ENV: 'production' };

  it('clean result boots in production', () => {
    expect(() => assertRlsEnforcedForBoot(clean, prod)).not.toThrow();
  });

  it('any per-table failure refuses the production boot', () => {
    expect(() =>
      assertRlsEnforcedForBoot(
        { ...clean, failed: ['orders: permission denied'] },
        prod,
      ),
    ).toThrow(/RLS enforcement incomplete.*orders: permission denied/);
  });

  it('a missing table refuses the production boot', () => {
    expect(() =>
      assertRlsEnforcedForBoot(
        { ...clean, failed: ['ghost_table: missing'] },
        prod,
      ),
    ).toThrow(/ghost_table: missing/);
  });

  it('deny-policy failure / missing sensitive table refuses boot', () => {
    expect(() =>
      assertRlsEnforcedForBoot(
        { ...clean, failed: ['deny-policies: boom'] },
        prod,
      ),
    ).toThrow(/deny-policies: boom/);
    expect(() =>
      assertRlsEnforcedForBoot({ ...clean, denyPolicies: ['coupons'] }, prod),
    ).toThrow(
      /deny policy not enforced for: platform_backups, platform_backup_chunks/,
    );
  });

  it('zero protected tables refuses the production boot', () => {
    expect(() =>
      assertRlsEnforcedForBoot({ ...clean, protectedTables: [] }, prod),
    ).toThrow(/no tables received the deny posture/);
  });

  it('checking zero tables refuses the production boot', () => {
    expect(() =>
      assertRlsEnforcedForBoot(
        {
          tables: 0,
          alreadyEnabled: 0,
          enabled: 0,
          denyPolicies: [],
          nonEntityProtected: [],
          protectedTables: [],
          defaultPrivilegesRevokedFor: [],
          defaultPrivilegesSkipped: [],
          defaultPrivilegeApiRoles: [],
          failed: [],
        },
        prod,
      ),
    ).toThrow(/no entity tables/);
  });

  it('Railway markers alone trigger the gate (NODE_ENV forgotten)', () => {
    expect(() =>
      assertRlsEnforcedForBoot(
        { ...clean, failed: ['orders: boom'] },
        { RAILWAY_DEPLOYMENT_ID: 'd' },
      ),
    ).toThrow(/RLS enforcement incomplete/);
  });

  it('outside production-like the gate is a no-op (log + boot)', () => {
    const broken = {
      ...clean,
      failed: ['orders: boom'],
      denyPolicies: [],
      protectedTables: [],
    };
    for (const env of [{}, { NODE_ENV: 'test' }, { NODE_ENV: 'development' }]) {
      expect(() => assertRlsEnforcedForBoot(broken, env)).not.toThrow();
    }
  });

  it('end to end: enforcer failure result trips the production gate', async () => {
    const { ds } = fakeDs(
      ['orders', 'vendors'],
      new Set(),
      new Set(['orders']),
    );
    const r = await enforceRlsOnAllTables(ds);
    expect(r.failed).toEqual(['orders: boom']);
    expect(() => assertRlsEnforcedForBoot(r, prod)).toThrow(/orders: boom/);
    expect(() =>
      assertRlsEnforcedForBoot(r, { NODE_ENV: 'test' }),
    ).not.toThrow();
  });
});

// D-4 (2026-12-14): future-table anon-readable window. The deny
// sweep revokes grants on tables that EXIST at sweep time, but
// Supabase default privileges hand anon/authenticated (and PUBLIC
// where granted) privileges on every table created AFTER the
// sweep, until the next boot/chain run — and a table created
// without RLS in that window is REST-readable. Fix: revoke the
// DEFAULT privileges themselves (migration chain end + every
// boot), for every creator role we may alter (current/backend
// role, postgres, supabase_admin when they exist), preserving
// the owner/backend role and service_role. Roles absent locally
// must not error.
describe('D-4 default privileges (future-table window)', () => {
  function d4Ds(
    opts: {
      currentUser?: string;
      roles?: string[];
      failFor?: string[];
    } = {},
  ) {
    const queries: string[] = [];
    const ds = {
      entityMetadatas: [{ tableName: 'orders' }],
      query: (sql: string) => {
        queries.push(sql);
        if (sql.includes("'supabase_admin'")) {
          return Promise.resolve([
            {
              currentUser: opts.currentUser ?? 'backend_owner',
              roles: opts.roles ?? [],
            },
          ]);
        }
        if (sql.includes('ALTER DEFAULT PRIVILEGES')) {
          for (const role of opts.failFor ?? []) {
            if (sql.includes(`FOR ROLE "${role}"`)) {
              return Promise.reject(
                new Error('permission denied to alter default privileges'),
              );
            }
          }
          return Promise.resolve([]);
        }
        if (sql.includes('ORDER BY tablename'))
          return Promise.resolve([{ tablename: 'orders' }]);
        if (sql.includes('FROM pg_tables'))
          return Promise.resolve([{ rowsecurity: true }]);
        return Promise.resolve([]);
      },
    } as unknown as DataSource;
    return { ds, queries };
  }
  const defaultSql = (queries: string[]) =>
    queries.filter((q) => q.includes('ALTER DEFAULT PRIVILEGES'));

  it('revokes defaults for backend + postgres + supabase_admin creators, PUBLIC/anon/authenticated grantees', async () => {
    const { ds, queries } = d4Ds({
      roles: ['anon', 'authenticated', 'postgres', 'supabase_admin'],
    });
    const r = await enforceRlsOnAllTables(ds);
    expect(r.failed).toEqual([]);
    expect(r.defaultPrivilegesRevokedFor).toEqual([
      'backend_owner',
      'postgres',
      'supabase_admin',
    ]);
    expect(r.defaultPrivilegesSkipped).toEqual([]);
    expect(r.defaultPrivilegeApiRoles).toEqual(['anon', 'authenticated']);
    const sqls = defaultSql(queries);
    expect(sqls).toHaveLength(3);
    for (const sql of sqls) {
      expect(sql).toContain('IN SCHEMA public');
      // Global scope too: schema-only revoke cannot suppress the
      // built-in PUBLIC EXECUTE on future functions (PG-verified).
      expect(sql).toMatch(
        /ALTER DEFAULT PRIVILEGES FOR ROLE "[^"]+" REVOKE ALL ON FUNCTIONS FROM PUBLIC/,
      );
      expect(sql).toMatch(
        /REVOKE ALL ON TABLES FROM PUBLIC, "anon", "authenticated"/,
      );
      expect(sql).toMatch(
        /REVOKE ALL ON SEQUENCES FROM PUBLIC, "anon", "authenticated"/,
      );
      expect(sql).toMatch(
        /REVOKE ALL ON FUNCTIONS FROM PUBLIC, "anon", "authenticated"/,
      );
      // Owner/backend + service_role are never grantees here.
      expect(sql).not.toContain('service_role');
      expect(sql).not.toMatch(/FROM[^;]*"backend_owner"/);
      expect(sql).not.toContain('FORCE');
    }
    // Defaults are revoked BEFORE the existing-table deny sweep,
    // so a table created mid-sweep inherits no API grants.
    const firstDefault = queries.findIndex((q) =>
      q.includes('ALTER DEFAULT PRIVILEGES'),
    );
    const deny = queries.findIndex((q) =>
      q.includes('deny_anon_authenticated'),
    );
    expect(firstDefault).toBeGreaterThanOrEqual(0);
    expect(firstDefault).toBeLessThan(deny);
  });

  it('local PG without Supabase roles: PUBLIC only, current creator only, no error', async () => {
    const { ds, queries } = d4Ds({ roles: [] });
    const r = await enforceRlsOnAllTables(ds);
    expect(r.failed).toEqual([]);
    expect(r.defaultPrivilegesRevokedFor).toEqual(['backend_owner']);
    const sqls = defaultSql(queries);
    expect(sqls).toHaveLength(1);
    expect(sqls[0]).toContain('REVOKE ALL ON TABLES FROM PUBLIC');
    expect(sqls[0]).not.toContain('"anon"');
  });

  it('creator == postgres is not duplicated; anon present alone is revoked', async () => {
    const { ds, queries } = d4Ds({
      currentUser: 'postgres',
      roles: ['anon', 'postgres'],
    });
    const r = await enforceRlsOnAllTables(ds);
    expect(r.defaultPrivilegesRevokedFor).toEqual(['postgres']);
    expect(defaultSql(queries)).toHaveLength(1);
    expect(defaultSql(queries)[0]).toContain(
      'REVOKE ALL ON TABLES FROM PUBLIC, "anon"',
    );
  });

  it('a creator role we may not alter is skipped + reported, not fatal', async () => {
    const { ds } = d4Ds({
      roles: ['anon', 'authenticated', 'supabase_admin'],
      failFor: ['supabase_admin'],
    });
    const r = await enforceRlsOnAllTables(ds);
    expect(r.failed).toEqual([]);
    expect(r.defaultPrivilegesRevokedFor).toEqual(['backend_owner']);
    expect(r.defaultPrivilegesSkipped).toEqual(['supabase_admin']);
  });

  it('failure for the backend creator role itself is a boot failure (prod gate trips)', async () => {
    const { ds } = d4Ds({ roles: ['anon'], failFor: ['backend_owner'] });
    const r = await enforceRlsOnAllTables(ds);
    expect(r.defaultPrivilegesRevokedFor).toEqual([]);
    expect(r.failed.join(' ')).toMatch(/default-privileges: backend_owner/);
    expect(() =>
      assertRlsEnforcedForBoot(r, { NODE_ENV: 'production' }),
    ).toThrow(/default-privileges/);
  });

  it('production gate refuses when no default privileges were revoked', () => {
    const clean: RlsEnforcementResult = {
      tables: 1,
      alreadyEnabled: 1,
      enabled: 0,
      denyPolicies: [...RLS_DENY_POLICY_TABLES],
      nonEntityProtected: [],
      protectedTables: ['coupons'],
      defaultPrivilegesRevokedFor: [],
      defaultPrivilegesSkipped: [],
      defaultPrivilegeApiRoles: [],
      failed: [],
    };
    expect(() =>
      assertRlsEnforcedForBoot(clean, { NODE_ENV: 'production' }),
    ).toThrow(/default privileges/);
    expect(() =>
      assertRlsEnforcedForBoot(
        { ...clean, defaultPrivilegesRevokedFor: ['postgres'] },
        { NODE_ENV: 'production' },
      ),
    ).not.toThrow();
  });

  it('role discovery survives node-pg name[] string form (real-PG catch)', async () => {
    // Without rolname::text, pg returns roles as the string
    // "{anon,authenticated,postgres}" and discovery saw no API
    // roles — the revoke silently degraded to PUBLIC-only.
    const queries: string[] = [];
    const ds = {
      entityMetadatas: [{ tableName: 'orders' }],
      query: (sql: string) => {
        queries.push(sql);
        if (sql.includes("'supabase_admin'")) {
          expect(sql).toContain('rolname::text');
          return Promise.resolve([
            { currentUser: 'postgres', roles: '{anon,authenticated,postgres}' },
          ]);
        }
        if (sql.includes('ALTER DEFAULT PRIVILEGES'))
          return Promise.resolve([]);
        if (sql.includes('ORDER BY tablename'))
          return Promise.resolve([{ tablename: 'orders' }]);
        if (sql.includes('FROM pg_tables'))
          return Promise.resolve([{ rowsecurity: true }]);
        return Promise.resolve([]);
      },
    } as unknown as DataSource;
    const r = await enforceRlsOnAllTables(ds);
    expect(r.failed).toEqual([]);
    expect(r.defaultPrivilegeApiRoles).toEqual(['anon', 'authenticated']);
    expect(defaultSql(queries)[0]).toContain(
      'REVOKE ALL ON TABLES FROM PUBLIC, "anon", "authenticated"',
    );
  });

  it('builder quotes creator/grantee identifiers', () => {
    const sql = buildRlsDefaultPrivilegesSql('we"ird', ['anon']);
    expect(sql).toContain('FOR ROLE "we""ird"');
    expect(sql).toContain('FROM PUBLIC, "anon"');
  });

  it('migration chain ends with the default-privileges file, wired everywhere', () => {
    const read = (...p: string[]) =>
      readFileSync(join(__dirname, ...p), 'utf8');
    const mig = read('..', 'migrations', 'rls-default-privileges.sql');
    expect(mig).toContain('ALTER DEFAULT PRIVILEGES');
    expect(mig).toContain('IN SCHEMA public');
    // Both scopes (global '' + schema-public) — see PG semantics
    // note in the migration header.
    expect(mig).toContain("ARRAY['', ' IN SCHEMA public']");
    expect(mig).toMatch(/ON TABLES/);
    expect(mig).toMatch(/ON SEQUENCES/);
    expect(mig).toMatch(/ON FUNCTIONS/);
    expect(mig).toContain("'anon'");
    expect(mig).toContain("'authenticated'");
    expect(mig).toContain('PUBLIC');
    expect(mig).toContain('current_user');
    expect(mig).toContain("'postgres'");
    expect(mig).toContain("'supabase_admin'");
    // Role-absence guard: grantees/creators discovered from pg_roles.
    expect(mig).toContain('pg_roles');
    expect(mig).not.toMatch(
      /DROP TABLE|DELETE FROM|TRUNCATE|FORCE ROW LEVEL SECURITY/i,
    );
    expect(mig).not.toMatch(/REVOKE[^;]*service_role/);
    const runAll = read('..', 'migrations', 'run-all.sh');
    const verify = read('..', 'migrations', 'verify-chain.sh');
    const readme = read('..', 'migrations', 'README.md');
    for (const doc of [runAll, verify, readme]) {
      expect(doc).toContain('rls-default-privileges.sql');
    }
  });
});
