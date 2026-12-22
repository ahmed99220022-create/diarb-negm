/* eslint-disable @typescript-eslint/require-await -- fake lock/fetch seams */
// Reliability gate 9 fix team (2026-12-21): targeted proof for
// P1-1..P1-6 + P2-1..P2-10. All synthetic: fake lock queries, fake
// fetch, env objects — no DB, no network, no real alert.
import * as fs from 'fs';
import * as path from 'path';
import {
  bumpFencingToken,
  clearExternalAlertDedupeForTest,
  createFencingContext,
  dedupeWindowFor,
  dispatchExternalAlert,
  externalAlertConfig,
  insertDedupedNotification,
  opsMetricsSnapshot,
  recordOpsOutcome,
  resetOpsMetricsForTest,
  resolveDrainTimeoutMs,
  sanitizeBoundedInt,
} from './reliability';
import {
  FixedWindowLimiter,
  globalRateLimitMiddleware,
} from './rate-limit-window';
import { distributedGlobalRateLimitMiddleware } from './scale/rate-limit-store';
import { HealthController } from './app.module';
import { resolveDbPoolConfig } from './scale/scale-config';
import { acquireBootLeaderLock } from './boot-leader';
import { withLeaderLock } from './scale/leader-lock';
import { EventEmitter } from 'events';
import { MailerService } from './mail/mailer.service';
import { BackupService } from './backup/backup.service';

const root = path.join(__dirname, '..', '..');
const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');

describe('P1-1 fencing context + heartbeat', () => {
  it('heartbeat death marks holder stale and aborts signal', async () => {
    jest.useFakeTimers();
    let fail = false;
    const ctx = createFencingContext({
      name: 't',
      fencingToken: 3,
      heartbeatMs: 1000,
      query: async () => {
        if (fail) throw new Error('conn dead');
        return { rows: [{ ok: 1 }] };
      },
    });
    expect(ctx.isCurrent()).toBe(true);
    fail = true;
    await jest.advanceTimersByTimeAsync(1000);
    expect(ctx.isCurrent()).toBe(false);
    expect(ctx.signal.aborted).toBe(true);
    expect(() => ctx.assertCurrent()).toThrow(/lost/);
    ctx.stop();
    jest.useRealTimers();
  });
  it('verifyCurrent rejects a superseded fencing token', async () => {
    const ctx = createFencingContext({
      name: 't',
      fencingToken: 3,
      heartbeatMs: 0,
      query: async () => ({ rows: [{ token: 4 }] }),
    });
    await expect(ctx.verifyCurrent()).rejects.toThrow(/fencing/);
    expect(ctx.isCurrent()).toBe(false);
    ctx.stop();
  });
  it('bumpFencingToken returns token, null pre-migration', async () => {
    await expect(
      bumpFencingToken(async () => ({ rows: [{ token: '7' }] }), 'x'),
    ).resolves.toBe(7);
    await expect(
      bumpFencingToken(async () => {
        throw Object.assign(new Error('no table'), { code: '42P01' });
      }, 'x'),
    ).resolves.toBeNull();
  });
  it('dedicated lock connection error event does not crash the process', async () => {
    // Chaos proof 2026-12-21: pg_terminate_backend on the dedicated
    // lock connection emitted pg 'error' with no query in flight;
    // unhandled, Node crashed the replica before heartbeat fencing.
    const emitter = new EventEmitter();
    const factory = () => ({
      connect: async () => undefined,
      query: async (sql: string) => ({
        rows: [
          sql.includes('try_advisory')
            ? { locked: true }
            : sql.includes('scheduler_fencing_tokens')
              ? { token: 1 }
              : { ok: 1 },
        ],
      }),
      end: async () => undefined,
      on: (event: 'error', listener: (err: Error) => void) => {
        emitter.on(event, listener);
      },
    });
    const r = await withLeaderLock(
      'proof-error-event',
      async (ctx) => {
        // Backend terminated mid-task: pg emits 'error' on the client.
        emitter.emit('error', new Error('terminating connection'));
        expect(ctx.isCurrent()).toBe(true); // heartbeat still fences
        return 'survived';
      },
      { url: 'postgres://x/y', factory, heartbeatMs: 60_000 },
    );
    expect(r).toEqual({ acquired: true, result: 'survived' });
    expect(emitter.listenerCount('error')).toBe(1);
  });
  it('scheduler passes ctx to tasks and asserts at commit points', () => {
    const src = read('backend/src/people/subscription-scheduler.service.ts');
    expect(src).toContain('createFencingContext({');
    expect(src).toContain('fn(ctx)');
    expect(src.match(/fencing commit point/g)?.length).toBeGreaterThanOrEqual(
      6,
    );
    expect(src).toContain('await ctx.verifyCurrent()');
  });
});

