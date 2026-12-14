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
  CommerceService, refundAccountedAmount, supplementaryRefundAmount,
  bookingConfirmedPaidAmount, walletLockKey, orderNumber,
} from './commerce.module';
import { RefundRequest, WalletLedgerEntry } from '../entities';

const UUID = '11111111-1111-4111-8111-111111111111';
const UUID2 = '22222222-2222-4222-8222-222222222222';

function makeSvc(): any {
  const svc: any = Object.create(CommerceService.prototype);
  svc.merchantNameOf = async () => 'نشاط الاختبار';
  svc.notify = async () => undefined;
  return svc;
}
function futureDate(days: number): string {
  return new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
}
const comp = (amount: number) => ({
  amount, rule: 'order_preparing_full', ruleLabelAr: 'استرداد كامل',
  deliveryFeeIncluded: false, hoursUntilAppointment: null,
});

describe('1) الباقي المستحق بعد استرداد جزئي/رفض صفري', () => {
  it('جزئي معتمد 30 من مستحق 100 يسيب 70', () => {
    expect(supplementaryRefundAmount(100, [{ amount: 30, status: 'approved' }])).toBe(70);
  });
  it('رفض صفري (قبل تأكيد الإيصال) لا يمنع المستحق كله', () => {
    expect(supplementaryRefundAmount(100, [{ amount: 0, status: 'rejected' }])).toBe(100);
  });
  it('رفض إداري بمبلغ موجب لا يُعاد طلبه بنفس المبلغ', () => {
    expect(supplementaryRefundAmount(100, [{ amount: 100, status: 'rejected' }])).toBe(0);
    expect(supplementaryRefundAmount(100, [{ amount: 30, status: 'rejected' }])).toBe(70);
  });
  it('معلّق + مُسوّى يتحسبوا، واسترداد العرض الجزئي لا يُخصم مرتين', () => {
    expect(refundAccountedAmount([
      { amount: 20, status: 'pending' },
      { amount: 30, status: 'settled_wallet' },
      { amount: 50, status: 'approved', partialOfferId: UUID },
    ])).toBe(50);
  });

  function refundTx(rows: any[]) {
    const saved: any[] = [];
    const em: any = {
      findOne: async (entity: any) => (entity?.name === 'Order'
        ? { orderNumber: 'DN-1', total: 100 } : null),
      find: async () => rows,
      create: (_e: any, obj: any) => obj,
      save: async (entity: any, obj: any) => {
        const row = { id: `new-${saved.length}`, ...obj };
        if (entity === RefundRequest) saved.push(row);
        return row;
      },
    };
    return { em, saved };
  }
  const input = (amount: number, extra: any = {}) => ({
    userId: UUID, vendorId: UUID2, kind: 'order', orderId: UUID,
    comp: comp(amount), actorId: UUID, ...extra,
  });

  it('createRefundRequestTx ينشئ طلبًا تكميليًا بالباقي بس', async () => {
    const svc = makeSvc();
    const { em, saved } = refundTx([{ id: 'old', amount: 30, status: 'approved' }]);
    const out = await svc.createRefundRequestTx(em, input(100));
    expect(out.created).toBe(true);
    expect(saved[0].amount).toBe(70);
    expect(saved[0].status).toBe('pending');
  });
  it('رفض صفري قديم لا يمنع إنشاء المستحق كاملًا', async () => {
    const svc = makeSvc();
    const { em, saved } = refundTx([{ id: 'old', amount: 0, status: 'rejected', rule: 'not_paid' }]);
    const out = await svc.createRefundRequestTx(em, input(100));
    expect(out.created).toBe(true);
    expect(saved[0].amount).toBe(100);
  });
  it('مستحق محسوب كله في طلب حي = لا صف تاني', async () => {
    const svc = makeSvc();
    const { em, saved } = refundTx([{ id: 'old', amount: 100, status: 'pending' }]);
    const out = await svc.createRefundRequestTx(em, input(100));
    expect(out.created).toBe(false);
    expect(out.request.id).toBe('old');
    expect(saved).toHaveLength(0);
  });
  it('مبلغ إضافي صريح (إداري/عرض جزئي) لا يُخصم منه السابق، والمعلّق يمنعه', async () => {
    const svc = makeSvc();
    const a = refundTx([{ id: 'old', amount: 30, status: 'approved' }]);
    const out = await svc.createRefundRequestTx(a.em,
      input(20, { allowAdditionalRefund: true, forceStatus: 'approved' }));
    expect(out.created).toBe(true);
    expect(a.saved[0].amount).toBe(20);
    const b = refundTx([{ id: 'old', amount: 30, status: 'pending' }]);
    const blocked = await svc.createRefundRequestTx(b.em,
      input(20, { allowAdditionalRefund: true, forceStatus: 'approved' }));
    expect(blocked.created).toBe(false);
    expect(b.saved).toHaveLength(0);
  });
});

