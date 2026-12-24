// Phase2 track D (backup+ops, candidate f4a6579): P0 regressions for
// queue/SSE/pool/external-failure/backup-restore gaps. All local,
// synthetic, scale flags OFF — flag-on paths use in-process/fake-RESP
// doubles only, no Redis/B2/production anywhere.
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { resolveDbPoolConfig, resolveScaleConfig } from './scale/scale-config';
import { InProcessQueue, RedisQueue } from './scale/queue';
import { RedisEventBus } from './scale/pubsub';
import { PushService } from './push/push.module';
import * as webpush from 'web-push';

type OffsiteTool = {
  parseOffsiteConfig: (env: Record<string, string>) => {
    enabled: boolean;
    required: boolean;
  };
  LocalDirOffsiteStore: new (dest: string) => {
    putObject: (key: string, body: Buffer) => Promise<unknown>;
  };
};
type RestoreTool = {
  manifestProblems: (input: {
    manifest: {
      tables: Array<{
        name: string;
        row_count: number;
        content_sha256: string;
      }>;
      tables_count: number;
      rows_total: number;
    };
    tables: Record<string, unknown[]>;
  }) => string[];
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const offsite = require('../tools/lib/offsite-media') as OffsiteTool;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const restoreTool = require('../tools/restore-backup') as RestoreTool;

describe('scale flags stay OFF by default (candidate behaviour)', () => {
  it('empty env: every SCALE_* off, backup/offsite names unset in code defaults', () => {
    const cfg = resolveScaleConfig({});
    expect([
      cfg.redisEnabled,
      cfg.cacheEnabled,
      cfg.rateLimitRedis,
      cfg.sseRedis,
      cfg.queueEnabled,
      cfg.cdnEnabled,
    ]).toEqual([false, false, false, false, false, false]);
    expect(offsite.parseOffsiteConfig({})).toEqual({
      enabled: false,
      required: false,
    });
  });
  it('DB_STATEMENT_TIMEOUT_MS=0 really disables (old-PgBouncer escape hatch)', () => {
    const pool = resolveDbPoolConfig({ DB_STATEMENT_TIMEOUT_MS: '0' });
    expect(pool.extra.statement_timeout).toBeUndefined();
    expect(resolveDbPoolConfig({}).extra.statement_timeout).toBe(30000);
    expect(resolveDbPoolConfig({ DB_POOL_MAX: '0' }).extra.max).toBe(10);
    expect(
      resolveDbPoolConfig({ DB_POOL_IDLE_TIMEOUT_MS: '0' }).extra
        .idleTimeoutMillis,
    ).toBe(0);
    expect(
      resolveScaleConfig({ SCALE_CDN_S_MAXAGE_SEC: '0' }).cdnSMaxAgeSec,
    ).toBe(0);
  });
});

describe('InProcessQueue P0s', () => {
  it('queue-full rejection does not consume the dedupe key (retry stays possible)', async () => {
    const q = new InProcessQueue(0, 1, 60000, 1); // concurrency 0: pending stays
    await q.enqueue('a', {});
    await expect(q.enqueue('b', {}, { idempotencyKey: 'k' })).rejects.toThrow(
      /queue full/,
    );
    await expect(q.enqueue('b', {}, { idempotencyKey: 'k' })).rejects.toThrow(
      /queue full/,
    );
  });
  it('no-handler dead letters are capped at 1000', async () => {
    const q = new InProcessQueue(50, 100000, 60000, 1);
    for (let i = 0; i < 1100; i++) await q.enqueue('nope', { i });
    await q.drain();
    expect(q.deadLetters().length).toBe(1000);
  });
});

/** Minimal fake RESP server: records commands, replies per script. */
function fakeRedis(handler: (cmd: string[], socket: net.Socket) => void) {
  const server = net.createServer((socket) => {
    let buf = '';
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      for (;;) {
        const m = buf.match(/^\*(\d+)\r\n/);
        if (!m) break;
        const n = Number(m[1]);
        const parts = buf.split('\r\n');
        // header + (len,value) pairs + trailing empty
        if (parts.length < 1 + n * 2 + 1) break;
        const cmd: string[] = [];
        for (let i = 0; i < n; i++) cmd.push(parts[2 + i * 2]);
        buf = parts.slice(1 + n * 2 + 1).join('\r\n');
        handler(cmd, socket);
        if (!buf) break;
      }
    });
  });
  return new Promise<{ server: net.Server; url: string }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        url: `redis://127.0.0.1:${(server.address() as net.AddressInfo).port}`,
      });
    });
  });
}