describe('P1-2 external alert channel (OFF by default, DB-independent)', () => {
  beforeEach(() => clearExternalAlertDedupeForTest());
  it('disabled without owner enable+https url; sends nothing', async () => {
    const fetchFn = jest.fn();
    await expect(
      dispatchExternalAlert(
        { type: 'scheduler_failure', dedupeKey: 'k' },
        { env: {}, fetchFn: fetchFn as never },
      ),
    ).resolves.toBe('disabled');
    expect(fetchFn).not.toHaveBeenCalled();
    expect(
      externalAlertConfig({
        OPS_ALERT_WEBHOOK_ENABLED: 'true',
        OPS_ALERT_WEBHOOK_URL: 'http://hooks.example.invalid/x',
      }).enabled,
    ).toBe(false);
  });
  it('enabled: allowlist payload, deduped, failure reported', async () => {
    const env = {
      OPS_ALERT_WEBHOOK_ENABLED: 'true',
      OPS_ALERT_WEBHOOK_URL: 'https://hooks.example.invalid/x',
    };
    const bodies: string[] = [];
    const fetchFn = jest.fn(async (_u: string, init: { body: string }) => {
      bodies.push(init.body);
      return { ok: true };
    });
    await expect(
      dispatchExternalAlert(
        { type: 'scheduler_failure', dedupeKey: 'k1', reasonCode: 'x' },
        { env, fetchFn: fetchFn as never, nowMs: 1000 },
      ),
    ).resolves.toBe('sent');
    await expect(
      dispatchExternalAlert(
        { type: 'scheduler_failure', dedupeKey: 'k1' },
        { env, fetchFn: fetchFn as never, nowMs: 2000 },
      ),
    ).resolves.toBe('deduped');
    expect(JSON.parse(bodies[0])).toEqual({
      type: 'scheduler_failure',
      dedupeKey: 'k1',
      reasonCode: 'x',
      at: new Date(1000).toISOString(),
    });
    const failFetch = jest.fn(async () => ({ ok: false }));
    await expect(
      dispatchExternalAlert(
        { type: 'backup_watchdog_failed', dedupeKey: 'k2' },
        { env, fetchFn: failFetch as never, nowMs: 3000 },
      ),
    ).resolves.toBe('failed');
  });
  it('scheduler + watchdog + unhandled paths dispatch externally', () => {
    expect(
      read('backend/src/people/subscription-scheduler.service.ts'),
    ).toContain("type: 'scheduler_failure'");
    expect(read('backend/src/backup/backup.service.ts')).toContain(
      "type: 'backup_watchdog_failed'",
    );
    expect(read('backend/src/main.ts')).toContain(
      "type: 'unhandled_rejection'",
    );
  });
});

describe('P1-3 honest health + uptime scheduler probe', () => {
  const old = { ...process.env };
  afterEach(() => {
    process.env = { ...old };
  });
  it('invalid scheduler switch is degraded, never ok', () => {
    process.env.SCHEDULER_ENABLED = 'maybe';
    const h = new HealthController().health();
    expect(h.scheduler).toBe('invalid');
    expect(h.status).toBe('degraded');
  });
  it('uptime workflow keyword-checks scheduler enabled', () => {
    const yml = read('.github/workflows/uptime.yml');
    expect(yml).toContain('backend-scheduler-enabled');
    expect(yml).toContain('\'"scheduler":"enabled"\'');
  });
});

