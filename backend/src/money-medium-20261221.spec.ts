// Money-medium 2026-12-21 (review items 4-11 + safe lows) —
// negative server tests: every fix must REFUSE / EXCLUDE the bad
// money path, not merely compute the happy one.
import { validate } from 'class-validator';
import { transactionCommissionTerms } from './people/vendor-terms-math';
import { filterPaymentDetailsToEnabled } from './catalog/catalog.module';
import {
  settlementCommissionOwed,
  settlementLockKeys,
} from './settlements/settlements.module';
import { filterReceivableItems } from './finance/budget-receivables';
import { FinanceService } from './finance/finance.module';
import { PeopleService } from './people/people.module';
import {
  CommerceService,
  CreateRefundDto,
  RejectRefundDto,
  assertRefundReason,
} from './commerce/commerce.module';

const VID = '22222222-2222-4222-8222-222222222222';
const VID2 = '22222222-2222-4222-8222-222222222223';
const UID = '33333333-3333-4333-8333-333333333333';
const OID = '11111111-1111-4111-8111-111111111111';
const BID = '44444444-4444-4444-8444-444444444444';
const admin = { id: UID, role: 'admin' } as never;
const adminDs = {
  getRepository: () => ({
    findOne: () => Promise.resolve({ id: UID, role: 'admin' }),
  }),
};

describe('item 7/8 — unified transaction commission terms', () => {
  const trial = [
    {
      revenueModel: 'both',
      amountMonthly: 0,
      commissionPercent: 0,
      kind: 'trial',
      validFrom: '2026-12-01T00:00:00Z',
      validTo: '2026-12-31T00:00:00Z',
    },
  ];
  it('trial period zeroes even a stale accruing snapshot', () => {
    expect(
      transactionCommissionTerms({
        eligible: true,
        snapshotRate: 10,
        snapshotAccrues: true,
        history: trial,
        fallbackModel: 'both',
        fallbackPercent: 10,
        at: '2026-12-10T00:00:00Z',
      }),
    ).toEqual({ rate: 0, accrues: false });
  });
  it('no snapshot reads history rate at transaction time, not current', () => {
    const hist = [
      {
        revenueModel: 'commission',
        amountMonthly: 0,
        commissionPercent: 5,
        kind: 'terms',
        validFrom: '2026-11-01T00:00:00Z',
        validTo: '2026-12-01T00:00:00Z',
      },
      {
        revenueModel: 'commission',
        amountMonthly: 0,
        commissionPercent: 20,
        kind: 'terms',
        validFrom: '2026-12-01T00:00:00Z',
        validTo: null,
      },
    ];
    expect(
      transactionCommissionTerms({
        eligible: true,
        snapshotRate: null,
        snapshotAccrues: null,
        history: hist,
        fallbackModel: 'commission',
        fallbackPercent: 20,
        at: '2026-11-15T00:00:00Z',
      }),
    ).toEqual({ rate: 5, accrues: true });
  });
  it('ineligible section never accrues', () => {
    expect(
      transactionCommissionTerms({
        eligible: false,
        snapshotRate: 10,
        snapshotAccrues: true,
        history: [],
        fallbackModel: 'both',
        fallbackPercent: 10,
        at: '2026-12-10T00:00:00Z',
      }).accrues,
    ).toBe(false);
  });
});

describe('item 5 — disabled payment method numbers never reach customer', () => {
  it('strips disabled wallet/instapay/bank, keeps enabled', () => {
    const out = filterPaymentDetailsToEnabled(
      {
        wallets: { vodafone: '01000000001', etisalat: '01100000002' },
        instapay: 'x@instapay',
        bankAccount: '12345678',
        bankName: 'بنك',
        bankAccountName: 'اسم',
      },
      ['vodafone_cash', 'cash_on_delivery'],
    );
    expect(out).toEqual({ wallets: { vodafone: '01000000001' } });
  });
  it('legacy null enabled list derives (nothing stripped)', () => {
    const d = { instapay: 'x@instapay' };
    expect(filterPaymentDetailsToEnabled(d, null)).toBe(d);
  });
});

