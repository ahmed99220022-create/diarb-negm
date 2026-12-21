// Distributed rate limiting (global flood cap). Default OFF:
// main.ts keeps the synchronous in-process middleware from
// rate-limit-window.ts. With SCALE_RATE_LIMIT_REDIS=true the same
// limits are counted in Redis (one Lua sliding-window script, so
// N replicas share one budget instead of multiplying it by N).
// Redis failure falls back to the in-process limiter — limits get
// looser per-replica during an outage, never absent, and the
// precise per-surface auth limiters still apply on top.
import {
  FixedWindowLimiter,
  normalizePathForRateLimit,
  sanitizeGlobalLimit,
  GLOBAL_RATE_LIMIT_IP_DEFAULT,
  GLOBAL_RATE_LIMIT_USER_DEFAULT,
  GLOBAL_RATE_LIMIT_IP_MAX,
  GLOBAL_RATE_LIMIT_USER_MAX,
} from '../rate-limit-window';
import { RedisRespClient } from './redis-resp';
import { resolveScaleConfig } from './scale-config';
import { createHash } from 'crypto';

// Exact desugaring of an async method with no await: the body runs
// synchronously (atomicity preserved), a throw becomes a rejected
// promise instead of a sync throw a caller's .catch would miss.
function settled<T>(fn: () => T): Promise<T> {
  try {
    return Promise.resolve(fn());
  } catch (e) {
    return Promise.reject(e as Error);
  }
}

export interface RateLimitStore {
  /** true = allowed. */
  hit(key: string, limit: number, windowMs: number): Promise<boolean>;
  hitWithRetry(
    key: string,
    limit: number,
    windowMs: number,
  ): Promise<{ allowed: boolean; retryAfterMs: number }>;
}

export class InProcessRateLimitStore implements RateLimitStore {
  private limiter = new FixedWindowLimiter();
  hit(key: string, limit: number, windowMs: number): Promise<boolean> {
    return settled(() => this.limiter.hit(key, limit, windowMs));
  }
  hitWithRetry(
    key: string,
    limit: number,
    windowMs: number,
  ): Promise<{ allowed: boolean; retryAfterMs: number }> {
    return settled(() => this.limiter.hitWithRetry(key, limit, windowMs));
  }
}

// Reliability8 P2-5: weighted SLIDING window in Redis, matching
// the in-process limiter — current window count + previous window
// count decayed by the remaining fraction. Rejected hits do not
// increment (no next-window poisoning), and the script returns a
// real retry-after instead of a fixed 60s. Window index derives
// from Redis TIME so replicas agree. Keys carry the index; both
// expire after 2 windows.
export const SLIDING_WINDOW_LUA = `
local t = redis.call('TIME')
local nowMs = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local windowMs = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
local idx = math.floor(nowMs / windowMs)
local curKey = KEYS[1] .. ':' .. idx
local prevKey = KEYS[1] .. ':' .. (idx - 1)
local cur = tonumber(redis.call('GET', curKey) or '0')
local prev = tonumber(redis.call('GET', prevKey) or '0')
local frac = (windowMs - (nowMs - idx * windowMs)) / windowMs
local effective = prev * frac + cur + 1
if effective <= limit then
  local c = redis.call('INCR', curKey)
  if c == 1 or redis.call('PTTL', curKey) == -1 then
    redis.call('PEXPIRE', curKey, windowMs * 2)
  end
  return {1, 0}
end
local retry
if cur + 1 <= limit then
  local headroom = limit - cur - 1
  local fracNeeded = prev > 0 and (headroom / prev) or 0
  retry = math.ceil((frac - fracNeeded) * windowMs)
else
  local fracNeeded = cur > 0 and ((limit - 1) / cur) or 0
  retry = math.ceil(frac * windowMs) + math.ceil(math.max(0, 1 - fracNeeded) * windowMs)
end
if retry < 1 then retry = 1 end
return {0, retry}`;

export class RedisRateLimitStore implements RateLimitStore {
  private fallback = new InProcessRateLimitStore();
  constructor(
    private redis: RedisRespClient,
    private prefix = 'dn:rl:',
  ) {}
  async hit(key: string, limit: number, windowMs: number): Promise<boolean> {
    return (await this.hitWithRetry(key, limit, windowMs)).allowed;
  }
  async hitWithRetry(
    key: string,
    limit: number,
    windowMs: number,
  ): Promise<{ allowed: boolean; retryAfterMs: number }> {
    try {
      const res = (await this.redis.command(
        'EVAL',
        SLIDING_WINDOW_LUA,
        1,
        // Coverage P2-16: keys carry IPs/subjects — hash them like
        // the shared limiter, never cleartext in Redis.
        this.prefix + createHash('sha256').update(key).digest('hex'),
        windowMs,
        limit,
      )) as unknown;
      if (Array.isArray(res) && typeof res[0] === 'number') {
        return {
          allowed: res[0] === 1,
          retryAfterMs: typeof res[1] === 'number' ? res[1] : windowMs,
        };
      }
      throw new Error('malformed sliding-window answer');
    } catch {
      return this.fallback.hitWithRetry(key, limit, windowMs);
    }
  }
}

