// Gap-ops H (2026-12-17) — a hung scheduled task must not freeze
// the scheduler forever: every task runs under a timeout, the
// overrun is logged + owner-notified, and the NEXT tick / next
// daily task still runs. Legitimately long tasks keep working via
// a per-task timeoutMs override (env SCHEDULER_TASK_TIMEOUT_MS is
// the bounded default). JS cannot cancel the hung promise itself —
// the scheduler stops WAITING on it; a late settle is logged and
// swallowed (never an unhandled rejection).
jest.mock('./people.module', () => ({
  PeopleService: class MockPeopleService {},
}));
import {
  parseSchedulerTaskTimeoutMs,
  SubscriptionSchedulerService,
} from './subscription-scheduler.service';

type PeopleArg = ConstructorParameters<typeof SubscriptionSchedulerService>[0];
type DsArg = ConstructorParameters<typeof SubscriptionSchedulerService>[1];

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
const hang = () => new Promise<never>(() => undefined);

async function waitFor(fn: () => boolean, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return true;
    await sleep(20);
  }
  return fn();
}

/** Fake DataSource: advisory lock always granted/released, owner
 *  lookup returns one admin, notification inserts are captured. */
function fakeDs() {
  const inserts: unknown[][] = [];
  let unlocks = 0;
  const ds = {
    inserts,
    get unlocks() {
      return unlocks;
    },
    createQueryRunner: () => ({
      connect: () => Promise.resolve(undefined),
      query: (sql: string) => {
        if (sql.includes('pg_try_advisory_lock'))
          return Promise.resolve([{ locked: true }]);
        if (sql.includes('pg_advisory_unlock')) {
          unlocks++;
          return Promise.resolve([{ unlocked: true }]);
        }
        return Promise.resolve([]);
      },
      release: () => Promise.resolve(undefined),
    }),
    query: (sql: string, params?: unknown[]) => {
      if (sql.includes('FROM users'))
        return Promise.resolve([{ id: 'owner-1' }]);
      if (sql.includes('SELECT 1 FROM notifications'))
        return Promise.resolve([]);
      if (sql.includes('INSERT INTO notifications')) {
        inserts.push(params ?? []);
        return Promise.resolve([]);
      }
      return Promise.resolve([]);
    },
  };
  return ds;
}

function fakePeople(overrides: Record<string, unknown> = {}) {
  return {
    subscriptionGraceDays: () => Promise.resolve(7),
    schedulerSnapshot: () => Promise.resolve([]),
    expireGrace: () => Promise.resolve(false),
    suspendVendorInternal: () => Promise.resolve(undefined),
    sendDueReminder: () => Promise.resolve({ sent: false }),
    runMonthlyCommissionSettlement: () =>
      Promise.resolve({
        period: '2026-11',
        created: 0,
        notified: 0,
        skippedZero: 0,
        skippedExisting: 0,
      }),
    runCommissionReminderSweep: () =>
      Promise.resolve({
        date: '2026-12-17',
        reminded: 0,
        escalated: 0,
        skipped: 0,
      }),
    runActivationSweep: () => Promise.resolve({ transitioned: 0 }),
    ...overrides,
  };
}

