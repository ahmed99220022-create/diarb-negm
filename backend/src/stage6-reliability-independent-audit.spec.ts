// Stage6 independent reliability/ops/CI audit (2026-12-22),
// synthetic only: no real mail, no alert, no DB, no network.
// Pins the defects found on bfc02270 and fixed on this branch.
import { MailerService } from './mail/mailer.service';
import {
  bumpFencingToken,
  remainingDrainBudgetMs,
  resetDrainClockForTest,
} from './reliability';
import { FixedWindowLimiter } from './rate-limit-window';
import { SubscriptionSchedulerService } from './people/subscription-scheduler.service';

const OLD_FETCH = globalThis.fetch;
const ENV_KEYS = [
  'GMAIL_CLIENT_ID',
  'GMAIL_CLIENT_SECRET',
  'GMAIL_REFRESH_TOKEN',
  'MAIL_HOST',
  'SCHEDULER_MAX_CONCURRENT_LOCKS',
] as const;
const savedEnv: Record<string, string | undefined> = {};

function gmailMailer(sendStatus: number): MailerService {
  process.env.GMAIL_CLIENT_ID = 'synthetic-client';
  process.env.GMAIL_CLIENT_SECRET = 'synthetic-secret';
  process.env.GMAIL_REFRESH_TOKEN = 'synthetic-refresh';
  delete process.env.MAIL_HOST;
  globalThis.fetch = jest.fn((url: string) => {
    if (String(url).includes('oauth2.googleapis.com')) {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({ access_token: 'synthetic', expires_in: 3600 }),
      } as Response);
    }
    return Promise.resolve({
      ok: sendStatus < 300,
      status: sendStatus,
      json: () => Promise.resolve({}),
    } as Response);
  });
  return new MailerService(undefined);
}

