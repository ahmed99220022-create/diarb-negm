// Reliability8 (2026-12-22) — BEHAVIORAL tests for the adv8
// reliability findings. No source-string assertions (P2-12):
// every test drives the real code with fake services/timers.
jest.mock('./people/people.module', () => ({
  PeopleService: class MockPeopleService {},
}));
import {
  bumpFencingToken,
  clearExternalAlertDedupeForTest,
  createFencingContext,
  dispatchExternalAlert,
  flushExternalAlerts,
  insertDedupedNotification,
  opsMetricsSnapshot,
  pendingExternalAlertCount,
  resetOpsMetricsForTest,
  type FencingContext,
} from './reliability';
import { MailerService } from './mail/mailer.service';
import { FixedWindowLimiter, boundRateLimitKey } from './rate-limit-window';
import {
  RedisRateLimitStore,
  distributedGlobalRateLimitMiddleware,
} from './scale/rate-limit-store';
import {
  SubscriptionSchedulerService,
  schedulerTaskResultFailed,
} from './people/subscription-scheduler.service';
import type { PeopleService } from './people/people.module';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('P1-1 fencing: heartbeat deadline, single-flight, tx verify, bump', () => {
  it('half-open heartbeat query times out and marks holder stale', async () => {
    jest.useFakeTimers();
    const ctx = createFencingContext({
      name: 't',
      fencingToken: 1,
      heartbeatMs: 1000,
      probeTimeoutMs: 100,
      query: () => new Promise(() => undefined), // never answers
    });
    await jest.advanceTimersByTimeAsync(1000);
    expect(ctx.isCurrent()).toBe(true); // probe in flight
    await jest.advanceTimersByTimeAsync(150);
    expect(ctx.isCurrent()).toBe(false);
    expect(ctx.signal.aborted).toBe(true);
    ctx.stop();
    jest.useRealTimers();
  });
  it('heartbeat probes never overlap (single-flight)', async () => {
    jest.useFakeTimers();
    let calls = 0;
    let release: (v: { rows: Array<Record<string, unknown>> }) => void = () =>
      undefined;
    const ctx = createFencingContext({
      name: 't',
      fencingToken: 1,
      heartbeatMs: 1000,
      probeTimeoutMs: 60_000,
      query: () => {
        calls += 1;
        return new Promise((resolve) => {
          release = resolve;
        });
      },
    });
    await jest.advanceTimersByTimeAsync(3500);
    expect(calls).toBe(1);
    release({ rows: [{ ok: 1 }] });
    await jest.advanceTimersByTimeAsync(1000);
    expect(calls).toBe(2);
    ctx.stop();
    jest.useRealTimers();
  });
  it('verifyInTransaction locks token row FOR SHARE and rejects superseded', async () => {
    const seen: string[] = [];
    const ctx = createFencingContext({
      name: 'job',
      fencingToken: 3,
      heartbeatMs: 0,
      query: () => Promise.resolve({ rows: [{ ok: 1 }] }),
    });
    await expect(
      ctx.verifyInTransaction((sql) => {
        seen.push(sql);
        return Promise.resolve({ rows: [{ token: 4 }] });
      }),
    ).rejects.toThrow(/fencing token/);
    expect(seen[0]).toContain('FOR SHARE');
    expect(ctx.isCurrent()).toBe(false);
    ctx.stop();
  });
  it('verifyInTransaction is a no-op pre-migration (42P01)', async () => {
    const ctx = createFencingContext({
      name: 'job',
      fencingToken: 3,
      heartbeatMs: 0,
      query: () => Promise.resolve({ rows: [{ ok: 1 }] }),
    });
    await expect(
      ctx.verifyInTransaction(() =>
        Promise.reject(Object.assign(new Error('no table'), { code: '42P01' })),
      ),
    ).resolves.toBeUndefined();
    expect(ctx.isCurrent()).toBe(true);
    ctx.stop();
  });
  it('bump: missing table silent null, other failure loud + fail-closed (stage6 audit)', async () => {
    const errSpy = jest
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    await expect(
      bumpFencingToken(
        () =>
          Promise.reject(
            Object.assign(new Error('no table'), { code: '42P01' }),
          ),
        'x',
      ),
    ).resolves.toBeNull();
    expect(errSpy).not.toHaveBeenCalled();
    await expect(
      bumpFencingToken(
        () =>
          Promise.reject(
            Object.assign(new Error('permission denied'), {
              code: '42501',
            }),
          ),
        'x',
      ),
    ).rejects.toThrow('permission denied');
    expect(errSpy).toHaveBeenCalled();
    errSpy.mockRestore();
  });
  it('registered exclusive tasks receive ctx and outcome is labelled', async () => {
    resetOpsMetricsForTest();
    const svc = new SubscriptionSchedulerService(
      null as unknown as PeopleService,
    );
    let seenCtx: FencingContext | null = null;
    svc.registerIntervalTask(
      'ctx-probe',
      (ctx) => {
        seenCtx = ctx;
        ctx.assertCurrent();
        return Promise.resolve({ errors: ['one item failed'] });
      },
      60_000,
    );
    svc.start();
    await sleep(150);
    svc.stop();
    expect(seenCtx).not.toBeNull();
    expect(typeof seenCtx!.assertCurrent).toBe('function');
    // P2-11: swallowed per-item errors = failure, labelled by task.
    const snap = opsMetricsSnapshot('scheduler', Date.now(), 'ctx-probe');
    expect(snap.failure_total).toBe(1);
    expect(snap.success_total).toBe(0);
  });
  it('schedulerTaskResultFailed detects swallowed errors', () => {
    expect(schedulerTaskResultFailed({ errors: ['x'] })).toBe(true);
    expect(schedulerTaskResultFailed({ failed: ['y'] })).toBe(true);
    expect(schedulerTaskResultFailed({ errors: [] })).toBe(false);
    expect(schedulerTaskResultFailed('created')).toBe(false);
    expect(schedulerTaskResultFailed(null)).toBe(false);
  });
});

