// Audit-arch (2026-12-12) + audit-api-edge M4 — bounded in-process
// rate-limit maps and the global flood limiter.
//
// The auth flood guard (main.ts, per-IP) and the login-failure
// counter (auth.module.ts, per-identifier) kept one Map entry per
// key FOREVER: entries were only filtered/deleted when the same key
// came back. An attacker rotating IPs/identifiers grows the map
// without bound until the single Railway instance OOMs — a memory
// leak on the exact surface meant to absorb abuse.
//
// M4 hardening of the first cut:
//  - pruneRateLimitMap NEVER evicts an unexpired entry. The old
//    oldest-inserted eviction let an attacker rotating 10k
//    identifiers evict active login lockouts (lockout reset), and
//    once the map sat above cap every auth request rescanned the
//    whole 10k map (twice in main.ts) — CPU amplification on the
//    auth surface. Sweeps are now expired-only and throttled to
//    once a second per map; callers gate NEW keys with
//    rateLimitMapAdmits(), which fails closed (the new key is
//    refused / not recorded) instead of evicting someone else's
//    active limit. Memory stays bounded by cap + one window of
//    already-admitted keys.
//  - FixedWindowLimiter + globalRateLimitMiddleware: the coarse
//    per-IP (and per-IP+user) cap over the WHOLE API surface that
//    M4 found missing — public search/compare/vendor lists,
//    reports/exports, push test, import, SSE reconnects had no
//    cap at all, so one IP could saturate the single instance.
//
// Residual (documented, not fixable in-process): limiters are
// process-local — a restart resets them and N replicas multiply
// limits by N. A shared store (DB/Redis) is the multi-instance
// answer; the deployment is a single free instance today.

import { createHash } from 'crypto';

export const RATE_LIMIT_MAP_CAP = 10_000;

/** Auth flood-guard failure answer (Hassan batch 2): when the
 *  shared limiter itself throws, the auth surface fails CLOSED
 *  with 503 + Retry-After instead of next() letting brute-force
 *  traffic through uncounted. */
export function authLimiterUnavailable(res: {
  set(name: string, value: string): unknown;
  status(code: number): { json(body: unknown): unknown };
}): void {
  res.set('Retry-After', '60');
  res.status(503).json({
    statusCode: 503,
    message: 'الخدمة مش متاحة دلوقتي — حاول مرة أخرى بعد دقيقة',
  });
}

const lastSweepAt = new WeakMap<Map<string, unknown>, number>();
const SWEEP_INTERVAL_MS = 1000;

/** Drop expired entries (only when above cap, at most once a
 *  second per map). Unexpired entries are never evicted — see the
 *  module header.
 *  Stage6 residual note 5: `force` bypasses the size guard (at
 *  EXACTLY cap the old size<=cap no-op meant admits() never swept
 *  and new keys were refused forever after the map first filled),
 *  but force does NOT bypass the once-a-second throttle — the old
 *  forced sweep rescanned the whole map on every new-key request
 *  at cap, CPU amplification on the flood surface. A throttled
 *  sweep refuses the new key fail-closed for at most a second. */
export function pruneRateLimitMap<V>(
  map: Map<string, V>,
  isExpired: (value: V) => boolean,
  cap: number = RATE_LIMIT_MAP_CAP,
  force = false,
  now: number = Date.now(),
): void {
  if (!force && map.size <= cap) return;
  const key = map as Map<string, unknown>;
  if (
    now - (lastSweepAt.get(key) ?? Number.NEGATIVE_INFINITY) <
    SWEEP_INTERVAL_MS
  )
    return;
  lastSweepAt.set(key, now);
  for (const [k, value] of map) {
    if (isExpired(value)) map.delete(k);
  }
}

/** May `key` be recorded in `map`? Existing keys always may.
 *  A new key is admitted only below cap (after an expired sweep,
 *  throttled to once a second per map) — at cap the caller fails
 *  closed for the NEW key instead of evicting an active limit. */
export function rateLimitMapAdmits<V>(
  map: Map<string, V>,
  key: string,
  isExpired: (value: V) => boolean,
  cap: number = RATE_LIMIT_MAP_CAP,
  now: number = Date.now(),
): boolean {
  if (map.has(key) || map.size < cap) return true;
  pruneRateLimitMap(map, isExpired, cap, true, now);
  return map.size < cap;
}

