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
import {
  bumpFencingToken,
  createFencingContext,
  dispatchExternalAlert,
  resolveHeartbeatMs,
  type FencingContext,
} from '../reliability';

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
  /** pg Client is an EventEmitter: an idle-connection death (e.g.
   *  pg_terminate_backend, 57P01) emits 'error', and with no
   *  listener Node raises it as an uncaught exception that kills
   *  the whole API process (F2, 2026-12-22 proof). Optional so
   *  unit doubles stay valid; real clients always provide it. */
  on?(event: 'error', listener: (err: Error) => void): unknown;
}

/** F2: attach the lock client's 'error' listener in product code,
 *  immediately after creation and before connect — never leave it
 *  to callers/harnesses. The handler only logs (redacted): lock
 *  loss itself is detected by the fencing heartbeat / next query
 *  failing, which stops the exclusive work in an orderly way
 *  instead of crashing the process. */
export function attachLockClientErrorHandler(
  client: LockClient,
  label: string,
): void {
  client.on?.('error', (err: Error) => {
    console.error(
      `[${label}] lock connection error (fencing heartbeat will stop the work):`,
      redactLogString(err instanceof Error ? err.message : err),
    );
  });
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
export type LeaderLockContext = FencingContext;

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
  attachLockClientErrorHandler(client, `leader-lock ${name}`);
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
    // Coverage P1-13 + reliability7 P1-1: fencing token + heartbeat
    // via the shared context; the scheduler passes ctx into the
    // task and commit points assert/verify it (see
    // subscription-scheduler.service.ts). Lock loss also fires the
    // DB-independent external alert (OFF by default).
    let fencingToken: number | null;
    try {
      fencingToken = await bumpFencingToken(
        (sql, params) => client.query(sql, params),
        name,
      );
    } catch {
      // Fencing infra unhealthy: lock-error (fail closed), not an
      // fn-style throw — the finally below unlocks + ends.
      return { acquired: false, reason: 'lock-error' };
    }
    const ctx = createFencingContext({
      name,
      fencingToken,
      query: (sql, params) => client.query(sql, params),
      heartbeatMs:
        opts.heartbeatMs ??
        resolveHeartbeatMs(process.env.SCHEDULER_LOCK_HEARTBEAT_MS),
      onLost: () => {
        void dispatchExternalAlert({
          type: 'scheduler_lock_lost',
          dedupeKey: `lock-lost-${name}-${new Date().toISOString().slice(0, 13)}`,
          reasonCode: 'heartbeat-lost',
        });
      },
    });
    try {
      const result = await fn(ctx);
      // A holder that lost the lock mid-run must not report success:
      // another replica may have run the same exclusive task.
      ctx.assertCurrent();
      return { acquired: true, result };
    } finally {
      ctx.stop();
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