describe('P2-2 external alert retry queue + flush + 1h success dedupe', () => {
  const env = {
    OPS_ALERT_WEBHOOK_ENABLED: 'true',
    OPS_ALERT_WEBHOOK_URL: 'https://hooks.example.invalid/x',
  };
  beforeEach(() => clearExternalAlertDedupeForTest());
  it('failed delivery retries in background and flush waits for it', async () => {
    let calls = 0;
    const fetchFn = jest.fn(() => {
      calls += 1;
      return Promise.resolve({ ok: calls >= 2 });
    });
    await expect(
      dispatchExternalAlert(
        { type: 'scheduler_failure', dedupeKey: 'r1' },
        { env, fetchFn: fetchFn as never, retryDelaysMs: [5] },
      ),
    ).resolves.toBe('failed');
    expect(pendingExternalAlertCount()).toBe(1);
    await expect(flushExternalAlerts(2000)).resolves.toBe(true);
    expect(calls).toBe(2);
    expect(pendingExternalAlertCount()).toBe(0);
    // Success dedupes for 1h, then re-escalates (not 24h).
    await expect(
      dispatchExternalAlert(
        { type: 'scheduler_failure', dedupeKey: 'r1' },
        { env, fetchFn: fetchFn as never, retryDelaysMs: [5] },
      ),
    ).resolves.toBe('deduped');
    await expect(
      dispatchExternalAlert(
        { type: 'scheduler_failure', dedupeKey: 'r1' },
        {
          env,
          fetchFn: fetchFn as never,
          retryDelaysMs: [5],
          nowMs: Date.now() + 3600_001,
        },
      ),
    ).resolves.toBe('sent');
  });
});

describe('P2-9 dedupe sliding window', () => {
  it('recent row (incl. legacy) suppresses insert', async () => {
    const queries: string[] = [];
    const inserted = await insertDedupedNotification(
      (sql) => {
        queries.push(sql);
        return Promise.resolve({ rows: [{ '?column?': 1 }] });
      },
      {
        userId: 'u1',
        type: 'scheduler_failure',
        titleAr: 't',
        bodyAr: 'b',
        dedupeKey: 'k',
      },
    );
    expect(inserted).toBe(false);
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain("interval '7 days'");
  });
});

describe('P2-4 in-process limiter', () => {
  it('rejected hits do not poison the next window', () => {
    const lim = new FixedWindowLimiter();
    expect(lim.hit('k', 2, 1000, 0)).toBe(true);
    expect(lim.hit('k', 2, 1000, 0)).toBe(true);
    for (let i = 0; i < 50; i++) expect(lim.hit('k', 2, 1000, 0)).toBe(false);
    // Next window: tail = 2 (only allowed), decays; at +500ms
    // effective = 2*0.5+1 = 2 -> allowed.
    expect(lim.hit('k', 2, 1000, 1500)).toBe(true);
  });
  it('retry-after solves the weighted window', () => {
    const lim = new FixedWindowLimiter();
    expect(lim.hitWithRetry('k', 1, 1000, 0).allowed).toBe(true);
    const r = lim.hitWithRetry('k', 1, 1000, 0);
    expect(r.allowed).toBe(false);
    expect(r.retryAfterMs).toBe(2000); // window + tail decay
    expect(lim.hit('k', 1, 1000, 2000)).toBe(true);
  });
  it('huge keys are hashed to bounded length', () => {
    const long = `u:1.2.3.4:${'x'.repeat(5000)}`;
    expect(boundRateLimitKey(long).length).toBeLessThanOrEqual(160);
    expect(boundRateLimitKey('ip:1.2.3.4')).toBe('ip:1.2.3.4');
  });
});

