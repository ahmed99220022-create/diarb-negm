// RLS enforcement at boot (Round 4, 2026-12-09) — root-cause fix for the
// round-3 incident: backend/migrations/r3-new-tables-rls.sql never ran on
// boot because NOTHING runs it. There is no migration runner in the boot
// path (Railway CMD is plain `node dist/main.js`), the runtime image does
// not even contain migrations/ or psql, and run-all.sh is only ever run by
// hand. The RLS for the 16 new round-3 tables had to be fixed by hand from
// the Supabase dashboard. From this round on, the backend enforces RLS
// itself on every boot, derived from TypeORM metadata so a new entity
// table can never ship without it. No FORCE — the same posture as the
// 2026-12-02 fix on all 45 tables: the public REST API cannot read/write
// them, and the backend connects as table owner so it bypasses RLS.
// Per-table failures are collected and reported by the enforcer itself;
// what happens next is the caller's gate (assertRlsEnforcedForBoot
// below): local dev logs and continues, production-like FAILS CLOSED —
// serving with a table missing RLS (public REST API readable) is worse
// than not serving, and a crash-looping deploy is visible while a
// silently unprotected table is not (launch-gate audit).
//
// Deny-all sweep (2026-12-14, Gate A root-cause fix): EVERY public
// table present in the database — entity tables, the sensitive
// coupons/platform-backup/auth-session tables, non-entity backup/
// archive copies, schema_migrations, and any future table — gets the
// same explicit posture at boot: ENABLE ROW LEVEL SECURITY + REVOKE
// ALL from PUBLIC and from the Supabase API roles (anon/
// authenticated, when they exist) + an explicit deny-all policy for
// those roles (USING false / WITH CHECK false). The table list is
// DISCOVERED from pg_tables on every boot, never hardcoded: the
// previous deny DO-block hardcoded
// ARRAY['coupons','platform_backups','platform_backup_chunks'] and
// silently omitted auth_sessions/auth_refresh_tokens (added later to
// RLS_DENY_POLICY_TABLES) from the REVOKE + deny policy while the
// boot log claimed all five — RLS default-deny still protected them,
// but the log overclaimed and the next added table would have
// repeated the drift. Discovery removes the list as a failure mode:
// a new table (entity or not) is covered on the next boot with no
// code change, and the result only ever claims tables that were in
// the executed SQL. The migration-chain mirror is
// migrations/rls-deny-all-tables.sql (penultimate chain file, same dynamic
// sweep) for synchronize-off deploys; applied migration files are
// checksum-immutable, so older files keep their narrower posture and
// the final sweep + boot bring every table to the same end state.
// service_role is untouched: server-side credential with BYPASSRLS,
// not an unauthorized principal.
//
// Default privileges (2026-12-14, D-4 future-table window): the
// sweep above revokes grants on tables that EXIST at sweep time,
// but Supabase default privileges hand anon/authenticated (and
// PUBLIC, where granted) privileges on every public-schema table
// created AFTER the sweep — by a later migration, a synchronize
// boot, or the dashboard — until the next boot/chain run. With
// RLS enabled in the creating migration (AGENTS.md rule) those
// grants alone cannot read rows, but a table created without RLS
// in that window is REST-readable, which is exactly the incident
// class this file exists to prevent. So every boot ALSO revokes
// the default privileges themselves, global + schema-public, on
// TABLES + SEQUENCES + FUNCTIONS, from PUBLIC and from anon/
// authenticated when those roles exist (local throwaway PG has
// neither — PUBLIC-only there, no error), for every creator role
// whose defaults this connection may alter: the backend role
// itself (current_user — the synchronize/migration creator), plus
// postgres and supabase_admin when they exist and differ. A
// creator we may not alter (not a member) is skipped and named
// in the result, never silently claimed; failure for the backend
// role itself is a boot failure and the production gate refuses.
// The owner/backend role and service_role are never grantees of
// the revoke, so backend access is preserved. The migration-chain
// mirror is migrations/rls-default-privileges.sql (new chain-end
// file) for synchronize-off deploys: once it has run, a future
// migration's tables inherit no API grants at creation time.
// Residual, stated plainly: a table created by a role whose
// default privileges neither the chain nor the boot could alter
// (e.g. supabase_admin, if the backend is not a member) still
// relies on RLS-in-the-creating-migration + the next boot sweep;
// defaultPrivilegesSkipped in the [rls] boot log names that case.
import type { DataSource } from 'typeorm';
import { isProductionLike, type ProdEnv } from './prod-env';
import { withEnsureAdvisoryLock } from './ensure-lock';

