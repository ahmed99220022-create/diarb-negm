// إصلاح فلوس ديرب نجم (2026-12-11) — اختبارات وحدة للبنود الخمسة:
// 1) منع ازدواج الاسترداد كان ياكل الباقي بعد استرداد جزئي/رفض
//    صفري — دلوقتي طلب تكميلي بالباقي المستحق بس.
// 2) صرف المحفظة double-spend بلا قفل — قفل advisory داخل المعاملة
//    على كل مسار يحرّك المحفظة أو يحجز طلبًا عن الصرف.
// 3) إلغاء وإيصال معلّق: لا استرداد لإيصال غير مؤكد (مزيّف لا
//    يتصرف) ولا ضياع لمؤكد (تأكيد بعد الإلغاء ينشئ تكميليًا).
// 4) استرداد حجز partially_paid يرتبط بإلغاء الحجز.
// 5) دفعة الباقي split_online تسجّل تاريخها وطريقتها (عمولتها).
import {
  CommerceService,
  refundAccountedAmount,
  approvedRefundCapAmount,
  supplementaryRefundAmount,
  bookingConfirmedPaidAmount,
  refundCapRemaining,
  repriceRxPaymentPlan,
  walletLockKey,
  orderNumber,
} from './commerce.module';
import { RefundRequest, WalletLedgerEntry } from '../entities';

const UUID = '11111111-1111-4111-8111-111111111111';
const UUID2 = '22222222-2222-4222-8222-222222222222';

type Row = {
  id?: string;
  amount?: number;
  status?: string;
  rule?: string;
  kind?: string;
  refundRequestId?: string;
  cashHold?: boolean;
  userId?: string;
  vendorId?: string;
  orderNumber?: string;
  total?: number;
  createdAt?: Date;
  settledAt?: Date | null;
  proofSubmittedAt?: Date | null;
  receiptNumber?: string | null;
  [key: string]: unknown;
};
type Comp = {
  amount: number;
  rule: string;
  ruleLabelAr: string;
  deliveryFeeIncluded: boolean;
  hoursUntilAppointment: number | null;
};
type RefundInput = {
  userId: string;
  vendorId: string;
  kind: string;
  orderId?: string;
  comp: Comp;
  actorId?: string;
  allowAdditionalRefund?: boolean;
  forceStatus?: string;
  autoApprove?: boolean;
};
type EntityArg = { name?: string };
type Em = {
  query?: (sql: string, params?: unknown[]) => Promise<unknown[]>;
  find?: (e: EntityArg, opts?: { where?: { kind?: string } }) => Promise<Row[]>;
  findOne?: (e: EntityArg) => Promise<Row | null>;
  create?: (e: EntityArg, obj: Row) => Row;
  save: (...args: Row[]) => Promise<unknown>;
};
type RepoStub = {
  findOne?: () => Promise<Row | null>;
  find?: () => Promise<Row[]>;
  update?: () => Promise<{ affected: number }>;
  create?: (o: Row) => Row;
  save?: () => Promise<void>;
};
type BookingRow = {
  id?: string;
  userId?: string;
  resourceId?: string | null;
  productId?: string | null;
  status?: string;
  paymentStatus?: string;
  receiptStatus?: string;
  receiptAmount?: number;
  totalPrice?: number;
  paidAmount?: number;
  paidOnlineAmount?: number;
  depositPaid?: number;
  vendorDepositAmount?: number;
  paymentMode?: string;
  balanceMethod?: string;
  balancePaidAt?: Date | null;
  balancePaidMethod?: string | null;
  date?: string;
  startTime?: string;
  paidAt?: Date;
  [key: string]: unknown;
};
type Svc = {
  merchantNameOf: () => Promise<string>;
  notify: () => Promise<void>;
  ds: {
    transaction: (fn: (tx: Em) => Promise<unknown>) => Promise<unknown>;
  };
  orders: RepoStub;
  bookings: RepoStub;
  receipts: RepoStub;
  refunds: RepoStub;
  resources: RepoStub;
  config: RepoStub;
  audit: RepoStub;
  orderWasDispatched: () => Promise<boolean>;
  feePaidOnline: () => number;
  vendorIdForBooking: () => Promise<string>;
  presentRefund: (r: Row) => Promise<Row>;
  createRefundRequestTx: (
    em: Em,
    input: RefundInput,
  ) => Promise<{ created: boolean; request: Row }>;
  applyWalletCreditTx: (
    tx: Em,
    userId: string,
    vendorId: string,
    orderId: string,
    amount: number,
  ) => Promise<number>;
  mutateApprovedRefund: (
    r: Row,
    msg: string,
    fn: (f: Row) => boolean,
  ) => Promise<unknown>;
  reverseWalletSpend: (o: {
    id: string;
    userId: string;
    vendorId: string;
  }) => Promise<unknown>;
  bookingRefundComputation: (
    b: BookingRow,
  ) => Promise<{ amount: number; rule: string }>;
  settleCancelledOrderReceipt: (
    o: Row,
    actor: { id: string },
  ) => Promise<unknown>;
  settleCancelledBookingReceipt: (
    b: BookingRow,
    actor: { id: string },
    actor2: { id: string },
  ) => Promise<unknown>;
  createCancelRefund: (input: RefundInput) => Promise<Row>;
  requestRefund: (
    user: { id: string; role: string },
    dto: {
      bookingId?: string;
      orderId?: string;
      defective?: boolean;
      reason?: string;
    },
  ) => Promise<Row>;
  cancelBooking: (
    id: string,
    user: unknown,
    reason: string,
  ) => Promise<unknown>;
  createRefundRequest: (input: RefundInput) => Promise<unknown>;
  stageConfirmedReceipt: (b: BookingRow, a: null, c: null) => void;
};
function makeSvc(): Svc {
  const svc = Object.create(CommerceService.prototype) as Svc;
  svc.merchantNameOf = () => Promise.resolve('نشاط الاختبار');
  svc.notify = () => Promise.resolve(undefined);
  return svc;
}
function futureDate(days: number): string {
  return new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
}
const comp = (amount: number) => ({
  amount,
  rule: 'order_preparing_full',
  ruleLabelAr: 'استرداد كامل',
  deliveryFeeIncluded: false,
  hoursUntilAppointment: null,
});

