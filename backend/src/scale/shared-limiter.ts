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
import {
  pruneRateLimitMap,
  rateLimitMapAdmits,
  RATE_LIMIT_MAP_CAP,
} from '../rate-limit-window';
import { RedisRespClient } from './redis-resp';
import { resolveScaleConfig } from './scale-config';
import { redactLogString } from '../observability';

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

interface Entry {
  count: number;
  firstAt: number;
  windowMs: number;
}

export class InProcessSharedLimiter implements SharedLimiter {
  private entries = new Map<string, Entry>();
  private claims = new Map<string, number>();
  private lastClaimSweepAt = Number.NEGATIVE_INFINITY;
  constructor(private now: () => number = () => Date.now()) {}

  private expired(e: Entry): boolean {
    return this.now() - e.firstAt >= e.windowMs;
  }
  // NOTE: bodies below run synchronously before the returned promise
  // resolves — concurrent callers in this process still reserve
  // atomically (no await between check and increment), preserving
  // the R3-D123 synchronous-reserve guarantee.
  reserve(key: string, limit: number, windowMs: number): Promise<boolean> {
    return settled(() => {
      const now = this.now();
      pruneRateLimitMap(
        this.entries,
        (e) => this.expired(e),
        RATE_LIMIT_MAP_CAP,
        false,
        now,
      );
      // M4: a NEW key at cap is refused rather than evicting an active
      // lockout (rotating identifiers must not reset someone else's).
      if (
        !rateLimitMapAdmits(
          this.entries,
          key,
          (e) => this.expired(e),
          RATE_LIMIT_MAP_CAP,
          now,
        )
      )
        return false;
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
    });
  }
  release(key: string): Promise<void> {
    return settled(() => {
      const rec = this.entries.get(key);
      if (!rec) return;
      rec.count -= 1;
      if (rec.count <= 0) this.entries.delete(key);
    });
  }
  clear(key: string): Promise<void> {
    return settled(() => {
      this.entries.delete(key);
      this.claims.delete(key);
    });
  }
  count(key: string, windowMs: number): Promise<number> {
    return settled(() => {
      const rec = this.entries.get(key);
      if (!rec || this.now() - rec.firstAt >= windowMs) return 0;
      return rec.count;
    });
  }
  claimOnce(key: string, ttlMs: number): Promise<boolean> {
    return settled(() => {
      const now = this.now();
      const until = this.claims.get(key);
      if (until !== undefined && now < until) return false;
      if (until === undefined && this.claims.size >= RATE_LIMIT_MAP_CAP) {
        // Stage6 residual note 5: sweep at most once a second —
        // the old code rescanned all 10k claims on every call at
        // cap. Throttled = bounded fail-closed refusal, then the
        // expired claims recycle on the next allowed sweep.
        if (now - this.lastClaimSweepAt >= 1000) {
          this.lastClaimSweepAt = now;
          for (const [k, v] of this.claims)
            if (now >= v) this.claims.delete(k);
        }
        if (this.claims.size >= RATE_LIMIT_MAP_CAP) return false;
      }
      this.claims.set(key, now + ttlMs);
      return true;
    });
  }
  /** Test/ops introspection. */
  get size(): number {
    return this.entries.size;
  }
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
  /** Keys whose live count sits in the fallback (outage-era), so
   *  release() frees exactly one side, never both (P1-12). */
  private fallbackKeys = new Set<string>();
  constructor(
    private redis: LimiterRedis,
    private prefix = 'dn:lim:',
  ) {}

