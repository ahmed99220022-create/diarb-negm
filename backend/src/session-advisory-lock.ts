// Session advisory locks that must survive PgBouncer transaction
// pooling (proven 2026-12-22, synthetic): a session lock taken on
// a pooled runner through a transaction pooler leaks onto the
// server session — unlock runs on whichever server the pooler
// assigns next and silently returns false, so the lock stays held
// by a connection other clients then inherit (measured: many
// leaked dn-email-code locks on one server pid; same hazard for
// the audit verifier, platform-destructive, backup watchdog and
// restore-execute locks).
//
// Rule: in DB_POOL_MODE=transaction these locks ride a DEDICATED
// direct client (SCHEDULER_LOCK_DATABASE_URL — the direct/session
// connection built for advisory locks; boot-leader already refuses
// production boot in transaction mode without it). No dedicated
// URL in transaction mode = fail closed (throw), never take the
// lock through the pooler. In session mode the historical pooled
// runner is kept byte-for-byte. Unit fakes without
// createQueryRunner keep their historical no-lock behaviour
// (undefined) in session mode.
import { Client } from 'pg';
import { resolveDbSsl } from './db-config';

export interface SessionAdvisoryLockHandle {
  locked: boolean;
  release(): Promise<void>;
}

interface LockRunner {
  connect(): Promise<void>;
  query(
    sql: string,
    params?: unknown[],
  ): Promise<Array<Record<string, unknown>>>;
  release(): Promise<void>;
}

interface DedicatedClient {
  connect(): Promise<void>;
  query(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: Array<Record<string, unknown>> }>;
  end(): Promise<void>;
}

export type DedicatedLockClientFactory = (url: string) => DedicatedClient;

interface PgClientConfig {
  connectionString: string;
  statement_timeout: number;
  connectionTimeoutMillis: number;
  application_name: string;
  ssl?: { rejectUnauthorized: true; ca?: string };
}

// pg ships no bundled types here, so Client is any at the import
// boundary; pin the exact constructor shape we use, once.
const PgClient = Client as unknown as new (
  config: PgClientConfig,
) => DedicatedClient;

const defaultFactory: DedicatedLockClientFactory = (url) => {
  let ssl: PgClientConfig['ssl'];
  try {
    ssl =
      new URL(url).searchParams.get('sslmode') === 'disable'
        ? undefined
        : resolveDbSsl(process.env, url);
  } catch {
    ssl = resolveDbSsl(process.env, url);
  }
  return new PgClient({
    connectionString: url,
    statement_timeout: 10000,
    connectionTimeoutMillis: 5000,
    application_name: 'diarb-negm-session-lock',
    ...(ssl ? { ssl } : {}),
  });
};

export function transactionPoolMode(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return (env.DB_POOL_MODE ?? '').trim().toLowerCase() === 'transaction';
}

function lockSql(key: string | number, verb: 'try' | 'unlock'): string {
  const fn = verb === 'try' ? 'pg_try_advisory_lock' : 'pg_advisory_unlock';
  const arg = typeof key === 'number' ? '$1::bigint' : 'hashtext($1)';
  const alias = verb === 'try' ? 'locked' : 'unlocked';
  return `SELECT ${fn}(${arg}) AS ${alias}`;
}

/** Try to take a session advisory lock. Returns undefined only for
 *  unit fakes without a query runner in session mode (historical
 *  no-lock behaviour); throws on lock-infra failure so callers
 *  fail closed. */
export async function trySessionAdvisoryLock(
  ds: unknown,
  key: string | number,
  opts: {
    env?: Record<string, string | undefined>;
    factory?: DedicatedLockClientFactory;
  } = {},
): Promise<SessionAdvisoryLockHandle | undefined> {
  const env = opts.env ?? process.env;
  if (transactionPoolMode(env)) {
    const url = (env.SCHEDULER_LOCK_DATABASE_URL ?? '').trim();
    if (!url) {
      throw new Error(
        'DB_POOL_MODE=transaction without SCHEDULER_LOCK_DATABASE_URL: ' +
          'session advisory locks are unsafe through a transaction ' +
          'pooler — refusing to take the lock through the pool',
      );
    }
    const client = (opts.factory ?? defaultFactory)(url);
    let locked = false;
    try {
      await client.connect();
      const { rows } = await client.query(lockSql(key, 'try'), [key]);
      if (typeof rows?.[0]?.locked !== 'boolean')
        throw new Error('malformed advisory-lock answer');
      locked = rows[0].locked;
    } catch (e) {
      await client.end().catch(() => undefined);
      throw e;
    }
    let released = false;
    return {
      locked,
      release: async () => {
        if (released) return;
        released = true;
        if (locked) {
          await client
            .query(lockSql(key, 'unlock'), [key])
            .catch(() => undefined);
        }
        await client.end().catch(() => undefined);
      },
    };
  }
  const create = (ds as { createQueryRunner?: unknown })
    ?.createQueryRunner;
  if (typeof create !== 'function') return undefined;
  const runner = (
    ds as { createQueryRunner: () => LockRunner }
  ).createQueryRunner();
  let locked = false;
  try {
    await runner.connect();
    const rows = await runner.query(lockSql(key, 'try'), [key]);
    if (typeof rows?.[0]?.locked !== 'boolean')
      throw new Error('malformed advisory-lock answer');
    locked = rows[0].locked;
  } catch (e) {
    await runner.release().catch(() => undefined);
    throw e;
  }
  let released = false;
  return {
    locked,
    release: async () => {
      if (released) return;
      released = true;
      if (locked) {
        let unlocked = false;
        try {
          const rows = await runner.query(lockSql(key, 'unlock'), [key]);
          unlocked = rows?.[0]?.unlocked === true;
        } catch {
          unlocked = false;
        }
        if (!unlocked) {
          // A session lock left on a pooled connection would block
          // every other replica until it dies — terminate the
          // session instead of returning it to the pool.
          await runner
            .query('SELECT pg_terminate_backend(pg_backend_pid())')
            .catch(() => undefined);
        }
      }
      await runner.release().catch(() => undefined);
    },
  };
}