describe('1) الباقي المستحق بعد استرداد جزئي/رفض صفري', () => {
  it('جزئي معتمد 30 من مستحق 100 يسيب 70', () => {
    expect(
      supplementaryRefundAmount(100, [{ amount: 30, status: 'approved' }]),
    ).toBe(70);
  });
  it('رفض صفري (قبل تأكيد الإيصال) لا يمنع المستحق كله', () => {
    expect(
      supplementaryRefundAmount(100, [{ amount: 0, status: 'rejected' }]),
    ).toBe(100);
  });
  it('رفض إداري بمبلغ موجب لا يُعاد طلبه بنفس المبلغ', () => {
    expect(
      supplementaryRefundAmount(100, [{ amount: 100, status: 'rejected' }]),
    ).toBe(0);
    expect(
      supplementaryRefundAmount(100, [{ amount: 30, status: 'rejected' }]),
    ).toBe(70);
  });
  it('معلّق + مُسوّى يتحسبوا، واسترداد العرض الجزئي لا يُخصم مرتين', () => {
    expect(
      refundAccountedAmount([
        { amount: 20, status: 'pending' },
        { amount: 30, status: 'settled_wallet' },
        { amount: 50, status: 'approved', partialOfferId: UUID },
      ]),
    ).toBe(50);
  });
  it('سقف الاسترداد الإداري: العرض الجزئي لا يُخصم من الإجمالي المخفَّض مرتين', () => {
    // إجمالي أصلي 100، عرض جزئي معتمد 30 قلّل الإجمالي إلى 70،
    // واسترداد إداري سابق 10: المحسوب على السقف 10 فقط،
    // فالباقي القابل للاسترداد 60 لا 30.
    const rows = [
      { amount: 30, status: 'approved', partialOfferId: UUID },
      { amount: 10, status: 'approved' },
      { amount: 5, status: 'pending' },
      { amount: 7, status: 'rejected' },
    ];
    expect(approvedRefundCapAmount(rows)).toBe(10);
    expect(70 - approvedRefundCapAmount(rows)).toBe(60);
    // One-basis cap (money-adversarial 2026-12-21): legacy reduced
    // total 70 with the same rows also leaves exactly 60.
    expect(refundCapRemaining(70, rows, false)).toBe(60);
  });
  it('سقف كلي: طلب 200 وجزئي 50 لا يفتح استردادًا مباشرًا 200 (المجموع لا يعدّي المحصّل)', () => {
    const rows = [{ amount: 50, status: 'approved', partialOfferId: UUID }];
    // Historical basis: amountDueNow snapshot still says 200
    // collected, total already reduced to 150.
    expect(refundCapRemaining(200, rows, true)).toBe(150);
    expect(refundCapRemaining(200, rows, true)).toBeLessThan(200);
    // After the max direct refund, nothing remains.
    expect(
      refundCapRemaining(
        200,
        [...rows, { amount: 150, status: 'approved' }],
        true,
      ),
    ).toBe(0);
  });
  it('إعادة تسعير روشتة بعد اختيار الدفع تحدّث العربون والباقي', () => {
    // Orders-extra P1-4: Rx is pharmacy-only, prepaid in full — a
    // split_cash snapshot reprices to the FULL new price, never a
    // deposit+balance plan.
    expect(
      repriceRxPaymentPlan(
        { paymentMethod: 'instapay', paymentModeSnapshot: 'split_cash' },
        { depositAmount: 50 },
        200,
      ),
    ).toEqual({ amountDueNow: 200, balanceDue: 0, balanceMethod: null });
    // Online-full / legacy prepaid: due-now follows the new price
    // (was: stuck at the old 100, settling 200 in full for 100).
    expect(
      repriceRxPaymentPlan(
        { paymentMethod: 'instapay', paymentModeSnapshot: 'online_full' },
        { depositAmount: 50 },
        200,
      ),
    ).toEqual({ amountDueNow: 200, balanceDue: 0, balanceMethod: null });
    expect(
      repriceRxPaymentPlan(
        { paymentMethod: 'instapay', paymentModeSnapshot: null },
        null,
        200,
      ),
    ).toEqual({ amountDueNow: 200, balanceDue: 0, balanceMethod: null });
    // No method chosen yet: plan is set at method-choice time.
    expect(
      repriceRxPaymentPlan(
        { paymentMethod: null, paymentModeSnapshot: null },
        null,
        200,
      ),
    ).toBeNull();
  });

  function refundTx(rows: Row[]) {
    const saved: Row[] = [];
    const em: Em = {
      findOne: (entity: EntityArg) =>
        Promise.resolve(
          entity?.name === 'Order' ? { orderNumber: 'DN-1', total: 100 } : null,
        ),
      find: () => Promise.resolve(rows),
      create: (e: EntityArg, obj: Row) => {
        void e;
        return obj;
      },
      save: (entity: Row, obj: Row) => {
        const row = { id: `new-${saved.length}`, ...obj };
        if ((entity as unknown) === RefundRequest) saved.push(row);
        return Promise.resolve(row);
      },
    };
    return { em, saved };
  }
  const input = (amount: number, extra: Partial<RefundInput> = {}) => ({
    userId: UUID,
    vendorId: UUID2,
    kind: 'order',
    orderId: UUID,
    comp: comp(amount),
    actorId: UUID,
    ...extra,
  });

  it('createRefundRequestTx ينشئ طلبًا تكميليًا بالباقي بس', async () => {
    const svc = makeSvc();
    const { em, saved } = refundTx([
      { id: 'old', amount: 30, status: 'approved' },
    ]);
    const out = await svc.createRefundRequestTx(em, input(100));
    expect(out.created).toBe(true);
    expect(saved[0].amount).toBe(70);
    expect(saved[0].status).toBe('pending');
  });
  it('رفض صفري قديم لا يمنع إنشاء المستحق كاملًا', async () => {
    const svc = makeSvc();
    const { em, saved } = refundTx([
      { id: 'old', amount: 0, status: 'rejected', rule: 'not_paid' },
    ]);
    const out = await svc.createRefundRequestTx(em, input(100));
    expect(out.created).toBe(true);
    expect(saved[0].amount).toBe(100);
  });
  it('مستحق محسوب كله في طلب حي = لا صف تاني', async () => {
    const svc = makeSvc();
    const { em, saved } = refundTx([
      { id: 'old', amount: 100, status: 'pending' },
    ]);
    const out = await svc.createRefundRequestTx(em, input(100));
    expect(out.created).toBe(false);
    expect(out.request.id).toBe('old');
    expect(saved).toHaveLength(0);
  });
  it('مبلغ إضافي صريح (إداري/عرض جزئي) لا يُخصم منه السابق، والمعلّق يمنعه', async () => {
    const svc = makeSvc();
    const a = refundTx([{ id: 'old', amount: 30, status: 'approved' }]);
    const out = await svc.createRefundRequestTx(
      a.em,
      input(20, { allowAdditionalRefund: true, forceStatus: 'approved' }),
    );
    expect(out.created).toBe(true);
    expect(a.saved[0].amount).toBe(20);
    const b = refundTx([{ id: 'old', amount: 30, status: 'pending' }]);
    const blocked = await svc.createRefundRequestTx(
      b.em,
      input(20, { allowAdditionalRefund: true, forceStatus: 'approved' }),
    );
    expect(blocked.created).toBe(false);
    expect(b.saved).toHaveLength(0);
  });
});