/** Fixed-window counter with a bounded key map. hit() returns
 *  false when the key is over `limit` in the current window —
 *  or when the map is full of unexpired keys and this is a new
 *  key (fail closed under a key-rotation flood). */
/** Reliability8 P2-4: bound limiter key length — a forged JWT
 *  with a huge sub must not mint huge map keys. Long keys are
 *  hashed; short keys stay readable for debugging. */
export function boundRateLimitKey(key: string): string {
  return key.length <= 160
    ? key
    : `h:${createHash('sha256').update(key).digest('hex')}`;
}

export class FixedWindowLimiter {
  private buckets = new Map<
    string,
    { count: number; prevCount: number; resetAt: number; windowMs: number }
  >();
  // Stage6 residual note 5: periodic (60s, below-cap) and
  // capacity (at-cap) sweeps keep SEPARATE timestamps — sharing
  // one let a periodic sweep (drops only 2-window-idle buckets)
  // block capacity recycling of merely-expired buckets ~1s.
  private lastPeriodicSweepAt = Number.NEGATIVE_INFINITY;
  private lastCapacitySweepAt = Number.NEGATIVE_INFINITY;
  /** Earliest recycle moment for a capacity-refused new key,
   *  computed during the capacity sweep (no per-reject rescan). */
  private capacityRetryAt = 0;

  constructor(private cap: number = 50_000) {}

  /** Reliability7 P2-3: weighted sliding window (previous window
   *  decays linearly) instead of a fixed window that allowed a 2x
   *  burst across the boundary; expired-bucket sweeps throttled to
   *  once a second so a full map cannot make every new key scan
   *  50k entries (CPU amplification on the flood surface). */
  hitWithRetry(
    rawKey: string,
    limit: number,
    windowMs: number,
    now: number = Date.now(),
  ): { allowed: boolean; retryAfterMs: number } {
    const key = boundRateLimitKey(rawKey);
    // Periodic sweep (throttled): buckets idle for 2+ windows are
    // dropped even below cap, so the map does not retain entries
    // forever under the ceiling.
    if (now - this.lastPeriodicSweepAt >= 60_000 && this.buckets.size > 0) {
      this.lastPeriodicSweepAt = now;
      for (const [k, v] of this.buckets) {
        if (now >= v.resetAt + v.windowMs) this.buckets.delete(k);
      }
    }
    let bucket = this.buckets.get(key);
    if (bucket && now >= bucket.resetAt) {
      // Roll: the just-finished window becomes the decaying tail.
      // Two+ windows idle = no tail at all.
      const windowsPassed = Math.floor((now - bucket.resetAt) / windowMs) + 1;
      bucket = {
        count: 0,
        prevCount: windowsPassed === 1 ? bucket.count : 0,
        resetAt: bucket.resetAt + windowsPassed * windowMs,
        windowMs,
      };
      this.buckets.set(key, bucket);
    }
    if (!bucket) {
      if (this.buckets.size >= this.cap) {
        if (now - this.lastCapacitySweepAt >= 1000) {
          this.lastCapacitySweepAt = now;
          let earliest = Number.POSITIVE_INFINITY;
          for (const [k, v] of this.buckets) {
            // At cap, expired-window buckets (incl. sliding tail)
            // are sacrificed so new keys recycle after a window.
            if (now >= v.resetAt) this.buckets.delete(k);
            else if (v.resetAt < earliest) earliest = v.resetAt;
          }
          // A refused new key can recycle at the earliest bucket
          // end, but not before the next sweep is allowed.
          this.capacityRetryAt =
            earliest === Number.POSITIVE_INFINITY
              ? 0
              : Math.max(earliest, now + 1000);
        }
        if (this.buckets.size >= this.cap)
          return {
            allowed: false,
            // Real recycle time, not a blind full window; the
            // windowMs fallback covers a refusal before any
            // capacity sweep has run.
            retryAfterMs:
              this.capacityRetryAt > now
                ? this.capacityRetryAt - now
                : windowMs,
          };
      }
      bucket = { count: 0, prevCount: 0, resetAt: now + windowMs, windowMs };
      this.buckets.set(key, bucket);
    }
    const remainingFraction = Math.max(
      0,
      Math.min(1, (bucket.resetAt - now) / windowMs),
    );
    const effective = bucket.prevCount * remainingFraction + bucket.count + 1;
    const allowed = effective <= limit;
    if (allowed) {
      bucket.count += 1;
      return { allowed, retryAfterMs: 0 };
    }
    // Reliability8 P2-4: rejected hits do NOT increment count —
    // a flood of rejections no longer poisons the next window's
    // decaying tail for everyone behind the same CGNAT IP.
    // Retry-After solves the weighted-window equation instead of
    // blindly naming the window end (the tail may still reject
    // after it).
    let retryAfterMs: number;
    if (bucket.count + 1 <= limit) {
      // Only the decaying tail blocks: wait until it decays to
      // (limit - count - 1).
      const headroom = limit - bucket.count - 1;
      const fracNeeded = bucket.prevCount > 0 ? headroom / bucket.prevCount : 0;
      retryAfterMs = Math.ceil((remainingFraction - fracNeeded) * windowMs);
    } else {
      // Current window itself is full: after rollover this count
      // becomes the tail and must decay to limit-1.
      const fracNeeded = bucket.count > 0 ? (limit - 1) / bucket.count : 0;
      retryAfterMs =
        bucket.resetAt -
        now +
        Math.ceil(Math.max(0, 1 - fracNeeded) * windowMs);
    }
    return { allowed, retryAfterMs: Math.max(1, retryAfterMs) };
  }

