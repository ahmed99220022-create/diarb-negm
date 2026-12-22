/** Synchronize guard (stage6 drift closure + multi-instance
 *  serialization, 2026-12-22).
 *
 *  Drift (proven on throwaway PG): ONE synchronize boot against a
 *  migration-chain DB silently DROPPED FK 46->5, CHECK 223->17 and
 *  indexes 435->396, and re-running run-all only partly restored
 *  them. So synchronize ON against a MIGRATED database is REFUSED
 *  before any DDL, with NO environment override —
 *  DB_ALLOW_PROD_SYNCHRONIZE=true authorizes the EMPTY /
 *  synchronize-managed scope only. "Migrated" = public
 *  .schema_migrations exists (any row count, incl. 0 = interrupted
 *  chain), or the hardening fingerprint FK>=20 / CHECK>=60 (entity
 *  baseline measured FK 5 / CHECK 15; migrated 46 / 223) for a
 *  registry-dropped copy. Probe failure also refuses.
 *
 *  Multi-instance (this slice): the probe alone was a TOCTOU — it
 *  ran on a throwaway connection that closed before TypeORM's
 *  synchronize DDL inside NestFactory.create, synchronize-on boots
 *  bypassed the boot-leader gate, and nothing serialized two
 *  replicas (or a replica vs run-all.sh) synchronizing the same
 *  empty/sync-managed DB: concurrent CREATE TABLE/INDEX races on
 *  the pg catalogs, one replica classifying a half-built schema
 *  "sync-managed" and joining the DDL, and a synchronize boot
 *  racing a migration run that started after its probe.
 *  Now the whole synchronize window runs under ONE session
 *  advisory lock, deliberately the SAME key run-all.sh holds
 *  ('dn-run-all-migrations'), so synchronize-vs-synchronize and
 *  synchronize-vs-migrations are mutually exclusive:
 *  - main.ts acquires it before the boot-leader gate and every
 *    pre-ORM mutation, and releases it with the boot-leader lock
 *    before listen (pre-ORM + synchronize DDL + heals serialized
 *    across replicas — releasing earlier let a queued replica's
 *    synchronize DROP heal DDL entity metadata does not declare,
 *    measured wave CHECK 14 vs single-boot 15; the boot-leader
 *    gate governs the post-ORM heals as in synchronize-off
 *    boots — no more synchronize-on bypass).
 *  - app.module's TypeORM factory runs the synchronize DDL itself
 *    under the same hold (a temporary DataSource synchronize(),
 *    then options synchronize:false), so a direct AppModule boot
 *    is serialized too and releases the lock when it acquired it.
 *  - The probe/classify happens INSIDE the lock: a replica that
 *    waited behind a migration run re-probes, sees the registry,
 *    and is refused; one that waited behind another synchronize
 *    re-probes the finished sync-managed schema and re-syncs as a
 *    sequential no-op.
 *  - Lock wait is bounded (lock_timeout 15min) and every failure —
 *    connect, lock timeout, probe, DDL, lock-connection death
 *    detected before/after the DDL — fails the boot closed. No
 *    new override. A transaction-mode pooler URL is refused for
 *    synchronize-on: a session advisory lock cannot hold there
 *    (same rule as run-all.sh / boot-leader), so claiming
 *    serialization would be false.
 *  - synchronize OFF (production default): no lock, no probe, no
 *    change.
 *
 *  Residual, stated plainly: if the lock connection dies DURING
 *  the DDL itself, TypeORM's pool connections keep executing
 *  while another replica can acquire the freed lock — the
 *  heartbeat detects the loss and this boot then refuses to
 *  serve, but the overlapping-DDL window cannot be recalled.
 *  ensure-lock ('boot-ddl.ensure', ensure-concurrency sweep) is
 *  a different key taken inside boot-leader heals, nested under
 *  this lock in that one order only (synchronize -> boot leader
 *  -> ensure), so the three never deadlock. */
import { Client } from 'pg';
import { DataSource, type DataSourceOptions } from 'typeorm';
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

/** Entity-metadata-only baseline is FK 5 / CHECK 15 (measured);
 *  migrated is FK 46 / CHECK 223. See header before changing. */
