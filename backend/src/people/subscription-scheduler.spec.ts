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
    await sleep(180);
    // Boot run + at least two ticks.
    expect(calls).toBeGreaterThanOrEqual(3);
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
    await sleep(180);
    expect(calls).toBeGreaterThanOrEqual(3);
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