describe('item 6 — settlement period bounds + unified lock', () => {
  it('December settlement ignores January commission accrued/paid', () => {
    expect(
      settlementCommissionOwed(
        {
          commissionAccrued: 300,
          commissionPaid: 250,
          commissionAccruedByMonth: { '2026-12': 100, '2027-01': 200 },
          totalCommissionInRange: 30,
        },
        '2026-12-31',
      ),
    ).toBe(70);
  });
  it('no period keeps lifetime; lock keys include commission-pay', () => {
    expect(
      settlementCommissionOwed(
        { commissionAccrued: 300, commissionPaid: 250 },
        null,
      ),
    ).toBe(50);
    expect(settlementLockKeys(VID)).toEqual([
      `settlement:${VID}`,
      `commission-pay:${VID}`,
    ]);
  });
});

describe('item 9 — employee commission receivable subset', () => {
  const item = {
    id: 'empcomm:e1',
    kind: 'employee_commission',
    side: 'due_from_us',
    amount: 150,
    dueDate: '2026-12-21',
    status: 'due',
    debtorName: 'المنصة',
    debtorId: null,
    creditorName: 'موظف',
    creditorId: 'e1',
    ref: null,
    label: 'عمولة',
    details: {
      perVendor: [
        { vendorId: VID, commission: 100 },
        { vendorId: VID2, commission: 50 },
      ],
    },
  } as never;
  it('vendor filter recomputes amount from that vendor only', () => {
    const out = filterReceivableItems(
      [item],
      {},
      {
        vendorNameIds: new Set([VID]),
        customerIds: null,
        courierIds: null,
        companyIds: null,
        courierFilterActive: false,
        companyFilterActive: false,
        timeFrom: null,
        timeTo: null,
        narrowActive: false,
      },
    );
    expect(out).toHaveLength(1);
    expect(out[0].amount).toBe(100);
  });
  it('no-match vendor filter drops it entirely', () => {
    const out = filterReceivableItems(
      [item],
      {},
      {
        vendorNameIds: new Set(['nope']),
        customerIds: null,
        courierIds: null,
        companyIds: null,
        courierFilterActive: false,
        companyFilterActive: false,
        timeFrom: null,
        timeTo: null,
        narrowActive: false,
      },
    );
    expect(out).toHaveLength(0);
  });
});

describe('item 9 — deliveryWork narrow filter', () => {
  it('vendor filter with no matching delivery empties the section', async () => {
    const svc = Object.create(FinanceService.prototype) as Record<
      string,
      never
    >;
    Object.assign(svc, {
      companies: { find: () => Promise.resolve([]) },
      couriers: {
        find: () =>
          Promise.resolve([
            { id: 'c1', userId: 'u1', companyId: null, company: null },
          ]),
      },
      deliveries: {
        find: () =>
          Promise.resolve([
            {
              id: 'd1',
              courierId: 'c1',
              orderId: OID,
              groupOrderIds: [OID],
              status: 'delivered',
              deliveredAt: new Date('2026-12-10T10:00:00Z'),
              fee: 30,
            },
          ]),
      },
      orders: {
        find: () =>
          Promise.resolve([
            {
              id: OID,
              vendorId: VID2,
              userId: 'cust1',
              orderNumber: 'O1',
              paymentStatus: 'paid',
              total: 100,
            },
          ]),
      },
      users: { find: () => Promise.resolve([{ id: 'u1', fullName: 'مندوب' }]) },
    });
    const out = await (
      svc as unknown as {
        deliveryWorkSection: (
          scope: unknown,
          range: unknown,
          narrow: unknown,
        ) => Promise<{
          totals: { deliveredCount: number; feesEarned: number };
          freelance: unknown[];
        }>;
      }
    ).deliveryWorkSection(
      {
        kind: 'all',
        vendorIds: null,
        customerId: null,
        courierId: null,
        isOwnerLike: true,
      },
      { from: null, to: null },
      {
        vendorNameIds: new Set([VID]),
        customerIds: null,
        courierIds: null,
        companyIds: null,
        courierFilterActive: false,
        companyFilterActive: false,
        timeFrom: null,
        timeTo: null,
        narrowActive: false,
      },
    );
    expect(out.totals.deliveredCount).toBe(0);
    expect(out.totals.feesEarned).toBe(0);
    expect(out.freelance).toHaveLength(0);
  });
});