describe('2) قفل المحفظة ضد double-spend', () => {
  it('applyWalletCreditTx يقفل قبل قراءة الرصيد ويصرف FIFO مرة واحدة', async () => {
    const svc = makeSvc();
    const seq: string[] = [];
    const req = {
      id: 'r1',
      requestNumber: 'RF-1',
      status: 'approved',
      cashHold: false,
    };
    const entries = [
      { refundRequestId: 'r1', kind: 'refund_credit', amount: 100 },
    ];
    const saved: Row[] = [];
    const tx: Em = {
      query: (sql: string, params: unknown[] = []) => {
        // Wallet-extra P2-6: per-request remaining via GROUP BY.
        if (sql.includes('GROUP BY')) {
          seq.push('read-ledger');
          return Promise.resolve([{ refundRequestId: 'r1', bal: '100.00' }]);
        }
        // Phase4 D-3: balance comes from SQL SUM inside the same tx.
        if (sql.includes('SUM(amount)')) {
          seq.push('sum-balance');
          return Promise.resolve([{ total: '100.00', entries: '1' }]);
        }
        seq.push(`lock:${params[0] as string}`);
        expect(sql).toContain('pg_advisory_xact_lock');
        return Promise.resolve([]);
      },
      find: (entity: EntityArg) => {
        seq.push(
          entity === WalletLedgerEntry ? 'read-ledger' : 'read-requests',
        );
        return Promise.resolve(entity === WalletLedgerEntry ? entries : [req]);
      },
      create: (e: EntityArg, obj: Row) => {
        void e;
        return obj;
      },
      save: (obj: Row) => {
        saved.push(obj);
        return Promise.resolve(obj);
      },
    };
    const applied = await svc.applyWalletCreditTx(
      tx,
      UUID,
      UUID2,
      'order-1',
      100,
    );
    expect(applied).toBe(100);
    expect(seq[0]).toBe(`lock:${walletLockKey(UUID, UUID2)}`);
    expect(seq.indexOf('read-ledger')).toBeGreaterThan(0);
    expect(saved[0].kind).toBe('wallet_spend');
    expect(saved[0].amount).toBe(-100);
    expect(req.status).toBe('settled_wallet');
  });

  it('حجز للدفع النقدي تحت نفس القفل: طلب اتسوّى بالصرف يترفض', async () => {
    const svc = makeSvc();
    const seq: string[] = [];
    svc.ds = {
      transaction: (fn: (tx: Em) => Promise<unknown>) =>
        Promise.resolve(
          fn({
            query: (sql: string, params: unknown[] = []) => {
              void sql;
              seq.push(params[0] as string);
              return Promise.resolve([]);
            },
            findOne: () =>
              Promise.resolve({
                id: 'r1',
                userId: UUID,
                vendorId: UUID2,
                status: 'settled_wallet',
                cashHold: false,
              }),
            save: () => {
              return Promise.reject(new Error('must not save'));
            },
          }),
        ),
    };
    const r = {
      id: 'r1',
      userId: UUID,
      vendorId: UUID2,
      status: 'approved',
      cashHold: false,
    };
    await expect(
      svc.mutateApprovedRefund(r, 'مش معتمد', (f: Row) => {
        f.cashHold = true;
        return true;
      }),
    ).rejects.toThrow('مش معتمد');
    expect(seq).toEqual([walletLockKey(UUID, UUID2)]);
  });

  it('عكس صرف المحفظة لا يتكرر', async () => {
    const svc = makeSvc();
    let saves = 0;
    svc.ds = {
      transaction: (fn: (tx: Em) => Promise<unknown>) =>
        Promise.resolve(
          fn({
            query: () => Promise.resolve([]),
            find: (e: EntityArg, opts?: { where?: { kind?: string } }) => {
              void e;
              return Promise.resolve(
                opts?.where?.kind === 'wallet_spend'
                  ? [
                      {
                        refundRequestId: 'r1',
                        kind: 'wallet_spend',
                        amount: -30,
                      },
                    ]
                  : [
                      {
                        refundRequestId: 'r1',
                        kind: 'spend_reversal',
                        amount: 30,
                      },
                    ],
              );
            },
            findOne: () => Promise.resolve(null),
            create: (e: EntityArg, obj: Row) => {
              void e;
              return obj;
            },
            save: () => {
              saves += 1;
              return Promise.resolve();
            },
          }),
        ),
    };
    await svc.reverseWalletSpend({ id: 'o1', userId: UUID, vendorId: UUID2 });
    expect(saves).toBe(0);
  });
});

