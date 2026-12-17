// Team C REVISE fixes (2026-12-17), synthetic data only:
// CUS-090 cancel in account management was unclear about WHAT cancels
//   -> every customer cancel now opens a separate confirm that first
//   summarises exactly what will be cancelled, then states the effect.
// CUS-098 profile was identical to Settings (titled Settings)
//   -> a real profile screen (بياناتي الشخصية / My profile), distinct
//   from Settings, with its own tab + #mine/profile route.
// CUS-101 vendor-as-customer home was generic
//   -> self-order prevention state in the real UI (home notice, biz /
//   product cards, product + business pages, cart/checkout guards)
//   and on the server (createOrder/createBooking refuse the owner).
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);
const COMMERCE = fs.readFileSync(
  path.join(__dirname, 'commerce', 'commerce.module.ts'),
  'utf-8',
);
function slice(from: string, to: string): string {
  const a = HTML.indexOf(from);
  expect(a).toBeGreaterThan(-1);
  const b = HTML.indexOf(to, a);
  expect(b).toBeGreaterThan(a);
  return HTML.slice(a, b);
}

describe('CUS-090: cancel = summary + effect + separate confirm', () => {
  it('shared confirm renders summary section, effect section, own confirm button', () => {
    const src = slice(
      'function dnCancelConfirmHTML(o){',
      'function dnSwapContent',
    );
    expect(src).toContain('aria-label="cancel-summary"');
    expect(src).toContain('aria-label="cancel-effect"');
    expect(src).toContain('data-cancel-confirm="1"');
    expect(src).toContain('اللي هيتلغي بالظبط');
    expect(src).toContain('Exactly what will be cancelled');
    expect(src).toContain('إيه اللي هيحصل بعد الإلغاء');
    expect(src).toContain('تراجع — ما تلغيش');
  });

  it('every customer cancel path uses the summary+effect confirm', () => {
    for (const fn of [
      'function w3AskCancelOrder(localId){',
      'function askCancelBooking(id){',
      'function askCancelTable(id){',
      'function askCancelSvc(id){',
      'function askCancelMed(id){',
      'function w4AskCancelViewing(serverId){',
      'function w4CancelDirect(kind, serverId){',
      'function w3CancelSvcRequest(serverId){',
      'function recAskCancelSub(id){',
    ]) {
      const a = HTML.indexOf(fn);
      expect(a).toBeGreaterThan(-1);
      expect(HTML.slice(a, a + 2600)).toContain('dnCancelConfirmHTML({');
    }
    // rx cancel inside the unified list too
    expect(HTML).toContain("titleAr: 'إلغاء طلب الروشتة'");
    // no generic "this element" cancel remains
    expect(HTML).not.toContain('سيُلغى هذا العنصر نهائي');
    // service-request cancel is no longer immediate (confirm first, Go second)
    expect(HTML).toContain('function w3CancelSvcRequestGo(serverId){');
    // recurring cancel is no longer a second press on the same list button
    expect(HTML).not.toContain('اضغط تاني للتأكيد');
    expect(HTML).toContain('recAskCancelSub(');
  });

  it('order cancel summary names order, business, items, total, payment state', () => {
    const src = slice('function w3AskCancelOrder(localId){', '/* R26 (W1):');
    for (const k of [
      'رقم الطلب',
      'النشاط',
      'الأصناف',
      'الإجمالي',
      'حالة الدفع',
      'حسابك وطلباتك التانية زي ما هي',
      'الأصناف المحجوزة هترجع للمخزون',
    ]) {
      expect(src).toContain(k);
    }
  });

  it('confirm HTML actually renders summary before effect before confirm (vm, synthetic)', () => {
    const src = slice('function dnT(ar, en){', 'function dnSwapContent');
    const ctx = vm.createContext({
      console,
      esc: (s: string | number | null | undefined) => String(s ?? ''),
      escU: (s: string | number | null | undefined) => String(s ?? ''),
      escJs: (s: string | number | null | undefined) => String(s ?? ''),
      icon: () => '',
      dnContentSpan: (ar: string) => ar,
      dnPick: (ar: string) => ar,
      bizOf: () => null,
      S: {},
    });
    vm.runInContext(src, ctx);
    const html = (
      ctx as unknown as {
        dnCancelConfirmHTML: (input: {
          titleAr: string;
          titleEn: string;
          ref: string;
          rows: string[][];
          effects: string[][];
          confirmOnclick: string;
        }) => string;
      }
    ).dnCancelConfirmHTML({
      titleAr: 'إلغاء الطلب',
      titleEn: 'Cancel order',
      ref: 'ORD-TEST-1',
      rows: [
        ['رقم الطلب', 'Order number', 'ORD-TEST-1'],
        ['المحل', 'Shop', 'محل تجريبي'],
      ],
      effects: [['الطلب ده بس هيتلغي.', 'Only this order.']],
      confirmOnclick: "go('x')",
    });
    expect(html.indexOf('cancel-summary')).toBeLessThan(
      html.indexOf('cancel-effect'),
    );
    expect(html.indexOf('cancel-effect')).toBeLessThan(
      html.indexOf('data-cancel-confirm'),
    );
    expect(html).toContain('ORD-TEST-1');
    expect(html).toContain('محل تجريبي');
  });
});