describe('item 10 — refund reason mandatory everywhere', () => {
  it('blank reason throws Arabic 400', () => {
    expect(() => assertRefundReason('  ')).toThrow(/سبب/);
    expect(() => assertRefundReason(undefined)).toThrow(/سبب/);
    expect(assertRefundReason(' معيب ')).toBe('معيب');
  });
  it('DTOs reject missing reason', async () => {
    const a = Object.assign(new CreateRefundDto(), { orderId: OID });
    const b = Object.assign(new RejectRefundDto(), {});
    expect((await validate(a)).length).toBeGreaterThan(0);
    expect((await validate(b)).length).toBeGreaterThan(0);
  });
  it('direct refund without reason refuses before any lookup', async () => {
    const svc = Object.create(CommerceService.prototype) as Record<
      string,
      never
    >;
    await expect(
      (
        svc as unknown as { refundOrder: (...a: unknown[]) => Promise<unknown> }
      ).refundOrder(OID, admin, 10, ''),
    ).rejects.toThrow(/سبب/);
    await expect(
      (
        svc as unknown as {
          refundBooking: (...a: unknown[]) => Promise<unknown>;
        }
      ).refundBooking(BID, admin, 10, undefined),
    ).rejects.toThrow(/سبب/);
    await expect(
      (
        svc as unknown as {
          rejectRefund: (...a: unknown[]) => Promise<unknown>;
        }
      ).rejectRefund(BID, admin, ' '),
    ).rejects.toThrow(/سبب/);
    await expect(
      (
        svc as unknown as {
          requestRefund: (...a: unknown[]) => Promise<unknown>;
        }
      ).requestRefund(admin, { orderId: OID, reason: '' }),
    ).rejects.toThrow(/سبب/);
  });
});

describe('item 4 — delete order/booking never erases money', () => {
  function commerceSvc(extra: Record<string, unknown>) {
    const svc = Object.create(CommerceService.prototype) as Record<
      string,
      unknown
    >;
    Object.assign(svc, {
      ds: {
        ...adminDs,
        transaction: (fn: (tx: unknown) => Promise<unknown>) =>
          fn({
            findOne: async () => {
              const seeded = await (
                extra.orders as
                  | { findOne?: () => Promise<Record<string, unknown>> }
                  | undefined
              )?.findOne?.();
              return { stockRestored: true, userId: 'cust-1', ...seeded };
            },
            find: () => Promise.resolve([]),
            delete: () => Promise.resolve({ affected: 1 }),
            update: () => Promise.resolve({ affected: 0 }),
            query: () => Promise.resolve([]),
            save: (x: unknown) => Promise.resolve(x),
          }),
      },
      audit: { create: (x: unknown) => x, save: () => Promise.resolve({}) },
      stockWatch: { noteStockChange: () => Promise.resolve() },
      freeCourierIfIdle: () => Promise.resolve(),
      findDeliveryForOrder: () => Promise.resolve(null),
      reverseWalletSpendTx: (_tx: unknown, arg: unknown) =>
        (
          extra.reverseWalletSpend as
            | ((o: unknown) => Promise<void>)
            | undefined
        )?.(arg) ?? Promise.resolve(),
      ...extra,
    });
    return svc as unknown as {
      deleteOrder: (id: string, u: never) => Promise<unknown>;
      deleteBooking: (id: string, u: never) => Promise<unknown>;
    };
  }
  it('paid order with unrefunded money: 409, no delete', async () => {
    const svc = commerceSvc({
      orders: {
        findOne: () =>
          Promise.resolve({
            id: OID,
            vendorId: VID,
            orderNumber: 'O1',
            status: 'confirmed',
            paymentStatus: 'paid',
            total: 200,
            amountDueNow: 200,
            walletCreditApplied: 0,
            deliveryGroupId: null,
          }),
      },
      refunds: { find: () => Promise.resolve([]) },
    });
    await expect(svc.deleteOrder(OID, admin)).rejects.toMatchObject({
      status: 409,
    });
  });
  it('unpaid order with applied wallet credit reverses it, then deletes', async () => {
    const reversed: unknown[] = [];
    const svc = commerceSvc({
      orders: {
        findOne: () =>
          Promise.resolve({
            id: OID,
            vendorId: VID,
            orderNumber: 'O1',
            status: 'new',
            paymentStatus: 'awaiting_payment_confirmation',
            total: 200,
            walletCreditApplied: 50,
            deliveryGroupId: null,
          }),
      },
      refunds: { find: () => Promise.resolve([]) },
      reverseWalletSpend: (o: unknown) => {
        reversed.push(o);
        return Promise.resolve();
      },
    });
    await expect(svc.deleteOrder(OID, admin)).resolves.toMatchObject({
      deleted: true,
    });
    expect(reversed).toHaveLength(1);
  });
  it('booking with confirmed paid money unrefunded: 409', async () => {
    const svc = commerceSvc({
      bookings: {
        findOne: () =>
          Promise.resolve({
            id: BID,
            vendorId: VID,
            bookingNumber: 'B1',
            resourceId: null,
            date: '2026-12-22',
            startTime: '10:00',
            totalPrice: 300,
            paidAmount: 100,
            paymentStatus: 'partially_paid',
            receiptStatus: 'confirmed',
          }),
        remove: () => Promise.resolve(),
      },
      vendors: { findOne: () => Promise.resolve({ id: VID, ownerId: 'x' }) },
      refunds: { find: () => Promise.resolve([]) },
      vendorIdForBooking: () => Promise.resolve(VID),
      assertTeamResourceScope: () => Promise.resolve(),
    });
    await expect(svc.deleteBooking(BID, admin)).rejects.toMatchObject({
      status: 409,
    });
  });
});