describe('2) قفل المحفظة ضد double-spend', () => {
  it('applyWalletCreditTx يقفل قبل قراءة الرصيد ويصرف FIFO مرة واحدة', async () => {
    const svc = makeSvc();
    const seq: string[] = [];
    const req = { id: 'r1', requestNumber: 'RF-1', status: 'approved', cashHold: false };
    const entries = [
      { refundRequestId: 'r1', kind: 'refund_credit', amount: 100 },
    ];
    const saved: any[] = [];
    const tx: any = {
      query: async (sql: string, params: any[]) => {
        // Phase4 D-3: balance comes from SQL SUM inside the same tx.
        if (sql.includes('SUM(amount)')) {
          seq.push('sum-balance');
          return [{ total: '100.00', entries: '1' }];
        }
        seq.push(`lock:${params[0]}`);
        expect(sql).toContain('pg_advisory_xact_lock');
        return [];
      },
      find: async (entity: any) => {
        seq.push(entity === WalletLedgerEntry ? 'read-ledger' : 'read-requests');
        return entity === WalletLedgerEntry ? entries : [req];
      },
      create: (_e: any, obj: any) => obj,
      save: async (obj: any) => { saved.push(obj); return obj; },
    };
    const applied = await svc.applyWalletCreditTx(tx, UUID, UUID2, 'order-1', 100);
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
      transaction: async (fn: any) => fn({
        query: async (_sql: string, params: any[]) => { seq.push(params[0]); return []; },
        findOne: async () => ({ id: 'r1', userId: UUID, vendorId: UUID2, status: 'settled_wallet', cashHold: false }),
        save: async () => { throw new Error('must not save'); },
      }),
    };
    const r = { id: 'r1', userId: UUID, vendorId: UUID2, status: 'approved', cashHold: false };
    await expect(svc.mutateApprovedRefund(r, 'مش معتمد', (f: any) => { f.cashHold = true; return true; }))
      .rejects.toThrow('مش معتمد');
    expect(seq).toEqual([walletLockKey(UUID, UUID2)]);
  });

  it('عكس صرف المحفظة لا يتكرر', async () => {
    const svc = makeSvc();
    let saves = 0;
    svc.ds = {
      transaction: async (fn: any) => fn({
        query: async () => [],
        find: async (_e: any, opts: any) => (opts.where.kind === 'wallet_spend'
          ? [{ refundRequestId: 'r1', kind: 'wallet_spend', amount: -30 }]
          : [{ refundRequestId: 'r1', kind: 'spend_reversal', amount: 30 }]),
        findOne: async () => null,
        create: (_e: any, obj: any) => obj,
        save: async () => { saves += 1; },
      }),
    };
    await svc.reverseWalletSpend({ id: 'o1', userId: UUID, vendorId: UUID2 });
    expect(saves).toBe(0);
  });
});