beforeAll(() => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterAll(() => {
  globalThis.fetch = OLD_FETCH;
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  jest.restoreAllMocks();
});

describe('mail quota / outbox (stage6 audit)', () => {
  it('ambiguous 5xx: quota stays burned, notice NOT queued, no retry', async () => {
    const mailer = gmailMailer(500);
    await expect(
      mailer.sendNoticeEmail('a@example.com', 's', 'body', 'A'),
    ).rejects.toThrow();
    const priv = mailer as unknown as { sendLog: unknown[] };
    expect(priv.sendLog.length).toBe(1); // reservation kept
    expect(mailer.noticeOutboxSize()).toBe(0); // no duplicate retry
    // token refresh + exactly ONE send attempt (no ambiguous retry)
    const calls = (globalThis.fetch as unknown as jest.Mock).mock.calls.map(
      (c: unknown[]) => String(c[0]),
    );
    expect(calls.filter((u) => u.includes('messages/send'))).toHaveLength(1);
  });

  it('confirmed 4xx: quota released, notice queued once', async () => {
    const mailer = gmailMailer(400);
    await expect(
      mailer.sendNoticeEmail('b@example.com', 's', 'body', 'B'),
    ).rejects.toThrow();
    const priv = mailer as unknown as { sendLog: unknown[] };
    expect(priv.sendLog.length).toBe(0);
    expect(mailer.noticeOutboxSize()).toBe(1);
  });

  it('sendSeq ids are real numbers (was undeclared -> NaN)', async () => {
    const mailer = gmailMailer(200);
    await mailer.sendNoticeEmail('c@example.com', 's', 'body', 'C');
    const priv = mailer as unknown as {
      sendLog: Array<{ id?: number }>;
    };
    expect(priv.sendLog).toHaveLength(1);
    expect(Number.isFinite(priv.sendLog[0].id)).toBe(true);
  });

  it('outbox deferrals are bounded (quota wait cannot hold slot forever)', async () => {
    const mailer = gmailMailer(400);
    const priv = mailer as unknown as {
      noticeOutbox: Array<Record<string, unknown>>;
      failureLog: number[];
    };
    priv.noticeOutbox.push({
      email: 'd@example.com',
      subject: 's',
      text: 't',
      html: 'h',
      attempts: 0,
      nextAt: 0,
      dedupeKey: 'k-defer',
      deferrals: 288,
    });
    priv.failureLog = Array.from({ length: 500 }, () => Date.now());
    await mailer.flushNoticeOutbox(Date.now());
    expect(mailer.noticeOutboxSize()).toBe(0); // dropped, not requeued
  });

  it('drain waits for an in-flight timer flush (no false drained)', async () => {
    const mailer = gmailMailer(200);
    const priv = mailer as unknown as {
      noticeOutbox: Array<Record<string, unknown>>;
    };
    priv.noticeOutbox.push({
      email: 'e@example.com',
      subject: 's',
      text: 't',
      html: 'h',
      attempts: 0,
      nextAt: 0,
      dedupeKey: 'k-drain',
    });
    const flushing = mailer.flushNoticeOutbox(Date.now());
    const drained = await mailer.drainNoticeOutbox(5000);
    await flushing;
    expect(drained).toBe(true);
    expect(mailer.noticeOutboxSize()).toBe(0);
  });
});

describe('fencing bump (stage6 audit)', () => {
  it('42P01 stays tokenless null; other errors fail closed', async () => {
    await expect(
      bumpFencingToken(
        () =>
          Promise.reject(
            Object.assign(new Error('no table'), { code: '42P01' }),
          ),
        'x',
      ),
    ).resolves.toBeNull();
    await expect(
      bumpFencingToken(
        () =>
          Promise.reject(Object.assign(new Error('denied'), { code: '42501' })),
        'x',
      ),
    ).rejects.toThrow('denied');
  });

  it('a hung bump times out instead of holding the lock forever', async () => {
    await expect(
      bumpFencingToken(() => new Promise(() => undefined), 'x', 30),
    ).rejects.toThrow(/timed out/);
  });
});

describe('scheduler lock slots FIFO (stage6 audit)', () => {
  it('queued waiter is not jumped when the cap is raised', async () => {
    // Fencing union: shared resolver floor is 3 (1/2 raised), so
    // fill all 3 slots before queueing the waiter.
    process.env.SCHEDULER_MAX_CONCURRENT_LOCKS = '3';
    const svc = new SubscriptionSchedulerService(null as never, undefined);
    const priv = svc as unknown as {
      acquireLockSlot: () => Promise<() => void>;
    };
    const release1 = await priv.acquireLockSlot();
    const release2 = await priv.acquireLockSlot();
    const release3 = await priv.acquireLockSlot();
    let waiterGot = false;
    const waiter = priv.acquireLockSlot().then((r) => {
      waiterGot = true;
      return r;
    });
    process.env.SCHEDULER_MAX_CONCURRENT_LOCKS = '4';
    let jumperGot = false;
    const jumper = priv.acquireLockSlot().then((r) => {
      jumperGot = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 20));
    // Neither may proceed until the holder releases (FIFO), then
    // both are woken in order under the raised cap.
    expect(waiterGot).toBe(false);
    expect(jumperGot).toBe(false);
    release1();
    const [rw, rj] = await Promise.all([waiter, jumper]);
    expect(waiterGot && jumperGot).toBe(true);
    rw();
    rj();
    release2();
    release3();
    svc.stop();
  });
});

describe('limiter guards (stage6 audit)', () => {
  it('invalid window/limit never disables limiting', () => {
    const lim = new FixedWindowLimiter();
    expect(lim.hit('k', 1, 0, 1000)).toBe(true);
    expect(lim.hit('k', 1, 0, 1001)).toBe(false);
    expect(lim.hit('k2', Number.NaN, 60_000, 1000)).toBe(false);
    expect(lim.hit('k3', 0, 60_000, 1000)).toBe(false);
  });

  it('same key with a different window restarts that bucket', () => {
    const lim = new FixedWindowLimiter();
    expect(lim.hit('k', 1, 60_000, 1000)).toBe(true);
    expect(lim.hit('k', 1, 60_000, 2000)).toBe(false);
    expect(lim.hit('k', 1, 5_000, 2000)).toBe(true);
  });
});

describe('shutdown drain budget sharing (stage6 audit)', () => {
  it('sequential components share one budget, not one each', () => {
    resetDrainClockForTest();
    const env = { SHUTDOWN_DRAIN_TIMEOUT_MS: '25000' };
    expect(remainingDrainBudgetMs(env, 1_000_000)).toBe(25_000);
    expect(remainingDrainBudgetMs(env, 1_020_000)).toBe(5_000);
    expect(remainingDrainBudgetMs(env, 1_030_000)).toBe(0);
    resetDrainClockForTest();
  });
});
