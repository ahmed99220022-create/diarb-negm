// R4 CUS-085 full/partial explicit on the transaction card itself
// (#mine/orders) + pre-payment plan card markers. Display only:
// vendor policy decides the plan; no payment rule changes here.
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
const esc = (s: string | number | null | undefined) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/"/g, '&quot;');
const egp = (n: number | string | null | undefined) =>
  Number(n || 0).toFixed(2) + ' ج.م';
type HtmlFn = (...args: unknown[]) => string;
interface PlanCtx {
  dnPayPlanLineHTML: HtmlFn;
  dnPayPlanCardHTML: HtmlFn;
}
interface PayLineCtx {
  payLineOrder: HtmlFn;
  payLineBooking: HtmlFn;
}
interface MappedBiz {
  paymentMode: string | null;
  depositAmount: number | null;
  paymentMethods: string[];
  enabledPaymentMethods: string[] | null;
  paymentDetails: Record<string, string>;
}
interface MapperCtx {
  srvVendorToBiz: (v: unknown) => MappedBiz;
  dnPayPlanCardHTML: HtmlFn;
  dnOrderPayPlan: (
    biz: MappedBiz,
    method: string,
    total: number,
  ) => {
    mode: string;
    dueNow: number;
    balance: number;
    balanceMethod: string;
  };
}

// dnPickContent الفعلية من الصفحة (استخراج harness كان ناقصًا).
// dnLang تقرأ lang من document/localStorage فتُمرَّر لغة الاختبار.
function realDnPickContent(lang: 'ar' | 'en') {
  return vm.runInNewContext(
    slice('function dnLang(){', 'function dnAltAttrs') + '; dnPickContent',
    {
      window: {},
      document: { documentElement: { getAttribute: () => lang } },
      localStorage: { getItem: () => lang },
    },
  ) as (ar: string, en: string) => string;
}