export const MIGRATED_FK_FINGERPRINT = 20;
export const MIGRATED_CHECK_FINGERPRINT = 60;

/** Same advisory-lock key backend/migrations/run-all.sh holds for
 *  a whole migration run — sharing it is what makes a synchronize
 *  boot and a migration run mutually exclusive, not just two
 *  synchronize boots. Do not rename one side alone. */
export const SYNCHRONIZE_LOCK_NAME = 'dn-run-all-migrations';

/** Bounded lock wait: a queued replica behind a full empty-DB
 *  synchronize (101 tables) plus pre-ORM steps finishes far
 *  inside this; past it the boot fails closed and the platform
 *  restart retries instead of queueing forever behind a wedged
 *  holder. */
export const SYNCHRONIZE_LOCK_TIMEOUT = '15min';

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
 *  resolved synchronize flag; throws before any DDL when refused.
 *  NOTE: decision only — boot paths must use acquireSynchronizeLock
 *  / runGuardedSynchronize so the decision and the DDL it permits
 *  are atomic under the lock. */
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

export type SynchronizeGuardEnv = SynchronizeEnv &
  Record<string, string | undefined>;

/** A session advisory lock cannot hold through a transaction-mode
 *  pooler (the server session returns to the pool between
 *  statements) — same detection as run-all.sh. */
export function synchronizeLockUnsafeReason(
  env: SynchronizeGuardEnv = process.env,
): string | null {
  if ((env.DB_POOL_MODE ?? '').trim().toLowerCase() === 'transaction')
    return 'DB_POOL_MODE=transaction';
  const url = env.DATABASE_URL ?? '';
  if (/:6543[/?]/.test(url) || url.includes('pgbouncer=true'))
    return 'DATABASE_URL looks like a transaction-mode pooler (port 6543 / pgbouncer=true)';
  return null;
}

// pg ships no bundled types here (same boundary pattern as main.ts).
export interface SynchronizeLockClient {
  connect(): Promise<void>;
  query(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: Record<string, unknown>[] }>;
  end(): Promise<void>;
  on?(event: 'error', listener: (err: Error) => void): void;
}
const PgClient = Client as unknown as new (
  config: Record<string, unknown>,
) => SynchronizeLockClient;

export type SynchronizeLockClientFactory = (
  config: Record<string, unknown>,
) => SynchronizeLockClient;

function pgClientConfig(env: SynchronizeGuardEnv): Record<string, unknown> {
  const ssl = resolveDbSsl(env);
  const base = env.DATABASE_URL
    ? { connectionString: env.DATABASE_URL }
    : {
        host: env.DB_HOST ?? 'localhost',
        port: Number(env.DB_PORT ?? 5432),
        user: env.DB_USER ?? 'diarbnegm',
        password: env.DB_PASSWORD ?? 'diarbnegm_dev',
        database: env.DB_NAME ?? 'diarbnegm',
      };
  return {
    ...base,
    ...(ssl ? { ssl } : {}),
    connectionTimeoutMillis: 5000,
    application_name: 'diarb-negm-synchronize-guard',
  };
}

export interface SynchronizeLockHandle {
  target: SynchronizeTarget;
  probe: SynchronizeProbe;
  /** False once the lock connection died — another replica may
   *  hold the lock and be synchronizing concurrently. */
  isCurrent(): boolean;
  /** True after runGuardedSynchronize completed the DDL under
   *  this hold (a second factory call in the same process must
   *  not re-run it). */
  synchronized: boolean;
  /** Unlock + close. Idempotent, never throws. */
  release(): Promise<void>;
}

/** One hold per process: main.ts acquires, app.module's factory
 *  reuses the same session instead of deadlocking against itself
 *  on a second connection. */
let heldLock: Promise<SynchronizeLockHandle> | null = null;