/** Sensitive tables whose explicit deny posture the production boot
 *  gate individually requires (discount codes, full-platform backup
 *  payloads, refresh-token hashes + device registry). They receive
 *  the posture as part of the all-tables sweep; this list exists so
 *  the gate can refuse to boot when one is absent/unprotected
 *  instead of the sweep silently covering whatever happens to
 *  exist. */
export const RLS_DENY_POLICY_TABLES = [
  'coupons',
  'platform_backups',
  'platform_backup_chunks',
  'auth_sessions',
  'auth_refresh_tokens',
] as const;

/** Phase2 track C (data audit): tables that exist in the database
 *  but have NO TypeORM entity. The r35 backup tables are the
 *  dangerous ones: migrations/r35-receipt-partial-unique-index.sql
 *  copies live payment_receipts / bookings / orders rows into them
 *  (LIKE ... INCLUDING ALL + INSERT) and creates them WITHOUT
 *  enabling RLS — on Supabase a public-schema table with RLS off
 *  is readable through the REST API by anon/authenticated
 *  (default privileges), i.e. receipt/order/booking PII + money
 *  rows outside every entity-table protection. The all-tables
 *  discovery sweep covers these (and any other non-entity table)
 *  without this list; it is kept so the boot result can name which
 *  known non-entity tables were found and protected. */
export const RLS_NON_ENTITY_TABLES = [
  'payment_receipts_r35_backup_20261202',
  'bookings_r35_backup_20261202',
  'orders_r35_backup_20261202',
  'ad_campaigns_estate_fee_archive',
  'app_config_archive',
  'estate_fee_archive_manifest',
  'schema_migrations',
] as const;

export interface RlsEnforcementResult {
  tables: number;
  alreadyEnabled: number;
  enabled: number;
  /** Sensitive tables (RLS_DENY_POLICY_TABLES) proven present and
   *  included in the executed deny-posture SQL. */
  denyPolicies: string[];
  /** Known non-entity tables found present and given the posture. */
  nonEntityProtected: string[];
  /** Every public table included in the executed deny-posture SQL,
   *  sorted. Empty when the posture SQL failed — never claimed. */
  protectedTables: string[];
  /** Creator roles whose default privileges (global + public
   *  schema) were revoked from PUBLIC/anon/authenticated this
   *  boot (D-4).
   *  Empty means the future-table window is still open — the
   *  production gate refuses to boot on that. */
  defaultPrivilegesRevokedFor: string[];
  /** Known creator roles (postgres/supabase_admin) that exist but
   *  whose default privileges this connection may not alter.
   *  Reported, never claimed as revoked. */
  defaultPrivilegesSkipped: string[];
  /** API roles (anon/authenticated) that exist and were included
   *  as grantees of the default-privilege revokes. Empty on a
   *  local PG without Supabase roles (PUBLIC-only revoke) — the
   *  boot log shows which case production is actually in. */
  defaultPrivilegeApiRoles: string[];
  failed: string[];
}

/** One idempotent DO block applying the deny posture to exactly
 *  `tables` (ENABLE RLS + REVOKE PUBLIC/anon/authenticated + deny
 *  policy; tables that vanished since discovery are skipped by the
 *  to_regclass guard). Shared by the boot sweep and any other code
 *  path that (re)asserts table posture (e.g. BackupService), so the
 *  posture can never drift between paths. No FORCE (owner bypass). */
export function buildRlsDenyPostureSql(tables: readonly string[]): string {
  const list = tables.map((t) => `'${t.replace(/'/g, "''")}'`).join(', ');
  return `
        DO $$
        DECLARE t text; roles text;
        BEGIN
          SELECT string_agg(quote_ident(rolname), ', ') INTO roles
            FROM pg_roles WHERE rolname IN ('anon', 'authenticated');
          FOREACH t IN ARRAY ARRAY[${list}]
          LOOP
            IF to_regclass('public.' || t) IS NULL THEN CONTINUE; END IF;
            EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
            EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
            IF roles IS NOT NULL THEN
              EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %s', t, roles);
              EXECUTE format('DROP POLICY IF EXISTS deny_anon_authenticated ON public.%I', t);
              EXECUTE format(
                'CREATE POLICY deny_anon_authenticated ON public.%I '
                'FOR ALL TO %s USING (false) WITH CHECK (false)', t, roles);
            END IF;
          END LOOP;
        END $$`;
}