describe('3) إيصال معلّق: لا صرف لمزيّف ولا ضياع لمؤكد', () => {
  it('bookingConfirmedPaidAmount يفرّق المؤكد من المعلّق', () => {
    expect(
      bookingConfirmedPaidAmount({
        paidAmount: 0,
        totalPrice: 200,
        paymentStatus: 'receipt_submitted',
        receiptStatus: 'pending',
      }),
    ).toBe(0);
    expect(
      bookingConfirmedPaidAmount({
        paidAmount: 50,
        totalPrice: 200,
        paymentStatus: 'partially_paid',
        receiptStatus: 'pending',
      }),
    ).toBe(50);
    expect(
      bookingConfirmedPaidAmount({
        paidAmount: 0,
        totalPrice: 200,
        paymentStatus: 'paid',
        receiptStatus: 'pending',
      }),
    ).toBe(0);
    expect(
      bookingConfirmedPaidAmount({
        paidAmount: 0,
        totalPrice: 200,
        paymentStatus: 'paid',
        receiptStatus: 'confirmed',
      }),
    ).toBe(200);
  });

  it('استرداد حجز بإيصال معلّق فقط = صفر؛ عربون مؤكد يتصرف', async () => {
    const svc = makeSvc();
    svc.resources = { findOne: () => Promise.resolve(null) };
    svc.config = { findOne: () => Promise.resolve(null) };
    const base = {
      resourceId: null,
      productId: null,
      date: futureDate(3),
      startTime: '12:00',
      totalPrice: 200,
      depositPaid: 0,
    };
    const fake = await svc.bookingRefundComputation({
      ...base,
      paidAmount: 0,
      receiptAmount: 200,
      paymentStatus: 'receipt_submitted',
      receiptStatus: 'pending',
    });
    expect(fake.amount).toBe(0);
    expect(fake.rule).toBe('not_paid');
    const deposit = await svc.bookingRefundComputation({
      ...base,
      paidAmount: 50,
      receiptAmount: 150,
      paymentStatus: 'partially_paid',
      receiptStatus: 'pending',
    });
    expect(deposit.amount).toBe(50);
  });

  it('تأكيد إيصال طلب ملغي ينشئ استردادًا بمبلغ الإيصال بس (رصيد المحفظة اتعكس أصلًا)', async () => {
    const svc = makeSvc();
    svc.orders = { update: () => Promise.resolve({ affected: 1 }) };
    svc.receipts = { update: () => Promise.resolve({ affected: 1 }) };
    svc.audit = {
      create: (o: Row) => o,
      save: () => Promise.resolve(undefined),
    };
    svc.orderWasDispatched = () => Promise.resolve(false);
    let captured: RefundInput | null = null;
    svc.createCancelRefund = (input: RefundInput) => {
      captured = input;
      return Promise.resolve({
        id: 'rf',
        requestNumber: 'RF-9',
        amount: input.comp.amount,
        status: 'pending',
      });
    };
    const o = {
      id: UUID,
      orderNumber: 'DN-9',
      userId: UUID,
      vendorId: UUID2,
      status: 'cancelled',
      paymentStatus: 'receipt_submitted',
      receiptStatus: 'pending',
      receiptAmount: 70,
      total: 100,
      subtotal: 100,
      walletCreditApplied: 30,
      cancelledBy: UUID,
    };
    await svc.settleCancelledOrderReceipt(o, { id: UUID2 });
    expect(o.status).toBe('cancelled');
    expect(o.paymentStatus).toBe('paid');
    expect(captured!.comp.amount).toBe(70);
    expect(captured!.autoApprove).toBe(false);
  });

  it('تأكيد إيصال حجز ملغي يثبت المؤكد ويفضل ملغيًا', async () => {
    const svc = makeSvc();
    svc.resources = { findOne: () => Promise.resolve(null) };
    svc.config = { findOne: () => Promise.resolve(null) };
    svc.bookings = { update: () => Promise.resolve({ affected: 1 }) };
    svc.receipts = { update: () => Promise.resolve({ affected: 1 }) };
    svc.audit = {
      create: (o: Row) => o,
      save: () => Promise.resolve(undefined),
    };
    svc.refunds = { findOne: () => Promise.resolve({ createdAt: new Date() }) };
    let captured: RefundInput | null = null;
    svc.createCancelRefund = (input: RefundInput) => {
      captured = input;
      return Promise.resolve({
        id: 'rf',
        requestNumber: 'RF-8',
        amount: input.comp.amount,
        status: 'pending',
      });
    };
    const b = {
      id: UUID,
      bookingNumber: 'BK-8',
      userId: UUID,
      resourceId: null,
      productId: null,
      status: 'cancelled',
      paymentStatus: 'partially_paid',
      receiptStatus: 'pending',
      receiptAmount: 150,
      totalPrice: 200,
      paidAmount: 50,
      paidOnlineAmount: 50,
      depositPaid: 50,
      vendorDepositAmount: 50,
      paymentMode: 'split_online',
      balanceMethod: 'online',
      date: futureDate(3),
      startTime: '12:00',
      paidAt: new Date(Date.now() - 86400000),
    };
    await svc.settleCancelledBookingReceipt(b, { id: UUID2 }, { id: UUID2 });
    expect(b.status).toBe('cancelled');
    expect(b.paidAmount).toBe(200);
    expect(captured!.comp.amount).toBe(200);
    expect(captured!.autoApprove).toBe(false);
  });
});

