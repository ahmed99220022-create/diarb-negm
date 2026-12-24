// Phase6 Team C — shared precise limiters + cross-instance
// invalidation + platform destructive lock. Redis is faked at the
// command boundary (no real Redis locally; Lua bodies are executed
// by equivalent JS in the fake, keyed by their marker comments —
// real-Redis Lua execution stays NOT RUN, see evidence report).
import { InProcessSharedLimiter, RedisSharedLimiter } from './shared-limiter';
import { RedisQueue } from './queue';
import { InProcessEventBus, INVALIDATE_KIND } from './pubsub';
import { httpPerfMiddleware } from '../http-cache';
import { tryPlatformDestructiveLock } from '../single-flight';

describe('InProcessSharedLimiter (flag-off historical semantics)', () => {
  it('reserve admits up to limit, refuses uncounted, release/clear free slots', async () => {
    const lim = new InProcessSharedLimiter();
    for (let i = 0; i < 5; i++) {
      expect(await lim.reserve('login:phone:0100', 5, 900_000)).toBe(true);
    }
    expect(await lim.reserve('login:phone:0100', 5, 900_000)).toBe(false);
    expect(await lim.reserve('login:phone:0100', 5, 900_000)).toBe(false);
    expect(await lim.count('login:phone:0100', 900_000)).toBe(5); // refusals uncounted
    await lim.release('login:phone:0100');
    expect(await lim.reserve('login:phone:0100', 5, 900_000)).toBe(true);
    await lim.clear('login:phone:0100');
    expect(await lim.count('login:phone:0100', 900_000)).toBe(0);
    expect(await lim.reserve('login:phone:0100', 5, 900_000)).toBe(true);
  });

  it('window expiry resets; claimOnce is single-claim per TTL', async () => {
    let now = 1_000_000;
    const lim = new InProcessSharedLimiter(() => now);
    expect(await lim.reserve('k', 1, 60_000)).toBe(true);
    expect(await lim.reserve('k', 1, 60_000)).toBe(false);
    now += 60_000;
    expect(await lim.reserve('k', 1, 60_000)).toBe(true);
    expect(await lim.claimOnce('inbox-recent:a@b.c', 60_000)).toBe(true);
    expect(await lim.claimOnce('inbox-recent:a@b.c', 60_000)).toBe(false);
    now += 60_000;
    expect(await lim.claimOnce('inbox-recent:a@b.c', 60_000)).toBe(true);
    await lim.clear('inbox-recent:a@b.c');
    expect(await lim.claimOnce('inbox-recent:a@b.c', 60_000)).toBe(true);
  });

  it('concurrent reserves in one process admit exactly the limit', async () => {
    const lim = new InProcessSharedLimiter();
    const results = await Promise.all(
      Array.from({ length: 20 }, () => lim.reserve('burst', 5, 900_000)),
    );
    expect(results.filter(Boolean)).toHaveLength(5);
  });
});

