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
// F1 regression (2026-12-22 proof): this spec must IMPORT finance
// and the root app module. The branch's ctx collision in
// checkReceivables was a load-time SyntaxError no green spec caught
// because none imported finance/app.
import { FinanceModule, FinanceService } from './finance/finance.module';
import { AppModule, HealthController } from './app.module';
import { CatalogService } from './catalog/catalog.module';
import { withLeaderLock, type LockClient } from './scale/leader-lock';
import { acquireBootLeaderLock } from './boot-leader';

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
    expect(commerce).toContain('ctx?: FencingContext');
    expect(
      commerce.match(/ctx\?\.assertCurrent\(\)/g)?.length,
    ).toBeGreaterThanOrEqual(5);
    expect(commerce).toContain('if (ctx && !ctx.isCurrent()) throw e;');
    const finance = read('finance/finance.module.ts');
    expect(
      finance.match(/ctx\?\.assertCurrent\(\)/g)?.length,
    ).toBeGreaterThanOrEqual(6);
    const recurring = read('recurring/recurring.service.ts');
    expect(
      recurring.match(/ctx\?\.assertCurrent\(\)/g)?.length,
    ).toBeGreaterThanOrEqual(4);
    expect(recurring).toContain('if (ctx && !ctx.isCurrent()) throw e;');
  });
  it('boot work re-checks leadership before every block', () => {
    const main = read('main.ts');
    expect(main.match(/bootWorkAllowed\(\)/g)?.length).toBeGreaterThanOrEqual(
      20,
    );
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
  it('fencing union keeps the strongest protection from each side', () => {
    const reliability = read('reliability.ts');
    // FencingContext (verify round-trip + in-transaction) extends
    // the minimal FencingGuard the assert-only loops accept.
    expect(reliability).toContain(
      'export interface FencingContext extends FencingGuard',
    );
    expect(reliability).toContain('verifyInTransaction');
    expect(reliability).toContain('withLockQueryTimeout');
    const finance = read('finance/finance.module.ts');
    // F1: recipient ctx renamed, fencing ctx threaded to all 3.
    expect(finance).toContain('const recipientCtx = {');
    expect(finance).toContain('this.checkReceivables(actor, ctx)');
    expect(finance).toContain('this.checkBudgetAlerts(actor, undefined, ctx)');
    const mailer = read('mail/mailer.service.ts');
    // Per-attempt durable quota + failure class + circuit/deadline.
    expect(mailer).toContain('reserveAttempt');
    expect(mailer).toContain('failureClass');
    expect(mailer).toContain('mailFailureIsAmbiguous');
    expect(mailer).toContain('circuit');
    const leader = read('scale/leader-lock.ts');
    expect(leader).toContain('attachLockClientErrorHandler');
    expect(leader).toContain("'lock-error'");
    const sched = read('people/subscription-scheduler.service.ts');
    // Min-3 shared resolver AND FIFO no-jump, neither dropped.
    expect(sched).toContain('resolveSchedulerLockSlots');
    expect(sched).toContain('this.lockSlotWaiters.length > 0');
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
      command: () => Promise.resolve([0, 1234]),
    } as unknown as RedisRespClient);
    await expect(denied.hitWithRetry('ip:1', 10, 60_000)).resolves.toEqual({
      allowed: false,
      retryAfterMs: 1234,
    });
    const broken = new RedisRateLimitStore({
      command: () => Promise.resolve('garbage'),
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
    const svc = mailerWith(() => {
      calls++;
      if (calls === 1)
        return Promise.reject(
          new Error('Gmail API request timed out after 15s'),
        );
      return Promise.resolve();
    });
    await svc.sendNoticeEmail('a@example.invalid', 's', 't', 'A');
    expect(calls).toBe(2);
    expect(sendLogLen(svc)).toBe(2);
  });
  it('definitive failure releases its slot', async () => {
    let calls = 0;
    const svc = mailerWith(() => {
      calls++;
      if (calls === 1)
        return Promise.reject(new Error('invalid_grant: token revoked'));
      return Promise.resolve();
    });
    await svc.sendNoticeEmail('a@example.invalid', 's', 't', 'A');
    expect(calls).toBe(2);
    expect(sendLogLen(svc)).toBe(1);
  });
  it('cap stops retries: second attempt never sends uncounted', async () => {
    process.env.MAIL_GLOBAL_HOUR_CAP = '1';
    let calls = 0;
    const svc = mailerWith(() => {
      calls++;
      return Promise.reject(new Error('socket hang up'));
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
    const svc = mailerWith(() => {
      calls++;
      if (calls <= 2) return Promise.reject(new Error('invalid_grant'));
      return Promise.resolve();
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

describe('F1 finance/app load + synthetic readiness (2026-12-22 proof)', () => {
  it('finance and root app modules load (no ctx SyntaxError)', () => {
    expect(typeof FinanceModule).toBe('function');
    expect(typeof FinanceService).toBe('function');
    expect(typeof AppModule).toBe('function');
    // Fencing asserts stay on the parameter; the recipient context
    // is a separate local (the collision that killed boot).
    const finance = read('finance/finance.module.ts');
    expect(finance).toContain('const recipientCtx = {');
    expect(finance).not.toContain('const ctx = {');
  });
  it('readiness answers ready on a synthetic DB runner', async () => {
    const queries: string[] = [];
    const ds = {
      createQueryRunner: () => ({
        connect: () => Promise.resolve(),
        query: (sql: string) => {
          queries.push(sql);
          return Promise.resolve([]);
        },
        release: () => Promise.resolve(),
      }),
    };
    const ctl = new HealthController(ds as never);
    await expect(ctl.ready()).resolves.toMatchObject({
      status: 'ready',
      db: 'ok',
    });
    expect(queries).toContain("SET LOCAL statement_timeout = '2000ms'");
    expect(queries).toContain('SELECT 1');
  });
  it('readiness is bounded when connect hangs, ping shared', async () => {
    let connects = 0;
    const ds = {
      createQueryRunner: () => ({
        connect: () => {
          connects++;
          return new Promise<void>(() => undefined);
        },
        query: () => Promise.resolve([]),
        release: () => Promise.resolve(),
      }),
    };
    const ctl = new HealthController(ds as never);
    const started = Date.now();
    await expect(ctl.ready()).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(4000);
    // Second probe shares the same in-flight ping: no stacking.
    await expect(ctl.ready()).rejects.toThrow();
    expect(connects).toBe(1);
  }, 10_000);
});

describe('F2 lock pg clients carry a product error listener', () => {
  function lockDouble() {
    const state = {
      listener: null as ((err: Error) => void) | null,
      order: [] as string[],
      dead: false,
    };
    const client: LockClient = {
      on: (_event, listener) => {
        state.listener = listener;
        state.order.push('on');
        return client;
      },
      connect: () => {
        state.order.push('connect');
        return Promise.resolve();
      },
      query: () => {
        if (state.dead)
          return Promise.reject(
            new Error('terminating connection due to administrator command'),
          );
        return Promise.resolve({
          rows: [{ locked: true, token: 7, ok: 1, unlocked: true }],
        });
      },
      end: () => Promise.resolve(),
    };
    return { state, client };
  }
  it('withLeaderLock: killed lock connection is not uncaught; fencing stops work', async () => {
    const { state, client } = lockDouble();
    const errSpy = jest
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    try {
      await expect(
        withLeaderLock(
          'f2-synthetic',
          async (ctx) => {
            // Listener attached in product code, before connect.
            expect(state.order).toEqual(['on', 'connect']);
            expect(state.listener).not.toBeNull();
            state.dead = true;
            // pg emits 'error' on the idle client when terminated:
            // with the product listener this must not throw.
            expect(() =>
              state.listener?.(new Error('57P01 terminating connection')),
            ).not.toThrow();
            await new Promise((r) => setTimeout(r, 180));
            expect(ctx.isCurrent()).toBe(false);
            ctx.assertCurrent();
            return 'unreachable';
          },
          {
            url: 'postgres://synthetic.invalid/db',
            factory: () => client,
            heartbeatMs: 50,
          },
        ),
      ).rejects.toThrow(/lost/);
    } finally {
      errSpy.mockRestore();
    }
  });
  it('boot leader: error listener attached before connect, emit is safe', async () => {
    const { state, client } = lockDouble();
    const errSpy = jest
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    try {
      const gate = await acquireBootLeaderLock({
        env: { DATABASE_URL: 'postgres://synthetic.invalid/db' },
        factory: () => client,
      });
      expect(gate.reason).toBe('acquired');
      expect(state.order).toEqual(['on', 'connect']);
      expect(() =>
        state.listener?.(new Error('57P01 terminating connection')),
      ).not.toThrow();
      await gate.release();
    } finally {
      errSpy.mockRestore();
    }
  });
});

describe('F3 translation CAS writes only on change', () => {
  function sweepDouble(product: Record<string, unknown>) {
    let executes = 0;
    const svc = Object.create(CatalogService.prototype) as {
      ds: unknown;
      products: unknown;
      translationRetrySweep: () => Promise<void>;
    };
    svc.ds = {
      getRepository: () => ({
        findOne: () => Promise.resolve(null),
        find: () =>
          Promise.resolve([{ entityId: 'p1', field: 'nameAr', manual: true }]),
      }),
    };
    svc.products = {
      findOne: () => Promise.resolve(product),
      createQueryBuilder: () => {
        const qb: Record<string, unknown> = {};
        for (const m of ['update', 'set', 'where', 'andWhere'])
          qb[m] = () => qb;
        qb.execute = () => {
          executes++;
          return Promise.resolve({ affected: 1 });
        };
        return qb;
      },
    };
    return {
      run: () => svc.translationRetrySweep(),
      executes: () => executes,
    };
  }
  it('unchanged product: zero CAS writes', async () => {
    const d = sweepDouble({
      id: 'p1',
      nameAr: 'فراخ مشوية',
      nameEn: 'Grilled Chicken',
      descriptionAr: 'وصف عربي',
      descriptionEn: 'English description',
      description: 'وصف عربي',
    });
    await d.run();
    expect(d.executes()).toBe(0);
  });
  it('changed translation: exactly one CAS write', async () => {
    const d = sweepDouble({
      id: 'p1',
      nameAr: 'فراخ مشوية',
      nameEn: null,
      descriptionAr: 'وصف عربي',
      descriptionEn: 'English description',
      description: 'وصف عربي',
    });
    await d.run();
    expect(d.executes()).toBe(1);
  });
});