describe('low — approve cap by confirmed paid, zero enforced', () => {
  it('booking refund approval with zero confirmed paid refuses', async () => {
    const refund = {
      id: BID,
      kind: 'booking',
      bookingId: OID,
      orderId: null,
      userId: 'cust',
      vendorId: VID,
      amount: 100,
      status: 'pending',
      originalTotal: 300,
      partialOfferId: null,
      requestNumber: 'R1',
    };
    const manager = {
      createQueryBuilder: () => ({
        update: () => ({
          set: () => ({
            where: () => ({ execute: () => Promise.resolve({ affected: 1 }) }),
          }),
        }),
      }),
      findOne: (entity: { name: string }) =>
        Promise.resolve(
          entity.name === 'RefundRequest'
            ? refund
            : entity.name === 'Booking'
              ? {
                  id: OID,
                  totalPrice: 300,
                  paidAmount: 0,
                  paymentStatus: 'awaiting_payment_confirmation',
                  receiptStatus: 'pending',
                }
              : null,
        ),
      find: () => Promise.resolve([refund]),
      update: () => Promise.resolve({ affected: 1 }),
    };
    const svc = Object.create(CommerceService.prototype) as Record<
      string,
      unknown
    >;
    Object.assign(svc, {
      ds: {
        ...adminDs,
        createQueryRunner: () => ({
          connect: () => Promise.resolve(),
          startTransaction: () => Promise.resolve(),
          manager,
          isTransactionActive: true,
          rollbackTransaction: () => Promise.resolve(),
          commitTransaction: () => Promise.resolve(),
          release: () => Promise.resolve(),
        }),
      },
      refunds: { findOne: () => Promise.resolve(refund) },
      vendors: {
        findOne: () => Promise.resolve({ id: VID, ownerId: 'other' }),
      },
    });
    await expect(
      (
        svc as unknown as {
          approveRefund: (id: string, u: never) => Promise<unknown>;
        }
      ).approveRefund(BID, admin),
    ).rejects.toThrow(/المدفوع/);
  });
});

