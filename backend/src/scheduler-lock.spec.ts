// Scale-storage: distributed scheduler lock — exactly one replica
// runs the daily job / interval sweeps. Fake DataSource, no DB.
import { SubscriptionSchedulerService } from './people/subscription-scheduler.service';

function fakeDs(locked: boolean, fail = false) {
  const queries: string[] = [];
  return {
    queries,
    createQueryRunner: () => ({
      connect: (): Promise<void> =>
        fail ? Promise.reject(new Error('pooler down')) : Promise.resolve(),
      query: (sql: string): Promise<Array<{ locked: boolean }>> => {
        queries.push(sql);
        // token: fencing bump INSERT ... RETURNING token reads rows[0].token;
        // without it the bump now fails closed (stage6 audit).
        return Promise.resolve([{ locked, token: 1 }]);
      },
      release: (): Promise<undefined> => Promise.resolve(undefined),
    }),
  };
}

describe('scheduler distributed lock', () => {
  it('runs fn and unlocks when the lock is acquired', async () => {
    const ds = fakeDs(true);
    const svc = new SubscriptionSchedulerService(null as never, ds as never);
    let ran = 0;
    const r = await svc.withDistributedLock('daily-job', () => {
      ran++;
      return Promise.resolve(7);
    });
    expect(r).toEqual({ acquired: true, result: 7 });
    expect(ran).toBe(1);
    expect(ds.queries.some((q) => q.includes('pg_advisory_unlock'))).toBe(true);
  });
  it('skips fn when another instance holds the lock', async () => {
    const svc = new SubscriptionSchedulerService(
      null as never,
      fakeDs(false) as never,
    );
    let ran = 0;
    const r = await svc.withDistributedLock('daily-job', () => {
      ran++;
      return Promise.resolve();
    });
    expect(r.acquired).toBe(false);
    expect(ran).toBe(0);
  });
  it('fails CLOSED for exclusive tasks when the lock check errors (final-security)', async () => {
    const svc = new SubscriptionSchedulerService(
      null as never,
      fakeDs(true, true) as never,
    );
    let ran = 0;
    const r = await svc.withDistributedLock('x', () => {
      ran++;
      return Promise.resolve(1);
    });
    expect(r).toEqual({ acquired: false, reason: 'lock-error' });
    expect(ran).toBe(0);
  });
  it('concurrent-safe tasks still run unlocked on lock error', async () => {
    const svc = new SubscriptionSchedulerService(
      null as never,
      fakeDs(true, true) as never,
    );
    const r = await svc.withDistributedLock('x', () => Promise.resolve(1), {
      exclusive: false,
    });
    expect(r).toEqual({
      acquired: true,
      reason: 'unlocked-concurrent-safe',
      result: 1,
    });
  });
  it('no DataSource = unlocked only outside production', async () => {
    const svc = new SubscriptionSchedulerService(null as never);
    const r = await svc.withDistributedLock('x', () => Promise.resolve(3));
    expect(r).toEqual({
      acquired: true,
      reason: 'unlocked-non-production',
      result: 3,
    });
  });
});

describe('D2 scheduler lock — fail closed beyond raw NODE_ENV', () => {
  const KEYS = [
    'NODE_ENV',
    'LOCAL_DEV',
    'SCHEDULER_LOCK',
    'SCHEDULER_LOCK_DATABASE_URL',
    'RAILWAY_DEPLOYMENT_ID',
    'RAILWAY_ENVIRONMENT_NAME',
    'RAILWAY_ENVIRONMENT_ID',
    'RAILWAY_ENVIRONMENT',
    'RAILWAY_PROJECT_ID',
    'RAILWAY_SERVICE_ID',
    'RAILWAY_GIT_COMMIT_SHA',
  ];
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const k of KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    jest.restoreAllMocks();
  });

  it('Railway marker with NODE_ENV unset: no DataSource fails closed', async () => {
    process.env.RAILWAY_DEPLOYMENT_ID = 'dep-1';
    const svc = new SubscriptionSchedulerService(null as never);
    let ran = 0;
    const r = await svc.withDistributedLock('x', () => {
      ran++;
      return Promise.resolve();
    });
    expect(r).toMatchObject({ acquired: false, reason: 'lock-unavailable' });
    expect(ran).toBe(0);
  });

  it('bare NODE_ENV-unset boot: no DataSource fails closed', async () => {
    const svc = new SubscriptionSchedulerService(null as never);
    let ran = 0;
    const r = await svc.withDistributedLock('x', () => {
      ran++;
      return Promise.resolve();
    });
    expect(r).toMatchObject({ acquired: false, reason: 'lock-unavailable' });
    expect(ran).toBe(0);
  });

  it('Railway marker: SCHEDULER_LOCK=off is ignored, pooled lock still taken', async () => {
    process.env.RAILWAY_SERVICE_ID = 'svc-1';
    process.env.SCHEDULER_LOCK = 'off';
    const ds = fakeDs(true);
    const svc = new SubscriptionSchedulerService(null as never, ds as never);
    const r = await svc.withDistributedLock('x', () => Promise.resolve(1));
    expect(r).toMatchObject({ acquired: true, result: 1 });
    expect(ds.queries.some((q) => q.includes('pg_try_advisory_lock'))).toBe(
      true,
    );
  });

  it('explicit local dev/test still runs unlocked without a DataSource', async () => {
    for (const env of [
      { NODE_ENV: 'test' },
      { NODE_ENV: 'development' },
      { LOCAL_DEV: 'true' },
    ]) {
      for (const k of KEYS) delete process.env[k];
      Object.assign(process.env, env);
      const svc = new SubscriptionSchedulerService(null as never);
      const r = await svc.withDistributedLock('x', () => Promise.resolve(3));
      expect(r).toEqual({
        acquired: true,
        reason: 'unlocked-non-production',
        result: 3,
      });
    }
  });

  it('LOCAL_DEV=true does not unlock a production-like env', async () => {
    process.env.NODE_ENV = 'test';
    process.env.LOCAL_DEV = 'true';
    process.env.RAILWAY_PROJECT_ID = 'proj-1';
    const svc = new SubscriptionSchedulerService(null as never);
    const r = await svc.withDistributedLock('x', () => Promise.resolve(3));
    expect(r).toMatchObject({ acquired: false, reason: 'lock-unavailable' });
  });
});