describe('CUS-098: real profile, distinct from Settings', () => {
  it('profile tab + route + title exist; settings stays its own screen', () => {
    expect(HTML).toContain("'join','profile','settings'");
    expect(HTML).toContain("profile:'بياناتي الشخصية'");
    expect(HTML).toContain(
      "if(mineTab==='profile') return mineHead() + dnProfileHTML();",
    );
    expect(HTML).toContain(
      "if(mineTab==='settings') return mineHead() + dnGuestSettingsHTML();",
    );
    expect(HTML).toContain('data-focus-key="mine-profile"');
    expect(HTML).toContain('data-focus-key="mine-settings"');
  });

  it('profile shows identity + account actions, not settings content', () => {
    const src = slice(
      'function dnProfileHTML(){',
      'function dnMyAdsTabHTML(){',
    );
    for (const k of [
      'بياناتي الشخصية',
      'My profile',
      'البريد الإلكتروني (هوية الدخول)',
      'رقم الموبايل',
      'نوع الحساب',
      'حالة الحساب',
      'تعديل بياناتي',
      'أجهزتي المسجّلة',
      'data-profile="1"',
    ]) {
      expect(src).toContain(k);
    }
    expect(src).not.toContain('غيّر اللغة والمظهر');
    const settings = slice('function dnGuestSettingsHTML(){', '/* CUS-098:');
    expect(settings).toContain('الإعدادات');
    expect(settings).not.toContain('بياناتي الشخصية');
  });

  it('profile renders synthetic identity in vm', () => {
    const helpers = slice('function dnT(ar, en){', 'function dnSwapContent');
    const profile = slice(
      'function dnProfileHTML(){',
      'function dnMyAdsTabHTML(){',
    );
    const ctx = vm.createContext({
      console,
      esc: (s: string | number | null | undefined) => String(s ?? ''),
      escU: (s: string | number | null | undefined) => String(s ?? ''),
      escJs: (s: string | number | null | undefined) => String(s ?? ''),
      icon: () => '',
      dnContentSpan: (ar: string) => ar,
      dnPick: (ar: string) => ar,
      bizOf: () => null,
      currentCustomer: () => null,
      actingAs: null,
      S: {
        account: {
          name: 'عميل تجريبي',
          email: 'synthetic@example.test',
          phone: '01000000000',
          status: 'active',
          customerId: 'u-test',
        },
        addresses: [{ id: 'a1' }],
        businesses: [],
        meVendorIds: [],
      },
    });
    vm.runInContext(helpers + profile, ctx);
    const html = (
      ctx as unknown as { dnProfileHTML: () => string }
    ).dnProfileHTML();
    expect(html).toContain('بياناتي الشخصية');
    expect(html).toContain('عميل تجريبي');
    expect(html).toContain('synthetic@example.test');
    expect(html).not.toContain('<h2>الإعدادات</h2>');
  });
});

