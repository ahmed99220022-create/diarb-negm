// Cache abstraction: in-process bounded LRU+TTL by default,
// Redis-backed when SCALE_CACHE_ENABLED (see scale-config.ts).
// Redis errors fail OPEN to the in-process store — a cache outage
// must never become an app outage, and cached values are never
// the system of record for money (catalog/settings reads only).
import { RedisRespClient } from './redis-resp';
import { resolveScaleConfig } from './scale-config';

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

export interface CacheStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlMs: number): Promise<void>;
  del(key: string): Promise<void>;
  /** Cache-aside with single-flight: concurrent misses for the
   *  same key share ONE loader call (stampede protection). */
  getOrLoad(
    key: string,
    ttlMs: number,
    loader: () => Promise<string>,
  ): Promise<string>;
}

export class InProcessCache implements CacheStore {
  private entries = new Map<string, { value: string; expiresAt: number }>();
  private inflight = new Map<string, Promise<string>>();
  constructor(
    private maxEntries = 5000,
    private now: () => number = () => Date.now(),
  ) {}
  get(key: string): Promise<string | null> {
    return settled(() => {
      const e = this.entries.get(key);
      if (!e) return null;
      if (this.now() >= e.expiresAt) {
        this.entries.delete(key);
        return null;
      }
      // LRU touch
      this.entries.delete(key);
      this.entries.set(key, e);
      return e.value;
    });
  }
  set(key: string, value: string, ttlMs: number): Promise<void> {
    return settled(() => {
      this.entries.delete(key);
      // TTL jitter (±10%) so hot keys do not all expire together.
      const jitter = ttlMs * 0.1 * (Math.random() * 2 - 1);
      this.entries.set(key, { value, expiresAt: this.now() + ttlMs + jitter });
      while (this.entries.size > this.maxEntries) {
        this.entries.delete(this.entries.keys().next().value as string);
      }
    });
  }
  del(key: string): Promise<void> {
    return settled(() => {
      this.entries.delete(key);
    });
  }
  async getOrLoad(
    key: string,
    ttlMs: number,
    loader: () => Promise<string>,
  ): Promise<string> {
    const hit = await this.get(key);
    if (hit !== null) return hit;
    const existing = this.inflight.get(key);
    if (existing) return existing;
    const p = (async () => {
      const value = await loader();
      await this.set(key, value, ttlMs);
      return value;
    })().finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }
  get size(): number {
    return this.entries.size;
  }
}

export class RedisCache implements CacheStore {
  private fallback = new InProcessCache();
  private inflight = new Map<string, Promise<string>>();
  constructor(
    private redis: RedisRespClient,
    private prefix = 'dn:cache:',
  ) {}
  async get(key: string): Promise<string | null> {
    try {
      const v = await this.redis.command('GET', this.prefix + key);
      // Redis answered (hit OR miss): it is authoritative again.
      // Drop any outage-era fallback copy, else a later Redis
      // expiry/delete would resurrect the stale fallback value.
      await this.fallback.del(key);
      return typeof v === 'string' ? v : null;
    } catch {
      return this.fallback.get(key);
    }
  }
  async set(key: string, value: string, ttlMs: number): Promise<void> {
    try {
      // Same +-10% TTL jitter as the in-process store: without it
      // hot keys written together expire together on every replica.
      const jittered = Math.max(
        1,
        Math.floor(ttlMs * (1 + 0.1 * (Math.random() * 2 - 1))),
      );
      await this.redis.command('SET', this.prefix + key, value, 'PX', jittered);
      await this.fallback.del(key);
    } catch {
      await this.fallback.set(key, value, ttlMs);
    }
  }
  async del(key: string): Promise<void> {
    try {
      await this.redis.command('DEL', this.prefix + key);
    } catch {
      /* fallback below */
    }
    await this.fallback.del(key);
  }
  async getOrLoad(
    key: string,
    ttlMs: number,
    loader: () => Promise<string>,
  ): Promise<string> {
    const hit = await this.get(key);
    if (hit !== null) return hit;
    const existing = this.inflight.get(key);
    if (existing) return existing;
    const p = (async () => {
      const value = await loader();
      await this.set(key, value, ttlMs);
      return value;
    })().finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }
}

let shared: CacheStore | null = null;
/** Process-wide cache per env flags (in-process unless enabled). */
export function sharedCache(): CacheStore {
  if (shared) return shared;
  const cfg = resolveScaleConfig();
  shared =
    cfg.cacheEnabled && cfg.redisUrl
      ? new RedisCache(new RedisRespClient({ url: cfg.redisUrl }))
      : new InProcessCache();
  return shared;
}
