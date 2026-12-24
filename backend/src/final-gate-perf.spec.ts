// FINAL-GATE-PERF — loadSubscriptionContext narrow selects +
// linear wallet grouping. The vendor-list/dashboard summary loads
// ALL orders/bookings/refunds/wallet rows for the listed vendors;
// only the fields the commission/pending-refund math reads may be
// selected, and pending-refund remaining must equal the old
// per-refund wallet filter exactly.
import { PeopleService } from './people/people.module';
import { Order, Booking, Category, Vendor } from './entities';

type Row = Record<string, unknown>;

interface CapturedQuery {
  select: Record<string, boolean>;
  where: unknown;
}

interface MockRepo {
  find: (q: CapturedQuery) => Promise<Row[]>;
  findOne: () => Promise<null>;
}

interface MockPeopleService {
  users: MockRepo;
  subs: MockRepo;
  plans: MockRepo;
  payments: MockRepo;
  priceHistory: MockRepo;
  appConfig: MockRepo;
  vendorTermsHistory: MockRepo;
  refunds: MockRepo;
  walletLedger: MockRepo;
  vendors: {
    manager: { getRepository: (e: { name: string }) => MockRepo };
  };
  subscriptionSummariesBatch: PeopleService['subscriptionSummariesBatch'];
}

function makeService(
  captured: Record<string, CapturedQuery>,
  subsRows: Row[] = [],
): { svc: MockPeopleService; vendor: Vendor } {
  const svc = Object.create(
    PeopleService.prototype,
  ) as unknown as MockPeopleService;
  const repo = (name: string, rows: Row[]): MockRepo => ({
    find: (q: CapturedQuery) => {
      captured[name] = q;
      return Promise.resolve(rows);
    },
    findOne: () => Promise.resolve(null),
  });
  const vendor = {
    id: 'v-1',
    ownerId: 'u-1',
    categoryId: 'c-1',
    revenueModel: 'commission',
    commissionPercent: 10,
    commissionExplicit: true,
  } as unknown as Vendor;
  svc.users = repo('users', [{ id: 'u-1', fullName: 'Owner' }]);
  svc.subs = repo('subs', subsRows);
  svc.plans = repo('plans', [
    { id: 'plan-1', nameAr: 'خطة', priceMonthly: 100 },
  ]);
  svc.payments = repo('payments', []);
  svc.priceHistory = repo('priceHistory', []);
  svc.appConfig = repo('appConfig', []);
  svc.vendorTermsHistory = repo('terms', []);
  svc.refunds = repo('refunds', [
    {
      id: 'r-1',
      vendorId: 'v-1',
      status: 'approved',
      kind: 'order',
      orderId: 'o-1',
      bookingId: null,
      amount: 50,
      originalTotal: 500,
    },
    {
      id: 'r-2',
      vendorId: 'v-1',
      status: 'disputed',
      kind: 'order',
      orderId: 'o-2',
      bookingId: null,
      amount: 20,
      originalTotal: 200,
    },
    {
      id: 'r-3',
      vendorId: 'v-1',
      status: 'settled_cash',
      kind: 'order',
      orderId: 'o-3',
      bookingId: null,
      amount: 5,
      originalTotal: 100,
    },
  ]);
  svc.walletLedger = repo('wallet', [
    { refundRequestId: 'r-1', amount: 50 },
    { refundRequestId: 'r-1', amount: -20 },
    { refundRequestId: 'r-2', amount: 20 },
    { refundRequestId: null, amount: 999 },
    { refundRequestId: 'r-3', amount: 5 },
  ]);
  const byEntity: Record<string, MockRepo> = {
    [Category.name]: repo('cats', [
      { id: 'c-1', nameAr: 'مطاعم', slug: 'restaurants' },
    ]),
    [Order.name]: repo('orders', [
      {
        id: 'o-1',
        vendorId: 'v-1',
        status: 'delivered',
        paymentMethod: 'cash_on_delivery',
        paymentStatus: 'paid',
        total: 500,
        subtotal: 500,
        cashOnDeliveryFee: 0,
        deliveryFee: 0,
        commissionRateSnapshot: 10,
        commissionAccruesSnapshot: true,
        createdAt: new Date(),
      },
    ]),
    [Booking.name]: repo('bookings', []),
  };
  svc.vendors = {
    manager: { getRepository: (e: { name: string }) => byEntity[e.name] },
  };
  return { svc, vendor };
}

