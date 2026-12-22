// EN residue help slice (2026-12-15, local synthetic): admin/vendor/
// notification exact strings + composable phrases added to DICT.
// Coverage tool: distinct 24.7% -> 29.5%, occurrences 41.8% -> 47.8%.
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

type TranslateString = (s: string) => string;

type I18nSandbox = {
  console: Console;
  setTimeout: typeof setTimeout;
  WeakMap: typeof WeakMap;
  NodeFilter: { SHOW_TEXT: number };
  localStorage: {
    getItem: (key: string) => string | null;
    setItem: (key: string, value: string) => void;
  };
  location: { hash: string };
  navigator: { onLine: boolean };
  addEventListener: () => void;
  MutationObserver: new () => {
    observe: () => void;
    disconnect: () => void;
  };
  document: {
    title: string;
    documentElement: { setAttribute: () => void };
    readyState: string;
    body: null;
    getElementById: () => null;
    addEventListener: () => void;
    querySelectorAll: () => never[];
    createTreeWalker: () => { nextNode: () => null };
  };
  window?: I18nSandbox;
  scrollY?: number;
  scrollTo?: () => void;
  dnTranslateString?: TranslateString;
};

function loadT(): TranslateString {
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
  sandbox.window = sandbox;
  sandbox.scrollY = 0;
  sandbox.scrollTo = () => undefined;
  vm.createContext(sandbox);
  vm.runInContext(moduleSrc, sandbox);
  return sandbox.dnTranslateString as TranslateString;
}

const AR = /[\u0600-\u06FF]/;

describe('EN residue help slice', () => {
  it('admin/vendor/notification exact strings fully translate', () => {
    const t = loadT();
    for (const s of [
      'المحل مقفول دلوقتي',
      'طلبات المعاينة',
      'تعديل شرائح الاشتراكات',
      'ماقدرناش نلاقي الإعلان.',
      'مسح شركات التوصيل',
      'حالة الحجز',
      'سياسة الدفع للحجوزات',
      'سجل التوصيلات',
      'حفظ الشرائح',
      'كل مهام التوصيل',
      'حفظ الإسناد',
      'انشر إعلانك',
      'سياسة الاسترجاع',
      'كل الحملات الإعلانية',
      'إنشاء المهمة',
      'الطلبات المتأخرة',
      'لا توجد طلبات متأخرة دلوقتي.',
      'الوظائف',
      'المستخدمون',
    ])
      expect(t(s)).not.toMatch(AR);
  });

  it('composable phrases translate inside composite toasts', () => {
    const t = loadT();
    // Chrome phrase + quoted proper name: chrome translates, the
    // quoted name is preserved verbatim (never dictionary-mangled).
    expect(t('اتضاف القسم «مطاعم»')).toContain('Section added');
    expect(t('اتضاف القسم «مطاعم»')).toContain('«مطاعم»');
    expect(t('تم تعطيل حساب «فلان»')).toContain('Account suspended');
    expect(t('تم تعطيل حساب «فلان»')).toContain('«فلان»');
    expect(t('ماقدرناش نلاقي هذا العنوان.')).not.toMatch(AR);
    // The no-partial-translation guard still holds for unquoted
    // user prose containing a UI phrase: original verbatim.
    const prose = 'اتضاف القسم في حينا الجديد امبارح وكان زحمة';
    expect(t(prose)).toBe(prose);
  });

  it('user names/content are not rewritten by single-word keys', () => {
    const t = loadT();
    expect(t('مطعم الشيف أحمد')).toBe('مطعم الشيف أحمد');
    expect(t('محمد السيد')).toBe('محمد السيد');
  });
});