  hit(
    key: string,
    limit: number,
    windowMs: number,
    now: number = Date.now(),
  ): boolean {
    return this.hitWithRetry(key, limit, windowMs, now).allowed;
  }

  get size(): number {
    return this.buckets.size;
  }
}

/** Path normalisation for rate-limit matching: Express/Nest route
 *  `/auth/login/`, `//auth/login` and case/encoded variants to the
 *  same handler, so the guard must match them too (M4).
 *  Gap-security 2026-12-17: also fold backslash separators, `.`/`..`
 *  dot segments and `;param` suffixes — proxies/clients normalise
 *  some of these before routing, so the limiter must see the same
 *  canonical path the router does, never a bypass spelling. */
export function normalizePathForRateLimit(rawPath: string): string {
  let p = String(rawPath ?? '').split('?')[0];
  try {
    p = decodeURIComponent(p);
  } catch {
    /* malformed escapes stay as-is */
  }
  p = p.replace(/\\/g, '/').toLowerCase();
  const segments: string[] = [];
  for (const raw of p.split('/')) {
    const seg = raw.split(';')[0];
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      segments.pop();
      continue;
    }
    segments.push(seg);
  }
  return `/${segments.join('/')}`;
}

/** Decode (NOT verify) the JWT subject for rate-limit bucketing
 *  only. The bucket key also includes the IP, so a forged sub can
 *  only burn its own IP's budget — it cannot frame a victim on
 *  another IP, and rotating subs still hits the per-IP cap. */
function unverifiedJwtSubject(authHeader: unknown): string | null {
  if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer '))
    return null;
  const parts = authHeader.slice(7).split('.');
  if (parts.length !== 3) return null;
  try {
    const payload: unknown = JSON.parse(
      Buffer.from(parts[1], 'base64url').toString('utf8'),
    );
    const sub =
      payload && typeof payload === 'object'
        ? (payload as { sub?: unknown }).sub
        : undefined;
    return typeof sub === 'string' && sub ? sub : null;
  } catch {
    return null;
  }
}

export interface GlobalRateLimitOptions {
  /** Requests per window per IP (all callers behind it combined). */
  ipLimit?: number;
  /** Requests per window per IP+authenticated-user. */
  userLimit?: number;
  windowMs?: number;
}