describe('4) استرداد حجز partially_paid مرتبط بالإلغاء', () => {
  function bookingSvc(b: BookingRow) {
    const svc = makeSvc();
    svc.bookings = { findOne: () => Promise.resolve(b) };
    svc.resources = { findOne: () => Promise.resolve(null) };
    svc.config = { findOne: () => Promise.resolve(null) };
    svc.refunds = {
      find: () => Promise.resolve([]),
      findOne: () => Promise.resolve(null),
    };
    svc.vendorIdForBooking = () => Promise.resolve(UUID2);
    svc.presentRefund = (r: Row) => Promise.resolve(r);
    return svc;
  }
  const base = {
    id: UUID,
    userId: UUID,
    resourceId: null,
    productId: null,
    date: futureDate(3),
    startTime: '12:00',
    totalPrice: 200,
    depositPaid: 50,
  };

  it('عربون مؤكد: يلغي الحجز الأول ولا ينشئ طلبًا منفصلًا', async () => {
    const svc = bookingSvc({
      ...base,
      status: 'confirmed',
      paymentStatus: 'partially_paid',
      receiptStatus: 'confirmed',
      paidAmount: 50,
    });
    let cancelledWith: { id: string; reason: string } | null = null;
    svc.cancelBooking = (id: string, u: unknown, reason: string) => {
      void u;
      cancelledWith = { id, reason };
      return Promise.resolve({ refund: { request: { id: 'rf', amount: 50 } } });
    };
    svc.createRefundRequest = () => {
      return Promise.reject(new Error('must not create directly'));
    };
    const out = await svc.requestRefund(
      { id: UUID, role: 'customer' },
      { bookingId: UUID, reason: 'ظروف طارئة' },
    );
    expect(cancelledWith!.id).toBe(UUID);
    expect(out.amount).toBe(50);
  });

  it('إيصال معلّق بلا مال مؤكد: لا إلغاء ولا صرف', async () => {
    const svc = bookingSvc({
      ...base,
      status: 'awaiting_payment_confirmation',
      paymentStatus: 'receipt_submitted',
      receiptStatus: 'pending',
      paidAmount: 0,
      receiptAmount: 200,
      depositPaid: 0,
    });
    svc.cancelBooking = () => {
      return Promise.reject(new Error('must not cancel'));
    };
    let created: RefundInput | null = null;
    svc.createRefundRequest = (input: RefundInput) => {
      created = input;
      return Promise.resolve({
        request: { id: 'rf', amount: input.comp.amount, status: 'rejected' },
      });
    };
    const out = await svc.requestRefund(
      { id: UUID, role: 'customer' },
      { bookingId: UUID, reason: 'ظروف طارئة' },
    );
    expect(created!.comp.amount).toBe(0);
    expect(out.status).toBe('rejected');
  });
});