function unverifiedJwtSubject(authHeader: unknown): string | null {
  if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer '))
    return null;
  const parts = authHeader.slice(7).split('.');
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(
      Buffer.from(parts[1], 'base64url').toString('utf8'),
    ) as { sub?: unknown } | null;
    return typeof payload?.sub === 'string' && payload.sub ? payload.sub : null;
  } catch {
    return null;
  }
}

interface RateLimitReq {
  path?: string;
  url?: string;
  method?: string;
  ip?: string;
  socket?: { remoteAddress?: string };
  headers?: { authorization?: unknown };
}

interface RateLimitRes {
  set?: (name: string, value: string) => void;
  status: (code: number) => { json: (body: unknown) => void };
}

/** Async twin of globalRateLimitMiddleware (same keys, limits,
 *  exemptions and Arabic 429 body) over a shared store. */
export function distributedGlobalRateLimitMiddleware(
  store: RateLimitStore,
  opts: { ipLimit?: number; userLimit?: number; windowMs?: number } = {},
) {
  // Same sanitisation as the in-process middleware (integration
  // fix): Infinity/huge clamps to the hard ceiling, zero/NaN/
  // negative falls back to the default — never unlimited, whichever
  // limiter main.ts selects.
  const ipLimit = sanitizeGlobalLimit(
    opts.ipLimit,
    GLOBAL_RATE_LIMIT_IP_DEFAULT,
    GLOBAL_RATE_LIMIT_IP_MAX,
  );
  const userLimit = sanitizeGlobalLimit(
    opts.userLimit,
    GLOBAL_RATE_LIMIT_USER_DEFAULT,
    GLOBAL_RATE_LIMIT_USER_MAX,
  );
  const windowMs = opts.windowMs ?? 60_000;
  return function distributedGlobalRateLimit(
    req: RateLimitReq,
    res: RateLimitRes,
    next: () => void,
  ): void {
    const path = normalizePathForRateLimit(req?.path ?? req?.url ?? '');
    if (path === '/health' || path === '/health/ready') return next();
    if (String(req?.method ?? '').toUpperCase() === 'OPTIONS') return next();
    const ip = String(req?.ip ?? req?.socket?.remoteAddress ?? 'unknown');
    const sub = unverifiedJwtSubject(req?.headers?.authorization);
    void (async () => {
      const ipHit = await store.hitWithRetry(`ip:${ip}`, ipLimit, windowMs);
      const userHit = !sub
        ? { allowed: true, retryAfterMs: 0 }
        : // Reliability7 P1-4: the sub is decoded WITHOUT signature
          // verification, so the budget key MUST include the IP (as
          // the in-process limiter always did) — a forged JWT naming
          // a victim must not burn the victim's budget globally.
          await store.hitWithRetry(`u:${ip}:${sub}`, userLimit, windowMs);
      if (!ipHit.allowed || !userHit.allowed) {
        res.set?.(
          'Retry-After',
          String(
            Math.max(
              1,
              Math.ceil(
                Math.max(ipHit.retryAfterMs, userHit.retryAfterMs) / 1000,
              ),
            ),
          ),
        );
        res.status(429).json({
          statusCode: 429,
          message: 'طلبات كثيرة جدًا — حاول مرة أخرى بعد دقيقة',
        });
        return;
      }
      next();
    })().catch(() => {
      // Coverage P2-16: a store failure must not silently open the
      // flood cap — refuse with the same 429 contract (the store's
      // own in-process fallback makes this path near-unreachable).
      res.set?.('Retry-After', String(Math.ceil(windowMs / 1000)));
      res.status(429).json({
        statusCode: 429,
        message: 'طلبات كثيرة جدًا — حاول مرة أخرى بعد دقيقة',
      });
    });
  };
}

/** Store per env flags, or null when Redis rate limiting is off
 *  (caller then uses the existing synchronous middleware). */
export function rateLimitStoreFromEnv(): RateLimitStore | null {
  const cfg = resolveScaleConfig();
  if (!cfg.rateLimitRedis || !cfg.redisUrl) return null;
  return new RedisRateLimitStore(new RedisRespClient({ url: cfg.redisUrl }));
}
