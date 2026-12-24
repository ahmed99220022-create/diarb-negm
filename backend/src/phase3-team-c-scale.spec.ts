// Phase3 Team C (candidate 8b01643): scale-foundation regressions.
// Local/synthetic only — fake in-memory Redis command stub and
// loopback fake-RESP servers, no real Redis, no production, all
// SCALE_* flags OFF unless a test constructs the flag-on class
// directly. No capacity claim is made or tested here.
import * as net from 'net';
import * as http from 'http';
import * as path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { resolveDbPoolConfig, resolveScaleConfig } from './scale/scale-config';
import { InProcessQueue, RedisQueue } from './scale/queue';
import type { Job } from './scale/queue';
import { RedisCache } from './scale/cache';
import { RedisRateLimitStore } from './scale/rate-limit-store';
import { RedisEventBus } from './scale/pubsub';
import { RespParser, RedisRespClient } from './scale/redis-resp';
import { parseSlowRequestMs } from './observability';
import { assertProductionConfig } from './prod-env';

jest.setTimeout(30000);
const execFileP = promisify(execFile);

/** In-memory Redis list/kv semantics for exactly the commands the
 *  queue issues, incl. the two Lua scripts (matched by marker). */
function fakeRedisLists() {
  const lists = new Map<string, string[]>();
  const kv = new Map<string, string>();
  const list = (k: string) => {
    if (!lists.has(k)) lists.set(k, []);
    return lists.get(k)!;
  };
  const command = async (...args: Array<string | number>): Promise<unknown> => {
    const [cmd, ...a] = args.map(String);
    switch (cmd) {
      case 'EVAL': {
        const script = a[0];
        if (script.includes('dn-queue-enqueue')) {
          const [, , listKey, dedupeKey, max, jobJson, jobId] = a;
          if (dedupeKey && kv.has(dedupeKey)) return 0;
          if (list(listKey).length >= Number(max)) return -1;
          if (dedupeKey) kv.set(dedupeKey, jobId);
          list(listKey).unshift(jobJson);
          return 1;
        }
        if (script.includes('dn-queue-requeue')) {
          const [, , src, dst, wrapper, jobJson] = a;
          const i = list(src).indexOf(wrapper);
          if (i === -1) return 0;
          list(src).splice(i, 1);
          list(dst).unshift(jobJson);
          return 1;
        }
        throw new Error('unknown script');
      }
      case 'SET': {
        if (a.includes('NX') && kv.has(a[0])) return null;
        kv.set(a[0], a[1]);
        return 'OK';
      }
      case 'DEL':
        return kv.delete(a[0]) ? 1 : 0;
      case 'LPUSH':
        list(a[0]).unshift(a[1]);
        return list(a[0]).length;
      case 'LREM': {
        const i = list(a[0]).indexOf(a[2]);
        if (i === -1) return 0;
        list(a[0]).splice(i, 1);
        return 1;
      }
      case 'LRANGE':
        return [...list(a[0])];
      case 'LLEN':
        return list(a[0]).length;
      case 'BLMOVE':
      case 'BRPOPLPUSH': {
        const v = list(a[0]).pop();
        if (v === undefined) {
          await new Promise((r) => setTimeout(r, 20)); // blocking-pop tick
          return null;
        }
        list(a[1]).unshift(v);
        return v;
      }
      default:
        throw new Error(`fake redis: unhandled ${cmd}`);
    }
  };
  return { lists, kv, command, close: () => undefined };
}

function queueWithFake(opts: ConstructorParameters<typeof RedisQueue>[3] = {}) {
  const fake = fakeRedisLists();
  const q = new RedisQueue('redis://127.0.0.1:1', 'dn:test:jobs', 2, {
    sweepIntervalMs: 0,
    visibilityTimeoutMs: 1000,
    ...opts,
  });
  const internals = q as unknown as {
    producer: RedisRespClient;
    worker: RedisRespClient;
  };
  internals.producer = fake as unknown as RedisRespClient;
  internals.worker = fake as unknown as RedisRespClient;
  return { q, fake };
}

