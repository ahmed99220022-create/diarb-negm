// R65 — unit tests for the per-vendor revenue-model gate (no DB).
// The gate lives in commission.ts as pure functions so the model
// matrix (3 models x order/booking categories) is testable without
// a database; the service-level paths (approve / terms / receipts /
// reports) are covered by the jest e2e spec + test-e2e.py.
import {
  REVENUE_MODELS,
  isRevenueModel,
  isOrderCategorySlug,
  ORDER_CATEGORY_SLUGS,
  subscriptionAccrues,
  commissionAccrues,
  effectiveCommissionPercentForModel,
} from './commission';

describe('isRevenueModel', () => {
  it('accepts exactly the three models', () => {
    expect(REVENUE_MODELS).toEqual(['subscription', 'commission', 'both']);
    for (const m of REVENUE_MODELS) expect(isRevenueModel(m)).toBe(true);
  });
  it('rejects anything else', () => {
    for (const bad of [
      'Subscription',
      'COMMISSION',
      '',
      'subscription+commission',
      null,
      undefined,
      0,
    ]) {
      expect(isRevenueModel(bad)).toBe(false);
    }
  });
});

describe('accrual matrix: 3 models x order/booking categories', () => {
  // The contract: subscription -> dues accrue, commission NEVER;
  // commission -> commission accrues on buy-online orders only, NO
  // subscription; both -> both accrue. Booking sections (non-order
  // categories) never accrue commission under any model.
  const orderSlugs = [...ORDER_CATEGORY_SLUGS];
  const bookingSlugs = [
    'doctors',
    'sports',
    'estate',
    'cars',
    'education',
    'events',
    'jobs',
    'services',
    'government',
    'classifieds',
    'news',
    'halls',
  ];
  for (const slug of bookingSlugs) {
    expect(isOrderCategorySlug(slug)).toBe(false);
  }

  const cases: Array<{
    model: 'subscription' | 'commission' | 'both';
    sub: boolean;
    commOrder: boolean;
    commBooking: boolean;
  }> = [
    { model: 'subscription', sub: true, commOrder: false, commBooking: false },
    { model: 'commission', sub: false, commOrder: true, commBooking: false },
    { model: 'both', sub: true, commOrder: true, commBooking: false },
  ];
  for (const c of cases) {
    it(`${c.model}: subscription accrues=${c.sub}`, () => {
      expect(subscriptionAccrues(c.model)).toBe(c.sub);
    });
    it(`${c.model}: commission accrues on order categories=${c.commOrder}`, () => {
      for (const slug of orderSlugs) {
        expect(commissionAccrues(c.model) && isOrderCategorySlug(slug)).toBe(
          c.commOrder,
        );
      }
    });
    it(`${c.model}: commission never accrues on booking categories`, () => {
      for (const slug of bookingSlugs) {
        expect(commissionAccrues(c.model) && isOrderCategorySlug(slug)).toBe(
          c.commBooking,
        );
      }
    });
  }

  it('a missing/legacy model behaves as subscription (today’s behaviour)', () => {
    expect(subscriptionAccrues(null)).toBe(true);
    expect(subscriptionAccrues(undefined)).toBe(true);
    expect(commissionAccrues(null)).toBe(false);
    expect(commissionAccrues(undefined)).toBe(false);
  });
});

describe('effectiveCommissionPercentForModel', () => {
  // Stored % + explicit flag + global % -> the % commission accrues at.
  it('subscription-only is always 0, whatever is stored', () => {
    expect(
      effectiveCommissionPercentForModel('subscription', 10, true, 10),
    ).toBe(0);
    expect(
      effectiveCommissionPercentForModel('subscription', 25, false, 10),
    ).toBe(0);
    expect(
      effectiveCommissionPercentForModel('subscription', 0, false, 10),
    ).toBe(0);
    expect(effectiveCommissionPercentForModel(null, 10, true, 10)).toBe(0);
  });
  it('commission/both: an explicit per-vendor % wins (any value incl. 0%)', () => {
    expect(effectiveCommissionPercentForModel('commission', 10, true, 10)).toBe(
      10,
    );
    expect(effectiveCommissionPercentForModel('commission', 0, true, 10)).toBe(
      0,
    );
    expect(effectiveCommissionPercentForModel('both', 5, true, 10)).toBe(5);
    expect(effectiveCommissionPercentForModel('both', 0, true, 7)).toBe(0);
  });
  it('commission/both: no explicit rate falls back to the global %', () => {
    expect(effectiveCommissionPercentForModel('commission', 0, false, 10)).toBe(
      10,
    );
    expect(effectiveCommissionPercentForModel('both', 0, false, 7)).toBe(7);
  });
  it('commission/both: a stored % above 0 counts as explicit (legacy rows)', () => {
    expect(
      effectiveCommissionPercentForModel('commission', 25, false, 10),
    ).toBe(25);
    expect(effectiveCommissionPercentForModel('both', 12.5, false, 10)).toBe(
      12.5,
    );
  });
});
