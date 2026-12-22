// Display-audit team D (2026-12-17): status maps / labels / counters
// in frontend/index.html must never paint a real backend value with a
// wrong success/failure default. Rule: every real value has its own
// label; the default of every map is the neutral «—».
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);
function slice(from: string, to: string): string {
  const a = HTML.indexOf(from);
  expect(a).toBeGreaterThan(-1);
  const b = HTML.indexOf(to, a);
  expect(b).toBeGreaterThan(a);
  return HTML.slice(a, b);
}
type LabelFn = (...args: unknown[]) => string;
interface DisplayCtx {
  dnPaymentStateHTML: LabelFn;
  empStatusLabel: LabelFn;
  empStatusPill: LabelFn;
  listingStatusPill: LabelFn;
  mineStatusGroup: LabelFn;
  orderActions: LabelFn;
  orderPill: LabelFn;
  payStatusPill: LabelFn;
  reviewPill: LabelFn;
  ticketPill: LabelFn;
  w45OrderStatusSelect: LabelFn;
  w4ActivationLabel: (...args: unknown[]) => string | null;
  w4ActivationPill: LabelFn;
  w4StatusLabelAr: LabelFn;
  w4StatusPill: LabelFn;
  wrcStatusBadge: LabelFn;
}
interface ReceiptEnt {
  receiptStatus?: string | null;
  paymentStatus?: string | null;
}
function ctxWith(src: string, stubs: Record<string, unknown> = {}): DisplayCtx {
  const sandbox: Record<string, unknown> = {
    console,
    esc: (v: string | number | null | undefined) => String(v == null ? '' : v),
    escJs: (s: string | number | null | undefined) =>
      String(s ?? '')
        .replace(/\\/g, '\\\\')
        .replace(/'/g, "\\'")
        .replace(/\r/g, '\\r')
        .replace(/\n/g, '\\n')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;'),
    egp: (v: unknown) => `${String(v)} ج.م`,
    ltr: (v: unknown) => String(v),
    safeUrl: () => false,
    safeHref: (v: unknown) => String(v),
    methodLabel: () => '—',
    teamCan: () => true,
    w3HasReceipt: () => true,
    w3OnlineTotalOf: (o: { total?: number }) => o.total || 0,
    dnReceiptPending: (e: ReceiptEnt | null | undefined) =>
      e?.receiptStatus === 'pending',
    dnReceiptRejected: (e: ReceiptEnt | null | undefined) =>
      e?.receiptStatus === 'rejected',
    dnIsFullyPaid: (e: ReceiptEnt | null | undefined) =>
      e?.paymentStatus === 'paid' &&
      e?.receiptStatus !== 'pending' &&
      e?.receiptStatus !== 'rejected',
    dnHasConfirmedMoney: () => false,
    ...stubs,
  };
  const ctx = vm.createContext(sandbox);
  // R1/orders: extracted surfaces may read the central proof helpers.
  const helpers = src.includes('function dnPayTotalOf')
    ? ''
    : slice(
        'function dnPayTotalOf(ent, hint){',
        'function dnTrackModel(o, t, d){',
      );
  vm.runInContext(helpers + src, ctx);
  return sandbox as unknown as DisplayCtx;
}

describe('user / activation status (blocked is not «نشط»)', () => {
  const ctx = ctxWith(
    slice('function w4StatusLabelAr', 'function w4DirRowHTML'),
  );
  it('labels every UserStatus value', () => {
    expect(ctx.w4StatusLabelAr('active')).toBe('نشط');
    expect(ctx.w4StatusLabelAr('blocked')).toBe('محظور');
    expect(ctx.w4StatusLabelAr('banned')).toBe('محظور');
    expect(ctx.w4StatusLabelAr('suspended')).toBe('موقوف مؤقت');
    expect(ctx.w4StatusLabelAr('whatever')).toBe('—');
    expect(ctx.w4StatusLabelAr(null)).toBe('—');
  });
  it('pill colours: blocked red, unknown neutral (no green)', () => {
    expect(ctx.w4StatusPill('blocked')).toContain('pill-late');
    expect(ctx.w4StatusPill('blocked')).not.toContain('نشط');
    expect(ctx.w4StatusPill('???')).toContain('—');
    expect(ctx.w4StatusPill('???')).not.toContain('pill-paid');
  });
  it('activation: only pending/active are known, unknown renders nothing', () => {
    expect(ctx.w4ActivationLabel({ activationStatus: 'pending' })).toBe(
      'بانتظار التفعيل',
    );
    expect(ctx.w4ActivationLabel({ activationStatus: 'active' })).toBe('مفعّل');
    expect(ctx.w4ActivationLabel({ activationStatus: 'weird' })).toBeNull();
    expect(ctx.w4ActivationPill({ activationStatus: 'weird' })).toBe('');
  });
});

describe('listing / employee / ticket / review / receivable / payment maps', () => {
  it('listing: stopped is «موقوف» not «مرفوض», unknown neutral', () => {
    const ctx = ctxWith(
      slice(
        'function listingStatusPill',
        '/* أحمد 2026-12-09 (أرقام للمسجلين بس)',
      ),
    );
    expect(ctx.listingStatusPill({ status: 'stopped' })).toContain('موقوف');
    expect(ctx.listingStatusPill({ status: 'stopped' })).not.toContain('مرفوض');
    expect(ctx.listingStatusPill({ status: 'rejected' })).toContain('مرفوض');
    expect(ctx.listingStatusPill({ status: 'approved' })).toContain('منشور');
    expect(ctx.listingStatusPill({ status: 'x' })).toContain('—');
  });
  it('employee: on_leave (and legacy onleave) is «إجازة», terminated labelled', () => {
    const ctx = ctxWith(slice('function empStatusLabel', '/* سجل نشاط الموظف'));
    expect(ctx.empStatusPill('on_leave')).toContain('إجازة');
    expect(ctx.empStatusPill('onleave')).toContain('إجازة');
    expect(ctx.empStatusPill('suspended')).toContain('موقوف');
    expect(ctx.empStatusPill('terminated')).toContain('منتهٍ');
    expect(ctx.empStatusPill('x')).toContain('—');
    expect(ctx.empStatusLabel('on_leave')).toBe('إجازة');
  });
  it('ticket: under_review/in_progress/waiting_customer are open, not «مغلقة»', () => {
    const ctx = ctxWith(
      slice('function ticketPill', '/* شارة أولوية التذكرة */'),
    );
    expect(ctx.ticketPill('under_review')).toContain('قيد المراجعة');
    expect(ctx.ticketPill('in_progress')).toContain('قيد المعالجة');
    expect(ctx.ticketPill('waiting_customer')).toContain('بانتظار المستخدم');
    expect(ctx.ticketPill('closed')).toContain('مغلقة');
    expect(ctx.ticketPill('x')).toContain('—');
    expect(ctx.ticketPill('x')).not.toContain('مغلقة');
  });
  it('review: only approved is «معتمد ومنشور»', () => {
    const ctx = ctxWith(
      slice(
        'function reviewPill',
        '/* ---------- تبويب المالك: مراجعة المنتجات',
      ),
    );
    expect(ctx.reviewPill({ reviewStatus: 'approved' })).toContain(
      'معتمد ومنشور',
    );
    expect(ctx.reviewPill({})).toContain('—');
    expect(ctx.reviewPill({ reviewStatus: 'x' })).not.toContain('معتمد');
  });
  it('receivable badge: only due is green «مستحق»', () => {
    const ctx = ctxWith(
      slice('function wrcStatusBadge', '/* فحص إشعارات المستحقات'),
    );
    expect(ctx.wrcStatusBadge('due')).toContain('مستحق');
    expect(ctx.wrcStatusBadge('overdue')).toContain('متأخر');
    expect(ctx.wrcStatusBadge('paid')).toContain('—');
    expect(ctx.wrcStatusBadge(null)).not.toContain('badge-green');
  });
  it('payStatusPill: real payment states are never «فاشلة»', () => {
    const ctx = ctxWith(
      slice(
        'function dnPayTotalOf(ent, hint){',
        'function dnTrackModel(o, t, d){',
      ) + slice('function payStatusPill', 'function notify('),
    );
    expect(ctx.payStatusPill('paid')).toContain('مدفوعة');
    expect(ctx.payStatusPill('partially_paid')).toContain('جزئيًا');
    expect(ctx.payStatusPill('receipt_submitted')).toContain('إيصال مُرسل');
    expect(ctx.payStatusPill('pending_cod')).toContain('كاش');
    expect(ctx.payStatusPill('failed')).toContain('فاشلة');
    expect(ctx.payStatusPill('x')).toContain('—');
    for (const st of [
      'paid',
      'receipt_submitted',
      'partially_paid',
      'pending_cod',
    ]) {
      expect(ctx.payStatusPill(st)).not.toContain('فاشلة');
    }
  });
});

describe('dnPaymentStateHTML — truthful owner payment line', () => {
  const ctx = ctxWith(
    slice(
      'function dnPayTotalOf(ent, hint){',
      'function dnTrackModel(o, t, d){',
    ) + slice('function payStatusPill', 'function notify('),
  );
  it('confirmed / partial+balance / receipt pending / rejected / cash / unpaid / unknown', () => {
    expect(
      ctx.dnPaymentStateHTML({
        paymentStatus: 'paid',
        receiptStatus: 'confirmed',
      }),
    ).toContain('دفع مؤكد');
    // R1: legacy paid alone never proves payment.
    expect(ctx.dnPaymentStateHTML({ paymentStatus: 'paid' })).toContain(
      'لسه مش مؤكد',
    );
    expect(ctx.dnPaymentStateHTML({ paymentStatus: 'paid' })).not.toContain(
      'دفع مؤكد',
    );
    const partial = ctx.dnPaymentStateHTML({
      paymentStatus: 'partially_paid',
      balanceDue: 40,
    });
    expect(partial).toContain('مدفوع جزئيًا');
    expect(partial).toContain('المتبقي 40');
    expect(
      ctx.dnPaymentStateHTML({
        paymentStatus: 'receipt_submitted',
        receiptNumber: 'R1',
      }),
    ).toContain('إيصال مُرسل بانتظار التأكيد');
    expect(ctx.dnPaymentStateHTML({ receiptStatus: 'rejected' })).toContain(
      'إيصال مرفوض',
    );
    expect(ctx.dnPaymentStateHTML({ paymentStatus: 'pending_cod' })).toContain(
      'كاش عند الاستلام',
    );
    expect(
      ctx.dnPaymentStateHTML({
        paymentStatus: 'awaiting_payment_confirmation',
      }),
    ).toContain('بانتظار الدفع وتأكيده');
    expect(ctx.dnPaymentStateHTML({})).toContain('—');
    expect(ctx.dnPaymentStateHTML({ paymentStatus: 'mystery' })).toContain('—');
  });
});

describe('owner counters count what their label says', () => {
  it('field/outings cards count confirmed only, deposits count paid only', () => {
    expect(HTML).toContain(
      "statCard('ball','حجوزات ملاعب', dnDashMirror(S.bookings.filter(function(b){return b.status==='confirmed';})",
    );
    expect(HTML).toContain(
      "return b.status==='confirmed' && _bb && _bb.cat==='outings'",
    );
    expect(HTML).toContain('إجمالي العربونات المدفوعة:');
    expect(HTML).toContain("t.status!=='cancelled' && dnHasConfirmedMoney(t)");
    expect(HTML).not.toContain(
      "S.bookings.filter(function(b){return b.status!=='cancelled';}).length), 'حجوزات مؤكدة",
    );
  });
  it('doctor stats: partial counted separately, legacy pending included', () => {
    expect(HTML).toContain(
      "var medPartial = S.medAppts.filter(function(a){ return a.paymentStatus==='partially_paid'; })",
    );
    expect(HTML).toContain(
      "a.status==='pending_payment' || a.status==='awaiting_payment_confirmation' || a.status==='pending'",
    );
    expect(HTML).toContain('مدفوعة بالكامل');
  });
});

describe('order actions / pill / mine grouping', () => {
  const labels = slice('var ORDER_LABELS', '/* ---- Phase 3 helpers ---- */');
  it('orderPill awaiting does not claim a receipt was sent', () => {
    const ctx = ctxWith(labels, { orderStatusLabel: (s: string) => s });
    expect(ctx.orderPill('awaiting_payment_confirmation')).toContain(
      'بانتظار الدفع أو تأكيد الإيصال',
    );
    expect(ctx.orderPill('awaiting_payment_confirmation')).not.toContain(
      'استلام',
    );
    expect(ctx.orderPill('x')).toContain('—');
  });
  it('orderActions: new/cancelled are not green-done (v2 and legacy)', () => {
    const src = slice(
      'function orderActions(o){',
      '/* تغيير حالة الطلب من لوحة صاحب النشاط',
    );
    const ctx = ctxWith(src, {
      orderStatusLabel: (s: string) =>
        (
          ({
            new: 'جديد',
            cancelled: 'ملغي',
            delivered: 'تم التسليم',
          }) as Record<string, string>
        )[s] || s,
      ORDER_LABELS: {
        received: 'جديد',
        preparing: 'تحضير',
        with_courier: 'توصيل',
        delivered: 'تم',
        rejected: 'مرفوض',
      },
    });
    const v2new = ctx.orderActions({ flow: 'v2', status: 'new', id: '1' });
    expect(v2new).not.toContain('pill-done');
    const v2cancelled = ctx.orderActions({
      flow: 'v2',
      status: 'cancelled',
      id: '1',
    });
    expect(v2cancelled).toContain('pill-late');
    expect(v2cancelled).not.toContain('pill-done');
    const legacyCancelled = ctx.orderActions({ status: 'cancelled', id: '1' });
    expect(legacyCancelled).toContain('ملغي');
    expect(legacyCancelled).not.toContain('مكتمل');
  });
  it('mineStatusGroup: no_show and done are finished, not active', () => {
    const ctx = ctxWith(
      slice('function mineStatusGroup', '/* القائمة الموحّدة'),
    );
    expect(ctx.mineStatusGroup({ status: 'no_show' })).toBe('done');
    expect(ctx.mineStatusGroup({ status: 'done' })).toBe('done');
    expect(ctx.mineStatusGroup({ status: 'confirmed' })).toBe('active');
    expect(ctx.mineStatusGroup({ status: 'cancelled' })).toBe('cancelled');
  });
});

describe('STATUS_AR / ORDER_STATUS_LABELS cover the real values (+ EN dict)', () => {
  const keys = [
    'awaiting_vendor_payment',
    'awaiting_customer_confirmation',
    'awaiting_admin_proof_review',
    'settled',
    'not_paid',
    'waitlisted',
    'receipt_submitted',
    'partially_paid',
  ];
  it('both maps label every listed value in Arabic', () => {
    const statusAr = slice('var STATUS_AR = ', ';\nfunction statusLabelAr');
    const orderLabels = slice(
      'var ORDER_STATUS_LABELS = ',
      ';\nfunction orderStatusLabel',
    );
    for (const k of keys) {
      expect(statusAr).toContain(`${k}:`);
      expect(orderLabels).toContain(`${k}:`);
    }
  });
  it('English dictionary carries the new labels', () => {
    for (const en of [
      'Awaiting vendor payment',
      'Awaiting customer confirmation',
      'Awaiting admin proof review',
      'Settled',
      'Waitlisted',
      'Awaiting payment and its confirmation',
      'Receipt sent — awaiting confirmation',
      'Payment confirmed',
    ])
      expect(HTML).toContain(en);
  });
});

describe('owner cards/details/search show payment state; buttons gated', () => {
  it('adminOrdersBookings cards render dnPaymentStateHTML and gate buttons', () => {
    const src = slice(
      'function adminOrdersBookings()',
      'try{ window.adminOrdersBookings',
    );
    expect(src).toContain('dnPaymentStateHTML(o)');
    expect(src).toContain('dnPaymentStateHTML(x)');
    expect(src).toContain(
      'x.status===\'confirmed\') ? \'<button class="btn btn-soft btn-sm" onclick="event.stopPropagation();w45CompleteBooking',
    );
    expect(src).toContain(
      "['cancelled','completed','no_show','attended','done'].indexOf(x.status)===-1",
    );
    expect(src).toContain("o.status!=='delivered' && o.status!=='cancelled'");
  });
  it('ops order/booking details and owner search show the payment state', () => {
    expect(
      slice('function w4OpsShowOrder', 'function w4OpsShowBooking'),
    ).toContain('dnPaymentStateHTML(o)');
    expect(
      slice('function w4OpsShowBooking', 'function w4OpsOpenTicket'),
    ).toContain('dnPaymentStateHTML(bk)');
    const search = slice(
      'function opsOpenBooking',
      '/* تذكير المستخدم بدفع حجز',
    );
    expect(search).toContain('dnPaymentStateHTML(r)');
    expect(search).not.toContain("r.paid ? 'مدفوع' : 'غير مدفوع'");
  });
  it('owner status select offers only server transitions', () => {
    const ctx = ctxWith(
      slice('function w45OrderStatusSelect', 'function w45SetOrderStatus'),
      {
        ORDER_STATUS_LABELS: {
          awaiting_payment_confirmation: 'بانتظار',
          new: 'جديد',
          confirmed: 'مؤكد',
          preparing: 'تحضير',
          with_courier: 'مندوب',
          on_way: 'طريق',
          delivered: 'تم',
          cancelled: 'ملغي',
          settled: 'تسوية',
          waitlisted: 'انتظار',
        },
      },
    );
    const delivered = ctx.w45OrderStatusSelect({ status: 'delivered' }, 'sid1');
    expect(delivered).not.toContain('value="cancelled"');
    expect(delivered).not.toContain('value="settled"');
    const fresh = ctx.w45OrderStatusSelect({ status: 'new' }, 'sid1');
    expect(fresh).toContain('value="confirmed"');
    expect(fresh).not.toContain('value="delivered"');
    expect(fresh).not.toContain('value="waitlisted"');
  });
});

describe('booking receipts + timeline match the actual state', () => {
  it('receipt titles are state-dependent, med fee is «مدفوعة» only when paid', () => {
    expect(
      slice('function showBookingReceipt', 'function askCancelBooking'),
    ).toContain('_bkTitle');
    expect(
      slice('function showTableReceipt', 'function askCancelTable'),
    ).toContain('_tbTitle');
    const med = slice('function showMedReceipt', 'function payLineMed');
    expect(med).toContain('_medTitle');
    expect(med).toContain('dnIsFullyPaid(a)');
    expect(med).toContain('dnPaymentStateHTML(a)');
    expect(HTML).not.toContain('<h3>تم الحجز بنجاح</h3>');
    expect(HTML).not.toContain('<h3>تم تأكيد موعد الكشف</h3>');
  });
  it('timeline: null receiptStatus is not pending; cash/split totals not «أونلاين»', () => {
    const src = slice(
      'function openOrderTimeline',
      'function renderMineOrders',
    );
    expect(src).toContain(
      "found.ent.receiptStatus==='pending' ? 'بانتظار تأكيد صاحب النشاط' : '—'",
    );
    expect(src).toContain('قيمة الطلب — كاش عند الاستلام');
    expect(src).toContain("paymentModeSnapshot==='split_cash'");
    expect(src).not.toContain(
      '\'<div class="kv"><span>قيمة الطلب (أونلاين)</span>\'',
    );
  });
});