/** Fake Redis command boundary executing the limiter Lua semantics. */
class FakeRedis {
  store = new Map<string, { v: string; expiresAt: number }>();
  seenKeys: string[] = [];
  fail = false;
  command(...args: Array<string | number>): Promise<unknown> {
    if (this.fail) return Promise.reject(new Error('redis down'));
    const [cmd, ...rest] = args.map(String);
    const live = (k: string) => {
      const e = this.store.get(k);
      if (!e || Date.now() >= e.expiresAt) {
        this.store.delete(k);
        return undefined;
      }
      return e;
    };
    if (cmd === 'EVAL') {
      const [script, , key, ...argv] = rest;
      this.seenKeys.push(key);
      if (script.includes('dn-limiter-reserve')) {
        const limit = Number(argv[0]);
        const windowMs = Number(argv[1]);
        const cur = Number(live(key)?.v ?? '0');
        if (cur >= limit) return Promise.resolve(0);
        this.store.set(key, {
          v: String(cur + 1),
          expiresAt: live(key)?.expiresAt ?? Date.now() + windowMs,
        });
        return Promise.resolve(1);
      }
      if (script.includes('dn-limiter-release')) {
        const cur = Number(live(key)?.v ?? '0');
        if (cur <= 1) {
          this.store.delete(key);
          return Promise.resolve(0);
        }
        const e = live(key)!;
        e.v = String(cur - 1);
        return Promise.resolve(cur - 1);
      }
      return Promise.reject(new Error('unknown script'));
    }
    if (cmd === 'GET') {
      this.seenKeys.push(rest[0]);
      return Promise.resolve(live(rest[0])?.v ?? null);
    }
    if (cmd === 'DEL') {
      this.seenKeys.push(rest[0]);
      return Promise.resolve(this.store.delete(rest[0]) ? 1 : 0);
    }
    if (cmd === 'SET') {
      const [key, , , px, nx] = rest;
      this.seenKeys.push(key);
      if (nx === 'NX' && live(key)) return Promise.resolve(null);
      this.store.set(key, { v: '1', expiresAt: Date.now() + Number(px) });
      return Promise.resolve('OK');
    }
    return Promise.reject(new Error(`unknown command ${cmd}`));
  }
}

describe('RedisSharedLimiter (two replicas, one budget)', () => {
  it('combined lockout budget across replicas; keys hashed, no PII', async () => {
    const redis = new FakeRedis();
    const a = new RedisSharedLimiter(redis);
    const b = new RedisSharedLimiter(redis);
    const key = 'login:phone:01012345678|ip:1.2.3.4';
    let admitted = 0;
    for (let i = 0; i < 4; i++)
      if (await a.reserve(key, 5, 900_000)) admitted++;
    for (let i = 0; i < 4; i++)
      if (await b.reserve(key, 5, 900_000)) admitted++;
    expect(admitted).toBe(5); // not 5 per replica
    expect(await b.count(key, 900_000)).toBe(5);
    await a.clear(key); // success on A clears for B
    expect(await b.reserve(key, 5, 900_000)).toBe(true);
    for (const k of redis.seenKeys) {
      expect(k).not.toContain('01012345678');
      expect(k).not.toContain('1.2.3.4');
      // Coverage P1-12: claim keys live in their own namespace.
      expect(k).toMatch(/^dn:lim:(claim:)?[0-9a-f]{64}$/);
    }
  });

  it('Redis outage falls back in-process (looser, never absent)', async () => {
    const redis = new FakeRedis();
    const a = new RedisSharedLimiter(redis);
    expect(await a.reserve('k', 2, 60_000)).toBe(true);
    redis.fail = true;
    expect(await a.reserve('k', 2, 60_000)).toBe(true);
    expect(await a.reserve('k', 2, 60_000)).toBe(true);
    expect(await a.reserve('k', 2, 60_000)).toBe(false); // fallback still limits
    expect(await a.claimOnce('c', 60_000)).toBe(true);
    expect(await a.claimOnce('c', 60_000)).toBe(false);
  });
});

describe('RedisQueue sweeper + DLQ cap (Phase6)', () => {
  it('sweepOnce reads oldest-first and requeues expired claims only', async () => {
    const calls: string[][] = [];
    const now = Date.now();
    const expired = JSON.stringify({
      job: '{"id":"old"}',
      claimedAt: now - 10 * 60_000,
      owner: 'dead',
    });
    const fresh = JSON.stringify({
      job: '{"id":"new"}',
      claimedAt: now,
      owner: 'alive',
    });
    const q = new RedisQueue('redis://127.0.0.1:6399', 'dn:queue:test', 1, {
      visibilityTimeoutMs: 5 * 60_000,
      sweepIntervalMs: 0,
    });
    (
      q as unknown as {
        producer: {
          command: (...args: Array<string | number>) => Promise<unknown>;
          close: () => void;
        };
      }
    ).producer = {
      command: (...args: Array<string | number>) => {
        const a = args.map(String);
        calls.push(a);
        if (a[0] === 'LRANGE' && a[1].endsWith(':claimed'))
          return Promise.resolve([fresh, expired]);
        if (a[0] === 'LRANGE') return Promise.resolve([]);
        if (a[0] === 'EVAL') return Promise.resolve(1);
        if (a[0] === 'SET') return Promise.resolve('OK');
        return Promise.resolve(0);
      },
      close: () => undefined,
    };
    const res = await q.sweepOnce(now);
    expect(res.claimed).toBe(1);
    const lrange = calls.find(
      (c) => c[0] === 'LRANGE' && c[1].endsWith(':claimed'),
    );
    expect(lrange?.slice(2)).toEqual(['-1000', '-1']); // tail = oldest
    await q.close();
  });
});

