// قاعدة أحمد (2026-12-11): الريفريش (تحديث الصفحة) يُبقي المستخدم في
// نفس الشاشة اللي هو فيها — ما يطلعش بره ولا يرجع للرئيسية ولا لشاشة
// الدخول، مع بقاء الجلسة — لكل الأدوار: عميل، تاجر، موظف، مندوب، مالك.
//
// قبل الإصلاح: الهاش كان يغطي صفحات العميل بس (home/cat/biz/search/map/
// mine)، ولوحات التاجر/المالك/الموظف/المندوب وتبويباتها كانت في الذاكرة
// بس، فالريفريش داخل أي لوحة يرجع للرئيسية. وكمان شاشة البداية «ابدأ»
// كانت تظهر بعد كل ريفريش، وجلسة موظف المنصة (EMP_SESSION) ما كانتش
// تُستعاد من التوكن المحفوظ أصلًا.
//
// الإصلاح: الهاش يمثل الشاشة الحالية كلها (لوحة + تبويب + نشاط التاجر)،
// ويُزامَن بعد كل رسم، وتُحفظ نسخة في sessionStorage مربوطة بالحساب،
// والريفريش داخل نفس التبويب يتخطى شاشة البداية ويستعيد الشاشة بعد
// استعادة الجلسة من الخادم. شاشة غير مصرح بها ترجع للرئيسية بأمان.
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

const NAV_SRC = slice(
  'function navHash(){',
  "window.addEventListener('popstate'",
);

type View = { page: string; cat: string | null; biz: string | null; q: string };
type Calls = {
  renders: number;
  replaced: Array<{ st: unknown; url: string }>;
  pushed: Array<{ st: unknown; url: string }>;
};
type Sandbox = Record<string, unknown> & {
  role: string;
  view: View;
  vendorTab: string;
  adminTab: string;
  mineTab: string;
  location: { hash: string };
  window: {
    __w15VendorBiz?: string;
    __dnEntered: boolean;
    __sessionRestoreDone: boolean;
    addEventListener: (ev: string, fn: (...args: unknown[]) => void) => void;
    scrollTo: () => void;
  };
};
type Extra = {
  mineTab?: string;
  vendorTab?: string;
  adminTab?: string;
  biz?: string;
};

