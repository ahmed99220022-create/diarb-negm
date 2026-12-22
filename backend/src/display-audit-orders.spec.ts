// Display audit — orders/bookings payment display vs server truth
// (2026-12-17, fix/display-audit-orders-20261217).
//
// The server writes awaiting_payment_confirmation at creation, BEFORE
// any money moves; only receipt_submitted / receiptStatus='pending'
// means a receipt was actually sent. partially_paid means the deposit
// IS confirmed and a balance is due. paid + receipt pending/rejected
// is NOT paid (same guard as bookingConfirmedPaidAmount + rejected).
// These tests extract the display functions from frontend/index.html
// and run them in a vm (same pattern as the P1 pending-receipt spec),
// pinning every combination the audit found mis-displayed.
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

const HELPERS_SRC = slice(
  'function dnPayTotalOf(ent, hint){',
  'function dnTrackModel(o, t, d){',
);
const TRACK_SRC =
  slice(
    'function dnTrackModel(o, t, d){',
    'function dnTrackAnnounce(key, text){',
  ) +
  slice(
    'function dnTrackMoneyHTML(o, d, pickup){',
    'function dnTrackTimelineHTML(o, t, d, opts){',
  );
const CHECKLIST_SRC = slice(
  'function dnPayChecklistHTML(list){',
  'function openCart(){',
);
const PAYPLAN_SRC = slice(
  'function dnPayPlanLineHTML(e){',
  'function mineRefundLine(e){',
);
const PAYLINE_SRC =
  slice(
    'function paidBadge(ent, kindWord){',
    'function receiptRow(p, actions){',
  ) +
  slice('function payLineSvc(sv){', 'function askCancelSvc(id){') +
  slice('function payLineMed(a){', 'function askCancelMed(id){') +
  slice('function payLineRx(r){', 'function setRxPrice(rid){');
const REFUND_SRC = slice(
  'function refundBtnHTML(refType, ent){',
  'function submitRefund(refType, id){',
);
const LABEL_SRC = slice(
  'function w3PayStatusLabel(ent){',
  '/* هل هذه المرآة حجز',
);
const RX_MIRROR_SRC = slice(
  'function w3MirrorRxOrder(o){',
  'function w3SyncRxOrders(list){',
);
const RECEIPT_AMT_SRC = slice(
  'function w3ReceiptAmountOf(ent){',
  '/* R15: عدّاد جيل السلة',
);
const PAY_DETAIL_SRC = slice(
  'function w3PayDetailHTML(ent, title){',
  'function w3SubmitReceipt(serverId, kind){',
);
const ASK_CANCEL_BK_SRC = slice(
  'function askCancelBooking(id){',
  'function cancelBooking(id){',
);
const ASK_CANCEL_ORDER_SRC = slice(
  'function w3AskCancelOrder(localId){',
  '/* R26 (W1): نصّ توست الإلغاء',
);
const SET_SVC_SRC = slice(
  'function setSvcStatus(id, st){',
  '/* ---- jobs edit/delete',
);

const scalarText = (s: unknown): string =>
  typeof s === 'string' || typeof s === 'number' || typeof s === 'boolean'
    ? String(s)
    : '';
