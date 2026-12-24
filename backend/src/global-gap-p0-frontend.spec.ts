// Global-gap P0 slice (2026-12-15, local only): pay-now refIds bug,
// dead payment-simulation removal, coupon-hint removal, and i18n
// user-content protection (escU / data-no-i18n) + dictionary expansion.
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const html = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);

function fnBody(name: string): string {
  const i = html.indexOf(`function ${name}(`);
  expect(i).toBeGreaterThan(-1);
  const j = html.indexOf('{', i);
  let depth = 0;
  for (let k = j; k < html.length; k++) {
    if (html[k] === '{') depth++;
    else if (html[k] === '}' && --depth === 0) return html.slice(i, k + 1);
  }
  throw new Error(`unterminated ${name}`);
}

describe('global-gap P0 frontend', () => {
  it('openPayment checks awaiting payment for every refId, never refIds[i]', () => {
    // Final merge: 25e96df already fixed this as some() over ALL refIds
    // (strictly stronger than this slice's refIds[0]); keep the stronger.
    expect(html).not.toContain('refIds[i]');
    expect(fnBody('openPayment')).toContain(
      'ctx.refIds.some(function(rid){ return awaitingPaymentFor(rid); })',
    );
  });

  it('dead payment-simulation code is deleted, live receipt flow remains', () => {
    for (const dead of [
      'function payAttempt(',
      'function showPayPending(',
      'function showPayFailed(',
      'function completePending(',
      'function applyPaid(',
      'function showPayReceipt(',
      'function receiptHTML(',
      'محاكاة تأكيد المزوّد',
      'فشلت عملية الدفع (محاكاة)',
    ]) {
      expect(html).not.toContain(dead);
    }
    // the real direct-to-vendor receipt path is untouched
    expect(html).toContain('function submitDirectTransfer(');
    expect(html).toContain('function markAwaiting(');
    expect(html).toContain('function retryPayment(');
  });

  it('coupon hint removed from cart + banner; the coupon itself stays', () => {
    expect(html).not.toContain('جرّب DIARB10');
    expect(html).not.toContain('جرّب كوبون DIARB10');
    expect(html).toContain('كوبون خصم (تديره الإدارة)');
    expect(html).toContain("code:'DIARB10'");
  });

  it('escU wraps user content in data-no-i18n and escapes it', () => {
    const src = fnBody('esc') + '\n' + fnBody('escU');
    const sandbox: { escU?: (s: string | null) => string } = {};
    vm.createContext(sandbox);
    vm.runInContext(src + '\nthis.escU = escU;', sandbox);
    if (!sandbox.escU) throw new Error('escU was not defined');
    expect(sandbox.escU('منتجات طازة')).toBe(
      '<bdi data-no-i18n data-user-content>منتجات طازة</bdi>',
    );
    expect(sandbox.escU('<b>x</b>')).toBe(
      '<bdi data-no-i18n data-user-content>&lt;b&gt;x&lt;/b&gt;</bdi>',
    );
    expect(sandbox.escU(null)).toBe(
      '<bdi data-no-i18n data-user-content></bdi>',
    );
  });

  it('customer-facing renderers protect user names/descriptions', () => {
    expect(fnBody('bizCard')).toContain('escU(b.name)');
    expect(fnBody('bizCard')).toContain('escU(b.desc)');
    expect(fnBody('prodCard')).toContain(
      'dnContentSpan(p.nameAr || p.name, p.nameEn)',
    );
    expect(fnBody('prodCard')).toContain('dnContentSpan(p.descAr');
    expect(fnBody('adCardHTML')).toContain('escU(a.title)');
    expect(fnBody('adCardHTML')).toContain('escU(a.text');
    // cart lines (two render paths) + biz page title/breadcrumb
    expect(html.split('escU(p.name)').length - 1).toBeGreaterThanOrEqual(3);
    expect(html).toContain("font-size:1.3rem\">'+escU(b.name)+'</b>");
    // i18n engine honours the marker for text and attributes
    expect(html).toContain("closest('[data-no-i18n],[data-user-content]");
  });

  it('dictionary covers common UI phrases added in this slice', () => {
    const marker = 'i18n: عربي/English in-place';
    const start = html.indexOf(marker);
    const moduleSrc = html.slice(
      html.lastIndexOf('<script>', start) + 8,
      html.indexOf('</script>', start),
    );
    const store: Record<string, string> = {};
    type I18nSandbox = {
      console: Console;
      setTimeout: typeof setTimeout;
      WeakMap: typeof WeakMap;
      NodeFilter: { SHOW_TEXT: number };
      localStorage: {
        getItem: (k: string) => string | null;
        setItem: (k: string, v: string) => void;
      };
      location: { hash: string };
      document: {
        documentElement: { lang: string; dir: string };
        readyState: string;
        body: null;
        getElementById: () => null;
        addEventListener: () => undefined;
        querySelectorAll: () => never[];
        createTreeWalker: () => { nextNode: () => null };
      };
      window?: I18nSandbox & {
        scrollY: number;
        scrollTo: () => undefined;
      };
      addEventListener?: () => undefined;
      navigator?: { onLine: boolean };
      dnTranslateString?: (s: string) => string;
    };
    const sandbox: I18nSandbox = {
      console,
      setTimeout,
      WeakMap,
      NodeFilter: { SHOW_TEXT: 4 },
      localStorage: {
        getItem: (k: string) => store[k] ?? null,
        setItem: (k: string, v: string) => {
          store[k] = v;
        },
      },
      location: { hash: '' },
      document: {
        documentElement: { lang: 'ar', dir: 'rtl' },
        readyState: 'complete',
        body: null,
        getElementById: () => null,
        addEventListener: () => undefined,
        querySelectorAll: () => [],
        createTreeWalker: () => ({ nextNode: () => null }),
      },
    };
    sandbox.window = Object.assign(sandbox, {
      scrollY: 0,
      scrollTo: () => undefined,
    });
    sandbox.addEventListener = () => undefined;
    sandbox.navigator = { onLine: true };
    vm.createContext(sandbox);
    vm.runInContext(moduleSrc, sandbox);
    if (!sandbox.dnTranslateString) {
      throw new Error('dnTranslateString was not defined');
    }
    const t = sandbox.dnTranslateString;
    expect(t('أضف للسلة')).toBe('Add to cart');
    expect(t('كوبون خصم (تديره الإدارة)')).toBe(
      'Discount coupon (managed by admin)',
    );
    expect(t('عرض النشاط والمنتجات')).toBe('View business & products');
    expect(t('طلباتي وحجوزاتي')).toBe('My orders & bookings');
    expect(t('الدفع عند الاستلام')).toBe('Cash on delivery');
    // Final merge (25e96df): single-word dict keys are whole-node-only,
    // so unprotected user text is no longer partially replaced either;
    // escU/data-no-i18n remains the explicit protection at renderers.
    expect(t('منتجات طازة')).toBe('منتجات طازة');
  });
});
