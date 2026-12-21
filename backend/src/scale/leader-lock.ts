// Scheduler leader election over a DEDICATED direct connection.
//
// The existing lock (subscription-scheduler.service.ts) holds a
// session-level pg advisory lock on a pooled connection — correct
// while DATABASE_URL is a session-mode pooler/direct connection.
// Through PgBouncer in TRANSACTION mode that lock is unsafe: the
// server connection returns to the pool between statements, so
// the lock can be held by a connection another client is using,
// and pg_advisory_unlock may run on a different server session.
//
// Activation path: set SCHEDULER_LOCK_DATABASE_URL to a direct
// (non-pooled, or session-pooled) Postgres URL. The scheduler
// then takes the same advisory lock on its own pg Client for the
// run's duration. Unset = today's behaviour, byte for byte.
import { Client } from 'pg';
import { redactLogString } from '../observability';
import { resolveDbSsl } from '../db-config';

export interface LeaderLockResult<T> {
  acquired: boolean;
  result?: T;
  reason?: 'lock-held' | 'lock-error';
}

export interface LockClient {
  connect(): Promise<void>;
  query(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: Array<Record<string, unknown>> }>;
  end(): Promise<void>;
}

export type LockClientFactory = (url: string) => LockClient;

// D1 pool budget: this dedicated client lives OUTSIDE the TypeORM
// pool and draws on the same ceiling — resolveDbPoolConfig reserves
// 1 for it when SCHEDULER_LOCK_DATABASE_URL is set. It also had no
// connect timeout (a hung endpoint hung the exclusive task instead
// of failing closed) and no application_name to identify it
// pooler-side; both fixed here, matching the boot clients.
// TLS verification is never disabled for a remote DB
// (resolveDbSsl, db-config.ts) — this dedicated connection
// previously had no ssl option at all.
interface LeaderLockClientConfig {
  connectionString: string;
  statement_timeout: number;
  connectionTimeoutMillis: number;
  application_name: string;
  ssl?: { rejectUnauthorized: true; ca?: string };
}

// pg ships no bundled types here, so Client is any at the import
// boundary; pin the exact constructor shape we use, once.
const PgClient = Client as unknown as new (
  config: LeaderLockClientConfig,
) => LockClient;

const defaultFactory: LockClientFactory = (url) => {
  const ssl = resolveDbSsl(process.env, url);
  return new PgClient({
    connectionString: url,
    statement_timeout: 10000,
    connectionTimeoutMillis: 5000,
    application_name: 'diarb-negm-scheduler-lock',
    ...(ssl ? { ssl } : {}),
  });
};

/** Run fn iff this process wins the named advisory lock on the
 *  dedicated connection. Fail-closed: any lock error means fn
 *  does NOT run (exclusive scheduler tasks must never double-run
 *  because lock infra hiccuped — same rule as the existing lock). */
export interface LeaderLockContext {
  /** Monotonic fencing token for this acquisition (null when the
   *  fencing table is not migrated yet — heartbeat still guards). */
  fencingToken: number | null;
  /** False once the heartbeat detects the lock connection died:
   *  the holder must stop — another replica may already run. */
  isCurrent(): boolean;
  assertCurrent(): void;
  signal: AbortSignal;
}

export async function withLeaderLock<T>(
  name: string,
  fn: (ctx: LeaderLockContext) => Promise<T>,
  opts: {
    url?: string;
    factory?: LockClientFactory;
    heartbeatMs?: number;
  } = {},
): Promise<LeaderLockResult<T>> {
  const url = (
    opts.url ??
    process.env.SCHEDULER_LOCK_DATABASE_URL ??
    ''
  ).trim();
  if (!url) return { acquired: false, reason: 'lock-error' };
  const client = (opts.factory ?? defaultFactory)(url);
  let locked = false;
  try {
    await client.connect();
    const { rows } = await client.query(
      'SELECT pg_try_advisory_lock(hashtext($1)) AS locked',
      [`dn-sched:${name}`],
    );
    if (typeof rows?.[0]?.locked !== 'boolean')
      throw new Error('malformed advisory-lock answer');
    locked = rows[0].locked;
    if (!locked) return { acquired: false, reason: 'lock-held' };
    // Coverage P1-13: fencing token + heartbeat. The token bumps
    // on every acquisition (scheduler_fencing_tokens); the
    // heartbeat probes the lock connection while fn runs and
    // aborts the context the moment it dies, so a holder whose
    // connection dropped mid-run learns it is stale instead of
    // silently double-running beside the next replica. fn should
    // check ctx.isCurrent()/signal at its commit points; tasks
    // that ignore it still rely on their own idempotency/CAS.
    let fencingToken: number | null = null;
    try {
      const fr = await client.query(
        `INSERT INTO scheduler_fencing_tokens (name, token, "updatedAt")
         VALUES ($1, 1, now())
         ON CONFLICT (name) DO UPDATE
           SET token = scheduler_fencing_tokens.token + 1, "updatedAt" = now()
         RETURNING token`,
        [name],
      );
      const tok = Number(fr.rows?.[0]?.token);
      fencingToken = Number.isFinite(tok) && tok > 0 ? tok : null;
    } catch {
      fencingToken = null; // pre-migration: heartbeat still guards
    }
    const ac = new AbortController();
    let current = true;
    const heartbeatMs = opts.heartbeatMs ?? 15000;
    const timer =
      heartbeatMs > 0
        ? setInterval(() => {
            void client
              .query('SELECT 1 AS ok')
              .then((r) => {
                if (!r.rows?.length) throw new Error('empty heartbeat');
              })
              .catch(() => {
                if (current) {
                  current = false;
                  ac.abort(new Error(`leader lock ${name} lost`));
                  console.error(
                    `[leader-lock ${name}] heartbeat lost — holder is stale, aborting context`,
                  );
                }
              });
          }, heartbeatMs)
        : null;
    timer?.unref?.();
    const ctx: LeaderLockContext = {
      fencingToken,
      isCurrent: () => current,
      assertCurrent: () => {
        if (!current) throw new Error(`leader lock ${name} lost`);
      },
      signal: ac.signal,
    };
    try {
      return { acquired: true, result: await fn(ctx) };
    } finally {
      if (timer) clearInterval(timer);
    }
  } catch (e) {
    // fn errors propagate only when the lock WAS held (the run
    // happened); lock-infra errors fail closed.
    if (locked) throw e;
    console.error(
      `[leader-lock ${name}] lock check failed:`,
      redactLogString(e instanceof Error ? e.message : e),
    );
    return { acquired: false, reason: 'lock-error' };
  } finally {
    if (locked) {
      await client
        .query('SELECT pg_advisory_unlock(hashtext($1))', [`dn-sched:${name}`])
        .catch(() => undefined);
    }
    await client.end().catch(() => undefined);
  }
}

export function leaderLockConfigured(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return !!(env.SCHEDULER_LOCK_DATABASE_URL ?? '').trim();
}
