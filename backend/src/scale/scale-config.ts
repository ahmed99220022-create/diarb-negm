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
export interface ScaleEnv { [key: string]: string | undefined }

function flag(env: ScaleEnv, name: string): boolean {
  const v = (env[name] ?? '').trim().toLowerCase();
  return v === 'true' || v === '1' || v === 'yes' || v === 'on';
}
function intIn(env: ScaleEnv, name: string, dflt: number, min: number, max: number): number {
  const raw = (env[name] ?? '').trim();
  if (!raw) return dflt;
  const n = Number(raw);
  // 0 is a real setting where min allows it (DB_STATEMENT_TIMEOUT_MS=0
  // disables the startup parameter for old PgBouncer, CDN s-maxage=0,
  // idle/maxUses/ceiling=0) — it must not silently become the default.
  if (!Number.isFinite(n) || n < 0 || (n === 0 && min > 0)) return dflt;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

export interface ScaleConfig {
  redisEnabled: boolean;
  redisUrl: string | null;
  cacheEnabled: boolean;
  rateLimitRedis: boolean;
  sseRedis: boolean;
  queueEnabled: boolean;
  queueConcurrency: number;
  cdnEnabled: boolean;
  cdnSMaxAgeSec: number;
  cdnStaleWhileRevalidateSec: number;
  instanceId: string;
  /** Non-fatal misconfigurations, for one boot log line (no secrets). */
  warnings: string[];
}

export function resolveScaleConfig(env: ScaleEnv = process.env): ScaleConfig {
  const warnings: string[] = [];
  const redisUrl = (env.REDIS_URL ?? '').trim() || null;
  if (redisUrl && !/^rediss?:\/\//i.test(redisUrl)) {
    warnings.push('REDIS_URL scheme is not redis:// or rediss:// — Redis features stay off');
  }
  const usableRedis = redisUrl && /^rediss?:\/\//i.test(redisUrl) ? redisUrl : null;
  const redisEnabled = flag(env, 'SCALE_REDIS_ENABLED') && !!usableRedis;
  if (flag(env, 'SCALE_REDIS_ENABLED') && !usableRedis) {
    warnings.push('SCALE_REDIS_ENABLED=true but REDIS_URL missing/invalid — in-process fallback');
  }
  const sub = (name: string): boolean => {
    const on = flag(env, name);
    if (on && !redisEnabled) warnings.push(`${name}=true but Redis is off — in-process fallback`);
    return on && redisEnabled;
  };
  return {
    redisEnabled,
    redisUrl: usableRedis,
    cacheEnabled: sub('SCALE_CACHE_ENABLED'),
    rateLimitRedis: sub('SCALE_RATE_LIMIT_REDIS'),
    sseRedis: sub('SCALE_SSE_REDIS'),
    // Queue also runs in-process (bounded concurrency + retry) with
    // no Redis at all; Redis only makes it shared/durable-ish.
    queueEnabled: flag(env, 'SCALE_QUEUE_ENABLED'),
    queueConcurrency: intIn(env, 'SCALE_QUEUE_CONCURRENCY', 8, 1, 128),
    cdnEnabled: flag(env, 'SCALE_CDN_ENABLED'),
    cdnSMaxAgeSec: intIn(env, 'SCALE_CDN_S_MAXAGE_SEC', 60, 0, 86400),
    cdnStaleWhileRevalidateSec: intIn(env, 'SCALE_CDN_SWR_SEC', 300, 0, 86400),
    instanceId: (env.INSTANCE_ID ?? env.RAILWAY_REPLICA_ID ?? '').trim()
      || `inst-${process.pid}-${Math.random().toString(36).slice(2, 8)}`,
    warnings,
  };
}

/** PgBouncer-ready pool config. Defaults reproduce e3d8303 exactly
 *  (max 10, 5s checkout, 30s idle, 30s statement timeout).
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
 *  Pool budget: replicas x DB_POOL_MAX must stay under the
 *  pooler's server-side ceiling (free Supabase session pooler: 15).
 *  DB_POOL_CEILING + DB_REPLICAS let boot warn before that bites. */
export interface DbPoolConfig {
  extra: Record<string, unknown>;
  mode: 'session' | 'transaction';
  max: number;
  warnings: string[];
}

export function resolveDbPoolConfig(env: ScaleEnv = process.env): DbPoolConfig {
  const warnings: string[] = [];
  const modeRaw = (env.DB_POOL_MODE ?? 'session').trim().toLowerCase();
  const mode = modeRaw === 'transaction' ? 'transaction' : 'session';
  if (modeRaw !== 'session' && modeRaw !== 'transaction') {
    warnings.push(`DB_POOL_MODE=${JSON.stringify(modeRaw)} unrecognised — using session`);
  }
  const max = intIn(env, 'DB_POOL_MAX', 10, 1, 50);
  const statementTimeout = intIn(env, 'DB_STATEMENT_TIMEOUT_MS', 30000, 0, 600000);
  const extra: Record<string, unknown> = {
    max,
    connectionTimeoutMillis: intIn(env, 'DB_POOL_CONNECT_TIMEOUT_MS', 5000, 100, 60000),
    idleTimeoutMillis: intIn(env, 'DB_POOL_IDLE_TIMEOUT_MS', 30000, 0, 600000),
    application_name: (env.DB_APPLICATION_NAME ?? 'diarb-negm-api').slice(0, 63),
  };
  if (statementTimeout > 0) extra.statement_timeout = statementTimeout;
  // Recycle connections so a pooled server connection never lives
  // forever behind PgBouncer (0 = pg default, unlimited).
  const maxUses = intIn(env, 'DB_POOL_MAX_USES', 0, 0, 1000000);
  if (maxUses > 0) extra.maxUses = maxUses;
  if (mode === 'transaction' && !(env.SCHEDULER_LOCK_DATABASE_URL ?? '').trim()) {
    warnings.push(
      'DB_POOL_MODE=transaction without SCHEDULER_LOCK_DATABASE_URL: ' +
      'session advisory locks are unsafe through a transaction pooler — ' +
      'scheduler leader election needs a direct/session connection');
  }
  const ceiling = intIn(env, 'DB_POOL_CEILING', 0, 0, 100000);
  const replicas = intIn(env, 'DB_REPLICAS', 1, 1, 10000);
  if (ceiling > 0 && max * replicas > ceiling) {
    warnings.push(
      `pool budget exceeded: DB_REPLICAS(${replicas}) x DB_POOL_MAX(${max}) = ${max * replicas} > DB_POOL_CEILING(${ceiling})`);
  }
  return { extra, mode, max, warnings };
}
