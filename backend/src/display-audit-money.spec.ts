// Display-audit money (2026-12-17, team B): frontend labels must match
// server truth for refunds / wallet / commission / subscriptions / ads /
// delivery-company & courier money. Behavioural extraction from
// frontend/index.html with small stubs (same pattern as other
// *-frontend.spec.ts suites) — no DB, no HTTP.
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const __escJsSrc =
  "function escJs(s){ return String(s==null?'':s).replace(/\\\\/g,'\\\\\\\\').replace(/'/g,\"\\\\'\").replace(/\\r/g,'\\\\r').replace(/\\n/g,'\\\\n').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/\"/g,'&quot;'); }";
const __dnPickContentSrc =
  "function dnPickContent(ar, en){ return ar || en || ''; }";
function evalFactory<T>(params: string[], body: string): T {
  return vm.runInNewContext(
    `(function(${params.join(',')}){ ${__escJsSrc}\nfunction escU(s){ return '<bdi data-no-i18n data-user-content>'+esc(s)+'</bdi>'; }\n${__dnPickContentSrc}\n${body} })`,
    {},
  ) as T;
}
type Biz = {
  id: string;
  name?: string;
  cat?: string;
  paidUntil?: string;
  activityFrozen?: boolean;
  subscriptionStanding?: string;
  subscriptionOwedAmount?: number;
  subscriptionAmount?: number;
  activationState?: string;
  trialEndsAt?: string;
};
const scalar = (x: unknown): string =>
  typeof x === 'string' || typeof x === 'number' || typeof x === 'boolean'
    ? String(x)
    : '';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);

function extractFn(name: string): string {
  const start = HTML.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`function ${name} not found`);
  let depth = 0;
  for (let i = HTML.indexOf('{', start); i < HTML.length; i++) {
    if (HTML[i] === '{') depth++;
    else if (HTML[i] === '}' && --depth === 0) return HTML.slice(start, i + 1);
  }
  throw new Error(`function ${name} unbalanced`);
}
const esc = (s: unknown) => scalar(s ?? '');
const egp = (n: unknown) => `${Number(n) || 0} ج.م`;

describe('refund status display (refundBtnHTML / mineRefundLine)', () => {
  function btn(status: string, extra: Record<string, unknown> = {}): string {
    const factory = evalFactory<
      (
        ...args: unknown[]
      ) => (kind: string, e: Record<string, unknown>) => string
    >(
      [
        'w8RefundForServerId',
        'S',
        'esc',
        'egp',
        'refundAmountFor',
        'dnEnrichFromMirror',
        'dnPayTotalOf',
        'dnReceiptPending',
        'dnReceiptRejected',
        'dnPaymentProof',
        'dnConfirmedPaidAmount',
        'dnHasConfirmedMoney',
        'dnIsFullyPaid',
      ],
      `${extractFn('dnPayTotalOf')}\n${extractFn('dnReceiptPending')}\n${extractFn('dnReceiptRejected')}\n${extractFn('dnPaymentProof')}\n${extractFn('dnConfirmedPaidAmount')}\n${extractFn('dnHasConfirmedMoney')}\n${extractFn('dnIsFullyPaid')}\n${extractFn('refundBtnHTML')}; return refundBtnHTML;`,
    );
    const fn = factory(
      () => ({
        requestNumber: 'RF-1',
        status,
        amount: 100,
        rejectReason: 'سبب',
        ...extra,
      }),
      { refunds: [] },
      esc,
      egp,
      () => 0,
      (e: unknown) => e,
    );
    return fn('order', {
      id: 'o1',
      serverId: 'srv1',
      paid: true,
      paymentStatus: 'paid',
      receiptStatus: 'confirmed',
      total: 100,
    });
  }
  it('settled/cash-pending states are not «رُفض»', () => {
    expect(btn('cash_pending_admin')).toContain('بانتظار موافقة الإدارة');
    expect(btn('cash_pending_admin')).not.toContain('رُفض');
    expect(btn('settled_cash')).toContain('تم الاسترداد');
    expect(btn('settled_cash')).toContain('كاش');
    expect(btn('settled_wallet')).toContain('صُرف في طلب لاحق');
    expect(btn('settled_customer')).toContain('أكّدت الاستلام');
    for (const st of [
      'settled_cash',
      'settled_wallet',
      'settled_customer',
      'disputed',
      'pending',
      'approved',
    ]) {
      expect(btn(st)).not.toContain('رُفض طلب الاسترداد');
    }
    expect(btn('rejected')).toContain('رُفض طلب الاسترداد');
    expect(btn('rejected')).toContain('سبب الرفض');
    expect(btn('approved', { remainingBalance: 40 })).toContain('المتبقي منه');
  });
  it('mineRefundLine: disputed/cash_pending are not green pill-paid', () => {
    const factory = evalFactory<
      (
        ...args: unknown[]
      ) => (e: {
        refundRec: { no: string; status: string; amount: number };
      }) => string
    >(
      ['esc', 'egp', 'w8RefundStatusPill', 'refundBtnHTML', 'S'],
      `${extractFn('mineRefundLine')}; return mineRefundLine;`,
    );
    const pill = (st: string) => `<pill:${st}>`;
    const fn = factory(esc, egp, pill, () => '', { orders: [] });
    const line = (status: string) =>
      fn({ refundRec: { no: 'RF-2', status, amount: 50 } });
    expect(line('disputed')).toContain('pill-late');
    expect(line('disputed')).not.toContain('pill pill-paid');
    expect(line('cash_pending_admin')).toContain('pill-conf');
    expect(line('cash_pending_admin')).not.toContain('pill pill-paid');
    expect(line('settled_wallet')).toContain('pill-paid');
    expect(line('settled_customer')).toContain('أكّدت استلام المبلغ');
  });
  it('w4 fallback refundSrv (amount+reason only) is not «تم الاسترداد» in full', () => {
    expect(HTML).toContain('استرداد معتمد مسجل على الطلب');
    expect(HTML).toContain('حالة التسوية والمتبقي منه في تبويب «مدفوعاتي»');
    expect(HTML).not.toContain(
      'pill pill-paid">تم الاسترداد — \' + egp(e.refundSrv.amount',
    );
  });
});

