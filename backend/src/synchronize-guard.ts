/** Synchronize drift guard (stage6 DB NOT-RUN closure, 2026-12-22).
 *
 *  Verified on throwaway PG: ONE synchronize boot against a
 *  migration-chain DB silently DROPPED FK 46->5, CHECK 223->17 and
 *  indexes 435->396 (every constraint/index not declared in entity
 *  metadata), with no explicit warning, and re-running run-all only
 *  partly restored them (FK 41/46, CHECK 216/223, indexes 400/435 —
 *  non-convergent files are skipped as already applied). The old
 *  double opt-in (DB_SYNCHRONIZE=true + DB_ALLOW_PROD_SYNCHRONIZE=true)
 *  therefore remained a silent hardening-destruction escape hatch.
 *
 *  Fail-closed rule, enforced BEFORE any pre-boot mutation and again
 *  inside the TypeORM options factory (so a direct AppModule boot
 *  cannot bypass main.ts):
 *  - synchronize OFF (production default): no probe, no change.
 *  - synchronize ON against an EMPTY database: allowed — this is the
 *    only documented opt-in scope (local dev / CI / e2e fresh DB),
 *    together with a synchronize-managed DB (tables created by an
 *    earlier synchronize boot, no migration registry, no migration
 *    hardening fingerprint) so dev reboots keep working.
 *  - synchronize ON against a MIGRATED database: REFUSED, boot stops
 *    before TypeORM (or any pre-boot pass) can drop a single
 *    constraint. NO environment variable overrides this —
 *    DB_ALLOW_PROD_SYNCHRONIZE=true authorizes the empty/
 *    synchronize-managed scope only, never a migrated DB. The remedy
 *    is DB_SYNCHRONIZE=false (migrations own the schema).
 *
 *  "Migrated" detection, in order:
 *  1. public.schema_migrations exists (any row count, including 0 —
 *     run-all creates it before applying, so an empty registry is an
 *     interrupted chain, not an empty DB).
 *  2. Hardening fingerprint: FK/CHECK counts far above what entity
 *     metadata alone creates (synchronize-built baseline measured
 *     2026-12-22: FK 5, CHECK 17; migrated: FK 46, CHECK 223). This
 *     backstop catches a migrated DB whose registry was dropped.
 *     Thresholds sit ~3-4x above the entity baseline; if entity
 *     metadata ever legitimately grows past them, raise them here
 *     with a fresh synchronize-built measurement.
 *  A probe failure (DB unreachable / query error) also refuses:
 *  synchronize must never run against a target that could not be
 *  proven unmigrated. The probe itself is read-only. */
import { Client } from 'pg';
import {
  resolveDbSsl,
  resolveSynchronize,
  type SynchronizeEnv,
} from './db-config';

export interface SynchronizeProbe {
  registryExists: boolean;
  registryRows: number;
  publicTables: number;
  fkCount: number;
  checkCount: number;
  indexCount: number;
}

export type SynchronizeTarget = 'empty' | 'sync-managed' | 'migrated';

/** Entity-metadata-only baseline is FK 5 / CHECK 17 (measured);
 *  migrated is FK 46 / CHECK 223. See header before changing. */
export const MIGRATED_FK_FINGERPRINT = 20;
export const MIGRATED_CHECK_FINGERPRINT = 60;

export function classifySynchronizeTarget(
  probe: SynchronizeProbe,
): SynchronizeTarget {
  if (probe.registryExists) return 'migrated';
  if (
    probe.fkCount >= MIGRATED_FK_FINGERPRINT ||
    probe.checkCount >= MIGRATED_CHECK_FINGERPRINT
  )
    return 'migrated';
  if (probe.publicTables === 0) return 'empty';
  return 'sync-managed';
}

export function synchronizeRefusalMessage(probe: SynchronizeProbe): string {
  return (
    '[synchronize-guard] REFUSING to boot with TypeORM synchronize ON ' +
    'against a MIGRATED database ' +
    `(schema_migrations ${probe.registryExists ? `present, ${probe.registryRows} applied` : 'absent'}, ` +
    `tables=${probe.publicTables} FK=${probe.fkCount} CHECK=${probe.checkCount} indexes=${probe.indexCount}). ` +
    'Synchronize DROPS every FK/CHECK/index not declared in entity ' +
    'metadata (measured 2026-12-22: FK 46->5, CHECK 223->17, indexes ' +
    '435->396 in one boot) and run-all cannot fully restore them. ' +
    'No opt-in overrides this: DB_SYNCHRONIZE=true + ' +
    'DB_ALLOW_PROD_SYNCHRONIZE=true is documented for EMPTY / ' +
    'synchronize-managed databases only. Set DB_SYNCHRONIZE=false — ' +
    'backend/migrations/run-all.sh owns this schema.'
  );
}

export type SynchronizeQuery = (
  sql: string,
) => Promise<{ rows: Record<string, unknown>[] }>;