describe('RedisQueue P0s (fake RESP)', () => {
  it('enqueue failure does not consume the dedupe key so a retry is not lost', async () => {
    // Phase3 Team C: dedupe+cap+push are ONE Lua script, so a
    // failed enqueue cannot leave a dedupe claim behind (the old
    // SET-then-LPUSH needed a compensating DEL).
    const cmds: string[] = [];
    let failEval = true;
    const { server, url } = await fakeRedis((cmd, socket) => {
      cmds.push(cmd[0]);
      if (cmd[0] === 'EVAL' && failEval) socket.write('-ERR boom\r\n');
      else if (cmd[0] === 'EVAL') socket.write(':1\r\n');
      else socket.write('+OK\r\n');
    });
    const q = new RedisQueue(url, 'dn:test:jobs', 1);
    try {
      await expect(
        q.enqueue('push.send', { x: 1 }, { idempotencyKey: 'k1' }),
      ).rejects.toThrow(/boom/);
      failEval = false;
      const retry = await q.enqueue(
        'push.send',
        { x: 1 },
        { idempotencyKey: 'k1' },
      );
      expect(retry.deduped).toBe(false);
      expect(cmds.filter((c) => c === 'EVAL').length).toBe(2);
    } finally {
      await q.close();
      server.close();
    }
  });

  it('job with no handler DLQs after MAX_ATTEMPTS instead of requeueing forever', async () => {
    const q = new RedisQueue('redis://127.0.0.1:1', 'dn:test:jobs', 1);
    const pushed: string[] = [];
    (
      q as unknown as {
        producer: {
          command: (cmd: string, key: string) => Promise<number>;
          close: () => void;
        };
      }
    ).producer = {
      command: (cmd: string, key: string) => {
        pushed.push(`${cmd} ${key}`);
        return Promise.resolve(1);
      },
      close: () => undefined,
    };
    const job = {
      id: 'j1',
      type: 'unknown.type',
      payload: {},
      attempts: 2,
      enqueuedAt: Date.now(),
    };
    type Job = {
      id: string;
      type: string;
      payload: Record<string, unknown>;
      attempts: number;
      enqueuedAt: number;
    };
    await (q as unknown as { run: (j: Job) => Promise<unknown> }).run(job);
    expect(job.attempts).toBe(3);
    expect(q.deadLetters().length).toBe(1);
    expect(pushed).toContain('LPUSH dn:test:jobs:dlq');
    await q.close();
  });
});

describe('SSE Redis bus resubscribes after a socket drop', () => {
  it('second SUBSCRIBE arrives after the server kills the first socket', async () => {
    let subscribes = 0;
    const sockets: net.Socket[] = [];
    const { server, url } = await fakeRedis((cmd, socket) => {
      if (!sockets.includes(socket)) sockets.push(socket);
      if (cmd[0] === 'SUBSCRIBE') {
        subscribes++;
        socket.write(
          `*3\r\n$9\r\nsubscribe\r\n$${cmd[1].length}\r\n${cmd[1]}\r\n:1\r\n`,
        );
      } else socket.write('+OK\r\n');
    });
    const bus = new RedisEventBus(url, 'inst-test', 'dn:sse:events', 20);
    try {
      await bus.subscribe(() => undefined);
      await new Promise((r) => setTimeout(r, 50));
      expect(subscribes).toBe(1);
      sockets[0].destroy(); // Redis restart simulation
      await new Promise((r) => setTimeout(r, 300));
      expect(subscribes).toBeGreaterThanOrEqual(2);
    } finally {
      bus.close();
      server.close();
    }
  });
});