describe('w8RefundForServerId returns the newest (server DESC)', () => {
  it('first match wins, older rejected does not hide newer approved', () => {
    const factory = evalFactory<
      (...args: unknown[]) => (id: string) => { requestNumber: string } | null
    >(
      ['W4', 'esc'],
      `${extractFn('w8RefundStatusPill')}\n${extractFn('w8RefundForServerId')}; return w8RefundForServerId;`,
    );
    const fn = factory(
      {
        refundsMine: [
          { orderId: 'o1', status: 'approved', requestNumber: 'NEW' },
          { orderId: 'o1', status: 'rejected', requestNumber: 'OLD' },
          { bookingId: 'b1', status: 'pending', requestNumber: 'BK' },
        ],
      },
      esc,
    );
    expect(fn('o1')?.requestNumber).toBe('NEW');
    expect(fn('b1')?.requestNumber).toBe('BK');
    expect(fn('nope')).toBeNull();
  });
});

describe('commForOrder estimate corrections (no server commission field)', () => {
  function comm(
    order: Record<string, unknown>,
    bizOverride?: { id: string; cat: string; activationState?: string },
  ): number {
    const factory = evalFactory<
      (...args: unknown[]) => (o: Record<string, unknown>) => number
    >(
      ['bizOf', 'REV_BUY_CATS', 'revHasComm', 'bizCommRate'],
      `${extractFn('moneyRound2')}\n${extractFn('dnPayTotalOf')}\n${extractFn('dnReceiptPending')}\n${extractFn('dnReceiptRejected')}\n${extractFn('dnPaymentProof')}\n${extractFn('dnConfirmedPaidAmount')}\n${extractFn('dnHasConfirmedMoney')}\n${extractFn('dnIsFullyPaid')}\n${extractFn('commForOrder')}; return commForOrder;`,
    );
    const fn = factory(
      () => bizOverride ?? { id: 'b1', cat: 'food' },
      ['food', 'fashion', 'mobiles', 'pharmacy', 'grocery', 'shops'],
      () => true,
      () => 10,
    );
    return fn({ biz: 'b1', total: 300, ...order });
  }
  it('partial payment: commission on the collected deposit, not 0 / not total', () => {
    expect(
      comm({
        status: 'confirmed',
        payMethod: 'instapay',
        paymentStatus: 'partially_paid',
        paid: false,
        paymentModeSnapshot: 'split_online',
        amountDueNow: 100,
        balanceDue: 200,
      }),
    ).toBe(10);
    expect(
      comm({
        status: 'delivered',
        payMethod: 'instapay',
        paymentStatus: 'partially_paid',
        paid: false,
        paymentModeSnapshot: 'split_online',
        amountDueNow: 100,
        balanceDue: 200,
      }),
    ).toBe(30);
  });
  it('wallet/card are not direct methods — no estimate', () => {
    for (const payMethod of ['wallet', 'card_gateway', 'card']) {
      expect(
        comm({
          status: 'delivered',
          payMethod,
          paymentStatus: 'paid',
          paid: true,
        }),
      ).toBe(0);
    }
  });
  it('trial vendor and partial refund', () => {
    expect(
      comm(
        {
          status: 'delivered',
          payMethod: 'instapay',
          paymentStatus: 'paid',
          paid: true,
        },
        { id: 'b1', cat: 'food', activationState: 'trial' },
      ),
    ).toBe(0);
    expect(
      comm({
        status: 'confirmed',
        payMethod: 'instapay',
        paymentStatus: 'paid',
        receiptStatus: 'confirmed',
        paid: true,
        total: 200,
        refundAmount: 50,
      }),
    ).toBe(15);
  });
  it('server fields win when present; card labels the number تقديري', () => {
    expect(
      comm({
        status: 'delivered',
        payMethod: 'wallet',
        paymentStatus: 'paid',
        paid: true,
        commissionAmount: 7,
      }),
    ).toBe(7);
    expect(
      comm({
        status: 'delivered',
        payMethod: 'instapay',
        paymentStatus: 'paid',
        paid: true,
        commissionAccruesSnapshot: false,
      }),
    ).toBe(0);
    expect(
      comm({
        status: 'delivered',
        payMethod: 'instapay',
        paymentStatus: 'paid',
        receiptStatus: 'confirmed',
        paid: true,
        commissionRateSnapshot: 5,
      }),
    ).toBe(15);
    expect(HTML).toContain('رقم تقديري بالنّسبة الحالية');
    expect(HTML).toContain('الرقم النهائي في كشف عمولة المنصة الشهري');
    expect(HTML).not.toContain('— صافي مستحق النشاط من الطلب: </span>');
  });
});