describe('3) إيصال معلّق: لا صرف لمزيّف ولا ضياع لمؤكد', () => {
  it('bookingConfirmedPaidAmount يفرّق المؤكد من المعلّق', () => {
    expect(bookingConfirmedPaidAmount({
      paidAmount: 0, totalPrice: 200, paymentStatus: 'receipt_submitted', receiptStatus: 'pending',
    })).toBe(0);
    expect(bookingConfirmedPaidAmount({
      paidAmount: 50, totalPrice: 200, paymentStatus: 'partially_paid', receiptStatus: 'pending',
    })).toBe(50);
    expect(bookingConfirmedPaidAmount({
      paidAmount: 0, totalPrice: 200, paymentStatus: 'paid', receiptStatus: 'pending',
    })).toBe(0);
    expect(bookingConfirmedPaidAmount({
      paidAmount: 0, totalPrice: 200, paymentStatus: 'paid', receiptStatus: 'confirmed',
    })).toBe(200);
  });

  it('استرداد حجز بإيصال معلّق فقط = صفر؛ عربون مؤكد يتصرف', async () => {
    const svc = makeSvc();
    svc.resources = { findOne: async () => null };
    svc.config = { findOne: async () => null };
    const base = {
      resourceId: null, productId: null, date: futureDate(3), startTime: '12:00',
      totalPrice: 200, depositPaid: 0,
    };
    const fake = await svc.bookingRefundComputation({
      ...base, paidAmount: 0, receiptAmount: 200,
      paymentStatus: 'receipt_submitted', receiptStatus: 'pending',
    });
    expect(fake.amount).toBe(0);
    expect(fake.rule).toBe('not_paid');
    const deposit = await svc.bookingRefundComputation({
      ...base, paidAmount: 50, receiptAmount: 150,
      paymentStatus: 'partially_paid', receiptStatus: 'pending',
    });
    expect(deposit.amount).toBe(50);
  });

  it('تأكيد إيصال طلب ملغي ينشئ استردادًا بمبلغ الإيصال بس (رصيد المحفظة اتعكس أصلًا)', async () => {
    const svc = makeSvc();
    svc.orders = { update: async () => ({ affected: 1 }) };
    svc.receipts = { update: async () => ({ affected: 1 }) };
    svc.audit = { create: (o: any) => o, save: async () => undefined };
    svc.orderWasDispatched = async () => false;
    let captured: any = null;
    svc.createCancelRefund = async (input: any) => {
      captured = input;
      return { id: 'rf', requestNumber: 'RF-9', amount: input.comp.amount, status: 'pending' };
    };
    const o = {
      id: UUID, orderNumber: 'DN-9', userId: UUID, vendorId: UUID2,
      status: 'cancelled', paymentStatus: 'receipt_submitted', receiptStatus: 'pending',
      receiptAmount: 70, total: 100, subtotal: 100, walletCreditApplied: 30,
      cancelledBy: UUID,
    };
    await svc.settleCancelledOrderReceipt(o, { id: UUID2 });
    expect(o.status).toBe('cancelled');
    expect(o.paymentStatus).toBe('paid');
    expect(captured.comp.amount).toBe(70);
    expect(captured.autoApprove).toBe(false);
  });

  it('تأكيد إيصال حجز ملغي يثبت المؤكد ويفضل ملغيًا', async () => {
    const svc = makeSvc();
    svc.resources = { findOne: async () => null };
    svc.config = { findOne: async () => null };
    svc.bookings = { update: async () => ({ affected: 1 }) };
    svc.receipts = { update: async () => ({ affected: 1 }) };
    svc.audit = { create: (o: any) => o, save: async () => undefined };
    svc.refunds = { findOne: async () => ({ createdAt: new Date() }) };
    let captured: any = null;
    svc.createCancelRefund = async (input: any) => {
      captured = input;
      return { id: 'rf', requestNumber: 'RF-8', amount: input.comp.amount, status: 'pending' };
    };
    const b = {
      id: UUID, bookingNumber: 'BK-8', userId: UUID, resourceId: null, productId: null,
      status: 'cancelled', paymentStatus: 'partially_paid', receiptStatus: 'pending',
      receiptAmount: 150, totalPrice: 200, paidAmount: 50, paidOnlineAmount: 50,
      depositPaid: 50, vendorDepositAmount: 50, paymentMode: 'split_online',
      balanceMethod: 'online', date: futureDate(3), startTime: '12:00',
      paidAt: new Date(Date.now() - 86400000),
    };
    await svc.settleCancelledBookingReceipt(b, { id: UUID2 }, { id: UUID2 });
    expect(b.status).toBe('cancelled');
    expect(b.paidAmount).toBe(200);
    expect(captured.comp.amount).toBe(200);
    expect(captured.autoApprove).toBe(false);
  });
});

