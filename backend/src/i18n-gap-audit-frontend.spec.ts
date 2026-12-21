// i18n missing-gap audit (2026-12-15, local synthetic): EN residue
// fixes only — conflicting duplicate DICT keys whose last-wins value
// was wrong, decorated labels («الدور:» / «— السبب:» / «النوع *»)
// that stayed Arabic, frequent whole-UI labels, and escU/alt
// protection for user names. Content translation (products/services)
// is a separate engine; nothing here freezes user content beyond the
// existing name-protection rule.
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const html = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);
const marker = 'GLOBAL-UI (2026-12-15) — Arabic/English in-place';
const start = html.indexOf(marker);
const moduleSrc = html.slice(
  html.lastIndexOf('<script>', start) + 8,
  html.indexOf('</script>', start),
);

type I18nSandbox = {
  console: Console;
  setTimeout: typeof setTimeout;
  WeakMap: typeof WeakMap;
  NodeFilter: { SHOW_TEXT: number };
  localStorage: { getItem: () => string | null; setItem: () => undefined };
  location: { hash: string };
  navigator: { onLine: boolean };
  addEventListener: () => undefined;
  MutationObserver: new () => { observe: () => void; disconnect: () => void };
  document: {
    title: string;
    documentElement: { setAttribute: () => void };
    readyState: string;
    body: null;
    getElementById: () => null;
    addEventListener: () => undefined;
    querySelectorAll: () => unknown[];
    createTreeWalker: () => { nextNode: () => null };
  };
  window?: I18nWindow;
  dnTranslateString?: (s: string) => string;
};

type I18nWindow = I18nSandbox & {
  scrollY: number;
  scrollTo: () => undefined;
};

function loadT(): (s: string) => string {
  const sandbox: I18nSandbox = {
    console,
    setTimeout,
    WeakMap,
    NodeFilter: { SHOW_TEXT: 4 },
    localStorage: { getItem: () => null, setItem: () => undefined },
    location: { hash: '#cat/food' },
    navigator: { onLine: true },
    addEventListener: () => undefined,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    document: {
      title: 'المنصة الخدمية',
      documentElement: { setAttribute() {} },
      readyState: 'complete',
      body: null,
      getElementById: () => null,
      addEventListener: () => undefined,
      querySelectorAll: () => [],
      createTreeWalker: () => ({ nextNode: () => null }),
    },
  };
  const win: I18nWindow = Object.assign(sandbox, {
    scrollY: 0,
    scrollTo: () => undefined,
  });
  win.window = win;
  vm.createContext(sandbox);
  vm.runInContext(moduleSrc, sandbox);
  if (!sandbox.dnTranslateString) {
    throw new Error('dnTranslateString was not defined by the i18n module');
  }
  return sandbox.dnTranslateString;
}

describe('i18n gap audit fixes', () => {
  it('duplicate DICT keys: correct value wins (role/courier/view)', () => {
    const t = loadT();
    expect(t('الدور')).toBe('Role'); // was Floor (address sense)
    expect(t('الدور الأرضي')).toBe('Ground floor');
    expect(t('مسؤول التوصيل')).toBe('Courier'); // was Delivery manager
    expect(t('مسؤول توصيل')).toBe('Courier');
    expect(t('عرض')).toBe('View'); // was Offer
    expect(t('النشاط')).toBe('Business');
  });

  it('decorated labels translate; user content is not rewritten', () => {
    const t = loadT();
    expect(t('الدور:')).toBe('Role:');
    expect(t('— السبب:')).toBe('— Reason:');
    expect(t('العميل:')).toBe('Customer:');
    expect(t('النوع *')).toContain('*');
    expect(t('النوع *')).not.toMatch(/[\u0600-\u06FF]/);
    // anchored exact-head only: a name containing a label word is kept
    expect(t('مطعم الشيف أحمد')).toBe('مطعم الشيف أحمد');
    expect(t('منتجات طازة')).toBe('منتجات طازة');
    expect(t('محل النوع الجديد:')).toBe('محل النوع الجديد:');
  });

  it('frequent whole-UI labels no longer stay Arabic in EN', () => {
    const t = loadT();
    for (const s of [
      'العضو',
      'معطّلة',
      'مفعّلة',
      'جاري البحث…',
      'طلب استرداد',
      'مسح البيانات',
      'عرض خاص',
      'الأدوار والصلاحيات',
      'خطأ في الاتصال',
      'اختار طريقة الدفع الأول.',
      'أيام العمل',
      'حفظ بيانات الدفع',
    ]) {
      expect(t(s)).not.toMatch(/[\u0600-\u06FF]/);
    }
  });

  it('user names protected: escU modal + img alt data-no-i18n', () => {
    expect(html).toMatch(/escU\(p\.name\)/);
    const altImgs =
      html.match(
        /<img[^>]*data-no-i18n ' \+ dnAltAttrs\((?:b|p|m|l)\.(?:nameAr|titleAr)/g,
      ) || [];
    expect(altImgs.length).toBeGreaterThanOrEqual(8);
    // no unprotected img alt with a user name/title remains
    expect(html).not.toMatch(
      /<img(?![^>]*data-no-i18n)[^>]*alt="'\+esc\((?:b|p|m|l)\.(?:name|title)\)/,
    );
  });
});