describe('wallet spendable vs held + negative + tx kinds', () => {
  function walletHTML(w: Record<string, unknown>, mineTab = 'wallet'): string {
    const factory = evalFactory<(...args: unknown[]) => () => string>(
      [
        'W4',
        'mineTab',
        'icon',
        'esc',
        'egp',
        'dnLoadErrHTML',
        'dnStaleNoteHTML',
        'dnDashEgp',
        'dnDashNum',
        'dnDashKind',
        'loyaltyVisibleForCustomer',
        'w8RefundRowHTML',
        'w3FmtCairo',
        'w8LoadWallet',
        'render',
      ],
      `${extractFn('moneyRound2')}\n${extractFn('dnWalletTxHTML')}\n${extractFn('renderWalletTab')}; return renderWalletTab;`,
    );
    const fn = factory(
      { walletSrv: w, walletErr: null },
      mineTab,
      () => '',
      esc,
      egp,
      () => 'ERR',
      () => '',
      (v: unknown) => (v == null ? null : egp(v)),
      (v: unknown) => (v == null ? null : Number(v)),
      () => 'ok',
      () => false,
      (r: { status: string }) => `<refund:${r.status}>`,
      () => 'وقت',
      () => Promise.resolve(),
      () => {},
    );
    return fn();
  }
  const base = {
    totalBalance: 300,
    perVendor: [{ vendorId: 'v1', vendorName: 'نشاط أ', balance: 300 }],
    entries: [
      {
        vendorId: 'v1',
        vendorName: 'نشاط أ',
        amount: 300,
        balanceAfter: 300,
        kind: 'refund_credit',
        createdAt: 'x',
      },
    ],
    pendingRequests: [],
    awaitingRefunds: [],
  };
  it('held (disputed/cashHold/cash_pending) is separated from spendable', () => {
    const h = walletHTML({
      ...base,
      awaitingRefunds: [
        { vendorId: 'v1', status: 'disputed', remainingBalance: 100 },
        {
          vendorId: 'v1',
          status: 'approved',
          cashHold: true,
          remainingBalance: 50,
        },
        { vendorId: 'v1', status: 'approved', remainingBalance: 150 },
      ],
      pendingRequests: [
        { vendorId: 'v1', status: 'cash_pending_admin', remainingBalance: 0 },
      ],
    });
    // held 150, spendable 150 — the auto-deduct text only covers spendable
    expect(h).toContain('قابل للصرف الآن: 150 ج.م');
    expect(h).toContain('محجوز/معلّق: 150 ج.م');
    expect(h).toContain('القابل للصرف يُخصم لوحده من طلبك التالي');
    expect(h).not.toContain(
      'يُخصم لوحده من طلبك التالي من هذا النشاط، أو يسلّمهولك كاش بإثبات وموافقة الإدارة.</span>',
    );
  });
  it('negative per-vendor ledger is surfaced, not hidden from the total', () => {
    const h = walletHTML({
      ...base,
      totalBalance: 0,
      perVendor: [],
      entries: [
        {
          vendorId: 'v9',
          vendorName: 'نشاط سالب',
          amount: -80,
          balanceAfter: 0,
          kind: 'wallet_spend',
          createdAt: 'x',
        },
      ],
    });
    expect(h).toContain('تنبيه رصيد سالب');
    expect(h).toContain('نشاط سالب');
    expect(h).toContain('-80 ج.م');
    expect(h).toContain('لا يشمل هذا السالب');
  });
  it('spend_reversal is not labelled استرداد معتمد', () => {
    const h = walletHTML(
      {
        ...base,
        entries: [
          {
            vendorId: 'v1',
            vendorName: 'نشاط أ',
            amount: 60,
            balanceAfter: 300,
            kind: 'spend_reversal',
            createdAt: 'x',
            note: '',
          },
        ],
      },
      'wallettx',
    );
    expect(h).toContain('إرجاع صرف سابق إلى محفظتك');
    expect(h).not.toContain('استرداد معتمد — «نشاط أ»');
  });
});