async function acquireSynchronizeLockInner(
  env: SynchronizeGuardEnv,
  factory: SynchronizeLockClientFactory,
  log: (msg: string) => void,
): Promise<SynchronizeLockHandle> {
  const unsafe = synchronizeLockUnsafeReason(env);
  if (unsafe)
    throw new Error(
      `[synchronize-guard] REFUSING synchronize boot: ${unsafe} — a ` +
        'session advisory lock cannot serialize synchronize DDL ' +
        'through a transaction-mode pooler. Use a session-mode/' +
        'direct connection for synchronize, or set ' +
        'DB_SYNCHRONIZE=false if migrations own this schema.',
    );
  const client = factory(pgClientConfig(env));
  let lost = false;
  let released = false;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  client.on?.('error', () => {
    if (!released) lost = true;
  });
  try {
    await client.connect();
    await client.query(`SET lock_timeout = '${SYNCHRONIZE_LOCK_TIMEOUT}'`);
    const tried = await client.query(
      'SELECT pg_try_advisory_lock(hashtext($1)) AS locked',
      [SYNCHRONIZE_LOCK_NAME],
    );
    if (typeof tried.rows?.[0]?.locked !== 'boolean')
      throw new Error('malformed advisory-lock answer');
    if (!tried.rows[0].locked) {
      log(
        '[synchronize-guard] synchronize/migration lock held by ' +
          'another instance or run-all.sh — waiting to serialize ' +
          `synchronize DDL (bounded ${SYNCHRONIZE_LOCK_TIMEOUT})`,
      );
      await client.query('SELECT pg_advisory_lock(hashtext($1))', [
        SYNCHRONIZE_LOCK_NAME,
      ]);
    }
    // Probe INSIDE the lock: whatever the previous holder did
    // (synchronize or a whole migration run) is what we classify.
    let probe: SynchronizeProbe;
    try {
      probe = await probeSynchronizeTarget((sql) => client.query(sql));
    } catch (e) {
      throw new Error(
        '[synchronize-guard] REFUSING synchronize boot: could not probe ' +
          'the target database to prove it is unmigrated ' +
          `(${(e as Error).message}). Fix connectivity, or set ` +
          'DB_SYNCHRONIZE=false if migrations own this schema.',
      );
    }
    const target = classifySynchronizeTarget(probe);
    if (target === 'migrated')
      throw new Error(synchronizeRefusalMessage(probe));
    log(
      `[synchronize-guard] synchronize ON against ${target} database ` +
        `(tables=${probe.publicTables} FK=${probe.fkCount} ` +
        `CHECK=${probe.checkCount} indexes=${probe.indexCount}) under ` +
        `lock ${SYNCHRONIZE_LOCK_NAME} — opt-in scope is ` +
        'empty/synchronize-managed only; a migrated database ' +
        'would be refused.',
    );
    heartbeat = setInterval(() => {
      client.query('SELECT 1').catch(() => {
        if (!released) lost = true;
      });
    }, 5000);
    heartbeat.unref?.();
    const handle: SynchronizeLockHandle = {
      target,
      probe,
      synchronized: false,
      isCurrent: () => !lost && !released,
      release: async () => {
        if (released) return;
        released = true;
        if (heartbeat) clearInterval(heartbeat);
        if (heldLock) {
          const current = heldLock;
          void current
            .then((h) => {
              if (h === handle) heldLock = null;
            })
            .catch(() => undefined);
        }
        let unlocked = false;
        try {
          const { rows } = await client.query(
            'SELECT pg_advisory_unlock(hashtext($1)) AS unlocked',
            [SYNCHRONIZE_LOCK_NAME],
          );
          unlocked = rows?.[0]?.unlocked === true;
        } catch {
          unlocked = false;
        }
        if (!unlocked && !lost) {
          // A session lock left on a pooled connection would block
          // every later synchronize/migration until it dies (same
          // rule as boot-leader). Kill the session instead.
          await client
            .query('SELECT pg_terminate_backend(pg_backend_pid())')
            .catch(() => undefined);
        }
        await client.end().catch(() => undefined);
      },
    };
    return handle;
  } catch (e) {
    released = true;
    if (heartbeat) clearInterval(heartbeat);
    // Ending the session frees the lock if we held it then refused.
    await client.end().catch(() => undefined);
    if ((e as Error).message.startsWith('[synchronize-guard]')) throw e;
    throw new Error(
      '[synchronize-guard] REFUSING synchronize boot: could not ' +
        'acquire the synchronize/migration lock or prove the ' +
        `target unmigrated (${(e as Error).message}). Another ` +
        'instance or run-all.sh may hold the lock past ' +
        `${SYNCHRONIZE_LOCK_TIMEOUT}; restart retries. Or set ` +
        'DB_SYNCHRONIZE=false if migrations own this schema.',
    );
  }
}