function ctxFor(lang: 'ar' | 'en'): PlanCtx {
  const sandbox: Record<string, unknown> = {
    console,
    egp,
    esc,
    // dnPayPlanLineHTML's pay button escapes ids with the page's
    // escJs (gap-security merge) — provide it like the page does.
    escJs: (s: string | number | null | undefined) =>
      esc(
        String(s ?? '')
          .replace(/\\/g, '\\\\')
          .replace(/'/g, "\\'"),
      ),
    dnPick: (ar: string, en: string) => (lang === 'en' ? en || ar : ar || en),
    dnPickContent: realDnPickContent(lang),
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(
    // Display audit 2026-12-17: dnPayPlanLineHTML reads the shared
    // dn* payment-truth helpers defined earlier in the page.
    slice(
      'function dnPayTotalOf(ent, hint){',
      'function dnTrackModel(o, t, d){',
    ) +
      slice('function dnPayPlanLineHTML(e)', '/* سطر الدفع المناسب') +
      slice('function dnPayPlanCardHTML(', 'function dnPayWhenLabel'),
    ctx,
  );
  return sandbox as unknown as PlanCtx;
}

describe('R4 CUS-085 transaction card (#mine/orders) full vs partial', () => {
  const ar = ctxFor('ar');
  it('split order awaiting deposit: partial chosen, full unavailable, amounts + balance when + pay action', () => {
    const h = ar.dnPayPlanLineHTML({
      kind: 'order',
      amount: 200,
      status: 'pending_payment',
      ent: {
        total: 200,
        serverId: 'ord-1',
        paymentModeSnapshot: 'split_online',
        amountDueNow: 50,
        balanceDue: 150,
        balanceMethod: 'online',
        paymentStatus: 'pending_payment',
      },
    });
    expect(h).toContain('data-pay-plan="mine"');
    expect(h).toContain('خطة الدفع — كامل ولا جزئي؟');
    expect(h).toContain('data-pay-option="chosen"');
    expect(h).toContain('data-pay-option="unavailable"');
    expect(h).toContain('دفع جزئي — دي خطة النشاط');
    expect(h).toContain('50.00');
    expect(h).toContain('150.00');
    expect(h).toContain('200.00');
    expect(h).toContain('أونلاين عند التسليم/الاستلام');
    expect(h).toContain('غير متاح هنا لأن النشاط حدد الدفع الجزئي');
    expect(h).toContain('data-pay-action="1"');
    expect(h).toContain("w3ShowPayDetailForMine('ord-1','order')");
    expect(h).toContain('ادفع دلوقتي');
    expect(h).not.toContain('فوري');
  });
  it('split partially paid, balance online: pay-balance action with amount', () => {
    const h = ar.dnPayPlanLineHTML({
      kind: 'field',
      amount: 200,
      status: 'confirmed',
      ent: {
        total: 200,
        serverId: 'bk-1',
        paymentMode: 'split_online',
        vendorDepositAmount: 50,
        balanceDue: 150,
        balanceMethod: 'online',
        paymentStatus: 'partially_paid',
      },
    });
    expect(h).toContain('ادفع الباقي دلوقتي');
    expect(h).toContain('150.00');
    expect(h).toContain("w3ShowPayDetailForMine('bk-1','field')");
  });
  it('split_cash partially paid: balance cash on arrival, no receipt button', () => {
    const h = ar.dnPayPlanLineHTML({
      kind: 'field',
      amount: 200,
      status: 'confirmed',
      ent: {
        total: 200,
        serverId: 'bk-2',
        paymentMode: 'split_cash',
        vendorDepositAmount: 50,
        balanceDue: 150,
        balanceMethod: 'cash_on_delivery',
        paymentStatus: 'partially_paid',
      },
    });
    expect(h).toContain('العربون مؤكد');
    expect(h).toContain('الباقي المستحق');
    expect(h).toContain('كاش عند الحضور');
    expect(h).not.toContain('data-pay-action');
  });
  it('online_full: full chosen with amount, partial unavailable, pay-now action', () => {
    const h = ar.dnPayPlanLineHTML({
      kind: 'order',
      amount: 120,
      status: 'pending_payment',
      ent: {
        total: 120,
        serverId: 'ord-2',
        paymentModeSnapshot: 'online_full',
        amountDueNow: 120,
        balanceDue: 0,
        paymentStatus: 'pending_payment',
      },
    });
    expect(h).toContain('دفع كامل');
    expect(h).toContain('120.00');
    expect(h).toContain('دفع جزئي بعربون');
    expect(h).toContain('غير متاح من النشاط ده');
    expect(h).toContain('data-pay-action="1"');
  });
  it('cash_full: full cash on arrival, no advance receipt action', () => {
    const h = ar.dnPayPlanLineHTML({
      kind: 'field',
      amount: 200,
      status: 'pending_cod',
      ent: {
        total: 200,
        serverId: 'bk-3',
        paymentMode: 'cash_full',
        paymentStatus: 'pending_cod',
      },
    });
    expect(h).toContain('دفع كامل كاش عند الحضور');
    expect(h).toContain('الإجراء: ادفع');
    expect(h).not.toContain('data-pay-action');
  });
  it('receipt pending: view-receipt action, plan still explicit', () => {
    const h = ar.dnPayPlanLineHTML({
      kind: 'order',
      amount: 120,
      status: 'awaiting_payment_confirmation',
      ent: {
        total: 120,
        serverId: 'ord-3',
        paymentModeSnapshot: 'online_full',
        paymentStatus: 'awaiting_payment_confirmation',
        receiptStatus: 'pending',
      },
    });
    expect(h).toContain('عرض الإيصال المُرسل');
    expect(h).toContain('data-pay-option="chosen"');
  });
  it('paid and cancelled: no pay action', () => {
    const paid = ar.dnPayPlanLineHTML({
      kind: 'order',
      amount: 120,
      status: 'confirmed',
      // R1 proof: 'paid' alone is unproven — confirmed receipt proves it.
      ent: {
        total: 120,
        serverId: 'ord-4',
        paid: true,
        paymentStatus: 'paid',
        receiptStatus: 'confirmed',
        paidAmount: 120,
      },
    });
    expect(paid).toContain('الدفع مكتمل');
    expect(paid).not.toContain('data-pay-action');
    const cx = ar.dnPayPlanLineHTML({
      kind: 'order',
      amount: 120,
      status: 'cancelled',
      ent: { total: 120, serverId: 'ord-5', paymentStatus: 'pending_payment' },
    });
    expect(cx).toContain('مفيش دفع مطلوب');
    expect(cx).not.toContain('data-pay-action');
  });
  it('EN: both options, amounts in EGP, action in English, no Arabic plan text', () => {
    const en = ctxFor('en');
    const h = en.dnPayPlanLineHTML({
      kind: 'order',
      amount: 200,
      status: 'pending_payment',
      ent: {
        total: 200,
        serverId: 'ord-6',
        paymentModeSnapshot: 'split_cash',
        amountDueNow: 50,
        balanceDue: 150,
        balanceMethod: 'cash_on_delivery',
        paymentStatus: 'pending_payment',
      },
    });
    expect(h).toContain('Payment plan — full or partial?');
    expect(h).toContain('Partial payment — this is the business plan');
    expect(h).toContain('Full payment');
    expect(h).toContain('50.00 EGP');
    expect(h).toContain('150.00 EGP');
    expect(h).toContain('cash on delivery/pickup');
    expect(h).toContain('Pay now');
    expect(h).not.toContain('خطة الدفع');
    expect(h).not.toContain('ج.م');
  });
  it('pre-payment card keeps both options with markers (checkout/booking)', () => {
    const h = ar.dnPayPlanCardHTML(
      { paymentMode: 'split_online', depositAmount: 50 },
      200,
      'التسليم',
    );
    expect(h).toContain('data-pay-plan="1"');
    expect(h).toContain('data-pay-option="chosen"');
    expect(h).toContain('data-pay-option="unavailable"');
    expect(h).toContain('50.00');
    expect(h).toContain('150.00');
  });

  it('pay-now line never contradicts the plan: split shows deposit, full shows total', () => {
    const sandbox: Record<string, unknown> = {
      console,
      egp,
      esc,
      methodLabel: (m: string) => m,
      paidBadge: () => '',
      refundBtnHTML: () => '',
      // dnPayLineHTML داخل payLineOrder ينادي escJs/dnPickContent.
      escJs: (s: string | number | null | undefined) =>
        esc(
          String(s ?? '')
            .replace(/\\/g, '\\\\')
            .replace(/'/g, "\\'"),
        ),
      dnPickContent: realDnPickContent('ar'),
    };
    const vmCtx = vm.createContext(sandbox);
    vm.runInContext(
      slice(
        'function dnPayTotalOf(ent, hint){',
        'function dnTrackModel(o, t, d){',
      ) + slice('function payLineOrder(o)', 'function payLineTable'),
      vmCtx,
    );
    const ctx = sandbox as unknown as PayLineCtx;
    const split = ctx.payLineOrder({
      id: 'o1',
      total: 200,
      fee: 0,
      payMethod: 'instapay',
      status: 'pending_payment',
      paymentModeSnapshot: 'split_cash',
      amountDueNow: 50,
    });
    expect(split).toContain('ادفع العربون الآن');
    expect(split).toContain('50.00');
    expect(split).not.toContain('200.00');
    const full = ctx.payLineOrder({
      id: 'o2',
      total: 200,
      fee: 0,
      payMethod: 'instapay',
      status: 'pending_payment',
      paymentModeSnapshot: 'online_full',
      amountDueNow: 200,
    });
    expect(full).toContain('ادفع الآن');
    expect(full).toContain('200.00');
    const bk = ctx.payLineBooking({
      id: 'b1',
      total: 200,
      status: 'pending_payment',
      paymentMode: 'split_online',
      vendorDepositAmount: 50,
    });
    expect(bk).toContain('ادفع العربون الآن');
    expect(bk).toContain('50.00');
  });
  it('mine row renders the plan card inside the transaction card', () => {
    const row = slice('function mineUnifiedHTML()', '</script>');
    expect(row).toContain('dnPayPlanLineHTML(e)');
  });
});

// R4-PAYMODE (cus-085, real capture): the vendor was split_cash /
// deposit 50 in DB/API, but the cart pay-plan card showed legacy
// «دفع كامل ✓ / دفع جزئي غير متاح». srvVendorToBiz dropped
// paymentMode/depositAmount, so every catalog refresh rebuilt the
// biz with no policy. The mapper must carry the whole payment
// policy (mode, deposit, paymentMethods, enabledPaymentMethods,
// paymentDetails); an absent field in a PATCH reply keeps the
// mirror, an explicit null/[] clears it.
describe('R4-PAYMODE srvVendorToBiz carries payment policy to the card', () => {
  function mapperCtx(
    mirror: { id: string; [key: string]: unknown } | null,
  ): MapperCtx {
    const sandbox: Record<string, unknown> = {
      console,
      egp,
      esc,
      escJs: (s: string | number | null | undefined) =>
        esc(
          String(s ?? '')
            .replace(/\\/g, '\\\\')
            .replace(/'/g, "\\'"),
        ),
      S: { catByUuid: { 'cat-1': 'food' } },
      bizOf: (id: string) => (mirror && mirror.id === id ? mirror : null),
      dnPick: (ar: string) => ar,
      dnPickContent: realDnPickContent('ar'),
    };
    const ctx = vm.createContext(sandbox);
    vm.runInContext(
      slice('function srvVendorToBiz(v)', '/* R35 (D-MOB-1)') +
        slice('function dnOrderPayPlan(', 'function dnPayWhenLabel'),
      ctx,
    );
    return sandbox as unknown as MapperCtx;
  }
  const srvSplit = {
    id: 'v-split',
    categoryId: 'cat-1',
    nameAr: 'مطعم تجريبي',
    status: 'approved',
    paymentMode: 'split_cash',
    depositAmount: '50.00',
    paymentMethods: ['instapay', 'cash_on_delivery'],
    enabledPaymentMethods: ['instapay', 'cash_on_delivery'],
    paymentDetails: { instapay: '01000000000' },
  };

  it('catalog refresh: split_cash + deposit 50 survive the mapper', () => {
    const biz = mapperCtx(null).srvVendorToBiz(srvSplit);
    expect(biz.paymentMode).toBe('split_cash');
    expect(biz.depositAmount).toBe(50);
    expect(biz.paymentMethods).toEqual(['instapay', 'cash_on_delivery']);
    expect(biz.enabledPaymentMethods).toEqual(['instapay', 'cash_on_delivery']);
    expect(biz.paymentDetails).toEqual({ instapay: '01000000000' });
  });

  it('card from the mapped biz: partial chosen with deposit, not legacy', () => {
    const ctx = mapperCtx(null);
    const biz = ctx.srvVendorToBiz(srvSplit);
    const h = ctx.dnPayPlanCardHTML(biz, 200, 'التسليم/الاستلام');
    expect(h).toContain('دفع جزئي — دي خطة النشاط');
    expect(h).toContain('50.00');
    expect(h).toContain('150.00');
    expect(h).toContain('غير متاح هنا لأن النشاط حدد الدفع الجزئي');
    expect(h).not.toContain('غير متاح من النشاط ده');
    expect(h).not.toContain('دفع كامل — اختر طريقته تحت');
    const plan = ctx.dnOrderPayPlan(biz, 'instapay', 200);
    expect(plan).toEqual({
      mode: 'split_cash',
      dueNow: 50,
      balance: 150,
      balanceMethod: 'cash_on_delivery',
    });
  });

  it('PATCH reply omitting policy fields keeps the mirror policy', () => {
    const mirror = {
      id: 'v-split',
      paymentMode: 'split_cash',
      depositAmount: 50,
      paymentMethods: ['instapay'],
      enabledPaymentMethods: ['instapay'],
      paymentDetails: { instapay: '01000000000' },
    };
    const biz = mapperCtx(mirror).srvVendorToBiz({
      id: 'v-split',
      categoryId: 'cat-1',
      nameAr: 'مطعم تجريبي',
      status: 'approved',
    });
    expect(biz.paymentMode).toBe('split_cash');
    expect(biz.depositAmount).toBe(50);
    expect(biz.paymentMethods).toEqual(['instapay']);
    expect(biz.enabledPaymentMethods).toEqual(['instapay']);
  });

  it('explicit null policy / empty methods from server clears (legacy)', () => {
    const mirror = {
      id: 'v-split',
      paymentMode: 'split_cash',
      depositAmount: 50,
      paymentMethods: ['instapay'],
      enabledPaymentMethods: ['instapay'],
    };
    const ctx = mapperCtx(mirror);
    const biz = ctx.srvVendorToBiz({
      ...srvSplit,
      paymentMode: null,
      depositAmount: null,
      paymentMethods: [],
      enabledPaymentMethods: null,
    });
    expect(biz.paymentMode).toBeNull();
    expect(biz.depositAmount).toBeNull();
    expect(biz.paymentMethods).toEqual([]);
    const h = ctx.dnPayPlanCardHTML(biz, 200, 'التسليم/الاستلام');
    expect(h).toContain('غير متاح من النشاط ده');
  });

  it('no depositPercent anywhere in the policy path (amount only)', () => {
    expect(HTML).not.toContain('depositPercent');
  });
});
