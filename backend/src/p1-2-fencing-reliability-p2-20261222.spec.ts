// P1-2 fencing + remaining reliability P2 (stage5 audit
// 2026-12-22): exclusive-task ctx threaded into commerce/finance/
// recurring/backup/audit loops and boot steps; Redis limiter
// sliding (OFF by default); per-attempt mail quota; notice-outbox
// shutdown drain; catalog sweep lock/guard; OPS webhook prod gate;
// readiness ping bounded incl. connect. Synthetic only — no real
// alert/mail/Redis is touched.
import * as fs from 'fs';
import * as path from 'path';
import { externalAlertConfig } from './reliability';
import { assertProductionConfig } from './prod-env';
import {
  RedisRateLimitStore,
  SLIDING_WINDOW_LUA,
} from './scale/rate-limit-store';
import { MailerService, isAmbiguousMailSendError } from './mail/mailer.service';
import type { RedisRespClient } from './scale/redis-resp';

const read = (rel: string) =>
  fs.readFileSync(path.join(__dirname, rel), 'utf8');

describe('P1-2 fencing wiring (source pins)', () => {
  it('main threads ctx into every exclusive registration', () => {
    const main = read('main.ts');
    for (const pin of [
      "registerDailyTask('expire-stale-bookings', (ctx)",
      "registerDailyTask('check-recurring-expense-reminders', (ctx)",
      '(ctx) => commerce.sweepStaleOrders(new Date(), ctx)',
      '(ctx) => recurring.sweep(new Date(), ctx)',
      '(ctx) => backupSvc.nightlyTick(new Date(), ctx)',
      'runAuditChainVerification(app.get(DataSource), new Date(), { ctx })',
      '(ctx) => financeSvc2.runScheduledFinanceChecks(ctx)',
    ])
      expect(main).toContain(pin);
    // No exclusive registration left ignoring ctx.
    expect(main).not.toContain('() => commerce.sweepStaleOrders()');
    expect(main).not.toContain('() => recurring.sweep()');
    expect(main).not.toContain('() => financeSvc2.runScheduledFinanceChecks()');
  });
  it('loops assert fencing and never swallow lock loss', () => {
    const commerce = read('commerce/commerce.module.ts');
    expect(commerce).toContain('ctx?: FencingGuard');
    expect(commerce.match(/ctx\?\.assertCurrent\(\)/g)?.length).toBeGreaterThanOrEqual(5);
    expect(commerce).toContain('if (ctx && !ctx.isCurrent()) throw e;');
    const finance = read('finance/finance.module.ts');
    expect(finance.match(/ctx\?\.assertCurrent\(\)/g)?.length).toBeGreaterThanOrEqual(6);
    const recurring = read('recurring/recurring.service.ts');
    expect(recurring.match(/ctx\?\.assertCurrent\(\)/g)?.length).toBeGreaterThanOrEqual(4);
    expect(recurring).toContain('if (ctx && !ctx.isCurrent()) throw e;');
  });
  it('boot work re-checks leadership before every block', () => {
    const main = read('main.ts');
    expect(main.match(/bootWorkAllowed\(\)/g)?.length).toBeGreaterThanOrEqual(20);
    expect(main).toContain('lock lost during boot work');
    const boot = read('boot-leader.ts');
    expect(boot).toContain('assertCurrent: () => ctx.assertCurrent()');
  });
  it('catalog sweep is locked, single-flight, scheduler-gated, CAS', () => {
    const catalog = read('catalog/catalog.module.ts');
    expect(catalog).toContain('pg_try_advisory_xact_lock');
    expect(catalog).toContain('catalogSweepRunning');
    expect(catalog).toContain('parseOpsBool(process.env.SCHEDULER_ENABLED)');
    expect(catalog).toContain('clearTimeout(this.aiSweepFirstTimer)');
    expect(catalog).toContain('IS NOT DISTINCT FROM');
    expect(catalog).not.toContain('await this.products.save(p)');
  });
  it('readiness ping is bounded including connect (P2-9)', () => {
    const app = read('app.module.ts');
    expect(app).toContain('P2-9: the ping itself is time-bounded');
    expect(app).toContain('if (this.readyInFlight === ping)');
  });
});