const esc = (s: unknown) =>
  scalarText(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

type AnyFn = (...args: never[]) => string;

function makeCtx(extra: Record<string, unknown> = {}) {
  const calls: {
    apiPost: Array<[string, unknown]>;
    toasts: string[];
    modals: string[];
  } = {
    apiPost: [],
    toasts: [],
    modals: [],
  };
  const sandbox: Record<string, unknown> = {
    console,
    esc,
    escU: esc,
    escJs: (s: unknown) => scalarText(s),
    egp: (n: number) => `${Number(n) || 0} ج.م`,
    icon: () => '',
    methodLabel: () => 'إنستاباي',
    dnPick: (ar: string) => ar,
    dnPickContent: (ar: string) => ar,
    dnT: (ar: string) => ar,
    fmtHour: (h: number) => `${h}:00`,
    bizOf: () => ({ name: 'نشاط', cat: 'field' }),
    doctorOf: () => ({ name: 'دكتور', spec: 'باطنة' }),
    orderStatusLabel: (s: string) => s,
    refundFor: () => ({ pct: 50, label: 'استرداد 50%' }),
    dnCancelConfirmHTML: (o: unknown) => JSON.stringify(o),
    openModal: (h: string) => {
      calls.modals.push(String(h));
    },
    toast: (m: string) => {
      calls.toasts.push(String(m));
    },
    w3HasReceipt: (e: {
      receiptNumber?: string;
      receiptPhotoUrl?: string;
      hasReceiptPhoto?: boolean;
    }) => !!(e && (e.receiptNumber || e.receiptPhotoUrl || e.hasReceiptPhoto)),
    w3ReceiptPhotoThumb: () => '',
    w3KindOf: () => 'order',
    w3MethodLabelAr: () => 'إنستاباي',
    w3CodFeeLine: () => '',
    w3PayKindText: () => '',
    w3FmtCairo: () => 'الآن',
    w3ZoneIdForPlace: () => '',
    w3OrderItemsText: () => 'صنف',
    w3MeId: () => 'me',
    W3_LOCAL_METHOD: { instapay: 'instapay', cash_on_delivery: 'cod' },
    dnStepperHTML: () => '',
    imgUploadHTML: () => '',
    IMG_TMP: {},
    w8RefundForServerId: () => null,
    refundAmountFor: (_t: string, e: { refund?: number }) =>
      Number(e?.refund) || 0,
    teamCan: () => true,
    teamDeny: () => undefined,
    pushHistory: () => undefined,
    addLog: () => undefined,
    notify: () => undefined,
    saveState: () => undefined,
    render: () => undefined,
    w8ReloadWalletRefunds: () => undefined,
    w3CancelRefundMsg: () => 'اتلغى',
    w3MirrorBooking: () => null,
    apiPost: (url: string, body: unknown) => {
      calls.apiPost.push([url, body]);
      return Promise.resolve({ refund: null });
    },
    S: {
      account: { name: 'أحمد' },
      orders: [],
      rxOrders: [],
      bookings: [],
      tableBookings: [],
      medAppts: [],
      svcBookings: [],
      refunds: [],
    },
    ...extra,
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(
    HELPERS_SRC +
      TRACK_SRC +
      CHECKLIST_SRC +
      PAYPLAN_SRC +
      PAYLINE_SRC +
      REFUND_SRC +
      LABEL_SRC +
      RX_MIRROR_SRC +
      RECEIPT_AMT_SRC +
      PAY_DETAIL_SRC +
      ASK_CANCEL_BK_SRC +
      ASK_CANCEL_ORDER_SRC +
      SET_SVC_SRC,
    ctx,
  );
  return {
    ctx: ctx as unknown as Record<string, AnyFn> & {
      S: Record<string, unknown[]>;
    },
    calls,
  };
}

const { ctx } = makeCtx();
const order = (over: Record<string, unknown> = {}) => ({
  id: 'o1',
  serverId: 'srv-o1',
  no: 'ORD-1',
  total: 1000,
  fee: 0,
  status: 'awaiting_payment_confirmation',
  paymentStatus: 'awaiting_payment_confirmation',
  receiptStatus: null,
  paid: false,
  ...over,
});
const booking = (over: Record<string, unknown> = {}) => ({
  id: 'b1',
  serverId: 'srv-b1',
  no: 'BK-1',
  total: 1000,
  status: 'awaiting_payment_confirmation',
  paymentStatus: 'awaiting_payment_confirmation',
  receiptStatus: null,
  paid: false,
  ...over,
});
const partial = (over: Record<string, unknown> = {}) => ({
  status: 'confirmed',
  paymentStatus: 'partially_paid',
  paidAmount: 300,
  balanceDue: 700,
  balanceMethod: 'online',
  receiptStatus: 'confirmed',
  paid: false,
  ...over,
});

describe('1) awaiting before receipt is NOT "transferred"', () => {
  it.each([
    ['payLineOrder', () => ctx.payLineOrder(order() as never)],
    ['payLineBooking', () => ctx.payLineBooking(booking() as never)],
    [
      'payLineTable',
      () => ctx.payLineTable({ ...booking(), deposit: 200 } as never),
    ],
    ['payLineSvc', () => ctx.payLineSvc({ ...booking(), price: 500 } as never)],
    [
      'payLineMed',
      () =>
        ctx.payLineMed({ ...booking(), fee: 300, patient: 'مريض' } as never),
    ],
    [
      'payLineRx',
      () => ctx.payLineRx({ ...order(), kind: 'rx', price: 400 } as never),
    ],
  ])('%s: لسه ما دفعتش + pay button, never حوّلت/اتبعت', (_n, fn) => {
    const h = fn();
    expect(h).toContain('لسه ما دفعتش');
    expect(h).toContain('حوّل');
    expect(h).toContain('وابعث الإيصال');
    expect(h).not.toContain('حوّلت');
    expect(h).not.toContain('اتبعت');
    expect(h).toContain('<button');
  });

  it('receipt_submitted/pending: اتبعت وبانتظار التأكيد, no duplicate pay button', () => {
    const h = ctx.payLineOrder(
      order({
        paymentStatus: 'receipt_submitted',
        receiptStatus: 'pending',
        receiptNumber: '123',
      }) as never,
    );
    expect(h).toContain('الإيصال اتبعت');
    expect(h).toContain('بانتظار تأكيد صاحب النشاط');
    expect(h).not.toContain('payOrderNow');
  });

  it('receipt rejected: مرفوض + resend button with stage amount', () => {
    const h = ctx.payLineBooking(
      booking({ receiptStatus: 'rejected' }) as never,
    );
    expect(h).toContain('الإيصال مرفوض');
    expect(h).toContain('أعد إرسال');
    expect(h).toContain('payBookingNow');
    expect(h).toContain('1000 ج.م');
  });

  it('dnTrackMoneyHTML / dnTrackModel agree', () => {
    const money = ctx.dnTrackMoneyHTML(order() as never);
    expect(money).toContain('لسه ما اتدفعتش');
    expect(money).not.toContain('اتحوّلت');
    const model = ctx.dnTrackModel(
      order() as never,
      't' as never,
      'd' as never,
    ) as unknown as { next: string };
    expect(model.next).toContain('لسه ما دفعتش');
    const sent = ctx.dnTrackMoneyHTML(
      order({
        paymentStatus: 'receipt_submitted',
        receiptStatus: 'pending',
      }) as never,
    );
    expect(sent).toContain('الإيصال اتبعت');
    expect(sent).toContain('لسه مش مؤكد');
  });

  it('dnPayPlanLineHTML: awaiting without receipt says not paid yet', () => {
    const h = ctx.dnPayPlanLineHTML({
      kind: 'order',
      amount: 1000,
      ent: order(),
    } as never);
    expect(h).toContain('لسه ما دفعتش');
    expect(h).not.toContain('الإيصال اتبعت');
  });
});

describe('2) partially_paid: confirmed deposit + balance only', () => {
  it('balance online: عربون مؤكد + pay-balance button for 700, never total/deposit again', () => {
    const h = ctx.payLineBooking(booking(partial()) as never);
    expect(h).toContain('العربون مؤكد');
    expect(h).toContain('300 ج.م');
    expect(h).toContain('الباقي المستحق 700 ج.م');
    expect(h).toContain('ادفع الباقي الآن');
    expect(h).not.toContain('ادفع العربون');
    expect(h).not.toContain('غير مدفوع');
  });

  it('balance cash: confirmed deposit + cash balance, no online button', () => {
    const h = ctx.payLineOrder(
      order(partial({ balanceMethod: 'cash_on_delivery' })) as never,
    );
    expect(h).toContain('العربون مؤكد');
    expect(h).toContain('كاش');
    expect(h).not.toContain('payOrderNow');
  });

  it('balance receipt pending: sent, no button', () => {
    const h = ctx.payLineBooking(
      booking(partial({ receiptStatus: 'pending' })) as never,
    );
    expect(h).toContain('إيصال الباقي اتبعت');
    expect(h).not.toContain('payBookingNow');
  });

  it('balance receipt rejected: rejected + pay balance again', () => {
    const h = ctx.payLineBooking(
      booking(partial({ receiptStatus: 'rejected' })) as never,
    );
    expect(h).toContain('إيصال الباقي مرفوض');
    expect(h).toContain('ادفع الباقي الآن');
    expect(h).toContain('700 ج.م');
  });

  it('pending_cod + confirmed: cash, no advance-pay button', () => {
    const h = ctx.payLineOrder(
      order({
        status: 'confirmed',
        paymentStatus: 'pending_cod',
      }) as never,
    );
    expect(h).toContain('كاش');
    expect(h).not.toContain('payOrderNow');
  });

  it('stage amount is the balance, not the total', () => {
    expect(
      ctx.dnStageDueAmount(booking(partial()) as never, 1000 as never),
    ).toBe(700);
    expect(
      ctx.dnStageDueAmount(
        booking(partial({ balanceMethod: 'cash_on_delivery' })) as never,
        1000 as never,
      ),
    ).toBe(0);
    expect(
      ctx.dnConfirmedPaidAmount(booking(partial()) as never, 1000 as never),
    ).toBe(300);
  });
});

describe('3) refund eligibility + cancel dialogs use confirmed money', () => {
  it('cancelled partially_paid is refund-eligible for the confirmed deposit', () => {
    const h = ctx.refundBtnHTML(
      'booking' as never,
      booking({
        ...partial(),
        status: 'cancelled',
        refund: 300,
      }) as never,
    );
    expect(h).toContain('طلب استرداد 300 ج.م');
  });

  it('awaiting without confirmed money is not eligible', () => {
    expect(
      ctx.refundBtnHTML(
        'order' as never,
        order({ status: 'cancelled', refund: 1000 }) as never,
      ),
    ).toBe('');
  });

  it('paid+pending and paid+rejected are not eligible', () => {
    for (const receiptStatus of ['pending', 'rejected']) {
      expect(
        ctx.refundBtnHTML(
          'order' as never,
          order({
            status: 'cancelled',
            paymentStatus: 'paid',
            paid: true,
            receiptStatus,
            refund: 1000,
          }) as never,
        ),
      ).toBe('');
    }
  });

  it('askCancelBooking: refund % of confirmed 300, not of total 1000', () => {
    const { ctx: c2, calls } = makeCtx();
    c2.S.bookings.push({
      ...booking(partial()),
      id: 'bk9',
      biz: 'biz1',
      date: '2026-12-20',
      start: 10,
    });
    c2.askCancelBooking('bk9' as never);
    const modal = calls.modals.join('');
    expect(modal).toContain('300 ج.م'); // confirmed
    expect(modal).toContain('150 ج.م'); // 50% of confirmed
    expect(modal).not.toContain('500 ج.م'); // 50% of total — the old bug
  });

  it('w3AskCancelOrder: partial shows confirmed deposit; paid+pending shows no confirmed money', () => {
    const { ctx: c2, calls } = makeCtx();
    c2.S.orders.push({
      ...order(partial()),
      id: 'o9',
      biz: 'biz1',
      items: [],
    });
    c2.w3AskCancelOrder('o9' as never);
    expect(calls.modals.join('')).toContain('العربون المؤكد');
    expect(calls.modals.join('')).toContain('300 ج.م');

    const { ctx: c3, calls: calls3 } = makeCtx();
    c3.S.orders.push({
      ...order({
        paymentStatus: 'paid',
        paid: true,
        receiptStatus: 'pending',
        receiptAmount: 1000,
      }),
      id: 'o10',
      biz: 'biz1',
      items: [],
    });
    c3.w3AskCancelOrder('o10' as never);
    expect(calls3.modals.join('')).toContain('مفيش مبلغ مؤكد');
    expect(calls3.modals.join('')).not.toContain('مدفوع ومؤكد');
  });
});

describe('4) vendor cancelling a partially_paid service booking reaches the server', () => {
  it('setSvcStatus cancelled posts to /bookings/:id/cancel even when paid=false', async () => {
    const { ctx: c2, calls } = makeCtx();
    const sv = {
      id: 'sv1',
      serverId: 'srv-sv1',
      no: 'SV-1',
      title: 'خدمة',
      price: 1000,
      ...partial(),
      status: 'confirmed',
    };
    c2.S.svcBookings.push(sv);
    c2.setSvcStatus('sv1' as never, 'cancelled' as never);
    expect(calls.apiPost).toHaveLength(1);
    expect(calls.apiPost[0][0]).toBe('/bookings/srv-sv1/cancel');
    await Promise.resolve();
  });

  it('unpaid server booking also reaches the server', () => {
    const { ctx: c2, calls } = makeCtx();
    c2.S.svcBookings.push({
      id: 'sv2',
      serverId: 'srv-sv2',
      no: 'SV-2',
      title: 'خدمة',
      price: 500,
      status: 'awaiting_payment_confirmation',
      paymentStatus: 'awaiting_payment_confirmation',
      receiptStatus: null,
      paid: false,
    });
    c2.setSvcStatus('sv2' as never, 'cancelled' as never);
    expect(calls.apiPost[0][0]).toBe('/bookings/srv-sv2/cancel');
  });
});

describe('5) w3ReceiptFormHTML + pay-detail amount = stage amount', () => {
  const form = (over: Record<string, unknown>) =>
    ctx.w3ReceiptFormHTML({
      ...order(),
      vendorPaymentDetail: { method: 'instapay' },
      ...over,
    } as never);

  it('partially_paid + balance online + receiptStatus confirmed: balance form open', () => {
    const h = form(partial());
    expect(h).toContain('أرسل إيصال الباقي');
    expect(h).toContain('700 ج.م');
    expect(h).not.toContain('1000 ج.م');
  });

  it('partially_paid + balance online + receiptStatus null: balance form open', () => {
    expect(form(partial({ receiptStatus: null }))).toContain(
      'أرسل إيصال الباقي',
    );
  });

  it('cancelled / completed / no_show / fully paid: no form', () => {
    for (const over of [
      { status: 'cancelled' },
      { status: 'completed' },
      { status: 'no_show' },
      {
        status: 'confirmed',
        paymentStatus: 'paid',
        receiptStatus: 'confirmed',
        paid: true,
      },
    ]) {
      const h = form(over);
      expect(h).not.toContain('w3-receipt-no');
      expect(h).not.toContain('أرسل الإيصال —');
    }
  });

  it('pending: sent notice, no new form; rejected: resend form', () => {
    const pending = form({
      paymentStatus: 'receipt_submitted',
      receiptStatus: 'pending',
      receiptNumber: '9',
    });
    expect(pending).toContain('اتبعت إيصالك');
    expect(pending).not.toContain('w3-receipt-no');
    const rejected = form({ receiptStatus: 'rejected', receiptNumber: '9' });
    expect(rejected).toContain('رُفض الإيصال');
    expect(rejected).toContain('w3-receipt-no');
  });

  it('pay-detail headline amount equals the submit-button stage amount', () => {
    const ent = {
      ...order(partial()),
      vendorPaymentDetail: {
        method: 'instapay',
        label: 'إنستاباي',
        value: '0100',
      },
    };
    const h = ctx.w3PayDetailHTML(ent as never, 'دفع' as never);
    expect(h).toContain('مبلغ الباقي المستحق أونلاين دلوقتي');
    expect(h).toContain('700 ج.م');
    expect(h).not.toContain('1000 ج.م');
    expect(ctx.w3ReceiptAmountOf(ent as never)).toBe(700);
  });
});

describe('6) vendor confirm/reject receipt buttons', () => {
  const btns = (ent: Record<string, unknown>) =>
    ctx.dnVendorReceiptBtnsHTML(
      'booking' as never,
      ent as never,
      true as never,
      1000 as never,
    );

  it('awaiting without receipt: no confirm/reject buttons', () => {
    const h = btns(booking());
    expect(h).not.toContain('confirmPaymentReceived');
    expect(h).not.toContain('markPaymentNotReceived');
    expect(h).toContain('لسه ما بعتش العميل الإيصال');
  });

  it('receipt pending: confirm/reject with stage amount, not total', () => {
    const h = btns(
      booking({
        paymentStatus: 'receipt_submitted',
        receiptStatus: 'pending',
        amountDueOnline: 300,
        paymentMode: 'split_online',
        vendorDepositAmount: 300,
      }),
    );
    expect(h).toContain('confirmPaymentReceived');
    expect(h).toContain('markPaymentNotReceived');
    expect(h).toContain('300 ج.م');
    expect(h).not.toContain('1000 ج.م');
  });

  it('confirmed + partially_paid + balance receipt pending: balance confirm buttons', () => {
    const h = btns(booking(partial({ receiptStatus: 'pending' })));
    expect(h).toContain('تم استلام باقي المبلغ');
    expect(h).toContain('700 ج.م');
    expect(h).toContain('لم يصلني باقي الدفع');
  });

  it('vendor pay text: awaiting without receipt is not "awaiting confirmation"', () => {
    expect(ctx.dnVendorPayText(booking() as never, 1000 as never)).toContain(
      'لسه ما دفعش',
    );
    expect(
      ctx.dnVendorPayText(
        booking(partial({ receiptStatus: 'pending' })) as never,
        1000 as never,
      ),
    ).toContain('إيصال الباقي اتبعت');
  });
});

describe('7) customer badge + cancel button', () => {
  const badge = (ent: Record<string, unknown>) =>
    ctx.dnBookingBadgeHTML(ent as never);
  it('confirmed only is green مؤكد', () => {
    expect(badge(booking({ status: 'confirmed' }))).toContain('pill-paid');
    expect(badge(booking())).not.toContain('pill-paid');
    expect(badge(booking())).toContain('بانتظار الدفع');
    expect(
      badge(
        booking({
          receiptStatus: 'pending',
          paymentStatus: 'receipt_submitted',
        }),
      ),
    ).toContain('بانتظار تأكيد صاحب النشاط');
  });
  it('no_show / completed labels', () => {
    expect(badge(booking({ status: 'no_show' }))).toContain('لم يحضر');
    expect(badge(booking({ status: 'completed' }))).toContain('مكتمل');
    expect(badge(booking({ status: 'done' }))).toContain('مكتمل');
  });
  it('cancel only when the server accepts it', () => {
    for (const st of [
      'completed',
      'done',
      'no_show',
      'cancelled',
      'attended',
    ]) {
      expect(ctx.dnCanCancelBooking(booking({ status: st }) as never)).toBe(
        false,
      );
    }
    for (const st of ['awaiting_payment_confirmation', 'confirmed']) {
      expect(ctx.dnCanCancelBooking(booking({ status: st }) as never)).toBe(
        true,
      );
    }
  });
});

describe('8) w3PayStatusLabel covers every state', () => {
  const label = (ent: Record<string, unknown>) =>
    ctx.w3PayStatusLabel(ent as never);
  it.each([
    [
      { paymentStatus: 'receipt_submitted', receiptStatus: 'pending' },
      'الإيصال اتبعت',
    ],
    [
      {
        paymentStatus: 'partially_paid',
        receiptStatus: 'confirmed',
        balanceMethod: 'online',
      },
      'مدفوع جزئيًا',
    ],
    [
      {
        paymentStatus: 'partially_paid',
        receiptStatus: 'pending',
        balanceMethod: 'online',
      },
      'إيصال الباقي اتبعت',
    ],
    [
      {
        paymentStatus: 'partially_paid',
        receiptStatus: 'rejected',
        balanceMethod: 'online',
      },
      'إيصال الباقي مرفوض',
    ],
    [{ paymentStatus: 'pending_cod' }, 'كاش'],
    [{ paymentStatus: 'refunded' }, 'تم الاسترداد'],
    [
      {
        paymentStatus: 'awaiting_payment_confirmation',
        receiptStatus: 'rejected',
      },
      'الإيصال مرفوض',
    ],
    [{ paymentStatus: 'paid', receiptStatus: 'pending' }, 'الإيصال اتبعت'],
    [{ paymentStatus: 'paid', receiptStatus: 'rejected' }, 'الإيصال مرفوض'],
    [
      { paymentStatus: 'awaiting_payment_confirmation', receiptStatus: null },
      'لسه ما دفعتش',
    ],
    [{ paymentStatus: 'pending_payment' }, 'لسه ما دفعتش'],
  ])('%o -> %s', (ent, want) => {
    expect(label(ent)).toContain(want);
    expect(label(ent)).not.toBe('…');
  });
  it('paid+rejected is rejected, never paid; paid+confirmed is paid', () => {
    expect(
      label({ paymentStatus: 'paid', receiptStatus: 'rejected' }),
    ).not.toContain('مدفوع ومؤكد');
    expect(
      label({ paymentStatus: 'paid', receiptStatus: 'confirmed' }),
    ).toContain('مدفوع ومؤكد');
    // R1: legacy paid alone (no receipt) is unproven, never مدفوع ومؤكد.
    expect(label({ paymentStatus: 'paid', receiptStatus: null })).not.toContain(
      'مدفوع ومؤكد',
    );
    expect(label({ paymentStatus: 'paid', receiptStatus: null })).toContain(
      'لسه مش مؤكد',
    );
  });
});

describe('9) dnPayChecklistHTML: awaiting is pending, never done', () => {
  it('before receipt: remaining, not done', () => {
    const items = [
      ctx.dnChecklistItem(order() as never, 'طلب أ' as never, 1000 as never),
      ctx.dnChecklistItem(
        order({ id: 'o2' }) as never,
        'طلب ب' as never,
        500 as never,
      ),
    ];
    const h = ctx.dnPayChecklistHTML(items as never);
    expect(h).toContain('خلّصت 0 من 2');
    expect(h).toContain('الباقي 1500 ج.م');
    expect(h).toContain('لسه ما اتدفعش');
  });
  it('after receipt sent: pending confirmation, still not done', () => {
    const items = [
      ctx.dnChecklistItem(
        order({
          paymentStatus: 'receipt_submitted',
          receiptStatus: 'pending',
        }) as never,
        'طلب أ' as never,
        1000 as never,
      ),
      ctx.dnChecklistItem(
        order({
          id: 'o2',
          paymentStatus: 'paid',
          receiptStatus: 'confirmed',
          paid: true,
        }) as never,
        'طلب ب' as never,
        500 as never,
      ),
    ];
    const h = ctx.dnPayChecklistHTML(items as never);
    expect(h).toContain('خلّصت 1 من 2');
    expect(h).toContain('معلّق تأكيد صاحب النشاط: 1');
    expect(h).toContain('الإيصال اتبعت — بانتظار تأكيد صاحب النشاط');
  });
});

describe('10) mirrors: paid+pending / paid+rejected never display as paid', () => {
  it('dnIsFullyPaid guard', () => {
    expect(
      ctx.dnIsFullyPaid({
        paymentStatus: 'paid',
        receiptStatus: 'pending',
        paid: true,
      } as never),
    ).toBe(false);
    expect(
      ctx.dnIsFullyPaid({
        paymentStatus: 'paid',
        receiptStatus: 'rejected',
        paid: true,
      } as never),
    ).toBe(false);
    expect(
      ctx.dnIsFullyPaid({
        paymentStatus: 'paid',
        receiptStatus: 'confirmed',
        paid: true,
      } as never),
    ).toBe(true);
    expect(
      ctx.dnIsFullyPaid({
        paymentStatus: 'partially_paid',
        receiptStatus: 'confirmed',
      } as never),
    ).toBe(false);
  });

  it('payLine with legacy paid=true + pending/rejected does not show مدفوع badge', () => {
    const pending = ctx.payLineOrder(
      order({
        paymentStatus: 'paid',
        paid: true,
        receiptStatus: 'pending',
      }) as never,
    );
    expect(pending).toContain('الإيصال اتبعت');
    expect(pending).not.toContain('pill-paid');
    const rejected = ctx.payLineOrder(
      order({
        paymentStatus: 'paid',
        paid: true,
        receiptStatus: 'rejected',
      }) as never,
    );
    expect(rejected).toContain('الإيصال مرفوض');
    expect(rejected).not.toContain('pill-paid');
  });

  it('rx mirror: paid+pending/rejected is not confirmed and not paid', () => {
    for (const receiptStatus of ['pending', 'rejected']) {
      const { ctx: c2 } = makeCtx();
      const local = c2.w3MirrorRxOrder({
        id: `rx-${receiptStatus}`,
        orderNumber: 'RX-1',
        vendorId: 'ph1',
        userId: 'me',
        status: 'awaiting_payment_confirmation',
        paymentStatus: 'paid',
        receiptStatus,
        total: 400,
        subtotal: 400,
        items: [],
        notes: 'روشتة',
      } as never) as unknown as { status: string; paid: boolean };
      expect(local.paid).toBe(false);
      expect(local.status).not.toBe('confirmed');
    }
    const { ctx: c3 } = makeCtx();
    const ok = c3.w3MirrorRxOrder({
      id: 'rx-ok',
      orderNumber: 'RX-2',
      vendorId: 'ph1',
      userId: 'me',
      status: 'confirmed',
      paymentStatus: 'paid',
      receiptStatus: 'confirmed',
      total: 400,
      subtotal: 400,
      items: [],
      notes: 'روشتة',
    } as never) as unknown as { status: string; paid: boolean };
    expect(ok.paid).toBe(true);
    expect(ok.status).toBe('confirmed');
  });

  it('structural: every mirror paid flag carries the pending+rejected guard', () => {
    // R1: the guard is the one central proof rule now.
    const guards =
      HTML.match(
        /paid:dnIsFullyPaid\([ob]\)|var paid = dnIsFullyPaid\(b\);/g,
      ) || [];
    expect(guards.length).toBeGreaterThanOrEqual(5);
    expect(HTML).not.toContain("paid:o.paymentStatus==='paid'");
    expect(HTML).not.toContain("var paid = b.paymentStatus==='paid';");
    expect(HTML).not.toContain('sv.paid && sv.serverId');
  });
});
