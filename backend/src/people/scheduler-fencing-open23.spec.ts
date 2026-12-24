// OPEN-23 fencing P1: pooled scheduler lock must heartbeat,
// carry a monotonic token, hand ctx to the task, and fail loud
// (never silent success) when the lock connection dies mid-run.
jest.mock('./people.module', () => ({
  PeopleService: class MockPeopleService {},
}));
import { readFileSync } from 'fs';
import { join } from 'path';
import { SubscriptionSchedulerService } from './subscription-scheduler.service';
import type { PeopleService } from './people.module';
import type { DataSource } from 'typeorm';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function fakeDs(state: { heartbeatFails: boolean }) {
  const runner = {
    connect: () => Promise.resolve(undefined),
    release: () => Promise.resolve(undefined),
    query: async (sql: string) => {
      await Promise.resolve();
      if (sql.includes('pg_try_advisory_lock')) return [{ locked: true }];
      if (sql.includes('scheduler_fencing_tokens')) return [{ token: 7 }];
      if (sql.includes('pg_advisory_unlock')) return [{ unlocked: true }];
      if (sql.includes('SELECT 1')) {
        if (state.heartbeatFails) throw new Error('connection dead');
        return [{ ok: 1 }];
      }
      return [];
    },
  };
  return { createQueryRunner: () => runner } as unknown as DataSource;
}

describe('OPEN-23 fencing P1 — pooled scheduler lock', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    delete process.env.SCHEDULER_LOCK;
    delete process.env.SCHEDULER_LOCK_DATABASE_URL;
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    process.env = { ...saved };
    jest.restoreAllMocks();
  });

  it('hands the task a ctx with the bumped fencing token', async () => {
    const svc = new SubscriptionSchedulerService(
      null as unknown as PeopleService,
      fakeDs({ heartbeatFails: false }),
    );
    const out = await svc.withDistributedLock(
      't-ok',
      (ctx) => {
        expect(ctx.fencingToken).toBe(7);
        expect(ctx.isCurrent()).toBe(true);
        ctx.assertCurrent();
        return Promise.resolve('done');
      },
      { exclusive: true, heartbeatMs: 10 },
    );
    expect(out).toEqual({ acquired: true, result: 'done' });
  });

  it('lock connection dying mid-run fails loud, never silent success', async () => {
    const state = { heartbeatFails: false };
    const svc = new SubscriptionSchedulerService(
      null as unknown as PeopleService,
      fakeDs(state),
    );
    await expect(
      svc.withDistributedLock(
        't-lost',
        async (ctx) => {
          state.heartbeatFails = true;
          await sleep(60);
          expect(ctx.isCurrent()).toBe(false);
          expect(ctx.signal.aborted).toBe(true);
          return 'should-not-succeed';
        },
        { exclusive: true, heartbeatMs: 10 },
      ),
    ).rejects.toThrow(/lock t-lost lost/);
  });

  it('dedicated leader path threads ctx and asserts after fn (pin)', () => {
    const src = readFileSync(
      join(__dirname, 'subscription-scheduler.service.ts'),
      'utf8',
    );
    // Union resolution (team8): HEAD threads ctx via
    // withLeaderLock(name, fn, {heartbeatMs}) and leader-lock.ts
    // itself asserts after fn — stronger than the 1f80b7fa
    // wrapper; pin both halves of that invariant.
    expect(src).toContain('withLeaderLock(name, fn, {');
    const leader = readFileSync(
      join(__dirname, '..', 'scale', 'leader-lock.ts'),
      'utf8',
    );
    expect(leader).toContain('const result = await fn(ctx);');
    expect(leader).toContain('ctx.assertCurrent();');
  });

  it('settlements list has deterministic secondary order (pin)', () => {
    const src = readFileSync(
      join(__dirname, '..', 'settlements', 'settlements.module.ts'),
      'utf8',
    );
    expect(src).toContain("order: { createdAt: 'DESC', id: 'DESC' }");
  });
});