const PROBE_SQL = `SELECT
  to_regclass('public.schema_migrations') IS NOT NULL AS registry_exists,
  (SELECT count(*)::int FROM pg_tables WHERE schemaname = 'public') AS public_tables,
  (SELECT count(*)::int FROM pg_constraint c
     JOIN pg_namespace n ON n.oid = c.connamespace
    WHERE n.nspname = 'public' AND c.contype = 'f') AS fk_count,
  (SELECT count(*)::int FROM pg_constraint c
     JOIN pg_namespace n ON n.oid = c.connamespace
    WHERE n.nspname = 'public' AND c.contype = 'c') AS check_count,
  (SELECT count(*)::int FROM pg_indexes WHERE schemaname = 'public') AS index_count`;

export async function probeSynchronizeTarget(
  query: SynchronizeQuery,
): Promise<SynchronizeProbe> {
  const { rows } = await query(PROBE_SQL);
  const row = rows[0] ?? {};
  const registryExists = row.registry_exists === true;
  let registryRows = 0;
  if (registryExists) {
    const r = await query(
      'SELECT count(*)::int AS n FROM public.schema_migrations',
    );
    registryRows = Number(r.rows[0]?.n ?? 0);
  }
  return {
    registryExists,
    registryRows,
    publicTables: Number(row.public_tables ?? 0),
    fkCount: Number(row.fk_count ?? 0),
    checkCount: Number(row.check_count ?? 0),
    indexCount: Number(row.index_count ?? 0),
  };
}

/** Core decision with an injected query (unit-testable). Returns the
 *  resolved synchronize flag; throws before any DDL when refused. */
export async function guardSynchronizeWithQuery(
  query: SynchronizeQuery,
  env: SynchronizeEnv = process.env,
  log: (msg: string) => void = (m) => console.log(m),
): Promise<boolean> {
  if (!resolveSynchronize(env)) return false;
  let probe: SynchronizeProbe;
  try {
    probe = await probeSynchronizeTarget(query);
  } catch (e) {
    throw new Error(
      '[synchronize-guard] REFUSING synchronize boot: could not probe ' +
        'the target database to prove it is unmigrated ' +
        `(${(e as Error).message}). Fix connectivity, or set ` +
        'DB_SYNCHRONIZE=false if migrations own this schema.',
    );
  }
  const target = classifySynchronizeTarget(probe);
  if (target === 'migrated') throw new Error(synchronizeRefusalMessage(probe));
  log(
    `[synchronize-guard] synchronize ON against ${target} database ` +
      `(tables=${probe.publicTables} FK=${probe.fkCount} ` +
      `CHECK=${probe.checkCount} indexes=${probe.indexCount}) — ` +
      'opt-in scope is empty/synchronize-managed only; a migrated ' +
      'database would be refused.',
  );
  return true;
}

// pg ships no bundled types here (same boundary pattern as main.ts).
interface GuardClient {
  connect(): Promise<void>;
  query(sql: string): Promise<{ rows: Record<string, unknown>[] }>;
  end(): Promise<void>;
  on?(event: 'error', listener: (err: Error) => void): void;
}
const PgClient = Client as unknown as new (
  config: Record<string, unknown>,
) => GuardClient;

/** Boot entry point: resolves synchronize, and when ON probes the
 *  configured database read-only before returning true. Connection
 *  config mirrors app.module.ts (DATABASE_URL or DB_* parts) and
 *  resolveDbSsl (TLS verification never disabled for remote hosts). */
export async function assertSynchronizeTargetSafe(
  env: SynchronizeEnv & Record<string, string | undefined> = process.env,
): Promise<boolean> {
  if (!resolveSynchronize(env)) return false;
  const ssl = resolveDbSsl(env);
  const config = env.DATABASE_URL
    ? { connectionString: env.DATABASE_URL, ...(ssl ? { ssl } : {}) }
    : {
        host: env.DB_HOST ?? 'localhost',
        port: Number(env.DB_PORT ?? 5432),
        user: env.DB_USER ?? 'diarbnegm',
        password: env.DB_PASSWORD ?? 'diarbnegm_dev',
        database: env.DB_NAME ?? 'diarbnegm',
        ...(ssl ? { ssl } : {}),
      };
  const client = new PgClient({
    ...config,
    connectionTimeoutMillis: 5000,
    application_name: 'diarb-negm-synchronize-guard',
  });
  client.on?.('error', () => undefined);
  try {
    await client.connect();
    return await guardSynchronizeWithQuery((sql) => client.query(sql), env);
  } catch (e) {
    // guardSynchronizeWithQuery already wraps probe-query failures;
    // a connect failure lands here and must fail closed the same way.
    if ((e as Error).message.startsWith('[synchronize-guard]')) throw e;
    throw new Error(
      '[synchronize-guard] REFUSING synchronize boot: could not connect ' +
        'to probe the target database and prove it is unmigrated ' +
        `(${(e as Error).message}). Fix connectivity, or set ` +
        'DB_SYNCHRONIZE=false if migrations own this schema.',
    );
  } finally {
    await client.end().catch(() => undefined);
  }
}
