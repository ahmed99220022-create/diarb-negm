// G2 (fix-s4-n1) — unit tests for the scheduler's short-cadence hook.
// The 1-hour receipt escalation cannot ride the 24h daily timer, so
// it runs as an interval task (default every 15 minutes). No DB: the
// PeopleService is stubbed out — start()'s daily boot run records a
// snapshot error and continues; the interval assertions only count
// the interval task's own invocations.
// NOTE: people.module.ts cannot load under this jest setup (ESM
// require error), so it is mocked — the service only needs the
// PeopleService token for its forwardRef.
jest.mock('./people.module', () => ({ PeopleService: class MockPeopleService {} }));
import { SubscriptionSchedulerService } from './subscription-scheduler.service';
import { RECEIPT_ESCALATION_HOURS, RECEIPT_ESCALATION_SWEEP_MINUTES } from '../receipt-antifraud';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** S4-SIM (2026-12-08) — wait until a condition holds (or time out):
 *  the old fixed `sleep(180)` + `>= 3` assumed a quiet event loop,
 *  but under a loaded VM the 50 ms ticks slip and the test flakes
 *  (observed: 2 calls in 180 ms while the suite took 135 s). The
 *  intent is "the timer keeps firing", not "it fires 3 times in
 *  exactly 180 ms" — polling with a generous deadline keeps the
 *  intent and kills the flake. */
async function waitFor(fn: () => boolean, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return true;
    await sleep(25);
  }
  return fn();
}

describe('SubscriptionSchedulerService — interval tasks (G2)', () => {
  it('the sweep cadence is inside the 1-hour deadline', () => {
    expect(RECEIPT_ESCALATION_HOURS).toBe(1);
    expect(RECEIPT_ESCALATION_SWEEP_MINUTES).toBeGreaterThan(0);
    // The sweep must run well inside the hour it enforces — a daily
    // cadence (1440 min) was the G2 bug.
    expect(RECEIPT_ESCALATION_SWEEP_MINUTES).toBeLessThanOrEqual(60);
  });

  it('registerIntervalTask runs immediately at start() and then on its cadence', async () => {
    const svc = new SubscriptionSchedulerService(null as any);
    let calls = 0;
    svc.registerIntervalTask('t', async () => { calls++; }, 50);
    svc.start();
    // Boot run + at least two ticks (wait-for, not a fixed sleep —
    // a loaded event loop slips the 50 ms ticks).
    expect(await waitFor(() => calls >= 3)).toBe(true);
    svc.stop();
    const frozen = calls;
    await sleep(120);
    expect(calls).toBe(frozen);
  });

  it('a throwing interval task is logged, never fatal, and never stops the timer', async () => {
    const svc = new SubscriptionSchedulerService(null as any);
    let calls = 0;
    svc.registerIntervalTask('boom', async () => { calls++; throw new Error('boom'); }, 50);
    const err = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    svc.start();
    expect(await waitFor(() => calls >= 3)).toBe(true);
    expect(err).toHaveBeenCalled();
    err.mockRestore();
    svc.stop();
  });

  it('unregisterIntervalTask stops the task', async () => {
    const svc = new SubscriptionSchedulerService(null as any);
    let calls = 0;
    svc.registerIntervalTask('t', async () => { calls++; }, 50);
    svc.start();
    await sleep(80);
    expect(calls).toBeGreaterThanOrEqual(1);
    svc.unregisterIntervalTask('t');
    const frozen = calls;
    await sleep(120);
    expect(calls).toBe(frozen);
    svc.stop();
  });
});

describe('SubscriptionSchedulerService — owner-configurable grace + 0-EGP rule (2026-12-08)', () => {
  // The daily job reads the grace ONCE per run (PeopleService.
  // subscriptionGraceDays) and passes it, with the owed amount, into
  // shouldSuspendVendorDaily. Fake date Dec 10 (day 10): grace 15
  // must NOT suspend a vendor owing only the current month, grace 7
  // and grace 0 must, and a 0-EGP vendor must never suspend.
  function fakePeople(graceDays: number, owedAmount: number) {
    const suspended: string[] = [];
    return {
      suspended,
      subscriptionGraceDays: async () => graceDays,
      schedulerSnapshot: async () => [{
        vendor: { id: 'v-grace', nameAr: 'نشاط اختبار المهلة', status: 'approved', manuallySuspended: false, revenueModel: 'subscription' },
        summary: { owedMonths: 1, owedAmount, startsAt: '2026-12-01', paidMonths: [], lastPaidAt: null, endsAt: null },
        subscription: { id: 's-grace', status: 'active', graceUntil: null },
      }],
      expireGrace: async () => false,
      suspendVendorInternal: async (id: string) => { suspended.push(id); },
      sendDueReminder: async () => ({ sent: false }),
    };
  }

  it('day 10, current month only: grace 15 does NOT suspend, grace 7 does, grace 0 does', async () => {
    const dec10 = new Date('2026-12-10T12:00:00');
    const s15 = new SubscriptionSchedulerService(fakePeople(15, 300) as any);
    expect((await s15.runDailyJob(dec10, { suspend: true })).suspended).toEqual([]);
    const s7 = new SubscriptionSchedulerService(fakePeople(7, 300) as any);
    expect((await s7.runDailyJob(dec10, { suspend: true })).suspended.map((s: any) => s.vendorId)).toEqual(['v-grace']);
    const s0 = new SubscriptionSchedulerService(fakePeople(0, 300) as any);
    expect((await s0.runDailyJob(dec10, { suspend: true })).suspended.map((s: any) => s.vendorId)).toEqual(['v-grace']);
  });

  it('a 0-EGP vendor stays active past the grace, even with grace 0', async () => {
    const dec10 = new Date('2026-12-10T12:00:00');
    const s0 = new SubscriptionSchedulerService(fakePeople(0, 0) as any);
    expect((await s0.runDailyJob(dec10, { suspend: true })).suspended).toEqual([]);
    const s7 = new SubscriptionSchedulerService(fakePeople(7, 0) as any);
    expect((await s7.runDailyJob(dec10, { suspend: true })).suspended).toEqual([]);
  });
});