  private redisKey(key: string): string {
    return this.prefix + createHash('sha256').update(key).digest('hex');
  }
  /** Coverage P1-12: claims live in their OWN namespace — a
   *  reserve counter can no longer block claimOnce, a claim no
   *  longer counts as a reserve, and clear() removes both
   *  explicitly instead of colliding on one key. */
  private claimKey(key: string): string {
    return (
      this.prefix +
      'claim:' +
      createHash('sha256').update(key).digest('hex')
    );
  }
  async reserve(
    key: string,
    limit: number,
    windowMs: number,
  ): Promise<boolean> {
    try {
      const res = await this.redis.command(
        'EVAL',
        RESERVE_LUA,
        1,
        this.redisKey(key),
        limit,
        windowMs,
      );
      if (res !== 0 && res !== 1) throw new Error('malformed limiter reply');
      return res === 1;
    } catch {
      const ok = await this.fallback.reserve(key, limit, windowMs);
      if (!ok) return false;
      // Stage6 residual note 5: fallbackKeys never expire, so an
      // outage with rotating keys grew the set without bound.
      // At the cap a NEW outage key fails closed (slot handed
      // back); tracked keys keep working.
      if (
        !this.fallbackKeys.has(key) &&
        this.fallbackKeys.size >= RATE_LIMIT_MAP_CAP
      ) {
        await this.fallback.release(key);
        return false;
      }
      this.fallbackKeys.add(key);
      return true;
    }
  }
  async release(key: string): Promise<void> {
    // Coverage P1-12: free exactly the side that counted the slot.
    if (this.fallbackKeys.has(key)) {
      await this.fallback.release(key);
      if ((await this.fallback.count(key, Number.MAX_SAFE_INTEGER)) === 0)
        this.fallbackKeys.delete(key);
      return;
    }
    try {
      await this.redis.command('EVAL', RELEASE_LUA, 1, this.redisKey(key));
    } catch {
      /* window expiry is the backstop */
    }
  }
  async clear(key: string): Promise<void> {
    // Success reset: counter AND claim, both namespaces, both
    // stores — explicit, never a collision side-effect.
    this.fallbackKeys.delete(key);
    await this.fallback.clear(key);
    try {
      await this.redis.command('DEL', this.redisKey(key));
      await this.redis.command('DEL', this.claimKey(key));
    } catch {
      /* window expiry is the backstop */
    }
  }
  async count(key: string, windowMs: number): Promise<number> {
    try {
      const v = await this.redis.command('GET', this.redisKey(key));
      const n = typeof v === 'string' ? Number(v) : 0;
      // A live Redis answer is authoritative; add any outage-era
      // fallback count so failures recorded locally still budget.
      return (
        (Number.isFinite(n) && n > 0 ? n : 0) +
        (await this.fallback.count(key, windowMs))
      );
    } catch {
      return this.fallback.count(key, windowMs);
    }
  }
  async claimOnce(key: string, ttlMs: number): Promise<boolean> {
    try {
      const res = await this.redis.command(
        'SET',
        this.claimKey(key),
        '1',
        'PX',
        ttlMs,
        'NX',
      );
      return res === 'OK';
    } catch {
      return this.fallback.claimOnce(key, ttlMs);
    }
  }
}

/** Fix D — DB-backed limiter (auth_lockout_counters): the same
 *  fixed-window semantics as InProcessSharedLimiter, but counted
 *  once in Postgres for every replica and surviving restarts, so
 *  the login lockout no longer multiplies by replica count while
 *  SCALE_RATE_LIMIT_REDIS is off (the default). Keys are sha256
 *  hashes, never cleartext identifiers. Reserve is ONE atomic
 *  upsert: at/over the limit inside a live window the row is not
 *  touched and no row returns (refused, uncounted — a refused
 *  burst cannot extend its own window); an expired window resets
 *  to 1. Any DB failure (pre-migration table missing, outage)
 *  falls back to in-process counting: looser, never absent — the
 *  same contract as the Redis limiter. */
export type LimiterQuery = (
  sql: string,
  params?: unknown[],
) => Promise<unknown>;

export class DbSharedLimiter implements SharedLimiter {
  private fallback = new InProcessSharedLimiter();
  private fallbackKeys = new Set<string>();
  private warned = false;
  constructor(private query: LimiterQuery) {}