describe('P1-4 distributed limiter: forged sub cannot burn victim budget', () => {
  it('user key includes IP', async () => {
    const keys: string[] = [];
    const store = {
      hit: (key: string) => {
        keys.push(key);
        return Promise.resolve(true);
      },
      // F4: hitWithRetry is a required RateLimitStore member since
      // the P1-2 branch; the double must implement the full store.
      hitWithRetry: (key: string) => {
        keys.push(key);
        return Promise.resolve({ allowed: true, retryAfterMs: 0 });
      },
      hitWithRetry: async (key: string) => {
        keys.push(key);
        return { allowed: true, retryAfterMs: 0 };
      },
    };
    const mw = distributedGlobalRateLimitMiddleware(store, {});
    const jwt = `x.${Buffer.from(JSON.stringify({ sub: 'victim' })).toString('base64url')}.y`;
    await new Promise<void>((resolve) => {
      mw(
        {
          path: '/vendors',
          method: 'GET',
          ip: '9.9.9.9',
          headers: { authorization: `Bearer ${jwt}` },
        },
        { set: () => undefined, status: () => ({ json: () => undefined }) },
        () => resolve(),
      );
    });
    expect(keys).toContain('u:9.9.9.9:victim');
    expect(keys).not.toContain('u:victim');
  });
});

describe('P2-1/P2-3 readiness + limiter mechanics', () => {
  it('/health/ready exempt from global limiter', () => {
    const mw = globalRateLimitMiddleware({ ipLimit: 1, userLimit: 1 });
    const run = (p: string) => {
      let nexted = false;
      mw(
        { path: p, method: 'GET', ip: '1.1.1.1', headers: {} },
        { set: () => undefined, status: () => ({ json: () => undefined }) },
        () => {
          nexted = true;
        },
      );
      return nexted;
    };
    expect(run('/vendors')).toBe(true);
    expect(run('/vendors')).toBe(false);
    expect(run('/health/ready')).toBe(true);
    expect(run('/health')).toBe(true);
  });
  it('sliding window: no 2x burst across boundary, real retry-after', () => {
    const lim = new FixedWindowLimiter(100);
    for (let i = 0; i < 10; i++)
      expect(lim.hit('k', 10, 60_000, 1000)).toBe(true);
    // Just after boundary the previous window still weighs ~full.
    const after = lim.hitWithRetry('k', 10, 60_000, 61_500);
    expect(after.allowed).toBe(false);
    expect(after.retryAfterMs).toBeGreaterThan(0);
    expect(after.retryAfterMs).toBeLessThan(60_000);
    // Two windows later the tail is gone.
    expect(lim.hit('k', 10, 60_000, 1000 + 121_000)).toBe(true);
  });
  it('full map: sweep throttled, new key refused not scanned per hit', () => {
    const lim = new FixedWindowLimiter(2);
    lim.hit('a', 5, 60_000, 1000);
    lim.hit('b', 5, 60_000, 1000);
    expect(lim.hit('c', 5, 60_000, 1000)).toBe(false);
    expect(lim.hit('d', 5, 60_000, 1100)).toBe(false);
    expect(lim.size).toBe(2);
  });
  it('ready ping uses DB-side statement timeout + shared in-flight', () => {
    const src = read('backend/src/app.module.ts');
    expect(src).toContain("SET LOCAL statement_timeout = '2000ms'");
    expect(src).toContain('readyInFlight is NOT');
  });
});

