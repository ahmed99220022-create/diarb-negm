// G2 (fix-s4-n1) — unit tests for the scheduler's short-cadence hook.
// The 1-hour receipt escalation cannot ride the 24h daily timer, so
// it runs as an interval task (default every 15 minutes). No DB: the
// PeopleService is stubbed out — start()'s daily boot run records a
// snapshot error and continues; the interval assertions only count
// the interval task's own invocations.
// NOTE: people.module.ts cannot load under this jest setup (ESM
// require error), so it is mocked — the service only needs the
// PeopleService token for its forwardRef.
jest.mock('./people.module', () => ({
  PeopleService: class MockPeopleService {},
}));
import {
  SubscriptionSchedulerService,
  schedulerEnabledFromEnv,
} from './subscription-scheduler.service';
import {
  RECEIPT_ESCALATION_HOURS,
  RECEIPT_ESCALATION_SWEEP_MINUTES,
} from '../receipt-antifraud';
import type { PeopleService } from './people.module';
import type { DataSource } from 'typeorm';

const notifyOwnersFailure = (svc: SubscriptionSchedulerService) => {
  const target = svc as unknown as {
    notifyOwnersFailure: (key: string, message: string) => Promise<void>;
  };
  return (key: string, message: string) =>
    target.notifyOwnersFailure(key, message);
};

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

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
    const svc = new SubscriptionSchedulerService(
      null as unknown as PeopleService,
    );
    let calls = 0;
    svc.registerIntervalTask(
      't',
      () => {
        calls++;

        return Promise.resolve();
      },
      50,
    );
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
    const svc = new SubscriptionSchedulerService(
      null as unknown as PeopleService,
    );
    let calls = 0;
    svc.registerIntervalTask(
      'boom',
      () => {
        calls++;
        return Promise.reject(new Error('boom'));
      },
      50,
    );
    const err = jest
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    svc.start();
    expect(await waitFor(() => calls >= 3)).toBe(true);
    expect(err).toHaveBeenCalled();
    err.mockRestore();
    svc.stop();
  });

  it('unregisterIntervalTask stops the task', async () => {
    const svc = new SubscriptionSchedulerService(
      null as unknown as PeopleService,
    );
    let calls = 0;
    svc.registerIntervalTask(
      't',
      () => {
        calls++;

        return Promise.resolve();
      },
      50,
    );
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
      subscriptionGraceDays: () => Promise.resolve(graceDays),
      schedulerSnapshot: () =>
        Promise.resolve([
          {
            vendor: {
              id: 'v-grace',
              nameAr: 'نشاط اختبار المهلة',
              status: 'approved',
              manuallySuspended: false,
              revenueModel: 'subscription',
            },
            summary: {
              owedMonths: 1,
              owedAmount,
              startsAt: '2026-12-01',
              paidMonths: [],
              lastPaidAt: null,
              endsAt: null,
            },
            subscription: { id: 's-grace', status: 'active', graceUntil: null },
          },
        ]),
      expireGrace: () => Promise.resolve(false),
      suspendVendorInternal: (id: string) => {
        suspended.push(id);

        return Promise.resolve();
      },
      sendDueReminder: () => Promise.resolve({ sent: false }),
    };
  }

  it('day 10, current month only: grace 15 does NOT suspend, grace 7 does, grace 0 does', async () => {
    const dec10 = new Date('2026-12-10T12:00:00');
    const s15 = new SubscriptionSchedulerService(
      fakePeople(15, 300) as unknown as PeopleService,
    );
    expect((await s15.runDailyJob(dec10, { suspend: true })).suspended).toEqual(
      [],
    );
    const s7 = new SubscriptionSchedulerService(
      fakePeople(7, 300) as unknown as PeopleService,
    );
    expect(
      (await s7.runDailyJob(dec10, { suspend: true })).suspended.map(
        (s) => s.vendorId,
      ),
    ).toEqual(['v-grace']);
    const s0 = new SubscriptionSchedulerService(
      fakePeople(0, 300) as unknown as PeopleService,
    );
    expect(
      (await s0.runDailyJob(dec10, { suspend: true })).suspended.map(
        (s) => s.vendorId,
      ),
    ).toEqual(['v-grace']);
  });

  it('a 0-EGP vendor stays active past the grace, even with grace 0', async () => {
    const dec10 = new Date('2026-12-10T12:00:00');
    const s0 = new SubscriptionSchedulerService(
      fakePeople(0, 0) as unknown as PeopleService,
    );
    expect((await s0.runDailyJob(dec10, { suspend: true })).suspended).toEqual(
      [],
    );
    const s7 = new SubscriptionSchedulerService(
      fakePeople(7, 0) as unknown as PeopleService,
    );
    expect((await s7.runDailyJob(dec10, { suspend: true })).suspended).toEqual(
      [],
    );
  });
});