describe('cross-instance invalidation wiring', () => {
  it('httpPerf mutation clear fires onInvalidate; GET does not', async () => {
    const cleared: string[] = [];
    const mw = httpPerfMiddleware({ onInvalidate: () => cleared.push('x') });
    const run = (method: string, path: string) =>
      new Promise<void>((resolve) => {
        const handlers: Record<string, () => void> = {};
        type FakeRes = {
          statusCode: number;
          headersSent: boolean;
          once: (ev: string, cb: () => void) => void;
          on: () => undefined;
          getHeader: () => undefined;
          setHeader: () => undefined;
          removeHeader: () => undefined;
          writeHead: () => FakeRes;
          write: () => boolean;
          end: (chunk?: string) => void;
        };
        const res: FakeRes = {
          statusCode: 200,
          headersSent: false,
          once: (ev: string, cb: () => void) => {
            handlers[ev] = cb;
          },
          on: () => undefined,
          getHeader: () => undefined,
          setHeader: () => undefined,
          removeHeader: () => undefined,
          writeHead: () => res,
          write: () => true,
          end: () => {
            handlers.finish?.();
            resolve();
          },
        };
        mw({ method, path, url: path, headers: {} }, res, () => res.end('{}'));
      });
    await run('POST', '/products');
    expect(cleared).toHaveLength(1);
    await run('GET', '/products');
    expect(cleared).toHaveLength(1);
    await run('POST', '/auth/login'); // no-invalidate prefix
    expect(cleared).toHaveLength(1);
  });

  it('invalidation event shape rides the bus', async () => {
    const bus = new InProcessEventBus('inst-a');
    const got: unknown[] = [];
    await bus.subscribe((e) => got.push(e));
    await bus.publish({
      userId: '__system',
      kind: INVALIDATE_KIND,
      tag: 'public-cache',
      at: 1,
    });
    expect(got).toHaveLength(1);
    expect((got[0] as { kind: string }).kind).toBe('__invalidate');
  });
});

describe('tryPlatformDestructiveLock', () => {
  const fakeDs = (locked: boolean) => ({
    createQueryRunner: () => ({
      connect: () => Promise.resolve(undefined),
      query: (sql: string) =>
        Promise.resolve(
          sql.includes('pg_try_advisory_lock')
            ? [{ locked }]
            : [{ unlocked: true }],
        ),
      release: () => Promise.resolve(undefined),
    }),
  });
  it('won -> release fn; held -> null; no infra -> undefined', async () => {
    const release = await tryPlatformDestructiveLock(fakeDs(true));
    expect(typeof release).toBe('function');
    await (release as () => Promise<void>)();
    expect(await tryPlatformDestructiveLock(fakeDs(false))).toBeNull();
    expect(await tryPlatformDestructiveLock({})).toBeUndefined();
    expect(await tryPlatformDestructiveLock(null)).toBeUndefined();
  });
  it('lock-infra error throws (fail closed)', async () => {
    const ds = {
      createQueryRunner: () => ({
        connect: () => {
          return Promise.reject(new Error('db down'));
        },
        query: () => Promise.resolve([]),
        release: () => Promise.resolve(undefined),
      }),
    };
    await expect(tryPlatformDestructiveLock(ds)).rejects.toThrow('db down');
  });
});
