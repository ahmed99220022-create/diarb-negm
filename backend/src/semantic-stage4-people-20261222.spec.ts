// Semantic-stage4 fix (2026-12-22): proof per audit item
// P1-S4-1 + P2-S4-1..9 (diarb-negm-merge-stage4-semantic-audit).
// Behavioural where a pure/stubbable surface exists; static pins
// only where execution needs PG/CI (those stay NOT RUN on the
// final union — see the fix report).
import type { AuthedUser } from './common';
import {
  DeliveryCompanyCreateDto,
  DeliveryCompanyUpdateDto,
  PeopleService,
} from './people/people.module';
import { planWalletSpendReversals } from './commerce/commerce.module';

/** The summary-row fields these tests exercise, with their real
 *  types (the full SubscriptionSummary row carries many more
 *  fields the aggregation under test never reads). */
interface Row {
  vendorId: string;
  ownerId: string;
  businessName: string;
  ownerName: string;
  ownerEmail: string;
  categoryName: string;
  subscriptionId: string | null;
  status: string;
  vendorStatus: string;
  revenueModel: string;
  startsAt: string | null;
  amountMonthly: number;
  totalPaidLifetime: number;
  totalPaidInRange: number;
  totalCommissionInRange: number;
  paidThisMonth: number;
  owedAmount: number;
  commissionOwed: number;
  commissionPaid: number;
}
const row = (over: Partial<Row>): Row => ({
  vendorId: 'v',
  ownerId: 'o1',
  businessName: 'Biz',
  ownerName: 'Owner',
  ownerEmail: 'o@example.com',
  categoryName: 'Cat',
  subscriptionId: 'sub-1',
  status: 'active',
  vendorStatus: 'approved',
  revenueModel: 'subscription',
  startsAt: '2026-01-15',
  amountMonthly: 100,
  totalPaidLifetime: 100,
  totalPaidInRange: 0,
  totalCommissionInRange: 0,
  paidThisMonth: 0,
  owedAmount: 0,
  commissionOwed: 0,
  commissionPaid: 0,
  ...over,
});

/** Typed stub surface for the private collaborators the public
 *  methods under test call. Each signature mirrors the real one
 *  (narrowed only to the fields/return the code path reads), so
 *  no blanket `any`/`Record<string, unknown>` mock is needed and
 *  private members are never accessed through the class type. */
interface MockPeopleService {
  runSubscriptionHealsIfNeeded: () => Promise<void>;
  cleanTrialUserNames: () => ReturnType<PeopleService['cleanTrialUserNames']>;
  kickDueSubscriptionSweep: () => void;
  vendors: { find: () => Promise<Array<{ id: string }>> };
  subscriptionSummariesBatch: () => Promise<Row[]>;
  assertOwner: (user: AuthedUser, ...granted: string[]) => Promise<void>;
}

function peopleSvc(
  allRows: Row[],
  assertOwner: MockPeopleService['assertOwner'] = () => Promise.resolve(),
): PeopleService {
  const svc = Object.create(
    PeopleService.prototype,
  ) as unknown as MockPeopleService;
  svc.runSubscriptionHealsIfNeeded = () => Promise.resolve();
  svc.cleanTrialUserNames = () =>
    Promise.resolve({ renamed: 0, skippedSeedOff: true });
  svc.kickDueSubscriptionSweep = () => undefined;
  svc.vendors = {
    find: () => Promise.resolve(allRows.map((r) => ({ id: r.vendorId }))),
  };
  svc.subscriptionSummariesBatch = () =>
    Promise.resolve(allRows.map((r) => ({ ...r })));
  svc.assertOwner = assertOwner;
  return svc as unknown as PeopleService;
}
type ByModel = Awaited<
  ReturnType<PeopleService['listSubscribers']>
>['totals']['byModel'];
const bucketSum = (byModel: ByModel, k: keyof ByModel[string]) =>
  Math.round(Object.values(byModel).reduce((a, b) => a + b[k], 0) * 100) / 100;

