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
const esc = (s: any) =>
  String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
const egp = (n: any) => Number(n || 0).toFixed(2) + ' ج.م';

function ctxFor(lang: 'ar' | 'en') {
  const ctx: any = vm.createContext({
    console, egp, esc,
    dnPick: (ar: string, en: string) => (lang === 'en' ? en || ar : ar || en),
  });
  vm.runInContext(
    slice('function dnPayPlanLineHTML(e)', '/* سطر الدفع المناسب') +
      slice('function dnPayPlanCardHTML(', 'function dnPayWhenLabel'),
    ctx,
  );
  return ctx;
}

describe('R4 CUS-085 transaction card (#mine/orders) full vs partial', () => {
  const ar = ctxFor('ar');
  it('split order awaiting deposit: partial chosen, full unavailable, amounts + balance when + pay action', () => {
    const h = ar.dnPayPlanLineHTML({
      kind: 'order', amount: 200, status: 'pending_payment',
      ent: { total: 200, serverId: 'ord-1', paymentModeSnapshot: 'split_online',
        amountDueNow: 50, balanceDue: 150, balanceMethod: 'online',
        paymentStatus: 'pending_payment' },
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
      kind: 'field', amount: 200, status: 'confirmed',
      ent: { total: 200, serverId: 'bk-1', paymentMode: 'split_online',
        vendorDepositAmount: 50, balanceDue: 150, balanceMethod: 'online',
        paymentStatus: 'partially_paid' },
    });
    expect(h).toContain('ادفع الباقي دلوقتي');
    expect(h).toContain('150.00');
    expect(h).toContain("w3ShowPayDetailForMine('bk-1','field')");
  });
  it('split_cash partially paid: balance cash on arrival, no receipt button', () => {
    const h = ar.dnPayPlanLineHTML({
      kind: 'field', amount: 200, status: 'confirmed',
      ent: { total: 200, serverId: 'bk-2', paymentMode: 'split_cash',
        vendorDepositAmount: 50, balanceDue: 150, balanceMethod: 'cash_on_delivery',
        paymentStatus: 'partially_paid' },
    });
    expect(h).toContain('العربون اتدفع — الباقي');
    expect(h).toContain('كاش عند الحضور');
    expect(h).not.toContain('data-pay-action');
  });
  it('online_full: full chosen with amount, partial unavailable, pay-now action', () => {
    const h = ar.dnPayPlanLineHTML({
      kind: 'order', amount: 120, status: 'pending_payment',
      ent: { total: 120, serverId: 'ord-2', paymentModeSnapshot: 'online_full',
        amountDueNow: 120, balanceDue: 0, paymentStatus: 'pending_payment' },
    });
    expect(h).toContain('دفع كامل');
    expect(h).toContain('120.00');
    expect(h).toContain('دفع جزئي بعربون');
    expect(h).toContain('غير متاح من النشاط ده');
    expect(h).toContain('data-pay-action="1"');
  });
  it('cash_full: full cash on arrival, no advance receipt action', () => {
    const h = ar.dnPayPlanLineHTML({
      kind: 'field', amount: 200, status: 'pending_cod',
      ent: { total: 200, serverId: 'bk-3', paymentMode: 'cash_full',
        paymentStatus: 'pending_cod' },
    });
    expect(h).toContain('دفع كامل كاش عند الحضور');
    expect(h).toContain('الإجراء: ادفع');
    expect(h).not.toContain('data-pay-action');
  });
  it('receipt pending: view-receipt action, plan still explicit', () => {
    const h = ar.dnPayPlanLineHTML({
      kind: 'order', amount: 120, status: 'awaiting_payment_confirmation',
      ent: { total: 120, serverId: 'ord-3', paymentModeSnapshot: 'online_full',
        paymentStatus: 'awaiting_payment_confirmation', receiptStatus: 'pending' },
    });
    expect(h).toContain('عرض الإيصال المُرسل');
    expect(h).toContain('data-pay-option="chosen"');
  });
  it('paid and cancelled: no pay action', () => {
    const paid = ar.dnPayPlanLineHTML({
      kind: 'order', amount: 120, status: 'confirmed',
      ent: { total: 120, serverId: 'ord-4', paid: true, paymentStatus: 'paid' },
    });
    expect(paid).toContain('الدفع مكتمل');
    expect(paid).not.toContain('data-pay-action');
    const cx = ar.dnPayPlanLineHTML({
      kind: 'order', amount: 120, status: 'cancelled',
      ent: { total: 120, serverId: 'ord-5', paymentStatus: 'pending_payment' },
    });
    expect(cx).toContain('مفيش دفع مطلوب');
    expect(cx).not.toContain('data-pay-action');
  });
  it('EN: both options, amounts in EGP, action in English, no Arabic plan text', () => {
    const en = ctxFor('en');
    const h = en.dnPayPlanLineHTML({
      kind: 'order', amount: 200, status: 'pending_payment',
      ent: { total: 200, serverId: 'ord-6', paymentModeSnapshot: 'split_cash',
        amountDueNow: 50, balanceDue: 150, balanceMethod: 'cash_on_delivery',
        paymentStatus: 'pending_payment' },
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
    const h = ar.dnPayPlanCardHTML({ paymentMode: 'split_online', depositAmount: 50 }, 200, 'التسليم');
    expect(h).toContain('data-pay-plan="1"');
    expect(h).toContain('data-pay-option="chosen"');
    expect(h).toContain('data-pay-option="unavailable"');
    expect(h).toContain('50.00');
    expect(h).toContain('150.00');
  });

  it('pay-now line never contradicts the plan: split shows deposit, full shows total', () => {
    const ctx: any = vm.createContext({ console, egp, esc, methodLabel: (m: string) => m,
      paidBadge: () => '', refundBtnHTML: () => '' });
    vm.runInContext(
      slice('function payLineOrder(o)', 'function payLineTable'), ctx);
    const split = ctx.payLineOrder({ id: 'o1', total: 200, fee: 0, payMethod: 'instapay',
      status: 'pending_payment', paymentModeSnapshot: 'split_cash', amountDueNow: 50 });
    expect(split).toContain('ادفع العربون الآن');
    expect(split).toContain('50.00');
    expect(split).not.toContain('200.00');
    const full = ctx.payLineOrder({ id: 'o2', total: 200, fee: 0, payMethod: 'instapay',
      status: 'pending_payment', paymentModeSnapshot: 'online_full', amountDueNow: 200 });
    expect(full).toContain('ادفع الآن');
    expect(full).toContain('200.00');
    const bk = ctx.payLineBooking({ id: 'b1', total: 200, status: 'pending_payment',
      paymentMode: 'split_online', vendorDepositAmount: 50 });
    expect(bk).toContain('ادفع العربون الآن');
    expect(bk).toContain('50.00');
  });
  it('mine row renders the plan card inside the transaction card', () => {
    const row = slice('function mineUnifiedHTML()', '</script>');
    expect(row).toContain('dnPayPlanLineHTML(e)');
  });
});