describe('final-security — distributed lock fails closed', () => {
  const OLD_ENV = { ...process.env };
  afterEach(() => {
    process.env = { ...OLD_ENV };
    jest.restoreAllMocks();
  });
  function fakeDs(queryImpl: (sql: string) => Promise<unknown>) {
    const queries: string[] = [];
    return {
      queries,
      createQueryRunner: () => ({
        connect: () => Promise.resolve(undefined),
        query: (sql: string) => {
          queries.push(sql);
          return Promise.resolve(queryImpl(sql));
        },
        release: () => Promise.resolve(undefined),
      }),
    };
  }

  it('SCHEDULER_ENABLED parsing: false-ish and typos fail closed, unset/true on', () => {
    expect(schedulerEnabledFromEnv(undefined)).toBe(true);
    expect(schedulerEnabledFromEnv('true')).toBe(true);
    expect(schedulerEnabledFromEnv(' TRUE ')).toBe(true);
    for (const v of ['false', 'FALSE', '0', 'no', 'off', 'flase', 'disabled']) {
      expect(schedulerEnabledFromEnv(v)).toBe(false);
    }
  });

  it('exclusive task does NOT run when lock infra errors; concurrent-safe may', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const ds = fakeDs(() => {
      return Promise.reject(new Error('pooler down'));
    });
    const svc = new SubscriptionSchedulerService(
      null as unknown as PeopleService,
      ds as unknown as DataSource,
    );
    let ran = 0;
    const ex = await svc.withDistributedLock(
      'x',
      () => {
        ran++;

        return Promise.resolve();
      },
      { exclusive: true },
    );
    expect(ex).toMatchObject({ acquired: false, reason: 'lock-error' });
    expect(ran).toBe(0);
    const safe = await svc.withDistributedLock(
      'y',
      () => {
        ran++;
        return Promise.resolve(7);
      },
      { exclusive: false },
    );
    expect(safe).toMatchObject({ acquired: true, result: 7 });
    expect(ran).toBe(1);
    // Default (no opts) is exclusive.
    const dflt = await svc.withDistributedLock('z', () => {
      ran++;

      return Promise.resolve();
    });
    expect(dflt.acquired).toBe(false);
    expect(ran).toBe(1);
  });

  it('held lock skips both classes; malformed answer fails closed for exclusive', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    let ran = 0;
    const held = new SubscriptionSchedulerService(
      null as unknown as PeopleService,
      fakeDs(() =>
        Promise.resolve([{ locked: false }]),
      ) as unknown as DataSource,
    );
    expect(
      await held.withDistributedLock(
        'x',
        () => {
          ran++;

          return Promise.resolve();
        },
        { exclusive: false },
      ),
    ).toMatchObject({ acquired: false, reason: 'lock-held' });
    const bad = new SubscriptionSchedulerService(
      null as unknown as PeopleService,
      fakeDs(() =>
        Promise.resolve([{ locked: 'yes' }]),
      ) as unknown as DataSource,
    );
    expect(
      await bad.withDistributedLock('x', () => {
        ran++;

        return Promise.resolve();
      }),
    ).toMatchObject({ acquired: false, reason: 'lock-error' });
    expect(ran).toBe(0);
  });

  it('production: no DataSource or SCHEDULER_LOCK=off never runs exclusive unlocked', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    process.env.NODE_ENV = 'production';
    let ran = 0;
    const noDs = new SubscriptionSchedulerService(
      null as unknown as PeopleService,
    );
    expect(
      await noDs.withDistributedLock('x', () => {
        ran++;

        return Promise.resolve();
      }),
    ).toMatchObject({ acquired: false, reason: 'lock-unavailable' });
    process.env.SCHEDULER_LOCK = 'off';
    const ds = fakeDs((sql) =>
      Promise.resolve(
        sql.includes('unlock')
          ? [{ unlocked: true }]
          : [{ locked: true, token: 1 }], // token: fencing bump RETURNING
      ),
    );
    const withDs = new SubscriptionSchedulerService(
      null as unknown as PeopleService,
      ds as unknown as DataSource,
    );
    const r = await withDs.withDistributedLock('x', () => {
      ran++;
      return Promise.resolve(1);
    });
    expect(r).toMatchObject({ acquired: true, result: 1 });
    expect(ds.queries.some((q) => q.includes('pg_try_advisory_lock'))).toBe(
      true,
    );
    expect(ran).toBe(1); // only the properly locked run
  });

  it('failed unlock terminates the lock session instead of pooling it', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const ds = fakeDs((sql) => {
      if (sql.includes('pg_try_advisory_lock'))
        return Promise.resolve([{ locked: true, token: 1 }]);
      if (sql.includes('scheduler_fencing_tokens'))
        return Promise.resolve([{ token: 1 }]);
      if (sql.includes('pg_advisory_unlock'))
        return Promise.resolve([{ unlocked: false }]);
      return Promise.resolve([]);
    });
    const svc = new SubscriptionSchedulerService(
      null as unknown as PeopleService,
      ds as unknown as DataSource,
    );
    const r = await svc.withDistributedLock('x', () => Promise.resolve('done'));
    expect(r).toMatchObject({ acquired: true, result: 'done' });
    expect(ds.queries.some((q) => q.includes('pg_terminate_backend'))).toBe(
      true,
    );
  });

  it('daily job report carries skippedReason and does not execute on lock error', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    let snapshotCalls = 0;
    const people = {
      subscriptionGraceDays: () => Promise.resolve(7),
      schedulerSnapshot: () => {
        snapshotCalls++;
        return Promise.resolve([]);
      },
    };
    const ds = fakeDs(() => {
      return Promise.reject(new Error('db down'));
    });
    const svc = new SubscriptionSchedulerService(
      people as unknown as PeopleService,
      ds as unknown as DataSource,
    );
    const report = await svc.runDailyJob(new Date('2026-12-10T12:00:00'));
    expect(report.skippedLocked).toBe(true);
    expect(report.skippedReason).toBe('lock-error');
    expect(snapshotCalls).toBe(0);
  });
});