/** Global flood-cap defaults and HARD ceilings (launch-gate audit).
 *  GLOBAL_RATE_LIMIT_IP / GLOBAL_RATE_LIMIT_USER exist so local test
 *  harnesses (Python FULL bursts past 1200/min from one IP) can raise
 *  the cap — but an uncapped env value (999999999, Infinity, 1e999)
 *  silently DISABLES the limiter, and nothing forbade carrying that
 *  value into production. The ceilings are 10x the defaults: far
 *  above any legitimate CGNAT crowd or harness burst for this app,
 *  still a real flood cap. assertProductionConfig (prod-env.ts)
 *  additionally REFUSES to boot production-like with a value above
 *  the ceiling or otherwise invalid, so the misconfiguration is
 *  visible instead of silently clamped there. */
export const GLOBAL_RATE_LIMIT_IP_DEFAULT = 1200;
export const GLOBAL_RATE_LIMIT_USER_DEFAULT = 600;
export const GLOBAL_RATE_LIMIT_IP_MAX = 12_000;
export const GLOBAL_RATE_LIMIT_USER_MAX = 6_000;

/** One limit value -> a safe effective limit (exported so the
 *  distributed limiter in scale/rate-limit-store.ts applies the
 *  exact same clamp — integration fix, final consolidation): unset/invalid/
 *  non-positive falls back to the default (never to "unlimited"),
 *  anything above the ceiling — Infinity included — clamps to it. */
export function sanitizeGlobalLimit(
  value: number | undefined,
  fallback: number,
  max: number,
): number {
  if (value === undefined || Number.isNaN(value) || value <= 0) return fallback;
  return Math.min(max, Math.max(1, Math.floor(value)));
}

/** Resolve GLOBAL_RATE_LIMIT_IP / GLOBAL_RATE_LIMIT_USER from env
 *  into effective limits, always within [1, ceiling]. */
export function resolveGlobalRateLimits(
  env: Record<string, string | undefined> = process.env,
): { ipLimit: number; userLimit: number } {
  const parse = (raw: string | undefined): number | undefined =>
    raw === undefined || raw.trim() === '' ? undefined : Number(raw);
  return {
    ipLimit: sanitizeGlobalLimit(
      parse(env.GLOBAL_RATE_LIMIT_IP),
      GLOBAL_RATE_LIMIT_IP_DEFAULT,
      GLOBAL_RATE_LIMIT_IP_MAX,
    ),
    userLimit: sanitizeGlobalLimit(
      parse(env.GLOBAL_RATE_LIMIT_USER),
      GLOBAL_RATE_LIMIT_USER_DEFAULT,
      GLOBAL_RATE_LIMIT_USER_MAX,
    ),
  };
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

/** Coarse flood cap over the whole API (M4). Generous by design —
 *  the app polls and whole neighbourhoods share CGNAT IPs — it
 *  exists to stop one source saturating the single instance/DB
 *  pool, not to shape legitimate use. /health is exempt (platform
 *  probes). The precise per-surface limiters (auth, uploads,
 *  import, ad bump, inbox) still apply on top. */
export function globalRateLimitMiddleware(opts: GlobalRateLimitOptions = {}) {
  // Sanitised here too, not only in the env resolver: no caller can
  // hand this middleware an effectively-unlimited (or zero) cap.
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
  const limiter = new FixedWindowLimiter();
  return function globalRateLimit(
    req: RateLimitReq,
    res: RateLimitRes,
    next: () => void,
  ): void {
    const path = normalizePathForRateLimit(req?.path ?? req?.url ?? '');
    // Reliability7 P2-1: readiness probes are exempt too — a probe
    // storm from one platform IP must not 429 a healthy instance.
    if (path === '/health' || path === '/health/ready') return next();
    if (String(req?.method ?? '').toUpperCase() === 'OPTIONS') return next();
    const ip = String(req?.ip ?? req?.socket?.remoteAddress ?? 'unknown');
    const sub = unverifiedJwtSubject(req?.headers?.authorization);
    const ipHit = limiter.hitWithRetry(`ip:${ip}`, ipLimit, windowMs);
    const userHit = !sub
      ? { allowed: true, retryAfterMs: 0 }
      : limiter.hitWithRetry(`u:${ip}:${sub}`, userLimit, windowMs);
    if (!ipHit.allowed || !userHit.allowed) {
      // Actual remaining window, not a fixed 60s (P2-3).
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
  };
}