describe('vendorSub standing/frozen/trial/receipt-pending', () => {
  function subHTML(
    biz: Biz,
    amt: number,
    receipts: Array<Record<string, unknown>> = [],
  ): string {
    const factory = evalFactory<
      (...args: unknown[]) => (biz: Biz, sub: Record<string, unknown>) => string
    >(
      [
        'bizSubAmount',
        'bizCommRate',
        'S',
        'VENDOR_BIZ',
        'w8LoadVendorSubComm',
        'bizOf',
        'w4LocalSubStatus',
        'dnActivationCardHTML',
        'revHasComm',
        'revHasSub',
        'revTermsText',
        'w4SubStatusAr',
        'nextDueStr',
        'w4ShortDate',
        'icon',
        'esc',
        'egp',
        'W2_VENDOR_RECEIPTS',
        'w2VendorAccountHTML',
        'w2VendorCommHTML',
        'vendorTab',
      ],
      `${extractFn('vendorSub')}; return vendorSub;`,
    );
    const fn = factory(
      () => amt,
      () => 0,
      { subs: { b1: { graceLoaded: true } } },
      'b1',
      () => Promise.resolve(),
      () => biz,
      (st: string) =>
        st === 'paid' ? 'paid' : st === 'grace' ? 'grace' : 'none',
      () => '',
      () => false,
      () => true,
      () => 'شروط',
      (st: string) => st,
      () => 'قادم',
      (d: unknown) => scalar(d),
      () => '',
      esc,
      egp,
      receipts,
      () => '',
      () => '',
      'sub',
    );
    return fn(biz, {
      subscriptionPaidUntil: biz.paidUntil || null,
      graceDays: 5,
      graceExtra: 0,
      reminders: 0,
    });
  }
  it('zero amount does not override frozen/suspended/owed', () => {
    expect(
      subHTML(
        { id: 'b1', activityFrozen: true, subscriptionStanding: 'paid' },
        0,
      ),
    ).toContain('مجمّد');
    expect(
      subHTML(
        { id: 'b1', activityFrozen: true, subscriptionStanding: 'paid' },
        0,
      ),
    ).not.toContain('نشط بالكامل');
    expect(
      subHTML({ id: 'b1', subscriptionStanding: 'suspended' }, 0),
    ).toContain('موقوف لفترة مؤقتة');
    const owed = subHTML(
      { id: 'b1', subscriptionStanding: 'owed', subscriptionOwedAmount: 250 },
      0,
    );
    expect(owed).toContain('مستحقات سابقة');
    expect(owed).toContain('250 ج.م');
    expect(owed).not.toContain('نشط بالكامل');
    expect(subHTML({ id: 'b1', subscriptionStanding: 'paid' }, 0)).toContain(
      'نشط بالكامل',
    );
  });
  it('trial month standing=paid is not «اشتراكك مدفوع»', () => {
    const h = subHTML(
      {
        id: 'b1',
        activationState: 'trial',
        trialEndsAt: '2026-12-25',
        subscriptionStanding: 'paid',
      },
      300,
    );
    expect(h).toContain('فترة تجربة');
    expect(h).not.toContain('اشتراكك مدفوع');
    const noDue = subHTML({ id: 'b1', subscriptionStanding: 'paid' }, 300);
    expect(noDue).toContain('بلا استحقاق');
    expect(noDue).not.toContain('اشتراكك مدفوع — حسابك نشط بالكامل');
    const paid = subHTML(
      { id: 'b1', subscriptionStanding: 'paid', paidUntil: '2027-01-15' },
      300,
    );
    expect(paid).toContain('اشتراكك مدفوع');
  });
  it('pending subscription receipt disables the pay button', () => {
    const h = subHTML({ id: 'b1', subscriptionStanding: 'owed' }, 300, [
      {
        kind: 'subscription',
        status: 'pending',
        amount: 300,
        receiptNumber: 'R9',
      },
    ]);
    expect(h).toContain('بانتظار تأكيد المالك');
    expect(h).toContain('disabled');
    expect(h).not.toContain('onclick="vendorPay()"');
  });
});

