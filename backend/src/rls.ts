// RLS enforcement at boot (Round 4, 2026-12-09) — root-cause fix for the
// round-3 incident: backend/migrations/r3-new-tables-rls.sql never ran on
// boot because NOTHING runs it. There is no migration runner in the boot
// path (Railway CMD is plain `node dist/main.js`), the runtime image does
// not even contain migrations/ or psql, and run-all.sh is only ever run by
// hand. The RLS for the 16 new round-3 tables had to be fixed by hand from
// the Supabase dashboard. From this round on, the backend enforces RLS
// itself on every boot: one idempotent
// `ALTER TABLE "<table>" ENABLE ROW LEVEL SECURITY` per entity table,
// derived from TypeORM metadata so a new table can never ship without it.
// No FORCE — the same posture as the 2026-12-02 fix on all 45
// tables: the public REST API cannot read/write them, and the backend
// connects as table owner so it bypasses RLS. Per-table failures are
// collected and reported by the enforcer itself; what happens next
// is the caller's gate (assertRlsEnforcedForBoot below): local dev
// logs and continues, production-like FAILS CLOSED — serving with a
// table missing RLS (public REST API readable) is worse than not
// serving, and a crash-looping deploy is visible while a silently
// unprotected table is not (launch-gate audit).
//
// Final prod gate (2026-12-13): coupons + the platform backup
// tables additionally get the explicit posture of
// migrations/final-prod-gate-rls.sql enforced at boot (REVOKE from
// PUBLIC/anon/authenticated + deny-all policy for the Supabase API
// roles), because the migration chain does not run in the deploy
// path and coupons was created by its migration without RLS at
// all. Discount codes and full-platform backup payloads must never
// be reachable by an unauthorized principal, explicitly.
import type { DataSource } from 'typeorm';
import { isProductionLike, type ProdEnv } from './prod-env';

export const RLS_DENY_POLICY_TABLES = [
  'coupons', 'platform_backups', 'platform_backup_chunks',
  // Continuous sessions: refresh-token hashes + device registry must
  // never be reachable through the public REST roles.
  'auth_sessions', 'auth_refresh_tokens',
] as const;

/** Phase2 track C (data audit): tables that exist in the database
 *  but have NO TypeORM entity, so the entity-derived loop above
 *  never covered them. The r35 backup tables are the dangerous
 *  ones: migrations/r35-receipt-partial-unique-index.sql copies
 *  live payment_receipts / bookings / orders rows into them
 *  (LIKE ... INCLUDING ALL + INSERT) and creates them WITHOUT
 *  enabling RLS — on Supabase a public-schema table with RLS off
 *  is readable through the REST API by anon/authenticated
 *  (default privileges), i.e. receipt/order/booking PII + money
 *  rows outside every entity-table protection. The estate-fee
 *  archive tables and schema_migrations already enable RLS in
 *  their own SQL, but they are listed too so boot re-asserts the
 *  posture even if those files never ran on a given database.
 *  Absent tables are skipped silently (fresh DBs never created
 *  them); present ones get ENABLE RLS + REVOKE PUBLIC/anon/
 *  authenticated + the same deny-all policy as the sensitive
 *  entity tables. No FORCE (owner bypass, as everywhere here). */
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
  denyPolicies: string[];
  /** Non-entity tables found present and given the deny posture. */
  nonEntityProtected: string[];
  failed: string[];
}

/** Boot gate over an enforcement result. Production-like envs fail
 *  closed on ANY imperfection: a per-table failure (including a
 *  table synchronize/migrations have not created — in production
 *  the schema is migration-owned, so a missing entity table is
 *  already a broken deploy), an empty entity list (nothing was
 *  actually verified), or a sensitive table missing its explicit
 *  deny posture. Outside production-like envs this is a no-op: the
 *  caller logs the result and local dev keeps booting. */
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
  const missingDeny = RLS_DENY_POLICY_TABLES
    .filter((t) => !result.denyPolicies.includes(t));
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
  const names = [...new Set(ds.entityMetadatas.map((m) => m.tableName))].sort();
  let alreadyEnabled = 0;
  let enabled = 0;
  const failed: string[] = [];
  for (const table of names) {
    try {
      const rows: Array<{ rowsecurity: boolean }> = await ds.query(
        'SELECT rowsecurity FROM pg_tables WHERE schemaname = $1 AND tablename = $2',
        ['public', table],
      );
      if (rows.length === 0) {
        // synchronize has not created this table (yet) — nothing to
        // enable; the next boot retries. Never fatal.
        failed.push(`${table}: missing`);
        continue;
      }
      if (rows[0].rowsecurity) {
        alreadyEnabled++;
        continue;
      }
      await ds.query(`ALTER TABLE "${table.replace(/"/g, '""')}" ENABLE ROW LEVEL SECURITY`);
      enabled++;
    } catch (e) {
      failed.push(`${table}: ${(e as Error).message}`);
    }
  }
  // Explicit deny posture for the sensitive tables (see header).
  // One idempotent DO block mirroring final-prod-gate-rls.sql;
  // tables synchronize has not created yet are skipped by the
  // to_regclass guard and retried next boot.
  // Non-entity tables (see RLS_NON_ENTITY_TABLES): discover which
  // ones actually exist, then give every present one the explicit
  // deny posture. A discovery/protection failure is a boot-gate
  // failure in production (failed[]), never a silent skip — these
  // tables hold copied financial rows.
  const nonEntityProtected: string[] = [];
  try {
    const present: Array<{ tablename: string }> = await ds.query(
      'SELECT tablename FROM pg_tables WHERE schemaname = $1 AND tablename = ANY($2)',
      ['public', [...RLS_NON_ENTITY_TABLES]],
    );
    const presentNames = present.map((r) => r.tablename).sort();
    if (presentNames.length) {
      await ds.query(`
        DO $$
        DECLARE t text; roles text;
        BEGIN
          SELECT string_agg(quote_ident(rolname), ', ') INTO roles
            FROM pg_roles WHERE rolname IN ('anon', 'authenticated');
          FOREACH t IN ARRAY ARRAY[${presentNames.map((t) => `'${t}'`).join(', ')}]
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
        END $$`);
      nonEntityProtected.push(...presentNames);
    }
  } catch (e) {
    failed.push(`non-entity-rls: ${(e as Error).message}`);
  }
  const denyPolicies: string[] = [];
  const protectedPresent = RLS_DENY_POLICY_TABLES.filter((t) => names.includes(t));
  if (protectedPresent.length) {
    try {
      await ds.query(`
        DO $$
        DECLARE t text; roles text;
        BEGIN
          SELECT string_agg(quote_ident(rolname), ', ') INTO roles
            FROM pg_roles WHERE rolname IN ('anon', 'authenticated');
          FOREACH t IN ARRAY ARRAY['coupons', 'platform_backups', 'platform_backup_chunks']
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
        END $$`);
      denyPolicies.push(...protectedPresent);
    } catch (e) {
      failed.push(`deny-policies: ${(e as Error).message}`);
    }
  }
  return { tables: names.length, alreadyEnabled, enabled, denyPolicies, nonEntityProtected, failed };
}