describe('P1-S4-1 listSubscribers byModel matches filters and sums to totals', () => {
  const rows = () => [
    row({
      vendorId: 'a',
      businessName: 'Alpha Shop',
      commissionOwed: 0.1,
      commissionPaid: 1,
    }),
    row({
      vendorId: 'b',
      businessName: 'Beta Shop',
      ownerId: 'o2',
      commissionOwed: 99,
    }),
    // commission-only debtor (no subscription terms -> status none)
    row({
      vendorId: 'c',
      businessName: 'Alpha Commission',
      subscriptionId: null,
      status: 'none',
      revenueModel: 'commission',
      amountMonthly: 0,
      commissionOwed: 0.2,
      commissionPaid: 5,
    }),
    row({
      vendorId: 'd',
      businessName: 'Delta Commission',
      subscriptionId: null,
      status: 'none',
      revenueModel: 'commission',
      amountMonthly: 0,
      commissionOwed: 77,
    }),
  ];

  it('q filter: non-matching debtor AND filtered-out subscriber stay out; buckets sum exactly', async () => {
    const out = await peopleSvc(rows()).listSubscribers({ q: 'alpha' });
    expect(out.subscribers.map((r) => r.vendorId)).toEqual(['a']);
    // 0.1 (a) + 0.2 (matching debtor c); b's 99 and d's 77 excluded.
    expect(out.totals.totalCommissionOwed).toBe(0.3);
    expect(bucketSum(out.totals.byModel, 'totalCommissionOwed')).toBe(0.3);
    expect(out.totals.byModel.commission.totalCommissionOwed).toBe(0.2);
    expect(out.totals.totalCommissionPaid).toBe(6);
    expect(bucketSum(out.totals.byModel, 'totalCommissionPaid')).toBe(6);
    // Count/monthly/owed buckets sum to the displayed-row totals.
    expect(bucketSum(out.totals.byModel, 'vendorCount')).toBe(
      out.totals.activityCount,
    );
    expect(bucketSum(out.totals.byModel, 'totalMonthly')).toBe(
      out.totals.totalMonthly,
    );
    expect(bucketSum(out.totals.byModel, 'totalOwed')).toBe(
      out.totals.totalOwed,
    );
  });

  it('date filter: debtor outside range (or with no startsAt) stays out', async () => {
    const data = [
      row({ vendorId: 'a', startsAt: '2026-02-10', commissionOwed: 10 }),
      row({
        vendorId: 'c',
        subscriptionId: null,
        status: 'none',
        revenueModel: 'commission',
        startsAt: '2026-02-20',
        commissionOwed: 20,
      }),
      row({
        vendorId: 'd',
        subscriptionId: null,
        status: 'none',
        revenueModel: 'commission',
        startsAt: '2025-12-01',
        commissionOwed: 70,
      }),
      row({
        vendorId: 'e',
        subscriptionId: null,
        status: 'none',
        revenueModel: 'commission',
        startsAt: null,
        commissionOwed: 80,
      }),
    ];
    const out = await peopleSvc(data).listSubscribers({
      from: '2026-02-01',
      to: '2026-02-28',
    });
    expect(out.totals.totalCommissionOwed).toBe(30);
    expect(bucketSum(out.totals.byModel, 'totalCommissionOwed')).toBe(30);
  });

  it('commission-only debtor alone: money surfaces, vendorCount stays displayed rows (documented choice)', async () => {
    const out = await peopleSvc([
      row({
        vendorId: 'c',
        subscriptionId: null,
        status: 'none',
        revenueModel: 'commission',
        amountMonthly: 0,
        commissionOwed: 42.5,
      }),
    ]).listSubscribers({});
    expect(out.subscribers).toEqual([]);
    expect(out.totals.activityCount).toBe(0);
    expect(out.totals.totalCommissionOwed).toBe(42.5);
    expect(out.totals.byModel.commission.totalCommissionOwed).toBe(42.5);
    expect(bucketSum(out.totals.byModel, 'vendorCount')).toBe(0);
  });

  it('no filter: every subscriber + debtor commission included, still exact', async () => {
    const out = await peopleSvc(rows()).listSubscribers({});
    expect(out.totals.totalCommissionOwed).toBe(176.3);
    expect(bucketSum(out.totals.byModel, 'totalCommissionOwed')).toBe(176.3);
    expect(bucketSum(out.totals.byModel, 'vendorCount')).toBe(2);
  });
});

