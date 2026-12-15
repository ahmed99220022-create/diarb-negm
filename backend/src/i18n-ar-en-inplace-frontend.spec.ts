// i18n ar/en in-place (Ahmed 2026-12-15): switching language inside a
// section/activity must flip lang/dir and translate the UI WITHOUT
// leaving the screen — same view/role/tabs/hash/scroll, unsaved form
// values and focus restored. Static + vm-executed module checks.
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const html = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);
const marker = 'i18n: عربي/English in-place';
const start = html.indexOf(marker);
const moduleSrc = html.slice(html.lastIndexOf('<script>', start) + 8, html.lastIndexOf('</script>'));

function loadModule() {
  const store: Record<string, string> = {};
  const sandbox: any = {
    console,
    setTimeout,
    WeakMap,
    NodeFilter: { SHOW_TEXT: 4 },
    localStorage: {
      getItem: (k: string) => store[k] ?? null,
      setItem: (k: string, v: string) => { store[k] = v; },
    },
    location: { hash: '#cat/food' },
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
  sandbox.window = sandbox;
  sandbox.window.scrollY = 0;
  sandbox.window.scrollTo = () => undefined;
  vm.createContext(sandbox);
  vm.runInContext(moduleSrc, sandbox);
  return { sandbox, store };
}

describe('i18n ar/en in-place switch', () => {
  it('has a language toggle button in the topbar', () => {
    expect(html).toMatch(/id="langBtn"[^>]*onclick="dnToggleLang\(\)"/);
  });

  it('never navigates: no hash/view/role assignment inside the module', () => {
    expect(moduleSrc).not.toMatch(/location\.hash\s*=/);
    expect(moduleSrc).not.toMatch(/\bview\s*=/);
    expect(moduleSrc).not.toMatch(/\brole\s*=/);
    expect(moduleSrc).not.toMatch(/goHome|setRole|pushState|location\.reload/);
    // re-renders the current screen only
    expect(moduleSrc).toMatch(/if\(typeof render === 'function'\) render\(\)/);
  });

  it('captures and restores form values, focus, caret and scroll', () => {
    expect(moduleSrc).toMatch(/captureForms\(\)/);
    expect(moduleSrc).toMatch(/restoreForms\(cap\)/);
    expect(moduleSrc).toMatch(/selectionStart/);
    expect(moduleSrc).toMatch(/scrollY/);
  });

  it('translates known UI phrases, leaves user text untouched', () => {
    const { sandbox } = loadModule();
    const t = sandbox.dnTranslateString;
    expect(t('الرئيسية')).toBe('Home');
    expect(t('المطاعم والكافيهات')).toBe('Restaurants & cafés');
    expect(t('حسابي')).toBe('My account');
    expect(t('المبلغ: 50 ج.م')).toContain('EGP');
    expect(t('مطعم الشيف أحمد')).toBe('مطعم الشيف أحمد'); // business name kept
    expect(t('المنصة الخدمية')).toBe('Diarb Negm Services'); // not corrupted by من
  });

  it('translates splash, slow-connection, guest-cart and cart-gate phrases', () => {
    const { sandbox } = loadModule();
    const t = sandbox.dnTranslateString;
    expect(t('ابدأ')).toBe('Start');
    expect(t('جاري الاتصال بالمنصة…')).toContain('Connecting');
    expect(t('تسجيل الحساب لإتمام الطلب')).toContain('Register');
    expect(t('اتحفظ المنتج في سلتك — كمّل تصفحك، ولما تفتح السلة لإتمام الطلب هنطلب التسجيل مرة واحدة بس.')).toContain('Saved to your cart');
  });

  it('dnSetLang flips lang/dir, persists, keeps hash', () => {
    const { sandbox, store } = loadModule();
    let renders = 0;
    sandbox.render = () => { renders++; };
    sandbox.document.querySelectorAll = () => [];
    sandbox.document.activeElement = null;
    sandbox.document.body = null;
    expect(sandbox.dnSetLang('en')).toBe('en');
    expect(sandbox.document.documentElement.lang).toBe('en');
    expect(sandbox.document.documentElement.dir).toBe('ltr');
    expect(store.dn_lang).toBe('en');
    expect(sandbox.location.hash).toBe('#cat/food');
    expect(renders).toBe(1);
    expect(sandbox.dnSetLang('ar')).toBe('ar');
    expect(sandbox.document.documentElement.dir).toBe('rtl');
    expect(sandbox.location.hash).toBe('#cat/food');
  });

  it('never reverts app-updated text/attrs to a stale captured original', () => {
    // live counts/prices/timers mutate nodes in place; applyTo must treat
    // the current value as the new source when it differs from what i18n
    // last applied (verified in Chromium: Orders 5 must not revert to 3)
    expect(moduleSrc).toMatch(/node\.nodeValue !== rec\.applied/);
    expect(moduleSrc).toMatch(/cur !== rec\.applied/);
    expect(moduleSrc).toMatch(/characterData:true/);
  });

  it('caches compiled key regexes and translation results (perf)', () => {
    expect(moduleSrc).toMatch(/RE_CACHE/);
    expect(moduleSrc).toMatch(/T_CACHE/);
    const { sandbox } = loadModule();
    const t = sandbox.dnTranslateString;
    expect(t('الطلبات 5')).toBe('Orders 5');
    expect(t('الطلبات 5')).toBe('Orders 5'); // memoised, stable
    expect(t('الطلبات 6')).toBe('Orders 6');
  });

  it('data-no-i18n also protects attributes; radio restore matches name+value', () => {
    expect(moduleSrc).toMatch(/closest\('\[data-no-i18n\]'\)/);
    expect(moduleSrc).toMatch(/byName\[i\]\.value === f\.value/);
    expect(moduleSrc).toMatch(/focusIdx/);
  });
});