describe('final-gate-perf: subscription summary context', () => {
  it('selects only math fields for orders/bookings/refunds/wallet', async () => {
    const captured: Record<string, CapturedQuery> = {};
    const { svc, vendor } = makeService(captured);
    await svc.subscriptionSummariesBatch([vendor], null, null);
    // +amountDueNow/balanceDue/paymentModeSnapshot: orderMoney
    // commission accrues on COLLECTED money only (partial/split
    // payment), so the math reads all three.
    expect(Object.keys(captured.orders.select).sort()).toEqual([
      'amountDueNow',
      'balanceDue',
      'balancePaidAt', // Subs-wallet adv5 P1-3: orderMoney reads it
      'cashOnDeliveryFee',
      'commissionAccruesSnapshot',
      'commissionRateSnapshot',
      'createdAt',
      'deliveryFee',
      'id',
      'paymentMethod',
      'paymentModeSnapshot',
      'paymentStatus',
      'status',
      'subtotal',
      'total',
      'vendorId',
    ]);
    expect(Object.keys(captured.bookings.select).sort()).toEqual([
      'balanceMethod',
      'commissionAccruesSnapshot',
      'commissionRateSnapshot',
      'createdAt',
      'id',
      'paidAmount',
      'paidCashAmount',
      'paidOnlineAmount',
      'paymentMethod',
      'paymentStatus',
      'resourceId',
      'resourceType',
      'status',
      'totalPrice',
      'vendorId',
      'walletCreditApplied',
    ]);
    expect(Object.keys(captured.refunds.select).sort()).toEqual([
      'amount',
      'bookingId',
      'id',
      'kind',
      'orderId',
      'originalTotal',
      'status',
      'vendorId',
    ]);
    expect(Object.keys(captured.wallet.select).sort()).toEqual([
      'amount',
      'refundRequestId',
    ]);
    // Object select syntax only — TypeORM v1 removed string-array
    // select (scale branch shipped it for users/cats; boot daily-job
    // snapshot failed on a real DB while repo mocks passed).
    expect(Object.keys(captured.users.select).sort()).toEqual([
      'email',
      'fullName',
      'gender',
      'id',
      'phone',
    ]);
    expect(Object.keys(captured.cats.select).sort()).toEqual([
      'id',
      'nameAr',
      'slug',
    ]);
  });

  it('global-scale scoped plan load: only referenced planIds, skipped when no subs', async () => {
    const captured: Record<string, CapturedQuery> = {};
    const { svc, vendor } = makeService(captured, [
      {
        id: 's-1',
        vendorId: 'v-1',
        planId: 'plan-1',
        status: 'active',
        startDate: '2026-12-01',
        endDate: '2027-01-01',
        createdAt: new Date(),
      },
    ]);
    await svc.subscriptionSummariesBatch([vendor], null, null);
    expect(captured.plans.where).toEqual([{ id: 'plan-1' }]);
    expect(captured.priceHistory.where).toEqual([{ planId: 'plan-1' }]);

    const captured2: Record<string, CapturedQuery> = {};
    const noSubs = makeService(captured2, []);
    await noSubs.svc.subscriptionSummariesBatch([noSubs.vendor], null, null);
    expect(captured2.plans).toBeUndefined();
    expect(captured2.priceHistory).toBeUndefined();
  });

  it('pending-refund remaining = old per-refund filter result', async () => {
    const captured: Record<string, CapturedQuery> = {};
    const { svc, vendor } = makeService(captured);
    const [row] = await svc.subscriptionSummariesBatch([vendor], null, null);
    // r-1: 50-20=30 pending; r-2 disputed: 20 pending; r-3 settled: excluded.
    expect(row.pendingRefundDeductionCount).toBe(2);
    expect(row.pendingRefundDeductions).toBe(50);
    // Commission on o-1 net of approved refund 50: (500-50)*10% = 45.
    expect(row.commissionAccrued).toBe(45);
  });
});