describe('item 11 + low — receipt photo warning / deposit reuse', () => {
  function svcWithReceipts(rows: unknown[]) {
    const svc = Object.create(CommerceService.prototype) as Record<
      string,
      unknown
    >;
    Object.assign(svc, {
      receipts: { find: () => Promise.resolve(rows) },
      audit: { create: (x: unknown) => x, save: () => Promise.resolve({}) },
      ds: {
        manager: { getRepository: () => ({ find: () => Promise.resolve([]) }) },
      },
    });
    return svc as unknown as {
      checkReceiptPhotoHashFree: (
        ...a: unknown[]
      ) => Promise<{ hash: string | null; unfetchable: boolean }>;
      assertSameRecordReceiptNotReused: (...a: unknown[]) => Promise<void>;
    };
  }
  it('unfetchable photo returns the reviewer flag (with valid number)', async () => {
    const svc = svcWithReceipts([]);
    await expect(
      svc.checkReceiptPhotoHashFree('order', OID, 'not-a-url', UID, true),
    ).resolves.toEqual({ hash: null, unfetchable: true });
  });
  it('unfetchable photo with no number still fails closed', async () => {
    const svc = svcWithReceipts([]);
    await expect(
      svc.checkReceiptPhotoHashFree('order', OID, 'not-a-url', UID, false),
    ).rejects.toThrow(/مش بتفتح/);
  });
  it('deposit receipt number reused for balance on same booking: 409 by service', async () => {
    const svc = svcWithReceipts([
      {
        status: 'confirmed',
        method: 'instapay',
        receiptNumber: '123 456',
        receiptPhotoHash: 'h1',
      },
    ]);
    await expect(
      svc.assertSameRecordReceiptNotReused(
        'booking',
        BID,
        '123456',
        'instapay',
        null,
      ),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      svc.assertSameRecordReceiptNotReused(
        'booking',
        BID,
        '999',
        'instapay',
        'h1',
      ),
    ).rejects.toMatchObject({ status: 409 });
  });
  it('rejected same-record receipt may be resubmitted', async () => {
    const svc = svcWithReceipts([
      {
        status: 'rejected',
        method: 'instapay',
        receiptNumber: '123456',
        receiptPhotoHash: 'h1',
      },
    ]);
    await expect(
      svc.assertSameRecordReceiptNotReused(
        'booking',
        BID,
        '123456',
        'instapay',
        'h1',
      ),
    ).resolves.toBeUndefined();
  });
});

describe('low — wallet spendable excludes held/disputed', () => {
  it('total includes held, spendable does not', async () => {
    const svc = Object.create(CommerceService.prototype) as Record<
      string,
      unknown
    >;
    const entries = [
      {
        id: 'e1',
        userId: UID,
        vendorId: VID,
        refundRequestId: 'r1',
        kind: 'refund_credit',
        amount: 100,
        balanceAfter: 100,
        vendorName: 'نشاط',
        requestNumber: 'R1',
        createdAt: new Date(),
      },
      {
        id: 'e2',
        userId: UID,
        vendorId: VID,
        refundRequestId: 'r2',
        kind: 'refund_credit',
        amount: 40,
        balanceAfter: 140,
        vendorName: 'نشاط',
        requestNumber: 'R2',
        createdAt: new Date(),
      },
    ];
    const requests = [
      {
        id: 'r1',
        userId: UID,
        vendorId: VID,
        status: 'approved',
        cashHold: false,
        amount: 100,
        requestNumber: 'R1',
      },
      {
        id: 'r2',
        userId: UID,
        vendorId: VID,
        status: 'disputed',
        cashHold: false,
        amount: 40,
        requestNumber: 'R2',
      },
      {
        id: 'r3',
        userId: UID,
        vendorId: VID,
        status: 'pending',
        cashHold: false,
        amount: 25,
        requestNumber: 'R3',
      },
    ];
    Object.assign(svc, {
      ledger: {
        find: () => Promise.resolve(entries),
        findAndCount: () => Promise.resolve([entries, entries.length]),
      },
      ds: {
        query: (sql: string) =>
          Promise.resolve(
            sql.includes('JOIN refund_requests')
              ? [{ vendorId: VID, bal: '100.00' }]
              : [{ vendorId: VID, bal: '140.00', vendorName: 'نشاط' }],
          ),
      },
      vendors: { find: () => Promise.resolve([{ id: VID, nameAr: 'نشاط' }]) },
      refunds: {
        find: (opts: { where: unknown }) =>
          Promise.resolve(
            Array.isArray(opts.where)
              ? requests.filter((r) =>
                  [
                    'pending',
                    'cash_pending_admin',
                    'approved',
                    'disputed',
                  ].includes(r.status),
                )
              : requests,
          ),
      },
      alarmNegativeLedger: () => Promise.resolve(),
      presentRefunds: (rows: unknown[]) =>
        Promise.resolve(
          rows.map((r) => ({
            ...(r as object),
            remainingBalance: (r as { amount: number }).amount,
          })),
        ),
      orderDetailFor: () => Promise.resolve(null),
    });
    const w = await (
      svc as unknown as {
        getWallet: (u: never) => Promise<Record<string, number>>;
      }
    ).getWallet(admin);
    expect(w.totalBalance).toBe(140);
    expect(w.heldBalance).toBe(40);
    expect(w.spendableBalance).toBe(100);
    expect(w.pendingRequestsTotal).toBe(25);
  });
});

