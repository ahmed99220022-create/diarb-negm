// Phase6 Team C — shared precise limiters (login lockout, inbox
// flood, per-surface caps). Default OFF: with SCALE_RATE_LIMIT_REDIS
// unset every caller keeps an in-process limiter with the exact
// historical semantics (fixed window anchored at the first hit,
// refuse without counting once the limit is reached, release/clear
// for the lockout paths). With the flag on, the same budgets are
// counted once in Redis for all replicas — before this, the global
// flood cap was the ONLY limiter with a Redis mode and every precise
// limiter silently multiplied by the replica count (5 login failures
// per replica, 60 code-sends/min/IP per replica, ...).
//
// Keys are sha256-hashed before they reach Redis: lockout keys embed
// phone numbers / emails / IPs and must not sit in Redis (or its
// dumps/logs) in cleartext. The hash is over the full caller key, so
// distinct surfaces never collide.
//
// Redis failure falls back to the in-process limiter: limits get
// looser per-replica during an outage, never absent — the same
// contract as rate-limit-store.ts. Release/clear during an outage
// also hit the fallback so a slot reserved locally is freed locally;
// a slot reserved in Redis before the outage simply expires with its
// window (bounded by the window length).
import { createHash } from 'crypto';
import { pruneRateLimitMap, rateLimitMapAdmits } from '../rate-limit-window';
import { RedisRespClient } from './redis-resp';
import { resolveScaleConfig } from './scale-config';

export interface SharedLimiter {
  /** Count one attempt iff the key is below `limit` in its current
   *  window. true = attempt admitted (and counted); false = refused
   *  (NOT counted, so a refused burst cannot extend its own window). */
  reserve(key: string, limit: number, windowMs: number): Promise<boolean>;
  /** Give back one previously reserved slot (attempt turned out not
   *  to be a failure). No-op when nothing is counted. */
  release(key: string): Promise<void>;
  /** Forget the key entirely (success clears the lockout). */
  clear(key: string): Promise<void>;
  /** Current count in the live window (0 when expired/absent).
   *  Failure-only budgets peek with this, then reserve() on failure. */
  count(key: string, windowMs: number): Promise<number>;
  /** Claim `key` for ttlMs iff unclaimed (resend-recency gate).
   *  true = claimed by this call. */
  claimOnce(key: string, ttlMs: number): Promise<boolean>;
}

interface Entry { count: number; firstAt: number; windowMs: number }

export class InProcessSharedLimiter implements SharedLimiter {
  private entries = new Map<string, Entry>();
  private claims = new Map<string, number>();
  constructor(private now: () => number = () => Date.now()) {}

  private expired(e: Entry): boolean {
    return this.now() - e.firstAt >= e.windowMs;
  }
  // NOTE: bodies below run synchronously before the returned promise
  // resolves — concurrent callers in this process still reserve
  // atomically (no await between check and increment), preserving
  // the R3-D123 synchronous-reserve guarantee.
  async reserve(key: string, limit: number, windowMs: number): Promise<boolean> {
    const now = this.now();
    pruneRateLimitMap(this.entries, (e) => this.expired(e));
    // M4: a NEW key at cap is refused rather than evicting an active
    // lockout (rotating identifiers must not reset someone else's).
    if (!rateLimitMapAdmits(this.entries, key, (e) => this.expired(e))) return false;
    const rec = this.entries.get(key);
    if (!rec || now - rec.firstAt >= windowMs) {
      if (limit < 1) return false;
      this.entries.set(key, { count: 1, firstAt: now, windowMs });
      return true;
    }
    if (rec.count >= limit) return false;
    rec.count += 1;
    rec.windowMs = windowMs;
    return true;
  }
  async release(key: string): Promise<void> {
    const rec = this.entries.get(key);
    if (!rec) return;
    rec.count -= 1;
    if (rec.count <= 0) this.entries.delete(key);
  }
  async clear(key: string): Promise<void> {
    this.entries.delete(key);
    this.claims.delete(key);
  }
  async count(key: string, windowMs: number): Promise<number> {
    const rec = this.entries.get(key);
    if (!rec || this.now() - rec.firstAt >= windowMs) return 0;
    return rec.count;
  }
  async claimOnce(key: string, ttlMs: number): Promise<boolean> {
    const now = this.now();
    const until = this.claims.get(key);
    if (until !== undefined && now < until) return false;
    if (until === undefined && this.claims.size >= 10_000) {
      for (const [k, v] of this.claims) if (now >= v) this.claims.delete(k);
      if (this.claims.size >= 10_000) return false; // fail closed at cap
    }
    this.claims.set(key, now + ttlMs);
    return true;
  }
  /** Test/ops introspection. */
  get size(): number { return this.entries.size; }
}