describe('4) استرداد حجز partially_paid مرتبط بالإلغاء', () => {
  function bookingSvc(b: any) {
    const svc = makeSvc();
    svc.bookings = { findOne: async () => b };
    svc.resources = { findOne: async () => null };
    svc.config = { findOne: async () => null };
    svc.refunds = { find: async () => [], findOne: async () => null };
    svc.vendorIdForBooking = async () => UUID2;
    svc.presentRefund = async (r: any) => r;
    return svc;
  }
  const base = {
    id: UUID, userId: UUID, resourceId: null, productId: null,
    date: futureDate(3), startTime: '12:00', totalPrice: 200, depositPaid: 50,
  };

  it('عربون مؤكد: يلغي الحجز الأول ولا ينشئ طلبًا منفصلًا', async () => {
    const svc = bookingSvc({
      ...base, status: 'confirmed', paymentStatus: 'partially_paid',
      receiptStatus: 'confirmed', paidAmount: 50,
    });
    let cancelledWith: any = null;
    svc.cancelBooking = async (id: string, _u: any, reason: string) => {
      cancelledWith = { id, reason };
      return { refund: { request: { id: 'rf', amount: 50 } } };
    };
    svc.createRefundRequest = async () => { throw new Error('must not create directly'); };
    const out = await svc.requestRefund({ id: UUID, role: 'customer' }, { bookingId: UUID });
    expect(cancelledWith.id).toBe(UUID);
    expect(out.amount).toBe(50);
  });

  it('إيصال معلّق بلا مال مؤكد: لا إلغاء ولا صرف', async () => {
    const svc = bookingSvc({
      ...base, status: 'awaiting_payment_confirmation', paymentStatus: 'receipt_submitted',
      receiptStatus: 'pending', paidAmount: 0, receiptAmount: 200, depositPaid: 0,
    });
    svc.cancelBooking = async () => { throw new Error('must not cancel'); };
    let created: any = null;
    svc.createRefundRequest = async (input: any) => {
      created = input;
      return { request: { id: 'rf', amount: input.comp.amount, status: 'rejected' } };
    };
    const out = await svc.requestRefund({ id: UUID, role: 'customer' }, { bookingId: UUID });
    expect(created.comp.amount).toBe(0);
    expect(out.status).toBe('rejected');
  });
});

describe('5) دفعة الباقي split_online: التاريخ والطريقة', () => {
  it('تأكيد الباقي بعد إرسال الإيصال يسجّل balancePaidAt/Method', () => {
    const svc = makeSvc();
    const depositAt = new Date(Date.now() - 3 * 86400000);
    const b: any = {
      status: 'confirmed', paymentStatus: 'receipt_submitted', receiptStatus: 'pending',
      receiptAmount: 150, totalPrice: 200, paidAmount: 50, paidOnlineAmount: 50,
      depositPaid: 50, vendorDepositAmount: 50, paymentMode: 'split_online',
      balanceMethod: 'online', paidAt: depositAt,
    };
    svc.stageConfirmedReceipt(b, null, null);
    expect(b.paymentStatus).toBe('paid');
    expect(b.paidAmount).toBe(200);
    expect(b.paidOnlineAmount).toBe(200);
    expect(b.balancePaidMethod).toBe('online');
    expect(b.balancePaidAt).toBeInstanceOf(Date);
    expect(b.balancePaidAt.getTime()).toBeGreaterThan(depositAt.getTime());
    expect(b.paidAt).toBe(depositAt);
  });

  it('تأكيد العربون وحده لا يخترع دفعة باقي', () => {
    const svc = makeSvc();
    const b: any = {
      status: 'awaiting_payment_confirmation', paymentStatus: 'receipt_submitted',
      receiptStatus: 'pending', receiptAmount: 50, totalPrice: 200,
      paidAmount: 0, paidOnlineAmount: 0, depositPaid: 0,
      vendorDepositAmount: 50, paymentMode: 'split_online', balanceMethod: 'online',
    };
    svc.stageConfirmedReceipt(b, null, null);
    expect(b.paymentStatus).toBe('partially_paid');
    expect(b.balancePaidAt ?? null).toBeNull();
    expect(b.balancePaidMethod ?? null).toBeNull();
  });
});

