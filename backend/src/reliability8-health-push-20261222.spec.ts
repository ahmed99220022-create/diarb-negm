// Reliability8 health/push — split for VM memory.
import { HealthController } from './app.module';
import { PushService } from './push/push.module';
import {
  opsLabelMetricsSnapshot,
  opsMetricsSnapshot,
  recordOpsOutcome,
  recordSchedulerTaskOutcome,
  recordSchedulerTaskSkip,
  resetOpsMetricsForTest,
  schedulerLivenessSnapshot,
  setSchedulerLivenessState,
} from './reliability';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
describe('P2-1/P2-11 health liveness + labelled metrics', () => {
  const oldEnv = { ...process.env };
  afterEach(() => {
    process.env = { ...oldEnv };
    resetOpsMetricsForTest();
  });
  it('failed scheduler start is degraded, disabled stays ok', () => {
    const h = new HealthController(undefined);
    process.env.SCHEDULER_ENABLED = 'true';
    setSchedulerLivenessState('failed');
    expect(h.health()).toMatchObject({
      status: 'degraded',
      scheduler: 'failed',
    });
    process.env.SCHEDULER_ENABLED = 'false';
    expect(h.health()).toMatchObject({ status: 'ok', scheduler: 'disabled' });
  });
  it('zombie scheduler (running, no success past stale bound) is degraded', () => {
    const h = new HealthController(undefined);
    process.env.SCHEDULER_ENABLED = 'true';
    process.env.SCHEDULER_STALE_SECONDS = '60';
    setSchedulerLivenessState('running', Date.now() - 120_000);
    expect(h.health()).toMatchObject({
      status: 'degraded',
      scheduler: 'stale',
    });
    recordSchedulerTaskOutcome('probe', true);
    const ok = h.health();
    expect(ok).toMatchObject({ status: 'ok', scheduler: 'enabled' });
    expect(ok.schedulerLastSuccessAgeSeconds).not.toBeNull();
    expect(schedulerLivenessSnapshot().lastTaskSuccessAgeSeconds).toBe(0);
  });
  it('non-leader replica (lock-held skips, no success) is not stale', () => {
    const h = new HealthController(undefined);
    process.env.SCHEDULER_ENABLED = 'true';
    process.env.SCHEDULER_STALE_SECONDS = '60';
    setSchedulerLivenessState('running', Date.now() - 120_000);
    recordSchedulerTaskSkip();
    expect(h.health()).toMatchObject({ status: 'ok', scheduler: 'enabled' });
  });
  it('ops outcomes carry labels and breakdown', () => {
    resetOpsMetricsForTest();
    recordOpsOutcome('mail', false, 1000, 'gmail-api');
    recordOpsOutcome('mail', true, 2000, 'smtp');
    expect(opsMetricsSnapshot('mail', 3000).failure_total).toBe(1);
    expect(
      opsLabelMetricsSnapshot('mail', 3000)['gmail-api'].failure_total,
    ).toBe(1);
    expect(opsLabelMetricsSnapshot('mail', 3000)['smtp'].success_total).toBe(1);
  });
});

describe('P2-10 push direct waiters bounded + shed', () => {
  it('waiters past cap are shed, queued waiter runs FIFO after slot frees', async () => {
    process.env.PUSH_DIRECT_CONCURRENCY = '1';
    process.env.PUSH_DIRECT_WAITER_CAP = '1';
    process.env.PUSH_DIRECT_WAIT_MS = '5000';
    const svc = new PushService({} as never);
    let releaseFirst: () => void = () => undefined;
    let innerCalls = 0;
    (svc as unknown as Record<string, unknown>).sendToUserDirectInner =
      async () => {
        innerCalls += 1;
        if (innerCalls === 1)
          await new Promise<void>((r) => {
            releaseFirst = r;
          });
        return { subscriptions: 1, sent: 1, failed: 0, results: [] };
      };
    const direct: (u: string, p: unknown) => Promise<unknown> = (
      svc as unknown as {
        sendToUserDirect: (u: string, p: unknown) => Promise<unknown>;
      }
    ).sendToUserDirect.bind(svc);
    const p1 = direct('u1', {});
    await sleep(10);
    const p2 = direct('u2', {});
    await sleep(10);
    expect(svc.directWaiterCount()).toBe(1);
    await expect(direct('u3', {})).rejects.toThrow(/shed/);
    releaseFirst();
    await expect(p1).resolves.toMatchObject({ sent: 1 });
    await expect(p2).resolves.toMatchObject({ sent: 1 });
    delete process.env.PUSH_DIRECT_CONCURRENCY;
    delete process.env.PUSH_DIRECT_WAITER_CAP;
    delete process.env.PUSH_DIRECT_WAIT_MS;
  });
});
