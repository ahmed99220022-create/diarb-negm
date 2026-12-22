// Global-scale prep: flag-off defaults must reproduce e3d8303
// behaviour; flag-on paths are exercised against in-process
// implementations and a fake RESP server on loopback (no real
// Redis, no network beyond 127.0.0.1).
import * as net from 'net';
import * as fs from 'fs';
import * as path from 'path';
import { resolveScaleConfig, resolveDbPoolConfig } from './scale-config';
import { InProcessCache } from './cache';
import {
  InProcessRateLimitStore,
  distributedGlobalRateLimitMiddleware,
} from './rate-limit-store';
import {
  GLOBAL_RATE_LIMIT_IP_MAX,
  GLOBAL_RATE_LIMIT_USER_MAX,
  GLOBAL_RATE_LIMIT_IP_DEFAULT,
  GLOBAL_RATE_LIMIT_USER_DEFAULT,
} from '../rate-limit-window';
import { InProcessEventBus } from './pubsub';
import { InProcessQueue } from './queue';
import { withLeaderLock } from './leader-lock';
import { encodeCommand, RespParser, RedisRespClient } from './redis-resp';
import { RealtimeService } from '../push/push.module';

describe('scale config (flag-off = candidate behaviour)', () => {
  it('defaults: everything off, pool = max10/5s/30s/30s', () => {
    const cfg = resolveScaleConfig({});
    expect(cfg.redisEnabled).toBe(false);
    expect(cfg.cacheEnabled).toBe(false);
    expect(cfg.rateLimitRedis).toBe(false);
    expect(cfg.sseRedis).toBe(false);
    expect(cfg.queueEnabled).toBe(false);
    expect(cfg.cdnEnabled).toBe(false);
    const pool = resolveDbPoolConfig({});
    expect(pool.mode).toBe('session');
    expect(pool.extra).toMatchObject({
      max: 10,
      connectionTimeoutMillis: 5000,
      idleTimeoutMillis: 30000,
      statement_timeout: 30000,
    });
    // Coverage P2-14: unset DB_REPLICAS is an explicit assumption.
    expect(pool.warnings.join(' ')).toMatch(/DB_REPLICAS/);
  });
  it('redis sub-flags need master flag + valid URL, else fallback + warning', () => {
    const cfg = resolveScaleConfig({ SCALE_CACHE_ENABLED: 'true' });
    expect(cfg.cacheEnabled).toBe(false);
    expect(cfg.warnings.length).toBeGreaterThan(0);
    const on = resolveScaleConfig({
      SCALE_REDIS_ENABLED: 'true',
      REDIS_URL: 'redis://127.0.0.1:6379',
      SCALE_CACHE_ENABLED: 'true',
      SCALE_SSE_REDIS: 'true',
    });
    expect(on.cacheEnabled).toBe(true);
    expect(on.sseRedis).toBe(true);
    expect(on.rateLimitRedis).toBe(false);
  });
  it('transaction pooling without direct lock URL warns; pool budget warns', () => {
    const pool = resolveDbPoolConfig({ DB_POOL_MODE: 'transaction' });
    expect(pool.mode).toBe('transaction');
    expect(pool.warnings.join(' ')).toMatch(/SCHEDULER_LOCK_DATABASE_URL/);
    const ok = resolveDbPoolConfig({
      DB_POOL_MODE: 'transaction',
      SCHEDULER_LOCK_DATABASE_URL: 'postgres://x/y',
    });
    expect(ok.warnings.join(' ')).not.toMatch(/SCHEDULER_LOCK_DATABASE_URL/);
    const over = resolveDbPoolConfig({
      DB_POOL_MAX: '10',
      DB_REPLICAS: '4',
      DB_POOL_CEILING: '15',
    });
    expect(over.warnings.join(' ')).toMatch(/pool budget/);
  });
});

describe('in-process cache', () => {
  it('TTL, LRU cap, single-flight loader', async () => {
    let now = 1000;
    const cache = new InProcessCache(2, () => now);
    await cache.set('a', '1', 100);
    expect(await cache.get('a')).toBe('1');
    now += 1000;
    expect(await cache.get('a')).toBeNull();
    let loads = 0;
    const [x, y] = await Promise.all([
      cache.getOrLoad('k', 10000, () => {
        loads++;
        return Promise.resolve('v');
      }),
      cache.getOrLoad('k', 10000, () => {
        loads++;
        return Promise.resolve('v');
      }),
    ]);
    expect(x).toBe('v');
    expect(y).toBe('v');
    expect(loads).toBe(1);
  });
});