/** ALTER DEFAULT PRIVILEGES revokes for one creator role (D-4):
 *  future TABLES/SEQUENCES/FUNCTIONS created by
 *  `creatorRole` inherit no privileges for PUBLIC or for the
 *  given API roles (anon/authenticated, only those that exist —
 *  revoking from a nonexistent role errors). BOTH the global
 *  defaults and the schema-public defaults are revoked: verified
 *  on PG 16, a schema-only revoke leaves a global default grant
 *  in force for future public tables, and cannot suppress the
 *  built-in PUBLIC EXECUTE on future functions at all (the
 *  schema entry is deleted and the built-in returns) — only the
 *  global revoke closes those. The creator/owner
 *  role and service_role are never in the grantee list, so
 *  backend access is preserved. Idempotent: revoking a default
 *  privilege that was never granted is a no-op. */
export function buildRlsDefaultPrivilegesSql(
  creatorRole: string,
  apiRoles: readonly string[],
): string {
  const quote = (r: string) => `"${r.replace(/"/g, '""')}"`;
  const grantees = ['PUBLIC', ...apiRoles.map(quote)].join(', ');
  const scopes = [
    `ALTER DEFAULT PRIVILEGES FOR ROLE ${quote(creatorRole)}`,
    `ALTER DEFAULT PRIVILEGES FOR ROLE ${quote(creatorRole)} IN SCHEMA public`,
  ];
  return scopes
    .flatMap((forRole) => [
      `${forRole} REVOKE ALL ON TABLES FROM ${grantees}`,
      `${forRole} REVOKE ALL ON SEQUENCES FROM ${grantees}`,
      `${forRole} REVOKE ALL ON FUNCTIONS FROM ${grantees}`,
    ])
    .join(';\n');
}

/** Boot gate over an enforcement result. Production-like envs fail
 *  closed on ANY imperfection: a per-table failure (including a
 *  table synchronize/migrations have not created — in production
 *  the schema is migration-owned, so a missing entity table is
 *  already a broken deploy), an empty entity list (nothing was
 *  actually verified), no table receiving the deny posture, or a
 *  sensitive table missing its explicit deny posture. Outside
 *  production-like envs this is a no-op: the caller logs the result
 *  and local dev keeps booting. */
export function assertRlsEnforcedForBoot(
  result: RlsEnforcementResult,
  env: ProdEnv = process.env,
): void {
  if (!isProductionLike(env)) return;
  const problems: string[] = [];
  if (result.tables === 0) {
    problems.push('no entity tables were checked');
  }
  if (result.failed.length) {
    problems.push(`failed: ${result.failed.join('; ')}`);
  }
  if (result.protectedTables.length === 0) {
    problems.push('no tables received the deny posture');
  }
  if (result.defaultPrivilegesRevokedFor.length === 0) {
    problems.push(
      'default privileges not revoked for any creator role ' +
        '(future tables would inherit anon/authenticated grants)',
    );
  }
  const missingDeny = RLS_DENY_POLICY_TABLES.filter(
    (t) => !result.denyPolicies.includes(t),
  );
  if (missingDeny.length) {
    problems.push(`deny policy not enforced for: ${missingDeny.join(', ')}`);
  }
  if (problems.length) {
    throw new Error(
      'Refusing to boot in production: RLS enforcement incomplete — ' +
        problems.join(' | '),
    );
  }
}

export async function enforceRlsOnAllTables(
  ds: DataSource,
): Promise<RlsEnforcementResult> {
  return withEnsureAdvisoryLock(ds, 'boot-ddl.ensure', () =>
    enforceRlsOnAllTablesInner(ds),
  );
}