describe('P1-5/P2-4 mail retry/fallback/quota/caps', () => {
  const old = { ...process.env };
  afterEach(() => {
    process.env = { ...old };
    jest.restoreAllMocks();
  });
  it('caps sanitized: negative -> default, huge -> ceiling', () => {
    expect(sanitizeBoundedInt('-1', 200, 2000)).toBe(200);
    expect(sanitizeBoundedInt('999999', 450, 5000)).toBe(5000);
    expect(sanitizeBoundedInt('abc', 200, 2000)).toBe(200);
  });
  it('failed send does not burn quota; retry succeeds', async () => {
    process.env.GMAIL_CLIENT_ID = 'id';
    process.env.GMAIL_CLIENT_SECRET = 'secret';
    process.env.GMAIL_REFRESH_TOKEN = 'refresh';
    delete process.env.MAIL_HOST;
    process.env.MAIL_GLOBAL_HOUR_CAP = '1';
    process.env.MAIL_SEND_ATTEMPTS = '1';
    const svc = new MailerService();
    let sends = 0;
    const fetchMock = jest.fn(async (url: string) => {
      if (String(url).includes('oauth2'))
        return {
          ok: true,
          json: async () => ({ access_token: 'tok', expires_in: 3600 }),
        };
      sends += 1;
      // 400 = confirmed refusal (quota released). A 500 is ambiguous
      // (may have delivered) and now correctly keeps quota burned —
      // pinned in stage6-reliability-independent-audit.spec.ts.
      return { ok: sends > 1, status: sends > 1 ? 200 : 400 };
    });
    globalThis.fetch = fetchMock as never;
    await expect(
      svc.sendActivationCode('a@example.com', '123456', 'A'),
    ).rejects.toThrow();
    // Cap is 1/hour: if the failure had burned it, this would refuse.
    await expect(
      svc.sendActivationCode('a@example.com', '123456', 'A'),
    ).resolves.toMatchObject({ sent: true, transport: 'gmail-api' });
  });
  it('notice mail queues to bounded outbox on failure, codes do not', async () => {
    process.env.GMAIL_CLIENT_ID = 'id';
    process.env.GMAIL_CLIENT_SECRET = 'secret';
    process.env.GMAIL_REFRESH_TOKEN = 'refresh';
    delete process.env.MAIL_HOST;
    process.env.MAIL_SEND_ATTEMPTS = '1';
    const svc = new MailerService();
    globalThis.fetch = jest.fn(
      async (url: string) =>
        String(url).includes('oauth2')
          ? {
              ok: true,
              json: async () => ({ access_token: 'tok', expires_in: 3600 }),
            }
          : { ok: false, status: 400 }, // confirmed; ambiguous 5xx must NOT queue (stage6 spec)
    ) as never;
    await expect(
      svc.sendNoticeEmail('a@example.com', 's', 'body', 'A'),
    ).rejects.toThrow();
    expect(svc.noticeOutboxSize()).toBe(1);
    await expect(
      svc.sendActivationCode('a@example.com', '123456', 'A'),
    ).rejects.toThrow();
    expect(svc.noticeOutboxSize()).toBe(1);
  });
});

describe('P1-6/P2-8 shutdown drain + queue close caller', () => {
  it('drain budget bounded + proportional', () => {
    expect(resolveDrainTimeoutMs({})).toBe(25_000);
    expect(resolveDrainTimeoutMs({ SHUTDOWN_DRAIN_TIMEOUT_MS: '999999' })).toBe(
      110_000,
    );
    expect(resolveDrainTimeoutMs({ SHUTDOWN_DRAIN_TIMEOUT_MS: '-5' })).toBe(
      25_000,
    );
  });
  it('push module closes queue and bounds direct concurrency', () => {
    const src = read('backend/src/push/push.module.ts');
    expect(src).toContain('this.queue.close()');
    expect(src).toContain('PUSH_DIRECT_CONCURRENCY');
    expect(read('backend/src/main.ts')).toContain(
      "process.once('SIGTERM', stopWatchdog)",
    );
  });
});

describe('P2-2/P2-9 ops metrics', () => {
  it('ages null before first run, counted after', () => {
    resetOpsMetricsForTest();
    expect(
      opsMetricsSnapshot('mail', 10_000).last_success_age_seconds,
    ).toBeNull();
    recordOpsOutcome('mail', true, 5000);
    recordOpsOutcome('mail', false, 8000);
    const snap = opsMetricsSnapshot('mail', 10_000);
    expect(snap.success_total).toBe(1);
    expect(snap.failure_total).toBe(1);
    expect(snap.last_success_age_seconds).toBe(5);
    expect(snap.last_failure_age_seconds).toBe(2);
  });
  it('main registers ops gauges', () => {
    expect(read('backend/src/main.ts')).toContain(
      'opsMetricsSnapshot(surface)',
    );
  });
});