describe('P2-S4-9c allSettled semantics (stricter kept, documented)', () => {
  it('suspended with no debt -> not settled', async () => {
    const out = await peopleSvc([
      row({ vendorId: 'a', status: 'suspended', vendorStatus: 'suspended' }),
    ]).duesSummary();
    expect(out.allSettled).toBe(false);
  });
  it('noSubscriptionCount>0 alone does not block allSettled (coverage signal)', async () => {
    const out = await peopleSvc([
      row({ vendorId: 'a' }),
      row({ vendorId: 'b', subscriptionId: null, status: 'none' }),
    ]).duesSummary();
    expect(out.noSubscriptionCount).toBe(1);
    expect(out.allSettled).toBe(true);
  });
  it('commission-only debt -> not settled', async () => {
    const out = await peopleSvc([
      row({
        vendorId: 'c',
        subscriptionId: null,
        status: 'none',
        revenueModel: 'commission',
        commissionOwed: 5,
      }),
    ]).duesSummary();
    expect(out.allSettled).toBe(false);
    expect(out.totalCommissionOwed).toBe(5);
  });
});

describe('P2-S4-1 wallet planner legacy = all-or-nothing in the planner itself', () => {
  const spends = [
    { id: 's1', refundRequestId: 'r1', amount: -30 },
    { id: 's2', refundRequestId: 'r1', amount: -20 },
  ];
  it('legacy unlinked reversal -> [] (never earliest-spend assumption)', () => {
    expect(
      planWalletSpendReversals(spends, [{ refundRequestId: 'r1', amount: 50 }]),
    ).toEqual([]);
    expect(
      planWalletSpendReversals(spends, [
        { refundRequestId: 'r1', reversesEntryId: 's1', amount: 30 },
        { refundRequestId: 'r1', amount: 20 },
      ]),
    ).toEqual([]);
  });
  it('linked-only: second spend still reverses', () => {
    expect(
      planWalletSpendReversals(spends, [
        { refundRequestId: 'r1', reversesEntryId: 's1' },
      ]).map((x) => x.id),
    ).toEqual(['s2']);
    expect(planWalletSpendReversals(spends, [])).toHaveLength(2);
  });
});

describe('P2-S4-9a authz-first wrong-field trap', () => {
  it('non-owner gets 403 before the wrong-field trap (create + update)', async () => {
    const admin: AuthedUser = {
      id: 'x',
      sub: 'x',
      phone: null,
      role: 'admin',
    };
    const createDto: DeliveryCompanyCreateDto = {
      name: 'Co',
      revenueModel: 'subscription',
      subscriptionAmount: 5,
    };
    const updateDto: DeliveryCompanyUpdateDto = { subscriptionAmount: 5 };
    const svc = peopleSvc([], () =>
      Promise.reject(new Error('forbidden-stub')),
    );
    await expect(svc.createDeliveryCompany(admin, createDto)).rejects.toThrow(
      'forbidden-stub',
    );
    await expect(
      svc.updateDeliveryCompany(
        '00000000-0000-4000-8000-000000000000',
        admin,
        updateDto,
      ),
    ).rejects.toThrow('forbidden-stub');
    // Owner still hits the trap loudly.
    await expect(
      peopleSvc([]).createDeliveryCompany(admin, createDto),
    ).rejects.toThrow('subscriptionAmountMonthly');
  });
});