describe('RedisQueue reliable claim/ack/cap (fake Redis lists)', () => {
  it('enqueue cap sheds load; dedupe hit still answers when full', async () => {
    const { q } = queueWithFake({ maxPending: 2 });
    await q.enqueue('push.send', { n: 1 }, { idempotencyKey: 'a' });
    await q.enqueue('push.send', { n: 2 }, { idempotencyKey: 'b' });
    await expect(
      q.enqueue('push.send', { n: 3 }, { idempotencyKey: 'c' }),
    ).rejects.toThrow(/queue full/);
    const dup = await q.enqueue('push.send', { n: 1 }, { idempotencyKey: 'a' });
    expect(dup.deduped).toBe(true);
    await q.close();
  });

  it('claimed job runs, acks, and drain sees every list empty', async () => {
    const { q, fake } = queueWithFake();
    const done: number[] = [];
    q.register('push.send', (job: Job<{ n: number }>) => {
      done.push(job.payload.n);
      return Promise.resolve();
    });
    await q.enqueue('push.send', { n: 7 });
    await q.drain(5000);
    expect(done).toEqual([7]);
    expect(fake.lists.get('dn:test:jobs:claimed')).toEqual([]);
    expect(fake.lists.get('dn:test:jobs:processing')).toEqual([]);
    await q.close();
  });

  it('handler failure requeues with attempts, then succeeds', async () => {
    const { q } = queueWithFake();
    let calls = 0;
    q.register('push.send', () => {
      try {
        calls++;
        if (calls === 1) throw new Error('push endpoint down');
        return Promise.resolve();
      } catch (__err) {
        return Promise.reject(
          __err instanceof Error ? __err : new Error('unknown error'),
        );
      }
    });
    await q.enqueue('push.send', { n: 1 });
    await q.drain(10000);
    expect(calls).toBe(2);
    expect(q.deadLetters()).toEqual([]);
    await q.close();
  });

  it('visibility sweep requeues a claim orphaned by a crashed worker', async () => {
    const { q, fake } = queueWithFake();
    const raw = JSON.stringify({
      id: 'j-orphan',
      type: 'push.send',
      payload: { n: 9 },
      attempts: 0,
      enqueuedAt: Date.now() - 60000,
    });
    const wrapper = JSON.stringify({
      job: raw,
      claimedAt: Date.now() - 60000,
      owner: 'dead-replica',
    });
    fake.lists.set('dn:test:jobs:claimed', [wrapper]);
    const swept = await q.sweepOnce();
    expect(swept.claimed).toBe(1);
    const done: number[] = [];
    q.register('push.send', (job: Job<{ n: number }>) => {
      done.push(job.payload.n);
      return Promise.resolve();
    });
    await q.drain(5000);
    expect(done).toEqual([9]);
    await q.close();
  });

  it('raw processing orphan (died mid-claim) requeues after persisting across sweeps', async () => {
    const { q, fake } = queueWithFake();
    const raw = JSON.stringify({
      id: 'j-raw',
      type: 'push.send',
      payload: {},
      attempts: 0,
      enqueuedAt: 1,
    });
    fake.lists.set('dn:test:jobs:processing', [raw]);
    const t0 = Date.now();
    expect((await q.sweepOnce(t0)).processing).toBe(0); // first sighting
    expect((await q.sweepOnce(t0 + 600)).processing).toBe(1); // > visibility/2
    expect(fake.lists.get('dn:test:jobs')).toEqual([raw]);
    await q.close();
  });

  it('drain throws on timeout instead of silently returning with jobs listed', async () => {
    const { q } = queueWithFake();
    await q.enqueue('push.send', { n: 1 }); // no handler registered: stays pending
    await expect(q.drain(300)).rejects.toThrow(/drain timed out/);
    await q.close();
  });
});

describe('InProcessQueue dedupe under shed load', () => {
  it('full queue rejects new work but answers dedupe hits', async () => {
    const q = new InProcessQueue(0, 1, 60000, 1);
    await q.enqueue('a', {}, { idempotencyKey: 'k1' });
    const dup = await q.enqueue('a', {}, { idempotencyKey: 'k1' });
    expect(dup.deduped).toBe(true);
    await expect(q.enqueue('b', {}, { idempotencyKey: 'k2' })).rejects.toThrow(
      /queue full/,
    );
  });
});

