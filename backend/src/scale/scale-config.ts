// Global-scale-ready prep (branch global-scale-ready, from e3d8303).
//
// EVERYTHING here is behind env flags that default OFF. With no new
// env vars set the app behaves exactly as the e3d8303 candidate:
// in-process cache/rate-limit/SSE, direct DB pool, no queue, no CDN
// headers. Turning a flag on is the paid-activation step (provision
// Redis / PgBouncer / CDN first, then flip) — see
// docs/global-scale-activation-checklist.md. No secret is ever read
// into a log line here; REDIS_URL / lock URLs are only checked for
// presence and scheme.
export interface ScaleEnv {
  [key: string]: string | undefined;
}

function flag(env: ScaleEnv, name: string): boolean {
  const v = (env[name] ?? '').trim().toLowerCase();
  return v === 'true' || v === '1' || v === 'yes' || v === 'on';
}
function intIn(
  env: ScaleEnv,
  name: string,
  dflt: number,
  min: number,
  max: number,
  warnings?: string[],
): number {
  const raw = (env[name] ?? '').trim();
  if (!raw) return dflt;
  const n = Number(raw);
  // 0 is a real setting where min allows it (DB_STATEMENT_TIMEOUT_MS=0
  // disables the startup parameter for old PgBouncer, CDN s-maxage=0,
  // idle/maxUses/ceiling=0) — it must not silently become the default.
  // D1: the converse was still silent — 0/negative/non-numeric where
  // min>0 (DB_POOL_MAX=0, DB_REPLICAS=0) quietly became the default,
  // and out-of-range/fractional values were clamped/floored without a
  // word, so an operator could believe a budget was set when it was
  // not. Values are unchanged; every such rewrite now warns at boot.
  if (!Number.isFinite(n) || n < 0 || (n === 0 && min > 0)) {
    warnings?.push(
      `${name}=${JSON.stringify(raw)} is not a usable value (min ${min}) — using default ${dflt}`,
    );
    return dflt;
  }
  const floored = Math.floor(n);
  const clamped = Math.min(max, Math.max(min, floored));
  if (clamped !== n) {
    warnings?.push(
      `${name}=${JSON.stringify(raw)} adjusted to ${clamped} (allowed ${min}-${max}, integer)`,
    );
  }
  return clamped;
}

export interface ScaleConfig {
  redisEnabled: boolean;
  redisUrl: string | null;
  cacheEnabled: boolean;
  rateLimitRedis: boolean;
  sseRedis: boolean;
  queueEnabled: boolean;
  queueConcurrency: number;
  /** Shed-load cap for the Redis list (in-process queue has the
   *  same default): enqueue beyond this rejects instead of
   *  growing Redis memory unboundedly. */
  queueMaxPending: number;
  cdnEnabled: boolean;
  cdnSMaxAgeSec: number;
  cdnStaleWhileRevalidateSec: number;
  instanceId: string;
  /** Non-fatal misconfigurations, for one boot log line (no secrets). */
  warnings: string[];
}

/** Coverage P2-14: ONE instance identity per process (per env
 *  prefix) — every resolveScaleConfig() call used to mint a fresh
 *  random id, so queue/pubsub/realtime disagreed on who "self"
 *  was and origin-echo suppression could fail. */
