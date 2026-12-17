// Gap-ops H (2026-12-17) — a hung scheduled task must not freeze
// the scheduler forever: every task runs under a timeout, the
// overrun is logged + owner-notified, and the NEXT tick / next
// daily task still runs. Legitimately long tasks keep working via
// a per-task timeoutMs override (env SCHEDULER_TASK_TIMEOUT_MS is
// the bounded default). JS cannot cancel the hung promise itself —
// the scheduler stops WAITING on it; a late settle is logged and
// swallowed (never an unhandled rejection).
jest.mock('./people.module', () => ({ PeopleService: class MockPeopleService {} }));
import * as schedulerModule from './subscription-scheduler.service';
import { SubscriptionSchedulerService } from './subscription-scheduler.service';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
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
  const inserts: any[][] = [];
  let unlocks = 0;
  const ds = {
    inserts,
    get unlocks() { return unlocks; },
    createQueryRunner: () => ({
      connect: async () => undefined,
      query: async (sql: string) => {
        if (sql.includes('pg_try_advisory_lock')) return [{ locked: true }];
        if (sql.includes('pg_advisory_unlock')) { unlocks++; return [{ unlocked: true }]; }
        return [];
      },
      release: async () => undefined,
    }),
    query: async (sql: string, params?: any[]) => {
      if (sql.includes('FROM users')) return [{ id: 'owner-1' }];
      if (sql.includes('SELECT 1 FROM notifications')) return [];
      if (sql.includes('INSERT INTO notifications')) { inserts.push(params ?? []); return []; }
      return [];
    },
  };
  return ds;
}

function fakePeople(overrides: Record<string, unknown> = {}) {
  return {
    subscriptionGraceDays: async () => 7,
    schedulerSnapshot: async () => [],
    expireGrace: async () => false,
    suspendVendorInternal: async () => undefined,
    sendDueReminder: async () => ({ sent: false }),
    runMonthlyCommissionSettlement: async () => ({ period: '2026-11', created: 0, notified: 0, skippedZero: 0, skippedExisting: 0 }),
    runCommissionReminderSweep: async () => ({ date: '2026-12-17', reminded: 0, escalated: 0, skipped: 0 }),
    runActivationSweep: async () => ({ transitioned: 0 }),
    ...overrides,
  };
}

describe('gap-ops H — scheduler task timeout', () => {
  let errSpy: jest.SpyInstance;
  beforeEach(() => { errSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined); });
  afterEach(() => { errSpy.mockRestore(); delete process.env.SCHEDULER_TASK_TIMEOUT_MS; });

  it('timeout config parse is bounded with a generous default', () => {
    const parse = (schedulerModule as any).parseSchedulerTaskTimeoutMs;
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

  it('a hung interval task times out, alerts the owner, releases the lock, and the next tick runs', async () => {
    const ds = fakeDs();
    const svc = new SubscriptionSchedulerService(fakePeople() as any, ds as any);
    let calls = 0;
    svc.registerIntervalTask('hung-sweep', async () => {
      calls++;
      if (calls === 1) await hang();
    }, 50, { timeoutMs: 80 });
    svc.start();
    // Pre-fix: intervalRunning never clears, calls stays 1 forever.
    expect(await waitFor(() => calls >= 3)).toBe(true);
    svc.stop();
    const logged = errSpy.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).toMatch(/hung-sweep/);
    expect(logged).toMatch(/timeout|timed out/i);
    expect(ds.unlocks).toBeGreaterThanOrEqual(1); // advisory lock not held by the zombie
    expect(await waitFor(() => ds.inserts.length >= 1)).toBe(true); // owner notified
  });

  it('a hung daily task times out and the following daily tasks still run', async () => {
    const svc = new SubscriptionSchedulerService(fakePeople() as any);
    let afterRan = false;
    svc.registerDailyTask('hung-daily', () => hang(), { timeoutMs: 80 });
    svc.registerDailyTask('after-hung', async () => { afterRan = true; return 'done'; });
    const report = await svc.runDailyJob(new Date('2026-12-17T12:00:00'), { suspend: false });
    expect(afterRan).toBe(true);
    expect(report.tasks['hung-daily'].ok).toBe(false);
    expect((report.tasks['hung-daily'] as any).timedOut).toBe(true);
    expect(report.tasks['after-hung']).toEqual({ ok: true, result: 'done' });
    expect(report.errors.length).toBeGreaterThanOrEqual(1);
    expect(report.finishedAt >= report.startedAt).toBe(true);
    // currentRun cleared: a second run is a fresh run, not the frozen one.
    const second = await svc.runDailyJob(new Date('2026-12-17T12:00:00'), { suspend: false });
    expect(second).not.toBe(report);
  });

  it('a hung core daily step (one vendor reminder) does not freeze the rest of the run', async () => {
    process.env.SCHEDULER_TASK_TIMEOUT_MS = '100';
    const reminded: string[] = [];
    const vendorRow = (id: string) => ({
      vendor: { id, nameAr: `نشاط ${id}`, status: 'approved', manuallySuspended: false, revenueModel: 'subscription' },
      summary: { owedMonths: 1, owedAmount: 100, startsAt: '2026-12-01', paidMonths: [], lastPaidAt: null, endsAt: null },
      subscription: { id: `s-${id}`, status: 'active', graceUntil: null },
    });
    const svc = new SubscriptionSchedulerService(fakePeople({
      schedulerSnapshot: async () => [vendorRow('v-hung'), vendorRow('v-ok')],
      sendDueReminder: async (id: string) => {
        if (id === 'v-hung') await hang();
        reminded.push(id);
        return { sent: true };
      },
    }) as any);
    let taskRan = false;
    svc.registerDailyTask('after-core', async () => { taskRan = true; });
    const report = await svc.runDailyJob(new Date('2026-12-17T12:00:00'), { suspend: false });
    expect(reminded).toEqual(['v-ok']);
    expect(report.remindersSent).toBe(1);
    expect(taskRan).toBe(true);
    expect(report.errors.length).toBeGreaterThanOrEqual(1);
  });

  it('a legitimately long task under its per-task timeout completes normally', async () => {
    const svc = new SubscriptionSchedulerService(fakePeople() as any);
    svc.registerDailyTask('slow-but-legit', async () => { await sleep(150); return 'ok'; }, { timeoutMs: 2000 });
    const report = await svc.runDailyJob(new Date('2026-12-17T12:00:00'), { suspend: false });
    expect(report.tasks['slow-but-legit']).toEqual({ ok: true, result: 'ok' });
    expect(report.errors).toEqual([]);
  });

  it('a late rejection after the timeout is swallowed, not an unhandled rejection', async () => {
    const svc = new SubscriptionSchedulerService(fakePeople() as any);
    svc.registerDailyTask('late-boom', async () => { await sleep(150); throw new Error('late failure'); }, { timeoutMs: 50 });
    const report = await svc.runDailyJob(new Date('2026-12-17T12:00:00'), { suspend: false });
    expect((report.tasks['late-boom'] as any).timedOut).toBe(true);
    await sleep(250); // zombie settles here — must not crash the process/jest
    const logged = errSpy.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).toMatch(/late-boom/);
  });
});