describe('final gate — scheduler failure owner alert', () => {
  it('inserts one deduped scheduler_failure notification per owner', async () => {
    const inserts: unknown[][] = [];
    const seen = new Set<string>();
    const ds = {
      query: (sql: string, params?: unknown[]) => {
        if (sql.includes("role = 'admin'"))
          return Promise.resolve([{ id: 'owner-1' }]);
        if (sql.includes('SELECT 1 FROM notifications')) {
          return Promise.resolve(
            seen.has(String(params![1])) ? [{ '?column?': 1 }] : [],
          );
        }
        if (sql.includes('INSERT INTO notifications')) {
          // Reliability7 P2-10: simulate ON CONFLICT DO NOTHING
          // against the partial unique index (key + weekly window).
          const data = JSON.parse(String(params![4])) as {
            dedupeKey: string;
            dedupeWindow: number;
          };
          const id = `${data.dedupeKey}:${data.dedupeWindow}`;
          if (seen.has(id)) return Promise.resolve([]);
          seen.add(id);
          inserts.push(params ?? []);
          return Promise.resolve([{ id: 'n1' }]);
        }
        return Promise.resolve([]);
      },
    };
    const svc = new SubscriptionSchedulerService(
      null as unknown as PeopleService,
      ds as unknown as DataSource,
    );
    await notifyOwnersFailure(svc)('daily-job-2026-12-13', 'x');
    await notifyOwnersFailure(svc)('daily-job-2026-12-13', 'x');
    expect(inserts).toHaveLength(1);
    expect(inserts[0][0]).toBe('owner-1');
  });
  it('no DataSource = silent no-op (unit/single-instance)', async () => {
    const svc = new SubscriptionSchedulerService(
      null as unknown as PeopleService,
    );
    await expect(notifyOwnersFailure(svc)('k', 'x')).resolves.toBeUndefined();
  });
});