// Atomic reserve: refuse without counting at/over the limit, count
// and (re)arm the TTL otherwise. PTTL repair mirrors
// rate-limit-store.ts: a pre-existing key without TTL would count
// forever. A key whose value is not an integer (foreign writer on a
// shared Redis) errors in Lua -> caller falls back in-process.
const RESERVE_LUA = `
-- dn-limiter-reserve
local c = tonumber(redis.call('GET', KEYS[1]) or '0')
if c >= tonumber(ARGV[1]) then return 0 end
c = redis.call('INCR', KEYS[1])
if c == 1 or redis.call('PTTL', KEYS[1]) == -1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[2])
end
return 1`;

const RELEASE_LUA = `
-- dn-limiter-release
local c = tonumber(redis.call('GET', KEYS[1]) or '0')
if c <= 1 then
  redis.call('DEL', KEYS[1])
  return 0
end
return redis.call('DECR', KEYS[1])`;

export interface LimiterRedis {
  command(...args: Array<string | number>): Promise<unknown>;
}

export class RedisSharedLimiter implements SharedLimiter {
  private fallback = new InProcessSharedLimiter();
  constructor(private redis: LimiterRedis, private prefix = 'dn:lim:') {}

  private redisKey(key: string): string {
    return this.prefix + createHash('sha256').update(key).digest('hex');
  }
  async reserve(key: string, limit: number, windowMs: number): Promise<boolean> {
    try {
      const res = await this.redis.command(
        'EVAL', RESERVE_LUA, 1, this.redisKey(key), limit, windowMs);
      if (res !== 0 && res !== 1) throw new Error('malformed limiter reply');
      return res === 1;
    } catch {
      return this.fallback.reserve(key, limit, windowMs);
    }
  }
  async release(key: string): Promise<void> {
    // Always release the local fallback too: the slot may have been
    // reserved there during an outage.
    await this.fallback.release(key);
    try {
      await this.redis.command('EVAL', RELEASE_LUA, 1, this.redisKey(key));
    } catch { /* window expiry is the backstop */ }
  }
  async clear(key: string): Promise<void> {
    await this.fallback.clear(key);
    try {
      await this.redis.command('DEL', this.redisKey(key));
    } catch { /* window expiry is the backstop */ }
  }
  async count(key: string, windowMs: number): Promise<number> {
    try {
      const v = await this.redis.command('GET', this.redisKey(key));
      const n = typeof v === 'string' ? Number(v) : 0;
      // A live Redis answer is authoritative; add any outage-era
      // fallback count so failures recorded locally still budget.
      return (Number.isFinite(n) && n > 0 ? n : 0)
        + (await this.fallback.count(key, windowMs));
    } catch {
      return this.fallback.count(key, windowMs);
    }
  }
  async claimOnce(key: string, ttlMs: number): Promise<boolean> {
    try {
      const res = await this.redis.command(
        'SET', this.redisKey(key), '1', 'PX', ttlMs, 'NX');
      return res === 'OK';
    } catch {
      return this.fallback.claimOnce(key, ttlMs);
    }
  }
}

let sharedRedis: SharedLimiter | null = null;
/** Limiter per env flags: Redis when SCALE_RATE_LIMIT_REDIS is on
 *  (same flag as the global flood cap — one switch for "limits are
 *  shared"), in-process otherwise. Callers cache the result in a
 *  field. Redis mode returns one process-wide singleton so N
 *  services do not open N Redis clients (and all count the same
 *  budgets); in-process mode returns a fresh limiter per caller,
 *  exactly the historical per-service map isolation. */
export function sharedLimiter(): SharedLimiter {
  const cfg = resolveScaleConfig();
  if (cfg.rateLimitRedis && cfg.redisUrl) {
    sharedRedis ??= new RedisSharedLimiter(new RedisRespClient({ url: cfg.redisUrl }));
    return sharedRedis;
  }
  return new InProcessSharedLimiter();
}