describe('P2-5 redis sliding limiter store + middleware retry-after', () => {
  it('store returns allowed/retry from the Lua verdict', async () => {
    const redis = {
      command: jest.fn(() => Promise.resolve([0, 1500])),
    };
    const store = new RedisRateLimitStore(redis as never);
    await expect(store.hitWithRetry('ip:1', 10, 60_000)).resolves.toEqual({
      allowed: false,
      retryAfterMs: 1500,
    });
    // limit is passed to the script (check-before-increment)
    expect(redis.command.mock.calls[0]).toContain(10);
  });
  it('middleware Retry-After uses the store verdict, not fixed 60', async () => {
    const store = {
      hit: () => Promise.resolve(false),
      hitWithRetry: () =>
        Promise.resolve({ allowed: false, retryAfterMs: 2500 }),
    };
    const mw = distributedGlobalRateLimitMiddleware(store, {
      windowMs: 60_000,
    });
    const headers: Record<string, string> = {};
    let status = 0;
    mw(
      { path: '/x', method: 'GET', ip: '1.2.3.4', headers: {} },
      {
        set: (k: string, v: string) => {
          headers[k] = v;
        },
        status: (c: number) => {
          status = c;
          return { json: () => undefined };
        },
      },
      () => undefined,
    );
    await sleep(20);
    expect(status).toBe(429);
    expect(headers['Retry-After']).toBe('3');
  });
});