describe('CUS-101: vendor-as-customer self-order prevention, real UI + server', () => {
  it('own-business detection covers ownerId, meVendorIds and VENDOR_AS_CUSTOMER', () => {
    const src = slice('function dnOwnBizIds(){', 'function dnSelfOrderMsgAr');
    expect(src).toContain('S.meVendorIds');
    expect(src).toContain('b.ownerId === uid');
    expect(src).toContain('VENDOR_AS_CUSTOMER');
  });

  it('home, cards, product/business pages show the blocked state', () => {
    expect(HTML).toContain('وضع التصفح كعميل — الطلب الذاتي مقفول');
    expect(HTML).toContain('data-self-order-blocked="1"');
    const biz = slice('function bizCard(b){', 'function w8RatingStarsHTML');
    expect(biz).toContain('نشاطك — الطلب الذاتي مقفول');
    expect(biz).toContain('إدارة نشاطي');
    const prod = slice(
      'function prodCard(p, showBiz){',
      '/* ---------- «جرّب كمان»',
    );
    expect(prod).toContain('dnIsOwnBiz(b)');
    expect(prod).toContain('الطلب الذاتي مقفول');
    expect(HTML).toContain('if(b) h += dnSelfOrderBlockedHTML(b);');
    expect(HTML).toContain('h += dnSelfOrderBlockedHTML(b);');
  });

  it('cart entry points and checkout refuse own products', () => {
    for (const fn of [
      'function addToCart(pid, extras, extrasTotal, note, size){',
      'function w8AddToCart(pid, btn){',
      'function openCustomize(pid){',
      'function placeOrder(){',
    ]) {
      const a = HTML.indexOf(fn);
      expect(a).toBeGreaterThan(-1);
      expect(HTML.slice(a, a + 700)).toContain('dnIsOwnBiz');
    }
    expect(HTML).not.toContain(
      'اطلب واحجز من أي قسم آخر بحسابك نفسه، من غير أي تقييد.',
    ); // vendor toast (courier wording is separate)
  });

  it('server refuses owner self-order and self-booking (admin exempt)', () => {
    expect(COMMERCE).toContain('vendor.ownerId === user.id');
    expect(COMMERCE).toContain('ماينفعش تطلب من نشاطك بنفس حسابك');
    expect(COMMERCE).toContain('ماينفعش تحجز من نشاطك بنفس حسابك');
    expect(COMMERCE).toContain(
      "user.role !== 'admin' && vendor.ownerId === user.id",
    );
  });

  it('dnIsOwnBiz behaves for synthetic owner / other / guest (vm)', () => {
    const src = slice('function dnT(ar, en){', 'function dnSwapContent');
    type Biz = { id: string; ownerId?: string; name?: string };
    type Sess = {
      account: { customerId: string } | null;
      currentCustomerId?: string;
      meVendorIds: string[];
      businesses: Biz[];
    };
    type OwnCtx = {
      dnIsOwnBiz: (id: string) => boolean;
      dnSelfOrderBlockedHTML: (b: Biz) => string;
    };
    const mk = (sess: Sess, vac = false): OwnCtx => {
      const ctx = vm.createContext({
        console,
        esc: (s: string | number | null | undefined) => String(s ?? ''),
        escU: (s: string | number | null | undefined) => String(s ?? ''),
        escJs: (s: string | number | null | undefined) => String(s ?? ''),
        icon: () => '',
        dnContentSpan: (ar: string) => ar,
        dnPick: (ar: string) => ar,
        bizOf: (id: string) =>
          (sess.businesses || []).find((b: Biz) => b.id === id) || null,
        VENDOR_AS_CUSTOMER: vac,
        VENDOR_BIZ: 'b-own',
        S: sess,
      });
      vm.runInContext(src, ctx);
      return ctx as unknown as OwnCtx;
    };
    const owner = mk(
      {
        account: { customerId: 'u1' },
        currentCustomerId: 'u1',
        meVendorIds: ['b-own'],
        businesses: [
          { id: 'b-own', ownerId: 'u1', name: 'نشاطي التجريبي' },
          { id: 'b-other', ownerId: 'u2', name: 'نشاط تاني' },
        ],
      },
      true,
    );
    expect(owner.dnIsOwnBiz('b-own')).toBe(true);
    expect(owner.dnIsOwnBiz('b-other')).toBe(false);
    expect(
      owner.dnSelfOrderBlockedHTML({ id: 'b-own', name: 'نشاطي التجريبي' }),
    ).toContain('الطلب الذاتي مقفول');
    expect(
      owner.dnSelfOrderBlockedHTML({ id: 'b-other', name: 'نشاط تاني' }),
    ).toBe('');
    const guest = mk({
      account: null,
      businesses: [{ id: 'b-own', ownerId: 'u1' }],
      meVendorIds: [],
    });
    expect(guest.dnIsOwnBiz('b-own')).toBe(false);
  });
});