describe('rate limit store + middleware', () => {
  it('fixed window allows up to limit then refuses', async () => {
    const store = new InProcessRateLimitStore();
    expect(await store.hit('ip:1', 2, 60000)).toBe(true);
    expect(await store.hit('ip:1', 2, 60000)).toBe(true);
    expect(await store.hit('ip:1', 2, 60000)).toBe(false);
  });
  it('middleware 429s over limit, exempts /health', async () => {
    const mw = distributedGlobalRateLimitMiddleware(
      new InProcessRateLimitStore(),
      { ipLimit: 1, userLimit: 100, windowMs: 60000 },
    );
    const run = (pathName: string) =>
      new Promise<{ status?: number; next: boolean }>((resolve) => {
        const res: {
          set: () => undefined;
          status: (s: number) => { json: (body: unknown) => void };
        } = {
          set: () => undefined,
          status: (s: number) => ({
            json: () => resolve({ status: s, next: false }),
          }),
        };
        mw(
          { path: pathName, method: 'GET', ip: '1.2.3.4', headers: {} },
          res,
          () => resolve({ next: true }),
        );
      });
    expect((await run('/vendors')).next).toBe(true);
    expect((await run('/vendors')).status).toBe(429);
    expect((await run('/health')).next).toBe(true);
  });
  it('Infinity/huge limits clamp to the hard ceilings; bad values fall back to defaults', async () => {
    const seen: Array<{ key: string; limit: number }> = [];
    const recordingStore = {
      hit: (key: string, limit: number) => {
        seen.push({ key, limit });
        return Promise.resolve(true);
      },
      hitWithRetry: (key: string, limit: number) => {
        seen.push({ key, limit });
        return Promise.resolve({ allowed: true, retryAfterMs: 0 });
      },
    };
    const run = (opts: {
      ipLimit?: number;
      userLimit?: number;
      windowMs?: number;
    }) =>
      new Promise<void>((resolve) => {
        const mw = distributedGlobalRateLimitMiddleware(recordingStore, opts);
        // Authenticated request so both ip and user limits are checked.
        const jwt = `x.${Buffer.from(JSON.stringify({ sub: 'u1' })).toString('base64url')}.y`;
        mw(
          {
            path: '/vendors',
            method: 'GET',
            ip: '1.2.3.4',
            headers: { authorization: `Bearer ${jwt}` },
          },
          { set: () => undefined, status: () => ({ json: () => resolve() }) },
          () => resolve(),
        );
      });
    await run({ ipLimit: Number.POSITIVE_INFINITY, userLimit: 999_999_999 });
    expect(seen).toEqual([
      { key: 'ip:1.2.3.4', limit: GLOBAL_RATE_LIMIT_IP_MAX },
      // reliability7 P1-4: IP-bound user key
      { key: 'u:1.2.3.4:u1', limit: GLOBAL_RATE_LIMIT_USER_MAX },
    ]);
    seen.length = 0;
    await run({ ipLimit: 0, userLimit: NaN });
    expect(seen).toEqual([
      { key: 'ip:1.2.3.4', limit: GLOBAL_RATE_LIMIT_IP_DEFAULT },
      { key: 'u:1.2.3.4:u1', limit: GLOBAL_RATE_LIMIT_USER_DEFAULT },
    ]);
  });
});

describe('queue (in-process fallback)', () => {
  it('runs jobs, dedupes by idempotency key, retries then DLQs', async () => {
    const q = new InProcessQueue(2, 100, 60000, 1);
    const done: string[] = [];
    q.register<{ id: string }>('push.send', (job) => {
      done.push(job.payload.id);

      return Promise.resolve();
    });
    await q.enqueue('push.send', { id: 'a' }, { idempotencyKey: 'k1' });
    const dup = await q.enqueue(
      'push.send',
      { id: 'a' },
      { idempotencyKey: 'k1' },
    );
    expect(dup.deduped).toBe(true);
    q.register('boom', () => {
      return Promise.reject(new Error('nope'));
    });
    await q.enqueue('boom', {});
    await q.drain();
    // retry timers are 1-2ms; give them a tick then drain again
    await new Promise((r) => setTimeout(r, 30));
    await q.drain();
    expect(done).toEqual(['a']);
    expect(q.deadLetters().length).toBe(1);
    expect(q.deadLetters()[0].job.attempts).toBe(3);
  });
});

describe('SSE bus wiring', () => {
  it('remote event delivers to local stream; local emit publishes', async () => {
    const busA = new InProcessEventBus('A');
    const svc = new RealtimeService();
    svc.attachBus(busA);
    const received: unknown[] = [];
    const sub = svc
      .stream('user-1')
      .subscribe((m: { type?: string; data?: unknown }) => {
        if (m.type === 'dn') received.push(m.data);
      });
    // Event "from another replica" via the bus handler path:
    await busA.publish({
      userId: 'user-1',
      kind: 'notification',
      tag: 'order-1',
      at: 1,
    });
    expect(received).toEqual([{ kind: 'notification', tag: 'order-1', at: 1 }]);
    sub.unsubscribe();
  });
});