describe('5) دفعة الباقي split_online: التاريخ والطريقة', () => {
  it('تأكيد الباقي بعد إرسال الإيصال يسجّل balancePaidAt/Method', () => {
    const svc = makeSvc();
    const depositAt = new Date(Date.now() - 3 * 86400000);
    const b: BookingRow = {
      status: 'confirmed',
      paymentStatus: 'receipt_submitted',
      receiptStatus: 'pending',
      receiptAmount: 150,
      totalPrice: 200,
      paidAmount: 50,
      paidOnlineAmount: 50,
      depositPaid: 50,
      vendorDepositAmount: 50,
      paymentMode: 'split_online',
      balanceMethod: 'online',
      paidAt: depositAt,
    };
    svc.stageConfirmedReceipt(b, null, null);
    expect(b.paymentStatus).toBe('paid');
    expect(b.paidAmount).toBe(200);
    expect(b.paidOnlineAmount).toBe(200);
    expect(b.balancePaidMethod).toBe('online');
    expect(b.balancePaidAt).toBeInstanceOf(Date);
    expect(b.balancePaidAt!.getTime()).toBeGreaterThan(depositAt.getTime());
    expect(b.paidAt).toBe(depositAt);
  });

  it('تأكيد العربون وحده لا يخترع دفعة باقي', () => {
    const svc = makeSvc();
    const b: BookingRow = {
      status: 'awaiting_payment_confirmation',
      paymentStatus: 'receipt_submitted',
      receiptStatus: 'pending',
      receiptAmount: 50,
      totalPrice: 200,
      paidAmount: 0,
      paidOnlineAmount: 0,
      depositPaid: 0,
      vendorDepositAmount: 50,
      paymentMode: 'split_online',
      balanceMethod: 'online',
    };
    svc.stageConfirmedReceipt(b, null, null);
    expect(b.paymentStatus).toBe('partially_paid');
    expect(b.balancePaidAt ?? null).toBeNull();
    expect(b.balancePaidMethod ?? null).toBeNull();
  });
});