const instanceIdByPrefix = new Map<string, string>();
function stableInstanceId(prefix: string): string {
  let id = instanceIdByPrefix.get(prefix);
  if (!id) {
    id = `${prefix}-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
    instanceIdByPrefix.set(prefix, id);
  }
  return id;
}

export function resolveScaleConfig(env: ScaleEnv = process.env): ScaleConfig {
  const warnings: string[] = [];
  const redisUrl = (env.REDIS_URL ?? '').trim() || null;
  if (redisUrl && !/^rediss?:\/\//i.test(redisUrl)) {
    warnings.push(
      'REDIS_URL scheme is not redis:// or rediss:// — Redis features stay off',
    );
  }
  const usableRedis =
    redisUrl && /^rediss?:\/\//i.test(redisUrl) ? redisUrl : null;
  const redisEnabled = flag(env, 'SCALE_REDIS_ENABLED') && !!usableRedis;
  if (flag(env, 'SCALE_REDIS_ENABLED') && !usableRedis) {
    warnings.push(
      'SCALE_REDIS_ENABLED=true but REDIS_URL missing/invalid — in-process fallback',
    );
  }
  const sub = (name: string): boolean => {
    const on = flag(env, name);
    if (on && !redisEnabled)
      warnings.push(`${name}=true but Redis is off — in-process fallback`);
    return on && redisEnabled;
  };
  const cacheEnabled = sub('SCALE_CACHE_ENABLED');
  if (cacheEnabled) {
    // Honesty (Phase3 Team C): sharedCache() is a tested seam with
    // NO production caller yet (public-response cache in
    // http-cache.ts is per-process, bounded 30-60s staleness).
    // Enabling the flag must not let an operator believe reads are
    // Redis-cached when nothing changed.
    warnings.push(
      'SCALE_CACHE_ENABLED=true but the Redis cache seam has no production caller yet — no behaviour change (see docs/global-scale-ready.md)',
    );
  }
  const queueEnabled = flag(env, 'SCALE_QUEUE_ENABLED');
  if (queueEnabled && !redisEnabled) {
    // Phase7-B honesty, mirroring the cache-seam warning: queue ON
    // without Redis is the bounded IN-PROCESS queue — per-replica,
    // jobs are lost on restart/crash, nothing is shared. An operator
    // flipping it for multi-instance durability must not believe
    // otherwise. Behaviour unchanged.
    warnings.push(
      'SCALE_QUEUE_ENABLED=true but Redis is off — in-process queue only: per-replica, jobs lost on restart, not shared/durable (set SCALE_REDIS_ENABLED + REDIS_URL for the shared queue)',
    );
  }
  return {
    redisEnabled,
    redisUrl: usableRedis,
    cacheEnabled,
    rateLimitRedis: sub('SCALE_RATE_LIMIT_REDIS'),
    sseRedis: sub('SCALE_SSE_REDIS'),
    // Queue also runs in-process (bounded concurrency + retry) with
    // no Redis at all; Redis only makes it shared/durable-ish.
    queueEnabled,
    queueConcurrency: intIn(
      env,
      'SCALE_QUEUE_CONCURRENCY',
      8,
      1,
      128,
      warnings,
    ),
    queueMaxPending: intIn(
      env,
      'SCALE_QUEUE_MAX_PENDING',
      10000,
      1,
      1000000,
      warnings,
    ),
    cdnEnabled: flag(env, 'SCALE_CDN_ENABLED'),
    cdnSMaxAgeSec: intIn(env, 'SCALE_CDN_S_MAXAGE_SEC', 60, 0, 86400, warnings),
    cdnStaleWhileRevalidateSec: intIn(
      env,
      'SCALE_CDN_SWR_SEC',
      300,
      0,
      86400,
      warnings,
    ),
    // Always suffix pid+random: SSE origin-echo suppression drops
    // events whose origin equals ours, so two replicas sharing an
    // operator-set INSTANCE_ID would silently drop each other's
    // events. The env value stays as a human-readable prefix only.
    instanceId: stableInstanceId(
      (env.INSTANCE_ID ?? env.RAILWAY_REPLICA_ID ?? '').trim() || 'inst',
    ),
    warnings,
  };
}

/** PgBouncer-ready pool config. Single-replica defaults reproduce
 *  e3d8303 exactly (max 10, 5s checkout, 30s idle, 30s statement
 *  timeout).
 *
 *  DB_POOL_MODE=transaction is for PgBouncer transaction pooling:
 *  - session-level state (advisory locks, LISTEN, SET) does NOT
 *    survive between statements — the scheduler must then use
 *    SCHEDULER_LOCK_DATABASE_URL (a direct/session connection),
 *    see leader-lock.ts. resolveDbPoolConfig surfaces that as a
 *    warning instead of silently breaking leader election.
 *  - statement_timeout is sent as a startup parameter; PgBouncer
 *    >=1.21 tracks it in transaction mode (track_extra_parameters).
 *    Older PgBouncer: set it in pgbouncer.ini instead and set
 *    DB_STATEMENT_TIMEOUT_MS=0 here.
 *
 *  Pool budget (D1): the shared ceiling is NOT just
 *  replicas x DB_POOL_MAX. Connections outside the TypeORM pool
 *  draw on the same pooler: the pre-boot raw-pg passes in main.ts
 *  (one at a time per process, but overlapping the OTHER replicas'
 *  pools during a rolling deploy — reserve 1/replica) and, when
 *  configured, the scheduler's dedicated leader-lock clients
 *  (reserve the lock-slot bound, min 3, per replica; pooled locks
 *  instead hold that many of the pool's own slots). So:
 *    total = replicas x max + boot/raw reserves + lockReserve
 *  Before D1 the check was silent unless BOTH DB_POOL_CEILING and
 *  DB_REPLICAS were set by hand (ceiling defaulted to 0 = check
 *  off), so the default max=10/replica sailed past the free
 *  Supabase session-pooler ceiling of 15 the moment a 2nd replica
 *  started (2x10=20, 16th client refused EMAXCONNSESSION). Now:
 *  - ceiling defaults to 15 when DATABASE_URL is recognisably the
 *    Supabase SESSION pooler (*.pooler.supabase.com:5432) in
 *    session mode; DB_POOL_CEILING overrides, explicit 0 disables
 *    the check (loudly, when it would otherwise apply);
 *  - when the budget is exceeded and DB_POOL_MAX was NOT set
 *    explicitly, max is auto-sized down to fit (loud warning) —
 *    an explicit DB_POOL_MAX is operator intent and is kept, with
 *    the exceeded warning;
 *  - replicas>1 with no known ceiling warns that the budget is
 *    unverifiable instead of staying silent;
 *  - the resolved budget is returned for one boot log line
 *    (app.module.ts) so the assumption (incl. replicas assumed 1
 *    when DB_REPLICAS is unset — no platform env reports the
 *    replica COUNT) is visible, never silent. */
export const SUPABASE_SESSION_POOLER_CEILING = 15;
export const DB_BOOT_RESERVE = 1;

/** Scheduler lock-slot bound (SCHEDULER_MAX_CONCURRENT_LOCKS) —
 *  ONE resolver shared by the scheduler semaphore
 *  (subscription-scheduler.service.ts) and the pool-budget reserve
 *  below, so the two numbers can never drift apart again.
 *  Minimum 3, not 2: the daily chain nests two holders by
 *  construction (outer `daily-job` lock + the exclusive daily
 *  task's own lock, held until a timed-out zombie actually
 *  settles), so a bound of 2 leaves ZERO slots for the next
 *  exclusive daily task — it queued for the full 5-minute slot
 *  wait and was skipped that day (P1, control-proven on the
 *  parent and the reliability8 slice alike). 3 = nested pair +
 *  one zombie margin: one hung exclusive daily task cannot
 *  delay or drop the following ones. An operator value of 1 or
 *  2 is therefore raised to the minimum (loudly, at boot — see
 *  resolveDbPoolConfig), never honoured as a self-deadlock.
 *  Invalid/unset = the minimum; the ceiling stays 4 so lock
 *  holders can never crowd out the whole pool. */
export const SCHEDULER_LOCK_SLOTS_MIN = 3;
export const SCHEDULER_LOCK_SLOTS_MAX = 4;
export const SCHEDULER_LOCK_SLOTS_DEFAULT = SCHEDULER_LOCK_SLOTS_MIN;
export function resolveSchedulerLockSlots(raw: string | undefined): number {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return SCHEDULER_LOCK_SLOTS_DEFAULT;
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n < 1) return SCHEDULER_LOCK_SLOTS_DEFAULT;
  return Math.min(
    SCHEDULER_LOCK_SLOTS_MAX,
    Math.max(SCHEDULER_LOCK_SLOTS_MIN, Math.floor(n)),
  );
}

export interface DbPoolBudget {
  replicas: number;
  /** true when DB_REPLICAS unset/invalid and 1 was assumed. */
  replicasAssumed: boolean;
  /** 0 = unknown/disabled (no check possible). */
  ceiling: number;
  ceilingSource: 'env' | 'supabase-session-pooler' | 'none';
  bootReserve: number;
  /** Reliability7 P2-7: raw-pg clients outside the pool per
   *  replica (pre-ORM passes, watchdog/restore helpers) — total
   *  across replicas, counted in `total`. */
  rawClientReserve: number;
  /** Per-replica concurrent scheduler-lock bound (inside the pool
   *  when pooled; replicas x bound outside it when dedicated). */
  schedulerLockReserve: number;
  /** replicas x max + reserves. */
  total: number;
  /** ceiling - total, or null when ceiling unknown/disabled. */
  headroom: number | null;
}

export interface DbPoolConfig {
  extra: Record<string, unknown>;
  mode: 'session' | 'transaction';
  max: number;
  budget: DbPoolBudget;
  warnings: string[];
}

/** True when the URL is the Supabase session pooler (port 5432 or
 *  default). Port 6543 is its transaction pooler — different,
 *  much higher client ceiling, not inferred here. Host-only
 *  check; the URL (with credentials) is never logged. */
function isSupabaseSessionPoolerUrl(raw: string | undefined): boolean {
  const v = (raw ?? '').trim();
  if (!v) return false;
  try {
    const u = new URL(v);
    const host = u.hostname.toLowerCase();
    const port = u.port === '' ? '5432' : u.port;
    return (
      (host === 'pooler.supabase.com' ||
        host.endsWith('.pooler.supabase.com')) &&
      port === '5432'
    );
  } catch {
    return false;
  }
}

export function resolveDbPoolConfig(env: ScaleEnv = process.env): DbPoolConfig {
  const warnings: string[] = [];
  const modeRaw = (env.DB_POOL_MODE ?? 'session').trim().toLowerCase();
  const mode = modeRaw === 'transaction' ? 'transaction' : 'session';
  if (modeRaw !== 'session' && modeRaw !== 'transaction') {
    warnings.push(
      `DB_POOL_MODE=${JSON.stringify(modeRaw)} unrecognised — using session`,
    );
  }
  // An invalid DB_POOL_MAX (0/non-numeric, warned by intIn below and
  // replaced by the default) is not operator intent worth keeping
  // over the budget — only a usable explicit value blocks auto-size.
  const maxRaw = Number((env.DB_POOL_MAX ?? '').trim());
  const maxExplicit =
    (env.DB_POOL_MAX ?? '').trim() !== '' &&
    Number.isFinite(maxRaw) &&
    maxRaw >= 1;
  let max = intIn(env, 'DB_POOL_MAX', 10, 1, 50, warnings);
  const statementTimeout = intIn(
    env,
    'DB_STATEMENT_TIMEOUT_MS',
    30000,
    0,
    600000,
    warnings,
  );
  const extra: Record<string, unknown> = {
    max,
    connectionTimeoutMillis: intIn(
      env,
      'DB_POOL_CONNECT_TIMEOUT_MS',
      5000,
      100,
      60000,
      warnings,
    ),
    idleTimeoutMillis: intIn(
      env,
      'DB_POOL_IDLE_TIMEOUT_MS',
      30000,
      0,
      600000,
      warnings,
    ),
    application_name: (env.DB_APPLICATION_NAME ?? 'diarb-negm-api').slice(
      0,
      63,
    ),
  };
  if (statementTimeout > 0) extra.statement_timeout = statementTimeout;
  // Capacity P2-3: bound lock queueing (audit hash-chain head lock
  // serialises audit writers; without lock_timeout a blocked writer
  // waited the full statement_timeout). 15s default, 0 disables.
  const lockTimeout = intIn(
    env,
    'DB_LOCK_TIMEOUT_MS',
    15000,
    0,
    600000,
    warnings,
  );
  if (lockTimeout > 0) extra.lock_timeout = lockTimeout;
  // Capacity P2-4: kill sessions idle inside a transaction (a hung
  // external call between statements held a pool connection + row
  // locks forever; statement_timeout does not cover idle-in-tx).
  // 300s default is far above any legitimate in-tx pause (backup
  // batches query far more often); 0 disables.
  const idleInTx = intIn(
    env,
    'DB_IDLE_IN_TRANSACTION_TIMEOUT_MS',
    300000,
    0,
    3600000,
    warnings,
  );
  if (idleInTx > 0) extra.idle_in_transaction_session_timeout = idleInTx;
  // Recycle connections so a pooled server connection never lives
  // forever behind PgBouncer (0 = pg default, unlimited).
  const maxUses = intIn(env, 'DB_POOL_MAX_USES', 0, 0, 1000000, warnings);
  if (maxUses > 0) extra.maxUses = maxUses;
  const lockUrlSet = !!(env.SCHEDULER_LOCK_DATABASE_URL ?? '').trim();
  if (mode === 'transaction' && !lockUrlSet) {
    warnings.push(
      'DB_POOL_MODE=transaction without SCHEDULER_LOCK_DATABASE_URL: ' +
        'session advisory locks are unsafe through a transaction pooler — ' +
        'scheduler leader election needs a direct/session connection',
    );
  }
  if (max === 1 && !lockUrlSet) {
    // The pooled scheduler lock holds the pool's only connection
    // for the whole task; the task's own queries then queue behind
    // it until the 5s checkout timeout and the exclusive task
    // fails every tick. Dedicated lock URL or max>=2 avoids it.
    warnings.push(
      'DB_POOL_MAX=1 without SCHEDULER_LOCK_DATABASE_URL: the pooled scheduler ' +
        "advisory lock holds the only pool connection, starving the task's own " +
        'queries (checkout timeout) — set DB_POOL_MAX>=2 or a dedicated lock URL',
    );
  }
  // --- D1 pool budget (see block comment above) ---
  const replicasRaw = Number((env.DB_REPLICAS ?? '').trim());
  const replicasAssumed =
    (env.DB_REPLICAS ?? '').trim() === '' ||
    !Number.isFinite(replicasRaw) ||
    replicasRaw < 1;
  const replicas = intIn(env, 'DB_REPLICAS', 1, 1, 10000, warnings);
  const inferredCeiling =
    mode === 'session' && isSupabaseSessionPoolerUrl(env.DATABASE_URL)
      ? SUPABASE_SESSION_POOLER_CEILING
      : 0;
  // Invalid ceiling (negative/non-numeric) falls back to the
  // inferred one below; only a usable explicit value (incl. the
  // deliberate 0 opt-out) counts as explicit.
  const ceilingRaw = Number((env.DB_POOL_CEILING ?? '').trim());
  const ceilingExplicit =
    (env.DB_POOL_CEILING ?? '').trim() !== '' &&
    Number.isFinite(ceilingRaw) &&
    ceilingRaw >= 0;
  let ceiling = intIn(env, 'DB_POOL_CEILING', 0, 0, 100000, warnings);
  let ceilingSource: DbPoolBudget['ceilingSource'] =
    ceiling > 0 ? 'env' : 'none';
  if (!ceilingExplicit && inferredCeiling > 0) {
    ceiling = inferredCeiling;
    ceilingSource = 'supabase-session-pooler';
  } else if (ceilingExplicit && ceiling === 0 && inferredCeiling > 0) {
    warnings.push(
      'DB_POOL_CEILING=0 disables the pool budget check, but DATABASE_URL is the ' +
        `Supabase session pooler (ceiling ${inferredCeiling}) — replicas x DB_POOL_MAX ` +
        'plus boot/scheduler reserves can exceed it unchecked',
    );
  }
  // Capacity P1-1: pooled scheduler locks are semaphore-bounded to
  // SCHEDULER_MAX_CONCURRENT_LOCKS holders (resolveSchedulerLockSlots
  // above: default/minimum 3, ceiling 4 — the SAME resolver the
  // scheduler semaphore uses) — reserve that many of the pool's own
  // slots in the budget so auto-size leaves user headroom instead of
  // assuming a single lock holder. A dedicated lock URL moves those
  // holders off-pool (still 1 client per task there, but outside
  // replicas x max; reserve the same bound).
  const schedulerLockReserve = resolveSchedulerLockSlots(
    env.SCHEDULER_MAX_CONCURRENT_LOCKS,
  );
  // D1 loud-rewrite rule: an operator value the resolver had to
  // raise to the 3-slot minimum (1/2 would self-deadlock the nested
  // daily chain) or clamp to the 4 ceiling is never silent.
  const schedRawText = (env.SCHEDULER_MAX_CONCURRENT_LOCKS ?? '').trim();
  const schedRaw = Number(schedRawText);
  if (
    schedRawText !== '' &&
    Number.isFinite(schedRaw) &&
    schedRaw >= 1 &&
    Math.floor(schedRaw) !== schedulerLockReserve
  ) {
    warnings.push(
      `SCHEDULER_MAX_CONCURRENT_LOCKS=${JSON.stringify(schedRawText)} adjusted to ` +
        `${schedulerLockReserve} (allowed ${SCHEDULER_LOCK_SLOTS_MIN}-${SCHEDULER_LOCK_SLOTS_MAX}: ` +
        'the nested daily-job + exclusive-task locks plus one hung-task ' +
        'margin need at least 3, or following daily tasks queue 5 minutes ' +
        'and are skipped)',
    );
  }
  // Reliability7 P2-7: reserves are PER REPLICA — every replica
  // runs its own boot-leader client and raw-pg passes, and a
  // dedicated lock URL means replicas x bound lock clients, not
  // one global client. Pooled lock holders live INSIDE
  // replicas x max, so only a dedicated lock URL adds beyond it.
  const bootReserve = replicas * DB_BOOT_RESERVE;
  const rawClientReserve = replicas * 1;
  const reserved =
    bootReserve +
    rawClientReserve +
    (lockUrlSet ? replicas * schedulerLockReserve : 0);
  if (ceiling > 0 && replicas * max + reserved > ceiling) {
    if (!maxExplicit) {
      // At least 1: even when replicas alone bust the ceiling,
      // shrink to the minimum footprint and let the exceeded
      // warning below carry the signal.
      const fitted = Math.max(1, Math.floor((ceiling - reserved) / replicas));
      if (fitted < max) {
        warnings.push(
          `pool budget: DB_REPLICAS(${replicas}) x default DB_POOL_MAX(${max}) + ` +
            `boot/scheduler reserves(${reserved}) = ${replicas * max + reserved} > ` +
            `ceiling(${ceiling}, ${ceilingSource}) — auto-sizing DB_POOL_MAX to ${fitted}; ` +
            'set DB_POOL_MAX explicitly to override',
        );
        max = fitted;
        extra.max = max;
      }
    }
    if (replicas * max + reserved > ceiling) {
      warnings.push(
        `pool budget exceeded: DB_REPLICAS(${replicas}) x DB_POOL_MAX(${max}) + ` +
          `boot/scheduler reserves(${reserved}) = ${replicas * max + reserved} > ` +
          `ceiling(${ceiling}, ${ceilingSource}) — excess connections will be refused ` +
          'by the pooler; lower DB_POOL_MAX/DB_REPLICAS or raise the pooler ceiling',
      );
    }
  } else if (ceiling === 0 && replicasAssumed) {
    // Coverage P2-14: replicas=1 is an ASSUMPTION when DB_REPLICAS
    // is unset — say so at boot instead of silently budgeting for
    // one replica while the platform may run several.
    warnings.push(
      'pool budget assumes DB_REPLICAS=1 (unset) and no DB_POOL_CEILING is known — set DB_REPLICAS + DB_POOL_CEILING before scaling out, or replicas x DB_POOL_MAX can exceed the pooler ceiling unchecked',
    );
  } else if (ceiling === 0 && replicas > 1) {
    warnings.push(
      `pool budget unverifiable: DB_REPLICAS(${replicas}) x DB_POOL_MAX(${max}) + ` +
        `boot/scheduler reserves(${reserved}) = ${replicas * max + reserved}, but no ` +
        'DB_POOL_CEILING is set and none could be inferred — set DB_POOL_CEILING to ' +
        'the pooler/server connection ceiling so boot can check it',
    );
  }
  // Tiny-pool headroom, checked on the FINAL max (after any budget
  // auto-size above — an auto-sized max=3 with 3 pooled lock holders
  // leaves zero connections for user requests, which the old
  // pre-auto-size check on the default max=10 never saw). Pooled
  // holders live inside max, so the bound must leave at least 2
  // connections beside it (task queries + user traffic).
  if (!lockUrlSet && max < schedulerLockReserve + 2) {
    warnings.push(
      `DB_POOL_MAX=${max} leaves little room beside the scheduler lock bound ` +
        `(up to ${schedulerLockReserve} pooled lock holders): user requests queue behind scheduled ` +
        `tasks — DB_POOL_MAX>=${schedulerLockReserve + 2} or a dedicated SCHEDULER_LOCK_DATABASE_URL avoids it`,
    );
  }
  const total = replicas * max + reserved;
  const budget: DbPoolBudget = {
    replicas,
    replicasAssumed,
    ceiling,
    ceilingSource,
    bootReserve,
    rawClientReserve,
    schedulerLockReserve,
    total,
    headroom: ceiling > 0 ? ceiling - total : null,
  };
  return { extra, mode, max, budget, warnings };
}