  private hash(key: string): string {
    return createHash('sha256').update(key).digest('hex');
  }
  private fail(e: unknown): void {
    if (!this.warned) {
      this.warned = true;
      console.error(
        '[auth] DB lockout counter unavailable, in-process fallback:',
        redactLogString((e as Error)?.message ?? String(e)),
      );
    }
  }
  async reserve(
    key: string,
    limit: number,
    windowMs: number,
  ): Promise<boolean> {
    if (limit < 1) return false;
    try {
      const rows = (await this.query(
        `INSERT INTO auth_lockout_counters ("keyHash", "count", "windowStart", "windowMs", "updatedAt")
         VALUES ($1, 1, now(), $3, now())
         ON CONFLICT ("keyHash") DO UPDATE SET
           "count" = CASE WHEN auth_lockout_counters."windowStart"
                            + make_interval(secs => $3 / 1000.0) <= now()
                          THEN 1 ELSE auth_lockout_counters."count" + 1 END,
           "windowStart" = CASE WHEN auth_lockout_counters."windowStart"
                            + make_interval(secs => $3 / 1000.0) <= now()
                          THEN now() ELSE auth_lockout_counters."windowStart" END,
           "windowMs" = $3, "updatedAt" = now()
         WHERE auth_lockout_counters."windowStart"
                 + make_interval(secs => $3 / 1000.0) <= now()
            OR auth_lockout_counters."count" < $2
         RETURNING "count"`,
        [this.hash(key), limit, windowMs],
      )) as unknown[];
      return Array.isArray(rows) && rows.length === 1;
    } catch (e) {
      this.fail(e);
      const ok = await this.fallback.reserve(key, limit, windowMs);
      if (!ok) return false;
      // Same fallbackKeys bound as the Redis limiter (note 5).
      if (
        !this.fallbackKeys.has(key) &&
        this.fallbackKeys.size >= RATE_LIMIT_MAP_CAP
      ) {
        await this.fallback.release(key);
        return false;
      }
      this.fallbackKeys.add(key);
      return true;
    }
  }
  async release(key: string): Promise<void> {
    if (this.fallbackKeys.has(key)) {
      await this.fallback.release(key);
      if ((await this.fallback.count(key, Number.MAX_SAFE_INTEGER)) === 0)
        this.fallbackKeys.delete(key);
      return;
    }
    try {
      const rows = (await this.query(
        `UPDATE auth_lockout_counters SET "count" = "count" - 1, "updatedAt" = now()
          WHERE "keyHash" = $1 AND "count" > 1 RETURNING "count"`,
        [this.hash(key)],
      )) as unknown[];
      if (!Array.isArray(rows) || rows.length === 0) {
        await this.query(
          `DELETE FROM auth_lockout_counters WHERE "keyHash" = $1 AND "count" <= 1`,
          [this.hash(key)],
        );
      }
    } catch (e) {
      this.fail(e);
    }
  }
  async clear(key: string): Promise<void> {
    this.fallbackKeys.delete(key);
    await this.fallback.clear(key);
    try {
      // Counter + claim rows, explicitly (claim is namespaced).
      await this.query(
        `DELETE FROM auth_lockout_counters WHERE "keyHash" IN ($1, $2)`,
        [this.hash(key), this.hash(`claim:${key}`)],
      );
    } catch (e) {
      this.fail(e);
    }
  }
  async count(key: string, windowMs: number): Promise<number> {
    try {
      const rows = (await this.query(
        `SELECT "count" FROM auth_lockout_counters
          WHERE "keyHash" = $1
            AND "windowStart" + make_interval(secs => $2 / 1000.0) > now()`,
        [this.hash(key), windowMs],
      )) as Array<{ count: number }>;
      const n = Array.isArray(rows) && rows[0] ? Number(rows[0].count) : 0;
      return (
        (Number.isFinite(n) && n > 0 ? n : 0) +
        (await this.fallback.count(key, windowMs))
      );
    } catch (e) {
      this.fail(e);
      return this.fallback.count(key, windowMs);
    }
  }
  async claimOnce(key: string, ttlMs: number): Promise<boolean> {
    try {
      const rows = (await this.query(
        `INSERT INTO auth_lockout_counters ("keyHash", "count", "windowStart", "windowMs", "updatedAt")
         VALUES ($1, 1, now(), $2, now())
         ON CONFLICT ("keyHash") DO UPDATE SET
           "windowStart" = now(), "windowMs" = $2, "updatedAt" = now()
         WHERE auth_lockout_counters."windowStart"
                 + make_interval(secs => $2 / 1000.0) <= now()
         RETURNING "count"`,
        [this.hash(`claim:${key}`), ttlMs],
      )) as unknown[];
      return Array.isArray(rows) && rows.length === 1;
    } catch (e) {
      this.fail(e);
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
    sharedRedis ??= new RedisSharedLimiter(
      new RedisRespClient({ url: cfg.redisUrl }),
    );
    return sharedRedis;
  }
  return new InProcessSharedLimiter();
}