describe('P1-2/P2-6/P2-7 mail deadline, circuit, caps, token, outbox', () => {
  const oldEnv = { ...process.env };
  const oldFetch = globalThis.fetch;
  const gmailEnv = () => {
    process.env.GMAIL_CLIENT_ID = 'id';
    process.env.GMAIL_CLIENT_SECRET = 'secret';
    process.env.GMAIL_REFRESH_TOKEN = 'refresh';
    delete process.env.MAIL_HOST;
  };
  afterEach(() => {
    process.env = { ...oldEnv };
    globalThis.fetch = oldFetch;
  });
  const tokenOk = {
    ok: true,
    status: 200,
    json: () => Promise.resolve({ access_token: 'tok', expires_in: 3600 }),
  };

  it('total deadline bounds a hanging provider; ambiguous timeout not retried', async () => {
    gmailEnv();
    process.env.MAIL_SEND_DEADLINE_MS = '1000';
    process.env.MAIL_SEND_ATTEMPTS = '3';
    let sends = 0;
    globalThis.fetch = jest.fn(
      (url: string, init?: { signal?: AbortSignal }) => {
        if (String(url).includes('oauth2')) return Promise.resolve(tokenOk);
        sends += 1;
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const e = new Error('aborted');
            e.name = 'AbortError';
            reject(e);
          });
        });
      },
    ) as never;
    const svc = new MailerService();
    const started = Date.now();
    await expect(
      svc.sendActivationCode('a@example.com', '123456', 'A'),
    ).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(2500);
    expect(sends).toBe(1); // no duplicate-risk retry after timeout
  });

  it('circuit breaker fails fast after repeated provider failures', async () => {
    gmailEnv();
    process.env.MAIL_SEND_ATTEMPTS = '1';
    process.env.MAIL_CIRCUIT_THRESHOLD = '2';
    process.env.MAIL_CIRCUIT_OPEN_MS = '60000';
    let sends = 0;
    globalThis.fetch = jest.fn((url: string) => {
      if (String(url).includes('oauth2')) return Promise.resolve(tokenOk);
      sends += 1;
      return Promise.resolve({ ok: false, status: 500 });
    }) as never;
    const svc = new MailerService();
    await expect(
      svc.sendActivationCode('a@example.com', '1', 'A'),
    ).rejects.toThrow();
    await expect(
      svc.sendActivationCode('a@example.com', '1', 'A'),
    ).rejects.toThrow();
    expect(sends).toBe(2);
    await expect(
      svc.sendActivationCode('a@example.com', '1', 'A'),
    ).rejects.toThrow();
    expect(sends).toBe(2); // circuit open: provider untouched
  });

  it('failed-attempt cap refuses further sends', async () => {
    gmailEnv();
    process.env.MAIL_SEND_ATTEMPTS = '1';
    process.env.MAIL_CIRCUIT_THRESHOLD = '50';
    process.env.MAIL_FAILURE_HOUR_CAP = '1';
    let sends = 0;
    globalThis.fetch = jest.fn((url: string) => {
      if (String(url).includes('oauth2')) return Promise.resolve(tokenOk);
      sends += 1;
      return Promise.resolve({ ok: false, status: 500 });
    }) as never;
    const svc = new MailerService();
    await expect(
      svc.sendActivationCode('a@example.com', '1', 'A'),
    ).rejects.toThrow();
    await expect(
      svc.sendActivationCode('b@example.com', '1', 'B'),
    ).rejects.toThrow();
    expect(sends).toBe(1);
  });

  it('concurrency semaphore bounds simultaneous provider sends', async () => {
    gmailEnv();
    process.env.MAIL_SEND_CONCURRENCY = '1';
    let active = 0;
    let maxActive = 0;
    globalThis.fetch = jest.fn(async (url: string) => {
      if (String(url).includes('oauth2')) return tokenOk;
      active += 1;
      maxActive = Math.max(maxActive, active);
      await sleep(60);
      active -= 1;
      return { ok: true, status: 200 };
    }) as never;
    const svc = new MailerService();
    await Promise.all([
      svc.sendActivationCode('a@example.com', '1', 'A'),
      svc.sendActivationCode('b@example.com', '1', 'B'),
      svc.sendActivationCode('c@example.com', '1', 'C'),
    ]);
    expect(maxActive).toBe(1);
  });

  it('gmail token refresh is single-flight under a wave', async () => {
    gmailEnv();
    let tokenCalls = 0;
    globalThis.fetch = jest.fn(async (url: string) => {
      if (String(url).includes('oauth2')) {
        tokenCalls += 1;
        await sleep(50);
        return tokenOk;
      }
      return { ok: true, status: 200 };
    }) as never;
    const svc = new MailerService();
    await Promise.all([
      svc.sendActivationCode('a@example.com', '1', 'A'),
      svc.sendActivationCode('b@example.com', '1', 'B'),
      svc.sendActivationCode('c@example.com', '1', 'C'),
    ]);
    expect(tokenCalls).toBe(1);
  });

  it('401 invalidates cached token and refreshes once', async () => {
    gmailEnv();
    process.env.MAIL_SEND_ATTEMPTS = '1';
    let tokenCalls = 0;
    let sends = 0;
    globalThis.fetch = jest.fn((url: string) => {
      if (String(url).includes('oauth2')) {
        tokenCalls += 1;
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              access_token: `tok${tokenCalls}`,
              expires_in: 3600,
            }),
        });
      }
      sends += 1;
      return Promise.resolve(
        sends === 1 ? { ok: false, status: 401 } : { ok: true, status: 200 },
      );
    }) as never;
    const svc = new MailerService();
    await expect(
      svc.sendActivationCode('a@example.com', '1', 'A'),
    ).resolves.toMatchObject({ sent: true });
    expect(tokenCalls).toBe(2);
    expect(sends).toBe(2);
  });

  it('notice outbox dedupes, flushes single-flight, respects quota', async () => {
    gmailEnv();
    process.env.MAIL_SEND_ATTEMPTS = '1';
    process.env.MAIL_CIRCUIT_THRESHOLD = '50';
    let fail = true;
    let sends = 0;
    globalThis.fetch = jest.fn((url: string) => {
      if (String(url).includes('oauth2')) return Promise.resolve(tokenOk);
      sends += 1;
      // 400 = confirmed refusal: queues. (500 ambiguous no longer
      // queues — stage6 audit, pinned in its own spec.)
      return Promise.resolve(
        fail ? { ok: false, status: 400 } : { ok: true, status: 200 },
      );
    }) as never;
    const svc = new MailerService();
    await expect(
      svc.sendNoticeEmail('a@example.com', 's', 'body', 'A'),
    ).rejects.toThrow();
    await expect(
      svc.sendNoticeEmail('a@example.com', 's', 'body', 'A'),
    ).rejects.toThrow();
    expect(svc.noticeOutboxSize()).toBe(1); // deduped
    fail = false;
    const before = sends;
    await Promise.all([
      svc.flushNoticeOutbox(Date.now() + 60_000),
      svc.flushNoticeOutbox(Date.now() + 60_000),
    ]);
    expect(svc.noticeOutboxSize()).toBe(0);
    expect(sends - before).toBe(1); // single-flight flush
  });
});