describe('6) طلب استرداد مكرر بعد حسم المال = 409 لا إرجاع صامت', () => {
  function orderSvc(order: Row, rows: Row[]) {
    const svc = makeSvc();
    svc.orders = { findOne: () => Promise.resolve(order) };
    svc.refunds = { find: () => Promise.resolve(rows) };
    svc.orderWasDispatched = () =>
      Promise.resolve(order.status === 'delivered');
    svc.feePaidOnline = () => 0;
    svc.createRefundRequest = () => {
      return Promise.reject(new Error('must not create a duplicate'));
    };
    return svc;
  }
  const user = { id: UUID, role: 'customer' };

  it('طلب ملغي استُرد واعتُمد: إعادة الطلب 409 (المستحق يعاد حسابه صفرًا)', async () => {
    const svc = orderSvc(
      {
        id: UUID,
        userId: UUID,
        vendorId: UUID2,
        status: 'cancelled',
        paymentStatus: 'refunded',
        total: 120,
      },
      [
        {
          id: 'old',
          amount: 120,
          status: 'approved',
          rule: 'order_preparing_full',
        },
      ],
    );
    await expect(
      svc.requestRefund(user, { orderId: UUID, reason: 'الطلب اتلغى' }),
    ).rejects.toMatchObject({ status: 409 });
  });

  it('استبدال معيب مكرر بعد اعتماد الأول: 409', async () => {
    const svc = orderSvc(
      {
        id: UUID,
        userId: UUID,
        vendorId: UUID2,
        status: 'delivered',
        paymentStatus: 'paid',
        total: 120,
      },
      [
        {
          id: 'old',
          amount: 0,
          status: 'approved',
          rule: 'defective_replacement',
        },
      ],
    );
    await expect(
      svc.requestRefund(user, {
        orderId: UUID,
        defective: true,
        reason: 'منتج معيب',
      }),
    ).rejects.toMatchObject({ status: 409 });
  });

  it('استبدال معيب بعد استرداد مالي معتمد: حق مختلف، لا يُمنع', async () => {
    const svc = orderSvc(
      {
        id: UUID,
        userId: UUID,
        vendorId: UUID2,
        status: 'delivered',
        paymentStatus: 'paid',
        total: 120,
      },
      [
        {
          id: 'old',
          amount: 30,
          status: 'approved',
          rule: 'order_preparing_full',
        },
      ],
    );
    svc.createRefundRequest = () =>
      Promise.resolve({
        request: { id: 'new', amount: 0, status: 'pending' },
        created: true,
      });
    svc.presentRefund = (r: Row) => Promise.resolve(r);
    const out = await svc.requestRefund(user, {
      orderId: UUID,
      defective: true,
      reason: 'منتج معيب',
    });
    expect(out.id).toBe('new');
  });
});