describe('gap-ops H — scheduler task timeout', () => {
  let errSpy: jest.SpyInstance;
  beforeEach(() => {
    errSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    errSpy.mockRestore();
    delete process.env.SCHEDULER_TASK_TIMEOUT_MS;
    delete process.env.SCHEDULER_MAX_CONCURRENT_LOCKS;
  });

  it('timeout config parse is bounded with a generous default', () => {
    const parse = parseSchedulerTaskTimeoutMs;
    expect(typeof parse).toBe('function');
    const def = parse(undefined);
    expect(def).toBeGreaterThanOrEqual(10 * 60 * 1000); // legit sweeps are minutes, not seconds
    expect(parse('')).toBe(def);
    expect(parse('not-a-number')).toBe(def);
    expect(parse('0')).toBe(def); // 0 must not silently disable the guard
    expect(parse('-5')).toBe(def);
    expect(parse('999999999999')).toBe(def); // absurd = typo, not "never time out"
    expect(parse('45000')).toBe(45000);
  });

  it('a hung concurrent-safe interval task times out, alerts the owner, releases the lock, and the next tick runs', async () => {
    // Adv3/adv4 P2-8: EXCLUSIVE interval tasks deliberately hold
    // lock+guard until the zombie settles (never double-run);
    // this release-on-timeout path is the concurrent-safe one.
    const ds = fakeDs();
    const svc = new SubscriptionSchedulerService(
      fakePeople() as unknown as PeopleArg,
      ds as unknown as DsArg,
    );
    let calls = 0;
    svc.registerIntervalTask(
      'hung-sweep',
      async () => {
        calls++;
        if (calls === 1) await hang();
      },
      50,
      { timeoutMs: 80, exclusive: false },
    );
    svc.start();
    // Pre-fix: intervalRunning never clears, calls stays 1 forever.
    expect(await waitFor(() => calls >= 3)).toBe(true);
    svc.stop();
    const logged = (errSpy.mock.calls as unknown[][])
      .map((c) =>
        c
          .map((x) => (typeof x === 'string' ? x : (JSON.stringify(x) ?? '')))
          .join(' '),
      )
      .join('\n');
    expect(logged).toMatch(/hung-sweep/);
    expect(logged).toMatch(/timeout|timed out/i);
    expect(ds.unlocks).toBeGreaterThanOrEqual(1); // advisory lock not held by the zombie
    expect(await waitFor(() => ds.inserts.length >= 1)).toBe(true); // owner notified
  });

  it('a hung daily task times out and the following daily tasks still run', async () => {
    const svc = new SubscriptionSchedulerService(
      fakePeople() as unknown as PeopleArg,
    );
    let afterRan = false;
    svc.registerDailyTask('hung-daily', () => hang(), { timeoutMs: 80 });
    svc.registerDailyTask('after-hung', () => {
      afterRan = true;
      return Promise.resolve('done');
    });
    const report = await svc.runDailyJob(new Date('2026-12-17T12:00:00'), {
      suspend: false,
    });
    expect(afterRan).toBe(true);
    expect(report.tasks['hung-daily'].ok).toBe(false);
    expect(report.tasks['hung-daily'].timedOut).toBe(true);
    expect(report.tasks['after-hung']).toEqual({ ok: true, result: 'done' });
    expect(report.errors.length).toBeGreaterThanOrEqual(1);
    expect(report.finishedAt >= report.startedAt).toBe(true);
    // currentRun cleared: a second run is a fresh run, not the frozen one.
    const second = await svc.runDailyJob(new Date('2026-12-17T12:00:00'), {
      suspend: false,
    });
    expect(second).not.toBe(report);
  });

  it('one hung exclusive daily task does not delay/drop the rest even at SCHEDULER_MAX_CONCURRENT_LOCKS=1 (3-slot minimum)', async () => {
    // P1 lock-slots: outer daily-job holder + hung task's own
    // holder (kept by the zombie) consumed the old bound of 2, so
    // every following exclusive daily task queued for the 5-minute
    // slot wait and was skipped; =1 broke even the plain nesting.
    // The effective minimum is 3, so the rest run immediately —
    // in this run and in the next, while the zombie still holds
    // its lock. No jest timeout raise: this must finish in ~the
    // hung task's own 80ms timeout, twice.
    process.env.SCHEDULER_MAX_CONCURRENT_LOCKS = '1';
    const svc = new SubscriptionSchedulerService(
      fakePeople() as unknown as PeopleArg,
    );
    const ran: string[] = [];
    svc.registerDailyTask('hung-daily', () => hang(), { timeoutMs: 80 });
    svc.registerDailyTask('after-hung-1', () => {
      ran.push('after-hung-1');
      return Promise.resolve('done-1');
    });
    svc.registerDailyTask('after-hung-2', () => {
      ran.push('after-hung-2');
      return Promise.resolve('done-2');
    });
    const started = Date.now();
    const report = await svc.runDailyJob(new Date('2026-12-17T12:00:00'), {
      suspend: false,
    });
    expect(report.tasks['hung-daily'].timedOut).toBe(true);
    expect(report.tasks['after-hung-1']).toEqual({
      ok: true,
      result: 'done-1',
    });
    expect(report.tasks['after-hung-2']).toEqual({
      ok: true,
      result: 'done-2',
    });
    // Second run: zombie still holds its slot/lock and is skipped
    // as itself, but the following tasks still get slots and run.
    const second = await svc.runDailyJob(new Date('2026-12-17T12:00:00'), {
      suspend: false,
    });
    expect(second.tasks['hung-daily'].timedOut).toBe(true);
    expect(second.tasks['after-hung-1'].ok).toBe(true);
    expect(second.tasks['after-hung-2'].ok).toBe(true);
    expect(ran).toEqual([
      'after-hung-1',
      'after-hung-2',
      'after-hung-1',
      'after-hung-2',
    ]);
    // Nowhere near the 5-minute slot wait (or the 5s jest limit).
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('a hung core daily step (one vendor reminder) does not freeze the rest of the run', async () => {
    process.env.SCHEDULER_TASK_TIMEOUT_MS = '100';
    const reminded: string[] = [];
    const vendorRow = (id: string) => ({
      vendor: {
        id,
        nameAr: `نشاط ${id}`,
        status: 'approved',
        manuallySuspended: false,
        revenueModel: 'subscription',
      },
      summary: {
        owedMonths: 1,
        owedAmount: 100,
        startsAt: '2026-12-01',
        paidMonths: [],
        lastPaidAt: null,
        endsAt: null,
      },
      subscription: { id: `s-${id}`, status: 'active', graceUntil: null },
    });
    const svc = new SubscriptionSchedulerService(
      fakePeople({
        schedulerSnapshot: () =>
          Promise.resolve([vendorRow('v-hung'), vendorRow('v-ok')]),
        sendDueReminder: async (id: string) => {
          if (id === 'v-hung') await hang();
          reminded.push(id);
          return { sent: true };
        },
      }) as unknown as PeopleArg,
    );
    let taskRan = false;
    svc.registerDailyTask('after-core', () => {
      taskRan = true;
      return Promise.resolve();
    });
    const report = await svc.runDailyJob(new Date('2026-12-17T12:00:00'), {
      suspend: false,
    });
    expect(reminded).toEqual(['v-ok']);
    expect(report.remindersSent).toBe(1);
    expect(taskRan).toBe(true);
    expect(report.errors.length).toBeGreaterThanOrEqual(1);
  });

  it('a legitimately long task under its per-task timeout completes normally', async () => {
    const svc = new SubscriptionSchedulerService(
      fakePeople() as unknown as PeopleArg,
    );
    svc.registerDailyTask(
      'slow-but-legit',
      async () => {
        await sleep(150);
        return 'ok';
      },
      { timeoutMs: 2000 },
    );
    const report = await svc.runDailyJob(new Date('2026-12-17T12:00:00'), {
      suspend: false,
    });
    expect(report.tasks['slow-but-legit']).toEqual({ ok: true, result: 'ok' });
    expect(report.errors).toEqual([]);
  });

  it('a late rejection after the timeout is swallowed, not an unhandled rejection', async () => {
    const svc = new SubscriptionSchedulerService(
      fakePeople() as unknown as PeopleArg,
    );
    svc.registerDailyTask(
      'late-boom',
      async () => {
        await sleep(150);
        throw new Error('late failure');
      },
      { timeoutMs: 50 },
    );
    const report = await svc.runDailyJob(new Date('2026-12-17T12:00:00'), {
      suspend: false,
    });
    expect(report.tasks['late-boom'].timedOut).toBe(true);
    await sleep(250); // zombie settles here — must not crash the process/jest
    const logged = (errSpy.mock.calls as unknown[][])
      .map((c) =>
        c
          .map((x) => (typeof x === 'string' ? x : (JSON.stringify(x) ?? '')))
          .join(' '),
      )
      .join('\n');
    expect(logged).toMatch(/late-boom/);
  });
});