describe('P2-5 watchdog overlap guard', () => {
  it('second tick while first runs returns already-running', async () => {
    const svc = new BackupService({ query: jest.fn() } as never);
    process.env.PLATFORM_BACKUP_ENABLED = 'maybe';
    // config-invalid path dispatches alert (external OFF, DB bell
    // would need ds) — stub dispatch by making ds.query hang.
    let release!: (v: unknown[]) => void;
    const gate = new Promise<unknown[]>((r) => {
      release = r;
    });
    (svc as unknown as { ds: unknown }).ds = {
      query: () => gate,
      createQueryRunner: () => {
        throw new Error('no');
      },
    };
    const first = svc.watchdogTick(new Date());
    await expect(svc.watchdogTick(new Date())).resolves.toBe('already-running');
    release([]);
    await expect(first).resolves.toBe('config-invalid');
    delete process.env.PLATFORM_BACKUP_ENABLED;
  });
});

describe('P2-6 boot leader heartbeat + statement timeout', () => {
  it('acquired gate exposes isCurrent, config bounds lock query', async () => {
    const client = {
      connect: async () => undefined,
      query: async (sql: string) =>
        sql.includes('pg_try_advisory_lock')
          ? { rows: [{ locked: true }] }
          : { rows: [{ unlocked: true, ok: 1 }] },
      end: async () => undefined,
    };
    const gate = await acquireBootLeaderLock({
      env: { DATABASE_URL: 'postgres://u:p@localhost:5432/db' },
      factory: () => client,
    });
    expect(gate.runBootWork).toBe(true);
    expect(gate.isCurrent()).toBe(true);
    await gate.release();
    expect(read('backend/src/boot-leader.ts')).toContain(
      'statement_timeout: 10000',
    );
    expect(read('backend/src/main.ts')).toContain('setBootLeaderState(');
  });
});

describe('P2-7 pool budget per-replica reserves', () => {
  it('boot+raw reserves scale with replicas', () => {
    const pool = resolveDbPoolConfig({
      DB_REPLICAS: '3',
      DB_POOL_MAX: '10',
      DB_POOL_CEILING: '100',
    });
    expect(pool.budget.bootReserve).toBe(3);
    expect(pool.budget.rawClientReserve).toBe(3);
    expect(pool.budget.total).toBe(36);
  });
});

describe('P2-10 dedupe unique index + weekly window', () => {
  it('insert uses ON CONFLICT with window; duplicate returns false', async () => {
    const seen: string[] = [];
    // Reliability8: sliding-window SELECT first, then atomic insert.
    const query = async (sql: string) => {
      seen.push(sql);
      if (sql.trimStart().startsWith('SELECT'))
        return { rows: seen.length > 2 ? [{ '?column?': 1 }] : [] };
      return { rows: [{ id: '1' }] };
    };
    const n = {
      userId: 'u',
      type: 't',
      titleAr: 'a',
      bodyAr: 'b',
      dedupeKey: 'k',
      nowMs: 1_700_000_000_000,
    };
    await expect(insertDedupedNotification(query, n)).resolves.toBe(true);
    await expect(insertDedupedNotification(query, n)).resolves.toBe(false);
    expect(seen[1]).toContain('ON CONFLICT');
    expect(dedupeWindowFor(1_700_000_000_000)).toBe(
      Math.floor(1_700_000_000_000 / (7 * 24 * 3600_000)),
    );
  });
  it('migration creates partial unique index + RLS, in run-all chain', () => {
    const sql = read('backend/migrations/reliability7-20261221.sql');
    expect(sql).toContain(
      'CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "UQ_notifications_dedupe_window"',
    );
    expect(sql).toContain('ENABLE ROW LEVEL SECURITY');
    expect(read('backend/migrations/run-all.sh')).toContain(
      'reliability7-20261221.sql',
    );
  });
});