describe('item 8 — commission detail sums to accrued incl. rental', () => {
  it('order + rental booking detail, effective percent from summary', async () => {
    const vendor = {
      id: VID,
      nameAr: 'نشاط',
      revenueModel: 'both',
      commissionPercent: 0,
      commissionExplicit: false,
      categoryId: 'cat1',
    };
    const order = {
      id: OID,
      orderNumber: 'O1',
      status: 'delivered',
      paymentMethod: 'instapay',
      paymentStatus: 'paid',
      total: 200,
      subtotal: 200,
      cashOnDeliveryFee: 0,
      deliveryFee: 0,
      commissionRateSnapshot: null,
      commissionAccruesSnapshot: null,
      paymentModeSnapshot: null,
      amountDueNow: null,
      balanceDue: null,
      createdAt: new Date('2026-12-10T10:00:00Z'),
    };
    const booking = {
      id: BID,
      bookingNumber: 'B1',
      status: 'completed',
      paymentStatus: 'paid',
      totalPrice: 300,
      paidAmount: 300,
      paymentMethod: 'instapay',
      balanceMethod: null,
      paidOnlineAmount: 300,
      paidCashAmount: 0,
      resourceType: 'rental',
      resourceId: null,
      commissionRateSnapshot: null,
      commissionAccruesSnapshot: null,
      createdAt: new Date('2026-12-10T10:00:00Z'),
    };
    const repos = new Map<string, unknown>([
      ['Order', { find: () => Promise.resolve([order]) }],
      ['Booking', { find: () => Promise.resolve([booking]) }],
      ['Category', { findOne: () => Promise.resolve({ slug: 'restaurants' }) }],
      ['BookableResource', { find: () => Promise.resolve([]) }],
    ]);
    const svc = Object.create(PeopleService.prototype) as Record<
      string,
      unknown
    >;
    Object.assign(svc, {
      assertSubscriptionReader: () => Promise.resolve(),
      vendors: {
        findOne: () => Promise.resolve(vendor),
        manager: {
          getRepository: (e: { name: string }) => repos.get(e.name),
        },
      },
      refunds: { find: () => Promise.resolve([]) },
      loadSubscriptionContext: () =>
        Promise.resolve({
          globalCommissionPercent: 10,
          termsHistoryByVendor: new Map(),
        }),
      buildSubscriptionSummary: () => ({
        commissionPercent: 10,
        commissionAccrued: 50,
        commissionPaid: 0,
        commissionOwed: 50,
      }),
    });
    const out = await (
      svc as unknown as {
        commissionDetailFor: (id: string) => Promise<{
          commissionPercent: number;
          accrued: number;
          detailTotal: number;
          orders: { commission: number }[];
          bookings: { commission: number }[];
        }>;
      }
    ).commissionDetailFor(VID);
    expect(out.commissionPercent).toBe(10);
    expect(out.orders[0].commission).toBe(20);
    expect(out.bookings).toHaveLength(1);
    expect(out.bookings[0].commission).toBe(30);
    expect(out.detailTotal).toBe(out.accrued);
  });
});

