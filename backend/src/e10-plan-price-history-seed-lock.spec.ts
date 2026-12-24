// E10 — ensurePlanPriceHistory count-then-insert race: no unique
// backstop on plan_price_history, so two concurrent ensures for a
// history-less plan both counted 0 and both seeded a duplicate
// price-history row (proven synthetic on isolated PG 16.4:
// BEFORE 2 seed rows, AFTER 1). The fix takes a seed advisory
// xact lock inside the caller's transaction before the count.
// These unit tests pin the lock-before-count ordering and the
// seed/no-seed behaviour with fakes — no DB.
import { PeopleService } from './people/people.module';

type EnsurePriv = {
  ensurePlanPriceHistory: (
    plan: { id: string; priceMonthly: number; createdAt: Date },
    em?: unknown,
  ) => Promise<void>;
};

const PLAN_ID = '11111111-1111-4111-8111-111111111111';
const CREATED = new Date('2026-01-01T00:00:00.000Z');

const mk = (): { svc: EnsurePriv; order: string[]; saved: unknown[] } => {
  const order: string[] = [];
  const saved: unknown[] = [];
  const svc = Object.create(PeopleService.prototype) as EnsurePriv;
  Object.assign(svc, {
    priceHistory: {
      count: () => {
        order.push('count');
        return Promise.resolve(saved.length);
      },
      create: <T>(x: T) => x,
      save: (x: unknown) => {
        order.push('save');
        saved.push(x);
        return Promise.resolve(x);
      },
    },
  });
  return { svc, order, saved };
};

const fakeEm = (svc: EnsurePriv, order: string[]) => ({
  query: (sql: string, params?: unknown[]) => {
    order.push(`lock:${typeof params?.[0] === 'string' ? params[0] : ''}`);
    expect(sql).toContain('pg_advisory_xact_lock');
    return Promise.resolve([]);
  },
  getRepository: () =>
    (svc as unknown as { priceHistory: unknown }).priceHistory,
});

describe('E10 ensurePlanPriceHistory seed lock', () => {
  it('takes the seed advisory lock BEFORE counting', async () => {
    const { svc, order, saved } = mk();
    await svc.ensurePlanPriceHistory(
      { id: PLAN_ID, priceMonthly: 500, createdAt: CREATED },
      fakeEm(svc, order),
    );
    expect(order).toEqual([
      `lock:plan-price-history-seed:${PLAN_ID}`,
      'count',
      'save',
    ]);
    expect(saved).toEqual([
      {
        planId: PLAN_ID,
        priceMonthly: 500,
        validFrom: CREATED,
        validTo: null,
      },
    ]);
  });

  it('does not seed again when history already exists', async () => {
    const { svc, order, saved } = mk();
    saved.push({ planId: PLAN_ID });
    await svc.ensurePlanPriceHistory(
      { id: PLAN_ID, priceMonthly: 500, createdAt: CREATED },
      fakeEm(svc, order),
    );
    expect(order).toEqual([`lock:plan-price-history-seed:${PLAN_ID}`, 'count']);
    expect(saved).toHaveLength(1);
  });

  it('legacy fake without em.query still seeds (unlocked fallback)', async () => {
    const { svc, saved } = mk();
    await svc.ensurePlanPriceHistory({
      id: PLAN_ID,
      priceMonthly: 500,
      createdAt: CREATED,
    });
    expect(saved).toHaveLength(1);
  });
});