// محاكاة جلسة مسجّلة: allowed = اللوحات المسموحة لهذا الحساب
// (نفس حارس w15OpenPanel الحقيقي: غير المسموح لا يفتح ولا يغيّر الدور).
function makeCtx(opts: {
  hash?: string;
  allowed?: string[];
  cid?: string;
  saved?: string | null;
  isOwner?: boolean;
}) {
  const calls: Calls = { renders: 0, replaced: [], pushed: [] };
  const listeners: Record<string, (...args: unknown[]) => void> = {};
  const store: Record<string, string> = {};
  if (opts.saved) store['dnScreen_v1'] = opts.saved;
  const allowed = opts.allowed || [];
  const sandbox: Record<string, unknown> = {
    console,
    role: 'customer',
    view: { page: 'home', cat: null, biz: null, q: '' },
    vendorTab: 'products',
    adminTab: 'dash',
    mineTab: 'orders',
    VENDOR_BIZ: '',
    VENDOR_AS_CUSTOMER: false,
    COURIER_AS_CUSTOMER: false,
    actingAs: null,
    S: {
      isOwner: !!opts.isOwner,
      currentCustomerId: opts.cid || '',
      account: { customerId: opts.cid || '' },
      meTeamMemberships: allowed.includes('vendor')
        ? [{ vendorId: 'biz-9' }]
        : [],
    },
    location: { hash: opts.hash || '' },
    history: {
      replaceState: (st: unknown, _t: string, url: string) => {
        calls.replaced.push({ st, url });
        (sandbox.location as { hash: string }).hash = url;
      },
      pushState: (st: unknown, _t: string, url: string) => {
        calls.pushed.push({ st, url });
        (sandbox.location as { hash: string }).hash = url;
      },
    },
    sessionStorage: {
      getItem: (k: string) => (k in store ? store[k] : null),
      setItem: (k: string, v: string) => {
        store[k] = String(v);
      },
      removeItem: (k: string) => {
        delete store[k];
      },
    },
    render: () => {
      calls.renders++;
    },
    sessionOwnsVendor: () => allowed.includes('vendor'),
    sessionIsCourier: () => allowed.includes('courier'),
    w15OpenPanel: (panel: string, tab?: string) => {
      if (!allowed.includes(panel)) return; // الحارس الحقيقي: يبقى مكانه
      sandbox.role = panel === 'admin' ? 'admin' : panel;
      sandbox.view = { page: '', cat: null, biz: null, q: '' };
      if (panel === 'admin' && tab) sandbox.adminTab = tab;
      if (panel === 'vendor') sandbox.vendorTab = 'products';
      calls.renders++;
    },
    window: {
      addEventListener: (ev: string, fn: (...args: unknown[]) => void) => {
        listeners[ev] = fn;
      },
      scrollTo: () => {},
      __dnEntered: true,
      __sessionRestoreDone: true,
    },
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(NAV_SRC, ctx);
  return { ctx, sandbox: sandbox as Sandbox, calls, listeners, store };
}

describe('الريفريش يفضل في نفس الشاشة (frontend)', () => {
  it('الهاش يمثل لوحة التاجر وتبويبها ونشاطها، ولوحة المالك وتبويبها، والمندوب، وتبويب حسابي', () => {
    const { ctx, sandbox } = makeCtx({ allowed: ['vendor'] });
    sandbox.role = 'vendor';
    sandbox.view = { page: '', cat: null, biz: null, q: '' };
    sandbox.vendorTab = 'payments';
    sandbox.window.__w15VendorBiz = 'biz-9';
    expect(vm.runInContext('navHash()', ctx)).toBe('#vendor/payments/biz-9');

    sandbox.role = 'admin';
    sandbox.adminTab = 'finance';
    expect(vm.runInContext('navHash()', ctx)).toBe('#admin/finance');

    sandbox.role = 'courier';
    expect(vm.runInContext('navHash()', ctx)).toBe('#courier');

    sandbox.role = 'customer';
    sandbox.view = { page: 'mine', cat: null, biz: null, q: '' };
    sandbox.mineTab = 'wallet';
    expect(vm.runInContext('navHash()', ctx)).toBe('#mine/wallet');
  });

  it('تبويب غير معروف في الهاش لا يوجّه (يرجع بأمان، لا شاشة فارغة)', () => {
    const { ctx } = makeCtx({ allowed: ['admin'] });
    const parse = (h: string): unknown =>
      vm.runInContext(`parseNavHash(${JSON.stringify(h)})`, ctx) as unknown;
    expect(parse('#admin/xyz')).toBeNull();
    expect(parse('#vendor/xyz')).toBeNull();
    expect(parse('#mine/xyz')).toBeNull();
    expect(parse('#admin/finance')).toMatchObject({
      page: 'panel',
      panel: 'admin',
      tab: 'finance',
    });
    expect(parse('#vendor/orders/biz-9')).toMatchObject({
      page: 'panel',
      panel: 'vendor',
      tab: 'orders',
      biz: 'biz-9',
    });
    expect(parse('#courier')).toMatchObject({
      page: 'panel',
      panel: 'courier',
    });
  });

  // محاكاة ريفريش كاملة لكل دور: الشاشة قبل الريفريش -> هاش -> جلسة
  // جديدة بنفس الحساب (دور عميل وشاشة رئيسية كما عند الإقلاع) -> استعادة.
  it.each([
    [
      'عميل في قسم',
      [],
      'customer',
      { page: 'cat', cat: 'cars', biz: null, q: '' },
      {},
    ],
    [
      'عميل في محفظتي',
      [],
      'customer',
      { page: 'mine', cat: null, biz: null, q: '' },
      { mineTab: 'wallet' },
    ],
    [
      'تاجر في مدفوعات نشاطه',
      ['vendor'],
      'vendor',
      { page: '', cat: null, biz: null, q: '' },
      { vendorTab: 'payments', biz: 'biz-9' },
    ],
    [
      'موظف تاجر في الطلبات',
      ['vendor'],
      'vendor',
      { page: '', cat: null, biz: null, q: '' },
      { vendorTab: 'orders', biz: 'biz-9' },
    ],
    [
      'مالك في القسم المالي',
      ['admin'],
      'admin',
      { page: '', cat: null, biz: null, q: '' },
      { adminTab: 'finance' },
    ],
    [
      'موظف منصة في الاشتراكات',
      ['admin'],
      'admin',
      { page: '', cat: null, biz: null, q: '' },
      { adminTab: 'subs' },
    ],
    [
      'مندوب في مهام التوصيل',
      ['courier'],
      'courier',
      { page: '', cat: null, biz: null, q: '' },
      {},
    ],
  ])(
    'ريفريش: %s يرجع لنفس الشاشة',
    (
      _name: string,
      allowed: string[],
      role: string,
      view: View,
      extra: Extra,
    ) => {
      const before = makeCtx({ allowed: allowed, cid: 'u1' });
      before.sandbox.role = role;
      before.sandbox.view = view;
      if (extra.mineTab) before.sandbox.mineTab = extra.mineTab;
      if (extra.vendorTab) before.sandbox.vendorTab = extra.vendorTab;
      if (extra.adminTab) before.sandbox.adminTab = extra.adminTab;
      if (extra.biz) before.sandbox.window.__w15VendorBiz = extra.biz;
      vm.runInContext('dnSyncScreenHash()', before.ctx);
      const hash = before.sandbox.location.hash;
      expect(hash).toBeTruthy();
      expect(before.store['dnScreen_v1']).toContain(hash);

      const after = makeCtx({
        allowed: allowed,
        cid: 'u1',
        hash,
        saved: before.store['dnScreen_v1'],
      });
      const ok = vm.runInContext('dnRestoreScreen()', after.ctx) as boolean;
      expect(ok).toBe(true);
      expect(after.sandbox.role).toBe(role);
      expect(after.sandbox.view.page).toBe(view.page);
      if (view.cat) expect(after.sandbox.view.cat).toBe('cars');
      if (extra.mineTab) expect(after.sandbox.mineTab).toBe(extra.mineTab);
      if (extra.vendorTab)
        expect(after.sandbox.vendorTab).toBe(extra.vendorTab);
      if (extra.adminTab) expect(after.sandbox.adminTab).toBe(extra.adminTab);
      if (extra.biz)
        expect(after.sandbox.window.__w15VendorBiz).toBe(extra.biz);
      expect(after.sandbox.location.hash).toBe(hash);
    },
  );

  it('شاشة غير مصرح بها (عميل يفتح #admin/finance) ترجع للرئيسية بأمان', () => {
    const { ctx, sandbox } = makeCtx({
      allowed: [],
      hash: '#admin/finance',
      cid: 'u2',
    });
    const ok = vm.runInContext('dnRestoreScreen()', ctx) as boolean;
    expect(ok).toBe(true);
    expect(sandbox.role).toBe('customer');
    expect(sandbox.view.page).toBe('home');
    expect(sandbox.location.hash).toBe('#home');
  });

  it('هاش مفقود: الشاشة المحفوظة لنفس الحساب تُستعاد، ولحساب آخر لا', () => {
    const saved = JSON.stringify({ cid: 'u1', hash: '#vendor/orders/biz-9' });
    const mine = makeCtx({ allowed: ['vendor'], cid: 'u1', hash: '', saved });
    expect(vm.runInContext('dnRestoreScreen()', mine.ctx)).toBe(true);
    expect(mine.sandbox.role).toBe('vendor');
    expect(mine.sandbox.vendorTab).toBe('orders');

    const other = makeCtx({ allowed: ['vendor'], cid: 'u2', hash: '', saved });
    expect(vm.runInContext('dnRestoreScreen()', other.ctx)).toBe(false);
    expect(other.sandbox.role).toBe('customer');
    expect(other.sandbox.view.page).toBe('home');
  });

  it('قبل اكتمال استعادة الجلسة لا يُمسح هاش لوحة (لا حكم بعدم التصريح بدري)', () => {
    const { ctx, sandbox } = makeCtx({ allowed: [], hash: '#admin/finance' });
    sandbox.window.__sessionRestoreDone = false;
    expect(vm.runInContext('applyNavHash(true)', ctx)).toBe(false);
    expect(sandbox.location.hash).toBe('#admin/finance');
    expect(sandbox.view.page).toBe('home');
  });

  it('enterApp يعلّم الدخول ويستعيد الشاشة، والإقلاع يتخطى «ابدأ» بعد ريفريش ويستعيد جلسة الموظف', () => {
    const enter = slice('function enterApp(){', '\nfunction setRole');
    expect(enter).toContain('dnEntered_v1');
    expect(enter).toContain('dnRestoreScreen');
    expect(enter).toContain('applyNavHash(true)');

    const boot = slice('function bootFromApi(){', '/* تحميل الحالة');
    expect(boot).toContain('setupEmployeeSession(me)');
    expect(boot).toContain("sessionStorage.getItem('dnEntered_v1')");
  });

  it('كل رسم يزامن هاش الشاشة (تبديل التبويبات بلا تنقّل صريح)', () => {
    expect(HTML).toContain('__dnScreenSyncWrapped');
    expect(HTML).toContain('dnSyncScreenHash()');
  });

  it('الخروج يمسح الشاشة المحفوظة', () => {
    const logout = slice(
      'function doLogout(){',
      '/* ---------- اعتماد طلب النشاط',
    );
    expect(logout).toContain('dnClearSavedScreen');
    const empLogout = slice(
      'function empLogout(){',
      '\nfunction revokeServerSession(){',
    );
    expect(empLogout).toContain('dnClearSavedScreen');
  });
});