describe('w4SubRow pill + dashboard subs alert', () => {
  function rowHTML(biz: Biz, sub: Record<string, unknown>): string {
    const factory = evalFactory<(...args: unknown[]) => (biz: Biz) => string>(
      [
        'W4',
        'w4PlanById',
        'bizRevenueModel',
        'W2_VENDOR_COMM',
        'S',
        'egp',
        'esc',
        // w4SubRow interpolates ids via escJs (onclick) — inject the
        // same escaper or the extracted fn dies (pre-existing on base).
        'escJs',
        'revHasComm',
        'revHasSub',
        'w2LoadVendorCommission',
        'w2ScheduleSubsRender',
        'W2_VENDOR_COMM_STATEMENTS',
        'w2LoadVendorCommStatements',
        'w4CatName',
        'revModelBadge',
        'w4SubStatusAr',
        'w4ShortDate',
        'w3MethodLabelAr',
        'revModelChoiceHTML',
        'revIsBookingCat',
        'msT',
      ],
      `${extractFn('w4SubRow')}; return w4SubRow;`,
    );
    const fn = factory(
      { subsByVendor: { b1: sub } },
      () => null,
      () => 'subscription',
      {},
      { subs: {} },
      egp,
      esc,
      esc,
      () => false,
      () => true,
      () => Promise.resolve(null),
      () => {},
      {},
      () => Promise.resolve(),
      () => 'قسم',
      () => '',
      (st: string) => st,
      (d: unknown) => scalar(d || ''),
      () => '',
      () => '',
      () => false,
      (ar: string) => ar,
    );
    return fn(biz);
  }
  const sub = (over: Record<string, unknown> = {}) => ({
    id: 's1',
    status: 'active',
    amountMonthly: null,
    startsAt: null,
    endsAt: null,
    paidAt: null,
    activationState: 'active',
    ...over,
  });
  it('standing none + old dates is بلا اشتراك, not invented grace', () => {
    const h = rowHTML(
      {
        id: 'b1',
        name: 'نشاط',
        cat: 'food',
        subscriptionStanding: 'none',
        subscriptionAmount: 300,
      },
      sub({
        startsAt: '2026-01-01',
        endsAt: '2026-02-01',
        paidAt: '2026-01-02',
        amountMonthly: 300,
      }),
    );
    expect(h).toContain('بلا اشتراك');
    expect(h).not.toContain('pill-grace');
  });
  it('trial/cancelled are not مدفوع', () => {
    const trial = rowHTML(
      {
        id: 'b1',
        name: 'نشاط',
        cat: 'food',
        subscriptionStanding: 'paid',
        subscriptionAmount: 300,
      },
      sub({ activationState: 'trial', trialEndsAt: '2026-12-25' }),
    );
    expect(trial).toContain('فترة تجربة');
    expect(trial).not.toContain('pill-paid');
    const cancelled = rowHTML(
      {
        id: 'b1',
        name: 'نشاط',
        cat: 'food',
        subscriptionStanding: 'paid',
        subscriptionAmount: 300,
      },
      sub({ status: 'cancelled' }),
    );
    expect(cancelled).toContain('اشتراك ملغى');
    expect(cancelled).not.toContain('pill-paid');
  });
  it('alert: green only when all paid + no commission owed', () => {
    expect(HTML).toContain('totalCommissionOwed');
    expect(HTML).toContain('عمولة مستحقة غير مسددة');
    expect(HTML).toContain("b.subscriptionStanding === 'grace'");
    expect(HTML).toContain("b.subscriptionStanding === 'suspended'");
    expect(HTML).toContain('_allPaid');
    expect(HTML).not.toContain(
      'else if(!late.length) h += \'<div class="notice notice-green">\'',
    );
  });
});