describe('leader lock (dedicated connection)', () => {
  const fakeFactory =
    (locked: boolean, fail = false) =>
    () => ({
      connect: () => {
        if (fail) return Promise.reject(new Error('down'));

        return Promise.resolve();
      },
      query: (sql: string) =>
        Promise.resolve({
          rows: [
            sql.includes('try_advisory')
              ? { locked }
              : sql.includes('scheduler_fencing_tokens')
                ? { token: 1 }
                : { unlocked: true },
          ],
        }),
      end: () => Promise.resolve(undefined),
    });
  it('runs fn when lock won, skips when held, fails closed on error', async () => {
    let ran = 0;
    const won = await withLeaderLock(
      'daily',
      () => {
        ran++;
        return Promise.resolve(5);
      },
      { url: 'postgres://x/y', factory: fakeFactory(true) },
    );
    expect(won).toEqual({ acquired: true, result: 5 });
    const held = await withLeaderLock(
      'daily',
      () => {
        ran++;

        return Promise.resolve();
      },
      { url: 'postgres://x/y', factory: fakeFactory(false) },
    );
    expect(held.acquired).toBe(false);
    const err = await withLeaderLock(
      'daily',
      () => {
        ran++;

        return Promise.resolve();
      },
      { url: 'postgres://x/y', factory: fakeFactory(true, true) },
    );
    expect(err).toEqual({ acquired: false, reason: 'lock-error' });
    expect(ran).toBe(1);
  });
});

describe('RESP codec + client against fake server', () => {
  it('encodes and parses round-trip incl. Arabic + arrays', () => {
    const parser = new RespParser();
    const values = parser.feed(
      Buffer.concat([
        Buffer.from('+OK\r\n:42\r\n$5\r\nhello\r\n$-1\r\n'),
        Buffer.from('*2\r\n$3\r\nfoo\r\n:7\r\n'),
      ]),
    );
    expect(values).toEqual(['OK', 42, 'hello', null, ['foo', 7]]);
    expect(encodeCommand(['SET', 'k', 'مطعم']).toString()).toContain('مطعم');
  });
  it('client PING/GET/SET over loopback fake Redis', async () => {
    const store = new Map<string, string>();
    const server = net.createServer((socket) => {
      const parser = new RespParser();
      socket.on('data', (chunk) => {
        // Client sends commands as RESP arrays; decode manually.
        const text = chunk.toString('utf8');
        void parser;
        if (text.includes('PING')) socket.write('+PONG\r\n');
        else if (text.includes('SET')) {
          const parts = text
            .split('\r\n')
            .filter((x) => x && !x.startsWith('*') && !x.startsWith('$'));
          store.set(parts[1], parts[2]);
          socket.write('+OK\r\n');
        } else if (text.includes('GET')) {
          const parts = text
            .split('\r\n')
            .filter((x) => x && !x.startsWith('*') && !x.startsWith('$'));
          const v = store.get(parts[1]);
          socket.write(v ? `$${Buffer.byteLength(v)}\r\n${v}\r\n` : '$-1\r\n');
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as net.AddressInfo).port;
    const client = new RedisRespClient({ url: `redis://127.0.0.1:${port}` });
    try {
      expect(await client.ping()).toBe(true);
      await client.command('SET', 'k', 'v1', 'PX', 60000);
      expect(await client.command('GET', 'k')).toBe('v1');
      expect(await client.command('GET', 'missing')).toBeNull();
    } finally {
      client.close();
      server.close();
    }
  });
});

describe('trigram migration is activation-only', () => {
  it('exists under manual/, uses CONCURRENTLY, absent from run-all.sh', () => {
    const sql = fs.readFileSync(
      path.join(
        __dirname,
        '..',
        '..',
        'migrations',
        'manual',
        'scale-search-trigram.sql',
      ),
      'utf8',
    );
    expect(sql).toContain('CREATE EXTENSION IF NOT EXISTS pg_trgm');
    expect(sql).toContain('CREATE INDEX CONCURRENTLY IF NOT EXISTS');
    expect(sql).toContain('gin_trgm_ops');
    const runner = fs.readFileSync(
      path.join(__dirname, '..', '..', 'migrations', 'run-all.sh'),
      'utf8',
    );
    expect(runner).not.toContain('scale-search-trigram');
  });
});