describe('push queue failure degrades to direct send', () => {
  it('enqueue throws (Redis down/full) -> direct fan-out still happens', async () => {
    const prev = { ...process.env };
    const keys = webpush.generateVAPIDKeys();
    process.env.VAPID_PUBLIC_KEY = keys.publicKey;
    process.env.VAPID_PRIVATE_KEY = keys.privateKey;
    process.env.VAPID_SUBJECT = 'mailto:test@example.com';
    try {
      const sent: string[] = [];
      const subs = {
        find: () =>
          Promise.resolve([
            {
              id: 's1',
              userId: 'u1',
              endpoint: 'https://fcm.googleapis.com/fcm/send/abc',
              p256dh: keys.publicKey,
              auth: Buffer.alloc(16, 1).toString('base64url'),
            },
          ]),
        delete: () => Promise.resolve(undefined),
      };
      const svc = new PushService(
        subs as never,
        (sub: { endpoint: string }) => {
          sent.push(sub.endpoint);
          return Promise.resolve({ statusCode: 201 } as never);
        },
        undefined,
      );
      (
        svc as unknown as {
          queue: {
            enqueue: () => Promise<never>;
            register: () => void;
          };
        }
      ).queue = {
        enqueue: () => {
          return Promise.reject(new Error('redis down'));
        },
        register: () => undefined,
      };
      const res = await svc.sendToUser('u1', {
        title: 't',
        body: 'b',
        tag: 'order-1',
      });
      expect(sent.length).toBe(1);
      expect(res.sent).toBe(1);
      expect(res.queued).toBeUndefined();
    } finally {
      process.env.VAPID_PUBLIC_KEY = prev.VAPID_PUBLIC_KEY;
      process.env.VAPID_PRIVATE_KEY = prev.VAPID_PRIVATE_KEY;
      process.env.VAPID_SUBJECT = prev.VAPID_SUBJECT;
    }
  });
});

describe('backup/restore local safety', () => {
  it('restore preflight names duplicate tables and stray row payloads', () => {
    const problems = restoreTool.manifestProblems({
      manifest: {
        tables: [
          { name: 'a', row_count: 0, content_sha256: '0'.repeat(64) },
          { name: 'a', row_count: 0, content_sha256: '0'.repeat(64) },
        ],
        tables_count: 2,
        rows_total: 0,
      },
      tables: { a: [], stray: [] },
    });
    expect(problems.join(' ')).toMatch(/duplicate manifest table a/);
    expect(problems.join(' ')).toMatch(/stray/);
  });

  it('local offsite store refuses writes through a planted symlink', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dn-trackd-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'dn-trackd-out-'));
    try {
      const dest = path.join(root, 'offsite');
      fs.mkdirSync(path.join(dest, 'prefix'), { recursive: true });
      fs.symlinkSync(outside, path.join(dest, 'prefix', 'media'));
      const store = new offsite.LocalDirOffsiteStore(dest);
      await expect(
        store.putObject('prefix/media/photos/x.jpg', Buffer.from('x')),
      ).rejects.toThrow(/symlink/);
      expect(fs.existsSync(path.join(outside, 'photos', 'x.jpg'))).toBe(false);
      // Normal write still works and is atomic (no .tmp leftovers).
      await store.putObject('prefix/ok.txt', Buffer.from('ok'));
      expect(fs.readFileSync(path.join(dest, 'prefix', 'ok.txt'), 'utf8')).toBe(
        'ok',
      );
      expect(
        fs
          .readdirSync(path.join(dest, 'prefix'))
          .filter((f) => f.includes('.tmp-')),
      ).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});