describe('RESP parser bounds + subscribe ack', () => {
  it('rejects oversized/malformed lengths and deep nesting, parses valid frames', () => {
    expect(() => new RespParser().feed(Buffer.from('$999999999\r\n'))).toThrow(
      /bulk length/,
    );
    expect(() => new RespParser().feed(Buffer.from('$-2\r\n'))).toThrow(
      /bulk length/,
    );
    expect(() => new RespParser().feed(Buffer.from(':abc\r\n'))).toThrow(
      /malformed\/unsafe integer/,
    );
    expect(() => new RespParser().feed(Buffer.from('*999999999\r\n'))).toThrow(
      /array length/,
    );
    const deep = '*1\r\n'.repeat(40) + ':1\r\n';
    expect(() => new RespParser().feed(Buffer.from(deep))).toThrow(/nesting/);
    expect(new RespParser().feed(Buffer.from('+OK\r\n'))).toEqual(['OK']);
  });

  function fakeRespServer(
    onSubscribe: (socket: net.Socket, channel: string) => void,
  ) {
    const server = net.createServer((socket) => {
      socket.on('data', (chunk) => {
        const text = chunk.toString('utf8');
        if (text.includes('SUBSCRIBE')) {
          const parts = text
            .split('\r\n')
            .filter((x) => x && !x.startsWith('*') && !x.startsWith('$'));
          onSubscribe(socket, parts[1]);
        }
      });
    });
    return new Promise<{ server: net.Server; url: string }>((resolve) => {
      server.listen(0, '127.0.0.1', () =>
        resolve({
          server,
          url: `redis://127.0.0.1:${(server.address() as net.AddressInfo).port}`,
        }),
      );
    });
  }

  it('subscribe rejects on an error frame instead of going silently deaf', async () => {
    const { server, url } = await fakeRespServer((socket) => {
      socket.write('-NOAUTH subscribe refused\r\n');
    });
    const client = new RedisRespClient({ url, connectTimeoutMs: 2000 });
    try {
      await expect(
        client.subscribe('dn:sse:events', () => undefined),
      ).rejects.toThrow(/NOAUTH/);
    } finally {
      client.close();
      server.close();
    }
  });

  it('SSE bus delivers only bounded, well-shaped remote events', async () => {
    const frames = [
      {
        userId: 'u1',
        kind: 'notification',
        tag: 'order-1',
        at: Date.now(),
        origin: 'other',
      },
      {
        userId: 'u1',
        kind: 'x'.repeat(500),
        tag: null,
        at: Date.now(),
        origin: 'other',
      },
      {
        userId: 'u1',
        kind: 'notification',
        tag: null,
        at: 'now',
        origin: 'other',
      },
      { userId: '', kind: 'notification', tag: null, at: 1, origin: 'other' },
    ];
    const { server, url } = await fakeRespServer((socket, channel) => {
      socket.write(
        `*3\r\n$9\r\nsubscribe\r\n$${channel.length}\r\n${channel}\r\n:1\r\n`,
      );
      for (const f of frames) {
        const msg = JSON.stringify(f);
        socket.write(
          `*3\r\n$7\r\nmessage\r\n$${channel.length}\r\n${channel}\r\n$${Buffer.byteLength(msg)}\r\n${msg}\r\n`,
        );
      }
    });
    const bus = new RedisEventBus(url, 'inst-me', 'dn:sse:events', 20);
    const received: unknown[] = [];
    try {
      await bus.subscribe((e) => received.push(e));
      await new Promise((r) => setTimeout(r, 200));
      expect(received).toEqual([frames[0]]);
    } finally {
      bus.close();
      server.close();
    }
  });
});

describe('cache coherence + rate-limit Lua + config honesty', () => {
  it('Redis recovery does not resurrect the outage-era fallback value', async () => {
    let down = true;
    const store = new Map<string, string>();
    const stub = {
      command: (cmd: string, key: string, value?: string) => {
        try {
          if (down) throw new Error('redis down');
          if (cmd === 'GET') return Promise.resolve(store.get(key) ?? null);
          if (cmd === 'SET') {
            store.set(key, value!);
            return Promise.resolve('OK');
          }
          if (cmd === 'DEL') {
            store.delete(key);
            return Promise.resolve(1);
          }
          throw new Error(cmd);
        } catch (__err) {
          return Promise.reject(
            __err instanceof Error ? __err : new Error('unknown error'),
          );
        }
      },
    };
    const cache = new RedisCache(stub as unknown as RedisRespClient);
    await cache.set('k', 'outage-value', 60000); // lands in fallback
    expect(await cache.get('k')).toBe('outage-value');
    down = false; // Redis back, key absent there (expired/deleted)
    expect(await cache.get('k')).toBeNull();
    down = true; // and the stale fallback must not come back either
    expect(await cache.get('k')).toBeNull();
  });

  it('rate-limit Lua repairs a TTL-less key (PTTL check)', async () => {
    let script = '';
    const stub = {
      command: (_cmd: string, lua: string) => {
        script = lua;
        return Promise.resolve(1);
      },
    };
    const store = new RedisRateLimitStore(stub as unknown as RedisRespClient);
    expect(await store.hit('ip:1.2.3.4', 10, 60000)).toBe(true);
    expect(script).toContain('PTTL');
  });

  it('cache flag warns it is seam-only; queue cap + instance id resolve', () => {
    const on = resolveScaleConfig({
      SCALE_REDIS_ENABLED: 'true',
      REDIS_URL: 'redis://127.0.0.1:6379',
      SCALE_CACHE_ENABLED: 'true',
      INSTANCE_ID: 'same-on-every-replica',
    });
    expect(on.cacheEnabled).toBe(true);
    expect(on.warnings.join(' ')).toMatch(/no production caller/);
    expect(on.queueMaxPending).toBe(10000);
    expect(
      resolveScaleConfig({ SCALE_QUEUE_MAX_PENDING: '50' }).queueMaxPending,
    ).toBe(50);
    const again = resolveScaleConfig({ INSTANCE_ID: 'same-on-every-replica' });
    // Coverage P2-14: one identity per process/prefix — queue,
    // pubsub and realtime must agree who "self" is. Cross-replica
    // uniqueness comes from pid+random minted once at first resolve.
    expect(again.instanceId).toBe(on.instanceId);
    expect(again.instanceId).toContain('same-on-every-replica');
  });

  it('pool max=1 without dedicated lock URL warns about scheduler starvation', () => {
    const pool = resolveDbPoolConfig({ DB_POOL_MAX: '1' });
    expect(pool.warnings.join(' ')).toMatch(/DB_POOL_MAX=1.*scheduler/);
    const ok = resolveDbPoolConfig({
      DB_POOL_MAX: '1',
      SCHEDULER_LOCK_DATABASE_URL: 'postgres://x/y',
    });
    expect(ok.warnings.join(' ')).not.toMatch(/starving/);
  });

  it('slow-request threshold parse is bounded', () => {
    expect(parseSlowRequestMs(undefined)).toBe(2000);
    expect(parseSlowRequestMs('Infinity')).toBe(2000);
    expect(parseSlowRequestMs('999999999')).toBe(2000);
    expect(parseSlowRequestMs('-5')).toBe(2000);
    expect(parseSlowRequestMs('500')).toBe(500);
  });
});

