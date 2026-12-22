// ensurePlanPriceHistory count-insert race (2026-12-22): REAL isolated
// PostgreSQL, synthetic only. plan_price_history has NO unique on
// planId (only plain indexes), so concurrent ensures on a legacy plan
// with zero history rows could all count 0 and all insert a seed row
// (duplicate open history -> priceAtMonth ambiguity). The updatePlan
// door serialises via the plan money lock, but the ensure itself must
// be safe for any caller / instance. Runs only when
// PLANPRICE_LIVE_PG_URL points at a local throwaway cluster (never
// :5432, never remote); without it one explicit NOT RUN guard case
// registers instead of a skip.
import { randomUUID } from 'crypto';
import { DataSource } from 'typeorm';
import { PlanPriceHistory } from './entities';
import { PeopleService } from './people/people.module';

const URL_ = process.env.PLANPRICE_LIVE_PG_URL;
if (!URL_) {
  describe('plan price history ensure race (not configured)', () => {
    it('live cases NOT RUN here: PLANPRICE_LIVE_PG_URL unset', () => {
      expect(URL_).toBeUndefined();
    });
  });
}
const describeLive = (URL_ ? describe : () => undefined) as typeof describe;
const N = 20;

type EnsureFn = (
  plan: { id: string; priceMonthly: number; createdAt: Date },
  em?: unknown,
) => Promise<void>;

describeLive('ensurePlanPriceHistory concurrency live PG', () => {
  let ds: DataSource;
  let ensure: EnsureFn;
  const q = (sql: string, params?: unknown[]) =>
    ds.query(sql, params) as Promise<Array<Record<string, unknown>>>;

  const mkPlan = () => ({
    id: randomUUID(),
    priceMonthly: 100,
    createdAt: new Date('2026-01-01T00:00:00Z'),
  });
  const countFor = async (planId: string) => {
    const rows = await q(
      `SELECT count(*)::int AS n FROM plan_price_history WHERE "planId" = $1`,
      [planId],
    );
    return Number(rows[0].n);
  };
  const wave = async (fn: (i: number) => Promise<void>) => {
    const settled = await Promise.allSettled(
      Array.from({ length: N }, (_, i) => fn(i)),
    );
    const bad = settled.filter(
      (r): r is PromiseRejectedResult => r.status === 'rejected',
    );
    if (bad.length) {
      throw new Error(
        `${bad.length}/${N} concurrent ensures rejected: ` +
          bad
            .map((r) => String((r.reason as Error)?.message ?? r.reason))
            .join(' | '),
      );
    }
  };

  beforeAll(async () => {
    const u = new URL(URL_!);
    if (
      !['127.0.0.1', 'localhost'].includes(u.hostname) ||
      (u.port || '5432') === '5432'
    ) {
      throw new Error('race spec refuses non-local or shared :5432 PG');
    }
    ds = new DataSource({
      type: 'postgres',
      url: URL_!,
      entities: [PlanPriceHistory],
      synchronize: false,
      extra: { max: 30 },
    });
    await ds.initialize();
    await q(`DROP TABLE IF EXISTS plan_price_history CASCADE`);
    // Entity shape, deliberately WITHOUT any unique on planId.
    await q(`CREATE TABLE plan_price_history (
               id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
               "planId" varchar NOT NULL,
               "priceMonthly" numeric(10,2) NOT NULL,
               "validFrom" timestamptz NOT NULL,
               "validTo" timestamptz NULL,
               "createdAt" timestamptz NOT NULL DEFAULT now())`);
    await q(`CREATE INDEX "IDX_pph_plan" ON plan_price_history ("planId")`);
    await q(
      `ALTER TABLE plan_price_history ENABLE ROW LEVEL SECURITY`,
    );
    // Real service method, constructor bypassed: ensure only touches
    // this.ds / this.priceHistory / moneyRepo.
    const svc = Object.create(PeopleService.prototype) as Record<
      string,
      unknown
    >;
    svc.ds = ds;
    svc.priceHistory = ds.getRepository(PlanPriceHistory);
    ensure = (plan, em) =>
      (
        svc as unknown as { ensurePlanPriceHistory: EnsureFn }
      ).ensurePlanPriceHistory(plan, em);
  }, 60000);
  afterAll(async () => {
    await ds?.destroy().catch(() => undefined);
  });

  it('x20 concurrent ensures without em -> exactly one seed row', async () => {
    for (let round = 0; round < 5; round++) {
      const plan = mkPlan();
      await wave(() => ensure(plan));
      expect(await countFor(plan.id)).toBe(1);
      await wave(() => ensure(plan));
      expect(await countFor(plan.id)).toBe(1);
    }
  }, 120000);

  it('x20 concurrent ensures in separate transactions -> exactly one seed row', async () => {
    for (let round = 0; round < 5; round++) {
      const plan = mkPlan();
      await wave(() => ds.transaction((em) => ensure(plan, em)));
      expect(await countFor(plan.id)).toBe(1);
      await wave(() => ds.transaction((em) => ensure(plan, em)));
      expect(await countFor(plan.id)).toBe(1);
    }
  }, 120000);

  it('seed row keeps old price + plan creation time; other plans unaffected', async () => {
    const a = mkPlan();
    const b = mkPlan();
    await wave((i) => ensure(i % 2 ? a : b));
    expect(await countFor(a.id)).toBe(1);
    expect(await countFor(b.id)).toBe(1);
    const rows = await q(
      `SELECT "priceMonthly"::float AS p, "validFrom", "validTo"
         FROM plan_price_history WHERE "planId" = $1`,
      [a.id],
    );
    expect(rows[0].p).toBe(100);
    expect(new Date(rows[0].validFrom as string).toISOString()).toBe(
      '2026-01-01T00:00:00.000Z',
    );
    expect(rows[0].validTo).toBeNull();
  }, 120000);
});
