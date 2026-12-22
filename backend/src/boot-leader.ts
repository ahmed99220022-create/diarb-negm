// D2 — boot leader gate: the ~25 boot mutations in main.ts (pre-ORM
// dedupe/timestamp conversion, seed, RLS enforcement, owner-password
// upsert, and every heal/backfill) used to run on EVERY replica at
// EVERY boot. They are all idempotent, so that was correct but
// wasteful (DB egress/CPU per replica) and racy in the check-then-
// insert heals. Now one replica per boot wave wins a session-level
// pg advisory lock and runs them; the others skip straight to
// serving. The lock is held only across the boot sequence and
// released before listen, so it is contended only by replicas that
// boot simultaneously — a lone restart always wins it and converges
// exactly as before.
//
// Triage / safety rules (deliberately different from the scheduler
// lock, which fails CLOSED for exclusive tasks):
//  - Lock held by another replica -> skip. The holder is running
//    the same steps; if it dies mid-boot the session lock dies with
//    it, its platform restart retries as leader, and most heals
//    also converge lazily on reads. Serving before the leader
//    finishes does not worsen the pre-boot state (e.g. a table
//    missing RLS was already exposed via the Supabase REST API;
//    this replica's own queries bypass RLS as table owner either
//    way) — it only removes redundant retries.
//  - Lock infra error / malformed answer -> FAIL CLOSED in
//    production-like envs (Hassan batch 2): boot throws and the
//    platform restart retries, instead of every replica running
//    seed/RLS/heals unlocked. Local dev/test keeps the historical
//    fail-open so a laptop without the lock DB still boots.
//  - DB_POOL_MODE=transaction without SCHEDULER_LOCK_DATABASE_URL:
//    a session advisory lock is unsafe through a transaction
//    pooler (scale/leader-lock.ts) — same rule: throw in
//    production-like envs (set the dedicated direct lock URL),
//    fail open locally. With the dedicated URL set, gate rides it.
//  - BOOT_LEADER_GATE=off (also false/0/no, any case) restores the
//    ungated historical boot. Any other value keeps the gate on.
//  - The duplicate-receipt DETECTOR in main.ts is not gated (only
//    its norm-heal mutation is): it is read-only fail-fast and
//    every replica keeps that alarm.
//  - main.ts also bypasses the gate when TypeORM synchronize will
//    run (local dev / the deliberate prod escape hatch): the
//    pre-ORM steps exist to protect synchronize's DDL, and that
//    shape is single-instance by construction.
import { Client } from 'pg';
import { redactLogString } from './observability';
import {
  attachLockClientErrorHandler,
  type LockClient,
} from './scale/leader-lock';
import { resolveDbSsl } from './db-config';
import { isProductionLike } from './prod-env';
import {
  createFencingContext,
  dispatchExternalAlert,
  resolveHeartbeatMs,
} from './reliability';

export const BOOT_LEADER_LOCK_NAME = 'dn-boot:heals';

export type BootLeaderReason =
  | 'acquired'
  | 'held-by-other'
  | 'gate-off'
  | 'lock-error'
  | 'transaction-pooler-no-dedicated-lock';

export interface BootLeaderGate {
  /** True when this replica runs the seed/RLS/heal/backfill steps. */
  runBootWork: boolean;
  reason: BootLeaderReason;
  /** Reliability7 P2-6: false once the lock heartbeat dies —
   *  another replica may have become boot leader concurrently. */
  isCurrent(): boolean;
  /** P1-2 fencing: throw once the lock heartbeat died, so boot
   *  steps stop between mutations instead of racing the replica
   *  that became leader. Inert for gate-off/local fail-open. */
  assertCurrent(): void;
  /** Unlock + close the lock connection. Idempotent, never throws. */
  release(): Promise<void>;
}

export interface BootLockClientConfig {
  connectionString?: string;
  host?: string;
  port?: number;
  user?: string;
  password?: string;
  database?: string;
  ssl?: { rejectUnauthorized: true; ca?: string };
  connectionTimeoutMillis?: number;
  statement_timeout?: number;
}

export type BootLockClientFactory = (
  config: BootLockClientConfig,
) => LockClient;

// pg ships no bundled types here, so Client is any at the import
// boundary; pin the exact constructor shape we use, once.
const PgClient = Client as unknown as new (
  config: BootLockClientConfig,
) => LockClient;