describe('production Redis gate (flags off = shipped behaviour)', () => {
  const base = {
    NODE_ENV: 'production',
    PLATFORM_BACKUP_ENABLED: 'true',
    BACKUP_ENCRYPTION_REQUIRED: 'true',
    BACKUP_ENCRYPTION_KEY: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa=',
    JWT_SECRET: 'kX9mQ2vR8nL4pW7zY3bN6cF1hJ5sD0gA9eT2uI8',
    DATABASE_URL: 'postgres://u:p@db.example.com:5432/app',
    MAIL_HOST: 'smtp.example.com',
  };
  it('flag off: plaintext REDIS_URL is irrelevant; flag on: TLS + valid URL required', () => {
    expect(() =>
      assertProductionConfig({
        ...base,
        REDIS_URL: 'redis://cache.example.com:6379',
      }),
    ).not.toThrow();
    expect(() =>
      assertProductionConfig({
        ...base,
        SCALE_REDIS_ENABLED: 'true',
        REDIS_URL: 'redis://cache.example.com:6379',
      }),
    ).toThrow(/rediss/);
    expect(() =>
      assertProductionConfig({
        ...base,
        SCALE_REDIS_ENABLED: 'true',
      }),
    ).toThrow(/REDIS_URL/);
    expect(() =>
      assertProductionConfig({
        ...base,
        SCALE_REDIS_ENABLED: 'true',
        REDIS_URL: 'rediss://cache.example.com:6379',
      }),
    ).not.toThrow();
    expect(() =>
      assertProductionConfig({
        ...base,
        SCALE_REDIS_ENABLED: 'true',
        REDIS_URL: 'redis://127.0.0.1:6379',
      }),
    ).not.toThrow();
  });
});

describe('load smoke (zero-dependency, reproducible)', () => {
  const smoke = path.join(__dirname, '..', '..', 'load', 'smoke.mjs');
  it('refuses production hosts incl. userinfo smuggling', async () => {
    for (const baseUrl of [
      'https://diarb-negm-production.up.railway.app',
      'https://anything@diarb-negm-production.up.railway.app',
      'https://diarb-negm.pages.dev.',
    ]) {
      await expect(
        execFileP('node', [smoke], {
          env: { ...process.env, BASE_URL: baseUrl },
        }),
      ).rejects.toMatchObject({ code: 2 });
    }
  });

  it('passes against a healthy stub and fails (exit 1) against a 500 stub', async () => {
    const mk = (status: number) =>
      new Promise<{ server: http.Server; url: string }>((resolve) => {
        const server = http.createServer((_req, res) => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end('{}');
        });
        server.listen(0, '127.0.0.1', () =>
          resolve({
            server,
            url: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`,
          }),
        );
      });
    const good = await mk(200);
    try {
      const { stdout } = await execFileP('node', [smoke], {
        env: {
          ...process.env,
          BASE_URL: good.url,
          REQUESTS: '40',
          CONCURRENCY: '8',
        },
      });
      const summary = JSON.parse(stdout) as {
        failures: number;
        requests: number;
      };
      expect(summary.failures).toBe(0);
      expect(summary.requests).toBe(40);
    } finally {
      good.server.close();
    }
    const bad = await mk(500);
    try {
      await expect(
        execFileP('node', [smoke], {
          env: {
            ...process.env,
            BASE_URL: bad.url,
            REQUESTS: '8',
            CONCURRENCY: '4',
          },
        }),
      ).rejects.toMatchObject({ code: 1 });
    } finally {
      bad.server.close();
    }
  });
});