describe('6) طلب استرداد مكرر بعد حسم المال = 409 لا إرجاع صامت', () => {
  function orderSvc(order: any, rows: any[]) {
    const svc = makeSvc();
    svc.orders = { findOne: async () => order };
    svc.refunds = { find: async () => rows };
    svc.orderWasDispatched = async () => order.status === 'delivered';
    svc.feePaidOnline = () => 0;
    svc.createRefundRequest = async () => { throw new Error('must not create a duplicate'); };
    return svc;
  }
  const user = { id: UUID, role: 'customer' };

  it('طلب ملغي استُرد واعتُمد: إعادة الطلب 409 (المستحق يعاد حسابه صفرًا)', async () => {
    const svc = orderSvc(
      { id: UUID, userId: UUID, vendorId: UUID2, status: 'cancelled', paymentStatus: 'refunded', total: 120 },
      [{ id: 'old', amount: 120, status: 'approved', rule: 'order_preparing_full' }],
    );
    await expect(svc.requestRefund(user, { orderId: UUID }))
      .rejects.toMatchObject({ status: 409 });
  });

  it('استبدال معيب مكرر بعد اعتماد الأول: 409', async () => {
    const svc = orderSvc(
      { id: UUID, userId: UUID, vendorId: UUID2, status: 'delivered', paymentStatus: 'paid', total: 120 },
      [{ id: 'old', amount: 0, status: 'approved', rule: 'defective_replacement' }],
    );
    await expect(svc.requestRefund(user, { orderId: UUID, defective: true }))
      .rejects.toMatchObject({ status: 409 });
  });

  it('استبدال معيب بعد استرداد مالي معتمد: حق مختلف، لا يُمنع', async () => {
    const svc = orderSvc(
      { id: UUID, userId: UUID, vendorId: UUID2, status: 'delivered', paymentStatus: 'paid', total: 120 },
      [{ id: 'old', amount: 30, status: 'approved', rule: 'order_preparing_full' }],
    );
    svc.createRefundRequest = async () => ({ request: { id: 'new', amount: 0, status: 'pending' }, created: true });
    svc.presentRefund = async (r: any) => r;
    const out = await svc.requestRefund(user, { orderId: UUID, defective: true });
    expect(out.id).toBe('new');
  });
});

describe('6) تدقيق مال 63a3840 — عكس صرف بعد تسوية + تسلسل الأرقام', () => {
  it('عكس صرف طلب ملغي بعد تسوية كاش الباقي يعيد فتح الطلب معتمدًا بإثبات نظيف', async () => {
    const svc = makeSvc();
    const req: any = {
      id: 'r1', requestNumber: 'RF-1', status: 'settled_cash', cashHold: true,
      proofImageUrl: 'x', proofNote: 'y', proofImageSha: 'z',
      proofSubmittedAt: new Date(), receiptNumber: '123', payoutMethod: 'cash',
      settledAt: new Date(),
    };
    const saved: any[] = [];
    const tx: any = {
      query: async (sql: string) => sql.includes('SUM(amount)')
        ? [{ total: '0.00', entries: '3' }] : [],
      find: async (_e: any, opts: any) => opts?.where?.kind === 'wallet_spend'
        ? [{ refundRequestId: 'r1', kind: 'wallet_spend', amount: -40 }] : [],
      findOne: async () => req,
      create: (_e: any, obj: any) => obj,
      save: async (obj: any) => { saved.push(obj); return obj; },
    };
    svc.ds = { transaction: async (fn: any) => fn(tx) };
    await svc.reverseWalletSpend({ id: 'o1', userId: UUID, vendorId: UUID2 });
    expect(req.status).toBe('approved');
    expect(req.settledAt).toBeNull();
    expect(req.cashHold).toBe(false);
    expect(req.proofSubmittedAt).toBeNull();
    expect(req.receiptNumber).toBeNull();
    expect(saved.some((x) => x.kind === 'spend_reversal' && x.amount === 40)).toBe(true);
  });
  it('أرقام الطلب/الاسترداد بعشرة أحرف عشوائية ولا تتكرر في دفعة واحدة', () => {
    const nums = new Set(Array.from({ length: 5000 }, () => orderNumber('DN')));
    expect(nums.size).toBe(5000);
    for (const n of nums) expect(n).toMatch(/^DN-[0-9A-Z]+-[0-9A-Z]{10}$/);
  });
});
