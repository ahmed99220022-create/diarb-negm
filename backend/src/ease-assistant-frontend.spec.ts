// Ease + smart assistant for every role (Ahmed 2026-12-16): customer,
// vendor and employee must feel the app is very easy, and the assistant
// helps with every detail inside the app. Pins: assistant visible for
// all roles (not customer-only), role-aware chips/context, 3-step
// how-to guides with a navigation button, and permission-safe employee
// guidance (no button into a tab the employee cannot open).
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
const SRC = slice('function asstEn()', 'function openAssistant(){');
type AsstSandbox = {
  console: Console;
  role: string;
  vendorTab: string;
  mineTab: string;
  view: { page: string };
  vendorStaff: { bizId: string; memberId: string } | null;
  VENDOR_BIZ: string;
  esc: (s: string | number | null | undefined) => string;
  escJs: (s: string) => string;
  dnIsEn: () => boolean;
  teamCan: (p: string) => boolean;
  teamCanAnyProduct: () => boolean;
  document: { getElementById: () => null };
};
type AsstCtx = AsstSandbox & {
  asstRole: () => string;
  asstChips: () => string;
  asstContextLine: () => string;
  asstGuideAnswer: (q: string) => string | null;
};
function ctxFor(over: Partial<AsstSandbox> = {}): AsstCtx {
  const sandbox: AsstSandbox = {
    console,
    role: 'customer',
    vendorTab: 'products',
    mineTab: 'orders',
    view: { page: 'home' },
    vendorStaff: null,
    VENDOR_BIZ: '',
    esc: (s: string | number | null | undefined) => String(s ?? ''),
    escJs: (s: string) => String(s).replace(/'/g, "\\'"),
    dnIsEn: () => false,
    teamCan: () => false,
    teamCanAnyProduct: () => false,
    document: { getElementById: () => null },
    ...over,
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(SRC, ctx);
  return sandbox as AsstCtx;
}
const norm = (s: string) =>
  s.replace(/[إأآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي');

describe('assistant visible for every role', () => {
  it('fab gates use asstFabVisible, never customer-only', () => {
    expect(HTML).toContain('asstFabVisible()');
    expect(HTML).not.toContain(
      "f.style.display = (role==='customer') ? '' : 'none'",
    );
  });
  it('role detection: vendor, employee (staff), courier, admin, customer', () => {
    expect(ctxFor({ role: 'vendor' }).asstRole()).toBe('vendor');
    expect(
      ctxFor({
        role: 'vendor',
        vendorStaff: { bizId: 'b1', memberId: 'm1' },
      }).asstRole(),
    ).toBe('employee');
    expect(ctxFor({ role: 'courier' }).asstRole()).toBe('courier');
    expect(ctxFor({ role: 'admin' }).asstRole()).toBe('admin');
    expect(ctxFor().asstRole()).toBe('customer');
  });
  it('chips and context line follow the role', () => {
    expect(ctxFor({ role: 'vendor' }).asstChips()).toContain('إكسل');
    expect(
      ctxFor({
        role: 'vendor',
        vendorStaff: { bizId: 'b1', memberId: 'm1' },
      }).asstChips(),
    ).toContain('مش ظاهرة');
    expect(ctxFor().asstChips()).toContain('أتابع طلبي');
    expect(ctxFor({ role: 'vendor' }).asstContextLine()).toContain('صاحب نشاط');
  });
});

describe('how-to guides: 3 steps + navigation button', () => {
  it('customer: order, track, refund, wallet, pay/receipt, join', () => {
    const c = ctxFor();
    for (const q of [
      'أطلب إزاي؟',
      'أتابع طلبي فين؟',
      'ألغي طلبي أو أطلب استرداد إزاي؟',
      'محفظتي فيها كام؟',
      'أدفع وأرفع الإيصال إزاي؟',
      'أفتح نشاط إزاي؟',
    ]) {
      const a = c.asstGuideAnswer(norm(q));
      expect(a).toBeTruthy();
      expect(a).toContain('1)');
      expect(a).toContain('<button');
    }
  });
  it('vendor: product, excel, receipt, team permissions, reports, payment methods', () => {
    const c = ctxFor({ role: 'vendor' });
    for (const q of [
      'أضيف منتج إزاي؟',
      'أرفع منتجات بإكسل إزاي؟',
      'أأكد إيصال تحويل إزاي؟',
      'أضيف موظف وأديله صلاحيات إزاي؟',
      'أشوف تقاريري فين؟',
      'أغيّر طرق الدفع إزاي؟',
    ]) {
      const a = c.asstGuideAnswer(norm(q));
      expect(a).toBeTruthy();
      expect(a).toContain('<button');
    }
    expect(c.asstGuideAnswer(norm('أضيف موظف وأديله صلاحيات إزاي؟'))).toContain(
      'رقم موبايله',
    );
  });
  it('employee: tasks first, hidden = no permission, no button without permission', () => {
    const c = ctxFor({
      role: 'vendor',
      vendorStaff: { bizId: 'b1', memberId: 'm1' },
      teamCan: (p: string) => p === 'viewOrders',
    });
    expect(c.asstGuideAnswer(norm('أعمل إيه دلوقتي؟'))).toContain(
      'مهامك دلوقتي',
    );
    expect(c.asstGuideAnswer(norm('ليه في حاجات مش ظاهرة ليا؟'))).toContain(
      'مش من صلاحياتك',
    );
    const receipt = c.asstGuideAnswer(norm('أأكد إيصال إزاي؟'));
    expect(receipt).toContain('مش من صلاحياتك');
    expect(receipt).not.toContain("vendorTab='payments'");
  });
  it('courier + unknown question falls through to data answers (no invented guide)', () => {
    expect(
      ctxFor({ role: 'courier' }).asstGuideAnswer(
        norm('أقبل مهمة توصيل إزاي؟'),
      ),
    ).toContain('مهمة التوصيل');
    expect(ctxFor().asstGuideAnswer(norm('عاوز دكتور أطفال'))).toBeNull();
  });
  it('employee dashboard count is permission-gated; assistant chat cleared on logout', () => {
    expect(HTML).toContain("teamCan('viewOrders')) ? dnDashMirror(newCount)");
    expect(HTML).toContain('ASST = []; HELPCHAT = [];');
  });
  it('assistant data answers do not mislabel (specialty, service type, stock)', () => {
    expect(HTML).toContain("'جلديه'");
    expect(HTML).not.toContain("'جعنده'");
    expect(HTML).toContain('normAr(svcHit)');
    expect(HTML).toContain('p.qtyOut || p.stock===0');
    expect(HTML).toContain("mineTab=\\'help\\';goMine()");
  });
  it('guide runs before generic answers in asstAnswer', () => {
    expect(HTML).toContain(
      'var _guide = asstGuideAnswer(Q); if(_guide) return _guide;',
    );
  });
});

describe('assistant English localization (ChatGPT revise)', () => {
  it('EN chips, context and guides are English for customer and vendor', () => {
    const c = ctxFor({ dnIsEn: () => true });
    expect(c.asstChips()).toContain('How do I order?');
    expect(c.asstChips()).not.toContain('أطلب');
    expect(c.asstContextLine()).toContain('Customer');
    expect(c.asstGuideAnswer('how do i order?')).toContain('Order in 3 steps');
    const v = ctxFor({ role: 'vendor', dnIsEn: () => true });
    expect(v.asstChips()).toContain('How do I add a product?');
    expect(v.asstGuideAnswer('how do i add a product?')).toContain(
      'Add a product',
    );
    expect(v.asstGuideAnswer('how do i add a product?')).not.toContain(
      'تضيف منتج',
    );
  });
  it('launcher is compact and label follows language', () => {
    expect(HTML).toContain('max-width:190px');
    expect(HTML).toContain("?'Smart assistant':'المساعد الذكي'");
  });
});

describe('revise labels (mobile assistant dashboards)', () => {
  it('context line shows human tab label, never raw tab id', () => {
    const v = ctxFor({ role: 'vendor' });
    expect(v.asstContextLine()).toContain('المنتجات');
    expect(v.asstContextLine()).not.toContain('products');
    const ve = ctxFor({ role: 'vendor', dnIsEn: () => true });
    expect(ve.asstContextLine()).toContain('Products');
    expect(ve.asstContextLine()).not.toContain('المنتجات');
  });
  it('sheet back button label follows language', () => {
    expect(HTML).toContain("(_enSheet ? 'Back' : 'رجوع')");
    expect(HTML).toContain("(_enSheet ? 'Inner page' : 'صفحة داخلية')");
  });
  it('mobile assistant input takes full row, actions 44px', () => {
    expect(HTML).toContain(
      '@media (max-width:560px){ .chat-row #asst-input{flex:1 1 100%',
    );
  });
});