describe('6) تدقيق مال 63a3840 — عكس صرف بعد تسوية + تسلسل الأرقام', () => {
  it('عكس صرف طلب ملغي بعد تسوية كاش الباقي يعيد فتح الطلب معتمدًا بإثبات نظيف', async () => {
    const svc = makeSvc();
    const req: Row = {
      id: 'r1',
      requestNumber: 'RF-1',
      status: 'settled_cash',
      cashHold: true,
      proofImageUrl: 'x',
      proofNote: 'y',
      proofImageSha: 'z',
      proofSubmittedAt: new Date(),
      receiptNumber: '123',
      payoutMethod: 'cash',
      settledAt: new Date(),
    };
    const saved: Row[] = [];
    const tx: Em = {
      query: (sql: string) =>
        Promise.resolve(
          sql.includes('SUM(amount)') ? [{ total: '0.00', entries: '3' }] : [],
        ),
      find: (e: EntityArg, opts?: { where?: { kind?: string } }) => {
        void e;
        return Promise.resolve(
          opts?.where?.kind === 'wallet_spend'
            ? [{ refundRequestId: 'r1', kind: 'wallet_spend', amount: -40 }]
            : [],
        );
      },
      findOne: () => Promise.resolve(req),
      create: (e: EntityArg, obj: Row) => {
        void e;
        return obj;
      },
      save: (obj: Row) => {
        saved.push(obj);
        return Promise.resolve(obj);
      },
    };
    svc.ds = {
      transaction: (fn: (tx: Em) => Promise<unknown>) =>
        Promise.resolve(fn(tx)),
    };
    await svc.reverseWalletSpend({ id: 'o1', userId: UUID, vendorId: UUID2 });
    expect(req.status).toBe('approved');
    expect(req.settledAt).toBeNull();
    expect(req.cashHold).toBe(false);
    expect(req.proofSubmittedAt).toBeNull();
    expect(req.receiptNumber).toBeNull();
    expect(
      saved.some((x) => x.kind === 'spend_reversal' && x.amount === 40),
    ).toBe(true);
  });
  it('أرقام الطلب/الاسترداد بعشرة أحرف عشوائية ولا تتكرر في دفعة واحدة', () => {
    const nums = new Set(Array.from({ length: 5000 }, () => orderNumber('DN')));
    expect(nums.size).toBe(5000);
    for (const n of nums) expect(n).toMatch(/^DN-[0-9A-Z]+-[0-9A-Z]{10}$/);
  });
});