describe('ads status + payment receipt state', () => {
  function pills() {
    const factory = evalFactory<
      (...args: unknown[]) => {
        adStatusPill: (a: { status: string; endDate?: string }) => string;
        dnAdPayText: (a: {
          paymentStatus: string;
          paidAmount: number;
        }) => string;
        listingStatusPill: (a: { status: string; endDate?: string }) => string;
      }
    >(
      ['esc', 'dateISO', 'egp'],
      `${extractFn('adStatusPill')}\n${extractFn('dnAdPayText')}\n${extractFn('listingStatusPill')}; return { adStatusPill, dnAdPayText, listingStatusPill };`,
    );
    return factory(esc, () => '2026-12-17', egp);
  }
  it('banned/stopped/expired/unknown are not نشطة/منشور', () => {
    const { adStatusPill, listingStatusPill } = pills();
    expect(adStatusPill({ status: 'banned' })).toContain('محظور');
    expect(adStatusPill({ status: 'banned' })).not.toContain('نشطة');
    expect(adStatusPill({ status: 'expired' })).toContain('منتهية');
    expect(adStatusPill({ status: 'active', endDate: '2026-01-01' })).toContain(
      'منتهية',
    );
    expect(adStatusPill({ status: 'weird' })).not.toContain('نشطة');
    expect(listingStatusPill({ status: 'stopped' })).toContain('موقوف');
    expect(listingStatusPill({ status: 'banned' })).toContain('محظور');
    expect(listingStatusPill({ status: 'expired' })).toContain('منتهي');
    expect(
      listingStatusPill({ status: 'approved', endDate: '2026-01-01' }),
    ).toContain('منتهي');
    expect(listingStatusPill({ status: 'approved' })).toContain('منشور');
  });
  it('dnMyAdsTabHTML uses the unified pill', () => {
    const factory = evalFactory<(...args: unknown[]) => () => string>(
      ['S', 'esc', 'egp', 'listingStatusPill'],
      `${extractFn('dnMyAdsTabHTML')}; return dnMyAdsTabHTML;`,
    );
    const { listingStatusPill } = pills();
    const fn = factory(
      {
        listings: [{ mine: true, title: 'إعلان', status: 'banned', price: 10 }],
      },
      esc,
      egp,
      listingStatusPill,
    );
    const h = fn();
    expect(h).toContain('محظور');
    expect(h).not.toContain('منشور');
  });
  it('paidAmount without verified receipt is not «مدفوع»', () => {
    const { dnAdPayText } = pills();
    expect(
      dnAdPayText({ paymentStatus: 'receipt_submitted', paidAmount: 200 }),
    ).toContain('إيصال بانتظار التوثيق');
    expect(
      dnAdPayText({ paymentStatus: 'receipt_submitted', paidAmount: 200 }),
    ).not.toContain('مدفوع وموثّق');
    expect(
      dnAdPayText({ paymentStatus: 'verified', paidAmount: 200 }),
    ).toContain('مدفوع وموثّق الإيصال');
    expect(dnAdPayText({ paymentStatus: 'unpaid', paidAmount: 200 })).toContain(
      'غير مدفوع',
    );
    expect(HTML).not.toContain("' — مدفوع: ' + (a.paidAmount");
    expect(HTML).not.toContain('<span class="demo-badge">إعلان مدفوع</span>');
  });
});

