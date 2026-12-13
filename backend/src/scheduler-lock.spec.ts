// Scale-storage: distributed scheduler lock — exactly one replica
// runs the daily job / interval sweeps. Fake DataSource, no DB.
import { SubscriptionSchedulerService } from './people/subscription-scheduler.service';

function fakeDs(locked: boolean, fail = false) {
  const queries: string[] = [];
  return {
    queries,
    createQueryRunner: () => ({
      connect: async () => { if (fail) throw new Error('pooler down'); },
      query: async (sql: string) => { queries.push(sql); return [{ locked }]; },
      release: async () => undefined,
    }),
  };
}

describe('scheduler distributed lock', () => {
  it('runs fn and unlocks when the lock is acquired', async () => {
    const ds = fakeDs(true);
    const svc = new SubscriptionSchedulerService(null as any, ds as any);
    let ran = 0;
    const r = await svc.withDistributedLock('daily-job', async () => { ran++; return 7; });
    expect(r).toEqual({ acquired: true, result: 7 });
    expect(ran).toBe(1);
    expect(ds.queries.some((q) => q.includes('pg_advisory_unlock'))).toBe(true);
  });
  it('skips fn when another instance holds the lock', async () => {
    const svc = new SubscriptionSchedulerService(null as any, fakeDs(false) as any);
    let ran = 0;
    const r = await svc.withDistributedLock('daily-job', async () => { ran++; });
    expect(r.acquired).toBe(false);
    expect(ran).toBe(0);
  });
  it('fails CLOSED for exclusive tasks when the lock check errors (final-security)', async () => {
    const svc = new SubscriptionSchedulerService(null as any, fakeDs(true, true) as any);
    let ran = 0;
    const r = await svc.withDistributedLock('x', async () => { ran++; return 1; });
    expect(r).toEqual({ acquired: false, reason: 'lock-error' });
    expect(ran).toBe(0);
  });
  it('concurrent-safe tasks still run unlocked on lock error', async () => {
    const svc = new SubscriptionSchedulerService(null as any, fakeDs(true, true) as any);
    const r = await svc.withDistributedLock('x', async () => 1, { exclusive: false });
    expect(r).toEqual({ acquired: true, reason: 'unlocked-concurrent-safe', result: 1 });
  });
  it('no DataSource = unlocked only outside production', async () => {
    const svc = new SubscriptionSchedulerService(null as any);
    const r = await svc.withDistributedLock('x', async () => 3);
    expect(r).toEqual({ acquired: true, reason: 'unlocked-non-production', result: 3 });
  });
});