async function enforceRlsOnAllTablesInner(
  ds: DataSource,
): Promise<RlsEnforcementResult> {
  const names = [...new Set(ds.entityMetadatas.map((m) => m.tableName))].sort();
  let alreadyEnabled = 0;
  let enabled = 0;
  const failed: string[] = [];
  // D-4 first, before touching existing tables: close the
  // future-table window before anything else this boot might
  // create. Discover which of the API/creator roles exist (local
  // PG has none of them); current_user is always a creator.
  const defaultPrivilegesRevokedFor: string[] = [];
  const defaultPrivilegesSkipped: string[] = [];
  let defaultPrivilegeApiRoles: string[] = [];
  try {
    // rolname::text matters: rolname is type `name`, and node-pg
    // returns name[] unparsed ("{anon,authenticated}") — without
    // the cast, role discovery silently sees NO API roles and the
    // revoke degrades to PUBLIC-only (caught by the D-4 real-PG
    // boot proof). The string form is still parsed defensively.
    const rows: Array<{
      currentUser: string;
      roles: string[] | string | null;
    }> = await ds.query(
      `SELECT current_user AS "currentUser",
                ARRAY(SELECT rolname::text FROM pg_roles
                       WHERE rolname IN ('anon', 'authenticated', 'postgres', 'supabase_admin')) AS roles`,
    );
    const currentUser = rows[0]?.currentUser;
    if (!currentUser) throw new Error('current_user not returned');
    const rawRoles = rows[0].roles ?? [];
    const roleList = Array.isArray(rawRoles)
      ? rawRoles
      : rawRoles
          .replace(/^[{}]|[{}]$/g, '')
          .split(',')
          .filter(Boolean);
    const existing = new Set(roleList);
    const apiRoles = ['anon', 'authenticated'].filter(
      (r) => existing.has(r) && r !== currentUser,
    );
    defaultPrivilegeApiRoles = apiRoles;
    const creators = [
      ...new Set([
        currentUser,
        ...['postgres', 'supabase_admin'].filter((r) => existing.has(r)),
      ]),
    ];
    for (const creator of creators) {
      try {
        await ds.query(buildRlsDefaultPrivilegesSql(creator, apiRoles));
        defaultPrivilegesRevokedFor.push(creator);
      } catch (e) {
        if (creator === currentUser) {
          // The backend's own future tables would still inherit
          // API grants — a real boot failure, gate trips in prod.
          failed.push(
            `default-privileges: ${creator}: ${(e as Error).message}`,
          );
        } else {
          // Not a member of that creator role: cannot alter its
          // defaults from here. Named in the result/log, and the
          // creating-migration RLS rule + next sweep still apply.
          defaultPrivilegesSkipped.push(creator);
        }
      }
    }
  } catch (e) {
    failed.push(`default-privileges: ${(e as Error).message}`);
  }
  const presentEntities: string[] = [];
  for (const table of names) {
    try {
      const rows: Array<{ rowsecurity: boolean }> = await ds.query(
        'SELECT rowsecurity FROM pg_tables WHERE schemaname = $1 AND tablename = $2',
        ['public', table],
      );
      if (rows.length === 0) {
        // synchronize has not created this table (yet) — nothing to
        // enable; the next boot retries. Never fatal outside prod.
        failed.push(`${table}: missing`);
        continue;
      }
      presentEntities.push(table);
      if (rows[0].rowsecurity) {
        alreadyEnabled++;
        continue;
      }
      await ds.query(
        `ALTER TABLE "${table.replace(/"/g, '""')}" ENABLE ROW LEVEL SECURITY`,
      );
      enabled++;
    } catch (e) {
      failed.push(`${table}: ${(e as Error).message}`);
    }
  }
  // Discover EVERY public table actually present (entity, sensitive,
  // non-entity, future) and give them all the explicit deny posture
  // in one DO block built from the discovered list. A discovery
  // failure is a boot-gate failure in production (failed[]), never a
  // silent skip; the present entity tables still get the posture as
  // a fallback so a transient discovery error does not strip it.
  let discovered: string[] = [];
  try {
    const rows: Array<{ tablename: string }> = await ds.query(
      'SELECT tablename FROM pg_tables WHERE schemaname = $1 ORDER BY tablename',
      ['public'],
    );
    discovered = [...new Set(rows.map((r) => r.tablename))].sort();
  } catch (e) {
    failed.push(`discover-public-tables: ${(e as Error).message}`);
    discovered = [...presentEntities].sort();
  }
  const protectedTables: string[] = [];
  if (discovered.length) {
    try {
      await ds.query(buildRlsDenyPostureSql(discovered));
      protectedTables.push(...discovered);
    } catch (e) {
      failed.push(`deny-policies: ${(e as Error).message}`);
    }
  }
  const denyPolicies = RLS_DENY_POLICY_TABLES.filter((t) =>
    protectedTables.includes(t),
  );
  const nonEntityProtected = RLS_NON_ENTITY_TABLES.filter((t) =>
    protectedTables.includes(t),
  ).sort();
  return {
    tables: names.length,
    alreadyEnabled,
    enabled,
    denyPolicies,
    nonEntityProtected,
    protectedTables,
    defaultPrivilegesRevokedFor,
    defaultPrivilegesSkipped,
    defaultPrivilegeApiRoles,
    failed,
  };
}