describe('delivery company / courier / platform profit scope', () => {
  it('company revenueModel=null shows neither subscription nor commission', () => {
    const factory = evalFactory<(...args: unknown[]) => () => string>(
      [
        'hasAnyCode',
        'W3',
        'hasCode',
        'dnDashEmptyHTML',
        'esc',
        'escJs',
        'ltr',
        'w8CompanyModelLabel',
        'dnDashEgp',
        'dnDashFmt',
      ],
      `${extractFn('w8CompaniesSectionHTML')}; return w8CompaniesSectionHTML;`,
    );
    const label = (m: unknown) =>
      m === 'subscription'
        ? 'اشتراك بس'
        : m === 'commission'
          ? 'عمولة بس'
          : m === 'both'
            ? 'اشتراك + عمولة'
            : 'بلا نموذج محاسبة';
    const fn = factory(
      () => true,
      {
        adminCompanies: [
          {
            id: 'c1',
            name: 'شركة',
            isActive: true,
            revenueModel: null,
            subscriptionAmountMonthly: 500,
            commissionPercent: 10,
            courierCount: 2,
            totalDue: 0,
            totalPaid: 0,
          },
        ],
      },
      () => false,
      () => '',
      esc,
      esc,
      (s: unknown) => scalar(s || ''),
      label,
      (v: unknown) => egp(v),
      (v: unknown) => scalar(v),
    );
    const h = fn();
    expect(h).toContain('بلا نموذج محاسبة');
    expect(h).not.toContain('اشتراك 500');
    expect(h).not.toContain('عمولة 10%');
  });
  it('company month due=0 with amount 0 is not مدفوع; partial named', () => {
    expect(HTML).toContain('بلا مبلغ مستحق (صفر)');
    expect(HTML).toContain('مدفوع جزئيًا — المتبقي');
    expect(HTML).not.toContain("(Number(m.due) === 0 ? 'مدفوع' : 'مستحق')");
  });
  it('courier dues are all-time gross before settlement; fee label by status', () => {
    expect(HTML).toContain('قبل أي تسوية أو دفع، مش المتبقي المستحق');
    expect(HTML).not.toContain("'مستحقات محققة من '+");
    expect(HTML).toContain('الأجر المتوقع عند التسليم');
    expect(HTML).toContain('لا أجر مستحق');
  });
  it('wfinTotalsHTML profit only in owner/employee scope (opts.extra)', () => {
    const factory = evalFactory<
      (
        ...args: unknown[]
      ) => (t: Record<string, number>, opts: { extra?: boolean }) => string
    >(
      ['statCard', 'dnDashEgp', 'dnDashFmt', 'egp', 'dnDashNum'],
      `${extractFn('wfinTotalsSplitText')}\n${extractFn('wfinTotalsHTML')}; return wfinTotalsHTML;`,
    );
    const fn = factory(
      (_i: string, label: string, val: unknown, sub: string) =>
        `<card:${label}=${scalar(val)}|${sub}>`,
      (v: unknown) => (v == null ? null : egp(v)),
      (v: unknown) => (v == null ? null : scalar(v)),
      egp,
      (v: unknown) => (v == null ? null : Number(v)),
    );
    const t = {
      paid: 1000,
      supplied: 900,
      hold: 0,
      refunded: 0,
      netSales: 1000,
      count: 5,
      commission: 100,
      subscription: 300,
      adRevenue: 200,
      commissionSettled: 0,
      profit: 550,
      employeeCommission: 50,
      costs: 0,
      gross: 1000,
    };
    const vendor = fn(t, {});
    expect(vendor).not.toContain('الربح');
    expect(vendor).not.toContain('معادلة الربح');
    const owner = fn(t, { extra: true });
    expect(owner).toContain('الربح');
    expect(owner).toContain('معادلة الربح');
  });
});