describe('P2-8 OPS webhook pair integrity + prod gate', () => {
  it('never mixes OPS url with BACKUP enable', () => {
    expect(
      externalAlertConfig({
        OPS_ALERT_WEBHOOK_URL: 'https://hooks.example.invalid/ops',
        BACKUP_ALERT_WEBHOOK_ENABLED: 'true',
      }).enabled,
    ).toBe(false);
    expect(
      externalAlertConfig({
        BACKUP_ALERT_WEBHOOK_ENABLED: 'true',
        BACKUP_ALERT_WEBHOOK_URL: 'https://hooks.example.invalid/backup',
        OPS_ALERT_WEBHOOK_URL: 'https://hooks.example.invalid/ops',
      }),
    ).toEqual({
      enabled: true,
      url: 'https://hooks.example.invalid/backup',
    });
  });
  it('credential/internal urls stay disabled; OFF stays OFF', () => {
    expect(externalAlertConfig({}).enabled).toBe(false);
    expect(
      externalAlertConfig({
        OPS_ALERT_WEBHOOK_ENABLED: 'true',
        OPS_ALERT_WEBHOOK_URL: 'https://user:pass@hooks.example.invalid/x',
      }).enabled,
    ).toBe(false);
    expect(
      externalAlertConfig({
        OPS_ALERT_WEBHOOK_ENABLED: 'true',
        OPS_ALERT_WEBHOOK_URL: 'https://10.0.0.5/x',
      }).enabled,
    ).toBe(false);
    expect(
      externalAlertConfig({
        OPS_ALERT_WEBHOOK_ENABLED: 'false',
        OPS_ALERT_WEBHOOK_URL: 'https://hooks.example.invalid/x',
        BACKUP_ALERT_WEBHOOK_ENABLED: 'true',
        BACKUP_ALERT_WEBHOOK_URL: 'https://hooks.example.invalid/b',
      }).enabled,
    ).toBe(false);
  });
  it('prod-env refuses OPS webhook with credential/internal url', () => {
    const valid = {
      NODE_ENV: 'production',
      PLATFORM_BACKUP_ENABLED: 'true',
      BACKUP_ENCRYPTION_REQUIRED: 'true',
      BACKUP_ENCRYPTION_KEY: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa=',
      JWT_SECRET: 'synthetic-test-only-0123456789abcdefXYZ!',
      DATABASE_URL: 'postgres://u:p@db.example.invalid:5432/db',
      GMAIL_CLIENT_ID: 'a',
      GMAIL_CLIENT_SECRET: 'b',
      GMAIL_REFRESH_TOKEN: 'c',
    };
    expect(() =>
      assertProductionConfig({
        ...valid,
        OPS_ALERT_WEBHOOK_ENABLED: 'true',
        OPS_ALERT_WEBHOOK_URL: 'https://user:pass@hooks.example.invalid/x',
      }),
    ).toThrow(/OPS_ALERT_WEBHOOK_URL/);
    expect(() =>
      assertProductionConfig({
        ...valid,
        OPS_ALERT_WEBHOOK_ENABLED: 'true',
        OPS_ALERT_WEBHOOK_URL: 'https://hooks.example.invalid/x',
      }),
    ).not.toThrow();
  });
});

describe('P2-4 Redis sliding limiter (still OFF by default)', () => {
  it('lua mirrors weighted sliding: prev decays, denied uncounted', () => {
    expect(SLIDING_WINDOW_LUA).toContain('dn-rl-sliding');
    expect(SLIDING_WINDOW_LUA).toContain('prev * frac + count + 1');
    expect(SLIDING_WINDOW_LUA).not.toContain('INCR');
  });
  it('denied reply carries honest retry; malformed falls back', async () => {
    const denied = new RedisRateLimitStore({
      command: async () => [0, 1234],
    } as unknown as RedisRespClient);
    await expect(denied.hitWithRetry('ip:1', 10, 60_000)).resolves.toEqual({
      allowed: false,
      retryAfterMs: 1234,
    });
    const broken = new RedisRateLimitStore({
      command: async () => 'garbage',
    } as unknown as RedisRespClient);
    await expect(broken.hit('ip:1', 10, 60_000)).resolves.toBe(true);
  });
});

describe('P2-5/P2-6 mail per-attempt quota + shutdown drain', () => {
  const old = { ...process.env };
  afterEach(() => {
    process.env = { ...old };
  });
  function mailerWith(send: () => Promise<void>) {
    delete process.env.MAIL_HOST;
    process.env.MAIL_SEND_ATTEMPTS = '2';
    const svc = new MailerService(undefined);
    const anySvc = svc as unknown as Record<string, unknown>;
    anySvc.isGmailApi = () => true;
    anySvc.sendViaGmailApi = send;
    return svc;
  }
  const sendLogLen = (svc: MailerService) =>
    (svc as unknown as { sendLog: unknown[] }).sendLog.length;

  it('ambiguous failure keeps its slot; success counts its own', async () => {
    let calls = 0;
    const svc = mailerWith(async () => {
      calls++;
      if (calls === 1) throw new Error('Gmail API request timed out after 15s');
    });
    await svc.sendNoticeEmail('a@example.invalid', 's', 't', 'A');
    expect(calls).toBe(2);
    expect(sendLogLen(svc)).toBe(2);
  });
  it('definitive failure releases its slot', async () => {
    let calls = 0;
    const svc = mailerWith(async () => {
      calls++;
      if (calls === 1) throw new Error('invalid_grant: token revoked');
    });
    await svc.sendNoticeEmail('a@example.invalid', 's', 't', 'A');
    expect(calls).toBe(2);
    expect(sendLogLen(svc)).toBe(1);
  });
  it('cap stops retries: second attempt never sends uncounted', async () => {
    process.env.MAIL_GLOBAL_HOUR_CAP = '1';
    let calls = 0;
    const svc = mailerWith(async () => {
      calls++;
      throw new Error('socket hang up');
    });
    await expect(
      svc.sendNoticeEmail('a@example.invalid', 's', 't', 'A'),
    ).rejects.toThrow();
    expect(calls).toBe(1);
  });
  it('ambiguous classifier', () => {
    expect(isAmbiguousMailSendError(new Error('request timed out'))).toBe(true);
    expect(isAmbiguousMailSendError(new Error('invalid_grant'))).toBe(false);
  });
  it('onModuleDestroy drains pending notices and refuses new queueing', async () => {
    let calls = 0;
    const svc = mailerWith(async () => {
      calls++;
      if (calls <= 2) throw new Error('invalid_grant');
    });
    await expect(
      svc.sendNoticeEmail('a@example.invalid', 's', 't', 'A'),
    ).rejects.toThrow();
    expect(svc.noticeOutboxSize()).toBe(1);
    await svc.onModuleDestroy();
    expect(svc.noticeOutboxSize()).toBe(0);
    expect(calls).toBe(3);
  });
});