/** Acquire the synchronize lock (null when synchronize is OFF —
 *  production boot is untouched). Re-entrant within the process:
 *  main.ts and app.module share one hold. Throws fail-closed. */
export async function acquireSynchronizeLock(
  env: SynchronizeGuardEnv = process.env,
  factory: SynchronizeLockClientFactory = (config) => new PgClient(config),
  log: (msg: string) => void = (m) => console.log(m),
): Promise<SynchronizeLockHandle | null> {
  if (!resolveSynchronize(env)) return null;
  if (!heldLock) {
    heldLock = acquireSynchronizeLockInner(env, factory, log);
    // A refused/failed acquire must not poison later calls in the
    // same process (boot exits, but tests/direct boots retry).
    heldLock.catch(() => {
      heldLock = null;
    });
  }
  return heldLock;
}

export type SynchronizeRunner = (
  env: SynchronizeGuardEnv,
  entities: DataSourceOptions['entities'],
) => Promise<void>;

/** The actual TypeORM schema sync, run manually under the lock
 *  instead of inside DataSource.initialize() where no lock could
 *  be held across it. Same SchemaBuilder synchronize() Nest's
 *  initialize would have called. */
async function defaultSynchronizeRunner(
  env: SynchronizeGuardEnv,
  entities: DataSourceOptions['entities'],
): Promise<void> {
  const ssl = resolveDbSsl(env);
  const ds = new DataSource({
    type: 'postgres',
    ...(env.DATABASE_URL
      ? { url: env.DATABASE_URL }
      : {
          host: env.DB_HOST ?? 'localhost',
          port: Number(env.DB_PORT ?? 5432),
          username: env.DB_USER ?? 'diarbnegm',
          password: env.DB_PASSWORD ?? 'diarbnegm_dev',
          database: env.DB_NAME ?? 'diarbnegm',
        }),
    ...(ssl ? { ssl } : {}),
    entities,
    synchronize: false,
    logging: false,
    extra: { max: 2, connectionTimeoutMillis: 5000 },
  });
  await ds.initialize();
  try {
    await ds.synchronize();
  } finally {
    await ds.destroy().catch(() => undefined);
  }
}

/** app.module TypeORM factory entry: when synchronize is ON, run
 *  the DDL now, serialized under the lock, and return false so
 *  Nest's own DataSource never synchronizes unlocked. When OFF,
 *  returns false without touching the DB. If main.ts already
 *  holds the lock, the DDL runs under that hold and main releases
 *  after NestFactory.create; a direct AppModule boot acquires and
 *  releases here. */
export async function runGuardedSynchronize(
  entities: DataSourceOptions['entities'],
  env: SynchronizeGuardEnv = process.env,
  deps: {
    factory?: SynchronizeLockClientFactory;
    runner?: SynchronizeRunner;
    log?: (msg: string) => void;
  } = {},
): Promise<boolean> {
  if (!resolveSynchronize(env)) return false;
  const ownedHere = heldLock === null;
  const handle = await acquireSynchronizeLock(env, deps.factory, deps.log);
  if (!handle) return false;
  try {
    if (!handle.synchronized) {
      if (!handle.isCurrent())
        throw new Error(
          '[synchronize-guard] REFUSING synchronize boot: the ' +
            'synchronize lock was lost before the DDL started — ' +
            'another instance may be synchronizing; restart retries.',
        );
      await (deps.runner ?? defaultSynchronizeRunner)(env, entities);
      if (!handle.isCurrent())
        throw new Error(
          '[synchronize-guard] REFUSING to serve: the synchronize ' +
            'lock connection died during synchronize DDL, so ' +
            'another instance may have synchronized concurrently; ' +
            'restart retries against the settled schema.',
        );
      handle.synchronized = true;
    }
    return false;
  } finally {
    if (ownedHere) await handle.release();
  }
}