const defaultFactory: BootLockClientFactory = (config) => {
  const client = new PgClient(config);
  // Chaos proof 2026-12-21: a terminated boot-lock backend emits
  // pg 'error' with no query in flight; unhandled it crashes the
  // process instead of letting the boot heartbeat fence this
  // replica (same defect as scale/leader-lock.ts).
  client.on?.('error', (err) => {
    console.error(
      '[boot-leader] lock connection error:',
      redactLogString(err instanceof Error ? err.message : String(err)),
    );
  });
  return {
    connect: () => client.connect(),
    query: async (sql, params) => {
      const result = await client.query(sql, params);
      return { rows: result.rows };
    },
    end: () => client.end(),
    // F2: forward 'error' subscription to the real pg client, or
    // the wrapper would hide the EventEmitter and a killed lock
    // connection would crash the process as uncaught.
    on: (event, listener) => client.on?.(event, listener),
  };
};

const noopRelease = (): Promise<void> => Promise.resolve();

/** Hassan batch-2: in production-like envs a lock-infra failure
 *  must NOT silently run ~25 boot mutations ungated on every
 *  replica. Fail the boot (platform restarts/alerts) instead;
 *  local dev keeps the historical fail-open convergence, and an
 *  explicit BOOT_LEADER_GATE=off remains the operator's choice. */
export function assertBootLeaderGateForBoot(
  gate: { reason: string },
  productionLike: boolean,
): void {
  if (!productionLike) return;
  if (
    gate.reason === 'lock-error' ||
    gate.reason === 'transaction-pooler-no-dedicated-lock'
  ) {
    throw new Error(
      `[boot-leader] lock unavailable (${gate.reason}) in production — refusing ungated boot mutations`,
    );
  }
}

/** Only an explicit off-ish value disables the gate. */
export function bootLeaderGateEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const v = (env.BOOT_LEADER_GATE ?? '').trim().toLowerCase();
  return !(v === 'off' || v === 'false' || v === '0' || v === 'no');
}

/** SSL for a lock connection string: verified TLS for remote
 *  hosts (resolveDbSsl — auth track: verification is never
 *  disabled), off for loopback or explicit sslmode=disable. */
function sslFor(
  env: Record<string, string | undefined>,
  url: string,
): { rejectUnauthorized: true; ca?: string } | undefined {
  try {
    if (new URL(url).searchParams.get('sslmode') === 'disable')
      return undefined;
  } catch {
    // Unparseable URL: let pg surface the error on connect; the
    // caller fails closed in production, open locally.
    return resolveDbSsl(env, url);
  }
  return resolveDbSsl(env, url);
}

/** Lock connection config, mirroring main.ts's pre-ORM raw-pg
 *  config, except the dedicated scheduler lock URL wins when set
 *  (it is the direct/session connection built for advisory locks). */
export function bootLockClientConfig(
  env: Record<string, string | undefined> = process.env,
): BootLockClientConfig {
  const dedicated = (env.SCHEDULER_LOCK_DATABASE_URL ?? '').trim();
  if (dedicated) {
    return {
      connectionString: dedicated,
      ssl: sslFor(env, dedicated),
      connectionTimeoutMillis: 5000,
      // P2-6: lock query itself is time-bounded server-side.
      statement_timeout: 10000,
    };
  }
  if (env.DATABASE_URL) {
    return {
      connectionString: env.DATABASE_URL,
      ssl: sslFor(env, env.DATABASE_URL),
      connectionTimeoutMillis: 5000,
      // P2-6: lock query itself is time-bounded server-side.
      statement_timeout: 10000,
    };
  }
  return {
    host: env.DB_HOST ?? 'localhost',
    port: Number(env.DB_PORT ?? 5432),
    user: env.DB_USER ?? 'diarbnegm',
    password: env.DB_PASSWORD ?? 'diarbnegm_dev',
    database: env.DB_NAME ?? 'diarbnegm',
    connectionTimeoutMillis: 5000,
    statement_timeout: 10000,
  };
}