describe('item 9 — approvals narrow filter', () => {
  it('approval for another vendor is excluded, matching kept', async () => {
    const rows = [
      {
        id: 'a1',
        action: 'order.receipt_confirmed',
        actorId: UID,
        actorName: 'مالك',
        resourceType: 'order',
        resourceId: OID,
        resourceName: null,
        details: {},
        createdAt: new Date('2026-12-10T10:00:00Z'),
      },
      {
        id: 'a2',
        action: 'order.receipt_confirmed',
        actorId: UID,
        actorName: 'مالك',
        resourceType: 'order',
        resourceId: '11111111-1111-4111-8111-111111111112',
        resourceName: null,
        details: {},
        createdAt: new Date('2026-12-10T11:00:00Z'),
      },
    ];
    const qb: Record<string, unknown> = {};
    for (const m of [
      'leftJoin',
      'where',
      'orderBy',
      'take',
      'skip',
      'andWhere',
    ])
      qb[m] = () => qb;
    qb.getMany = () => Promise.resolve(rows);
    const svc = Object.create(FinanceService.prototype) as Record<
      string,
      unknown
    >;
    Object.assign(svc, {
      audit: { createQueryBuilder: () => qb },
      users: {
        find: () =>
          Promise.resolve([
            { id: UID, fullName: 'مالك', role: 'admin', customRoleId: null },
          ]),
        findBy: () => Promise.resolve([]),
      },
      orders: {
        findBy: () =>
          Promise.resolve([
            { id: OID, orderNumber: 'O1', vendorId: VID, userId: 'cust1' },
            {
              id: '11111111-1111-4111-8111-111111111112',
              orderNumber: 'O2',
              vendorId: VID2,
              userId: 'cust2',
            },
          ]),
        findOne: () => Promise.resolve(null),
      },
      bookings: { findBy: () => Promise.resolve([]) },
      deliveries: { findBy: () => Promise.resolve([]) },
      vendors: { findBy: () => Promise.resolve([]) },
      ads: { findBy: () => Promise.resolve([]) },
      refunds: { findBy: () => Promise.resolve([]) },
      ds: {
        query: () => Promise.resolve([]),
        getRepository: () => ({ findBy: () => Promise.resolve([]) }),
      },
    });
    const out = await (
      svc as unknown as {
        listApprovalsInternal: (
          u: never,
          o: unknown,
        ) => Promise<{ id: string }[]>;
      }
    ).listApprovalsInternal(admin, {
      scope: {
        kind: 'all',
        vendorIds: null,
        customerId: null,
        courierId: null,
        isOwnerLike: true,
      },
      narrow: {
        vendorNameIds: new Set([VID]),
        customerIds: null,
        courierIds: null,
        companyIds: null,
        courierFilterActive: false,
        companyFilterActive: false,
        timeFrom: null,
        timeTo: null,
        narrowActive: false,
      },
    });
    expect(out.map((r) => r.id)).toEqual(['a1']);
  });
});

describe('low — rejected customer image cannot prove dues for another', () => {
  it('different submitter gets DUPLICATE_RECEIPT_PHOTO', async () => {
    const http = await import('http');
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'image/jpeg' });
      res.end(Buffer.from('receipt-image-bytes'));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const port = (server.address() as { port: number }).port;
      process.env.SUPABASE_URL = `http://127.0.0.1:${port}`;
      process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-key';
      const svc = Object.create(PeopleService.prototype) as Record<
        string,
        unknown
      >;
      Object.assign(svc, {
        subReceipts: { find: () => Promise.resolve([]) },
        paymentReceipts: {
          find: () =>
            Promise.resolve([{ status: 'rejected', userId: 'someone-else' }]),
        },
        audit: { create: (x: unknown) => x, save: () => Promise.resolve({}) },
      });
      await expect(
        (
          svc as unknown as {
            checkDuesReceiptPhotoHash: (...a: unknown[]) => Promise<unknown>;
          }
        ).checkDuesReceiptPhotoHash(
          `http://127.0.0.1:${port}/storage/v1/object/photos-private/receipt/${UID}/11111111-1111-4111-8111-111111111111.jpg`,
          VID,
          UID,
          true,
        ),
      ).rejects.toMatchObject({ status: 409 });
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