export async function acquireBootLeaderLock(
  opts: {
    env?: Record<string, string | undefined>;
    factory?: BootLockClientFactory;
  } = {},
): Promise<BootLeaderGate> {
  const env = opts.env ?? process.env;
  if (!bootLeaderGateEnabled(env)) {
    return {
      runBootWork: true,
      reason: 'gate-off',
      isCurrent: () => true,
      assertCurrent: () => undefined,
      release: noopRelease,
    };
  }
  const dedicated = (env.SCHEDULER_LOCK_DATABASE_URL ?? '').trim();
  if (
    !dedicated &&
    (env.DB_POOL_MODE ?? '').trim().toLowerCase() === 'transaction'
  ) {
    if (isProductionLike(env)) {
      throw new Error(
        '[boot-leader] DB_POOL_MODE=transaction without ' +
          'SCHEDULER_LOCK_DATABASE_URL in production — refusing ' +
          'ungated boot work; set the dedicated direct lock URL',
      );
    }
    console.error(
      '[boot-leader] DB_POOL_MODE=transaction without ' +
        'SCHEDULER_LOCK_DATABASE_URL — session lock unsafe, ' +
        'running boot work ungated (local dev only)',
    );
    return {
      runBootWork: true,
      reason: 'transaction-pooler-no-dedicated-lock',
      isCurrent: () => true,
      assertCurrent: () => undefined,
      release: noopRelease,
    };
  }
  const client = (opts.factory ?? defaultFactory)(bootLockClientConfig(env));
  attachLockClientErrorHandler(client, 'boot-leader');
  try {
    await client.connect();
    const { rows } = await client.query(
      'SELECT pg_try_advisory_lock(hashtext($1)) AS locked',
      [BOOT_LEADER_LOCK_NAME],
    );
    if (typeof rows?.[0]?.locked !== 'boolean') {
      throw new Error('malformed advisory-lock answer');
    }
    if (!rows[0].locked) {
      await client.end().catch(() => undefined);
      return {
        runBootWork: false,
        reason: 'held-by-other',
        isCurrent: () => false,
        assertCurrent: () => {
          throw new Error('[boot-leader] lock held by another replica');
        },
        release: noopRelease,
      };
    }
  } catch (e) {
    await client.end().catch(() => undefined);
    if (isProductionLike(env)) {
      // Fail closed: never run seed/RLS/heals unlocked in
      // production because the lock check errored. The platform
      // restart retries; a DB outage fails boot either way.
      throw new Error(
        '[boot-leader] lock check failed in production — refusing ' +
          `ungated boot work: ${redactLogString(e instanceof Error ? e.message : e)}`,
      );
    }
    console.error(
      '[boot-leader] lock check failed — running boot work ungated (local dev only):',
      redactLogString(e instanceof Error ? e.message : e),
    );
    return {
      runBootWork: true,
      reason: 'lock-error',
      isCurrent: () => true,
      assertCurrent: () => undefined,
      release: noopRelease,
    };
  }
  let released = false;
  // P2-6 heartbeat across the ~25 boot steps: if this connection
  // dies, the lock frees and a second leader can start — learn it
  // (isCurrent) and alert instead of racing blind.
  const ctx = createFencingContext({
    name: 'boot-leader',
    fencingToken: null,
    query: (sql, params) => client.query(sql, params),
    heartbeatMs: resolveHeartbeatMs(env.BOOT_LEADER_HEARTBEAT_MS),
    onLost: () => {
      void dispatchExternalAlert({
        type: 'boot_leader_lock_lost',
        dedupeKey: `boot-lock-lost-${new Date().toISOString().slice(0, 13)}`,
        reasonCode: 'heartbeat-lost',
      });
    },
  });
  return {
    runBootWork: true,
    reason: 'acquired',
    isCurrent: () => ctx.isCurrent(),
    assertCurrent: () => ctx.assertCurrent(),
    release: async () => {
      if (released) return;
      released = true;
      ctx.stop();
      let unlocked = false;
      try {
        const { rows } = await client.query(
          'SELECT pg_advisory_unlock(hashtext($1)) AS unlocked',
          [BOOT_LEADER_LOCK_NAME],
        );
        unlocked = rows?.[0]?.unlocked === true;
      } catch {
        unlocked = false;
      }
      if (!unlocked) {
        // A session lock left on a pooled connection would block
        // every later boot wave until that connection dies (same
        // rule as the scheduler lock). Kill the session instead.
        console.error('[boot-leader] unlock failed — terminating lock session');
        await client
          .query('SELECT pg_terminate_backend(pg_backend_pid())')
          .catch(() => undefined);
      }
      await client.end().catch(() => undefined);
    },
  };
}
