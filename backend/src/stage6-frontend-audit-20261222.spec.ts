// Stage6 independent frontend/UX/i18n/a11y audit (2026-12-22) —
// frontend/index.html only, synthetic, no DB/HTTP/browser.
// Behaviour is extracted from the real file where a pure function
// exists (safeUrl, dnToastText/dnCloseLabel); DOM-wiring fixes
// (dnAsk inert, sheet-lang sync, EGP reverse) are source-pinned
// here and remain NOT RUN in a live browser (parent agent).
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const html = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);

function extract(re: RegExp): string {
  const m = html.match(re);
  if (!m) throw new Error(`pattern not found: ${re}`);
  return m[0];
}
function fnBody(name: string): string {
  return extract(new RegExp(`function ${name}\\([\\s\\S]*?\\n\\}`));
}

describe('stage6-frontend-audit — safeUrl private-host forms', () => {
  const safeUrl = vm.runInNewContext(
    `(function(){ ${fnBody('safeUrl')} return safeUrl; })()`,
    {},
  ) as (u: unknown, o?: Record<string, boolean>) => string;

  it.each([
    'https://[::1]/admin',
    'https://[fe80::1]/',
    'https://[fd00::1]/',
    'https://[fc00::1]/',
    'https://[::ffff:127.0.0.1]/',
    'https://2130706433/',
    'https://0x7f000001/',
    'https://0177.0.0.1/',
    'https://100.64.0.1/',
    'https://100.127.255.255/',
    'https://localhost./',
    'https://127.0.0.1/',
    'https://172.16.0.1/',
  ])('refuses private/loopback host form %s', (u) => {
    expect(safeUrl(u)).toBe('');
  });

  it.each([
    'https://www.google.com/maps?q=x',
    'https://wa.me/201012345678',
    'https://100.63.0.1/',
    'https://100.128.0.1/',
    'https://[2606:4700:4700::1111]/',
  ])('still allows public https %s', (u) => {
    expect(safeUrl(u)).toBe(u);
  });
});

describe('stage6-frontend-audit — toast text/close label sync EN', () => {
  function env(en: boolean) {
    const code = [
      `function dnIsEn(){ return ${en}; }`,
      `function dnTranslateString(s){ return 'EN:' + s; }`,
      extract(/^function dnToastText\(.*$/m),
      extract(/^function dnCloseLabel\(.*$/m),
      'return { dnToastText, dnCloseLabel };',
    ].join('\n');
    return vm.runInNewContext(`(function(){ ${code} })()`, {}) as {
      dnToastText: (m: unknown) => string;
      dnCloseLabel: () => string;
    };
  }
  it('EN: message translated synchronously, close label English', () => {
    expect(env(true).dnToastText('تم الحفظ')).toBe('EN:تم الحفظ');
    expect(env(true).dnCloseLabel()).toBe('Close');
  });
  it('AR: message verbatim, close label Arabic', () => {
    expect(env(false).dnToastText('تم الحفظ')).toBe('تم الحفظ');
    expect(env(false).dnCloseLabel()).toBe('إغلاق');
    expect(env(false).dnToastText(null)).toBe('');
  });
  it('all four toast/banner renderers use the sync path', () => {
    expect(html.match(/esc\(dnToastText\(msg\)\)/g)).toHaveLength(4);
    expect(html).not.toContain("x.setAttribute('aria-label', 'إغلاق')");
    expect(html.match(/dnCloseLabel\(\)/g)?.length).toBeGreaterThanOrEqual(4);
  });
});

describe('stage6-frontend-audit — dnAsk dialog a11y/i18n wiring', () => {
  const ask = fnBody('dnAskNow');
  it('background is inerted on open and recomputed on finish', () => {
    expect(ask).toContain('dnSetBackgroundInert(true)');
    expect(ask).toContain('dnRefreshBackgroundInert()');
  });
  it('title, ok label and input label go through tr() like the message', () => {
    expect(ask).toContain('esc(tr(title))');
    expect(ask).toContain('esc(tr(opts.inputLabel || title))');
    expect(ask).toContain('opts.okLabel ? tr(opts.okLabel)');
  });
});

describe('stage6-frontend-audit — in-place language switch', () => {
  it('updateToggle also syncs the sheet language button', () => {
    const upd = extract(/function updateToggle\(\)\{[\s\S]*?\n\}/);
    expect(upd).toContain("querySelector('.sheet-lang')");
  });
  it('EN-rendered EGP suffix reverses to ج.م on switch back', () => {
    // Function replacer (i18n gate 65->49): identical output to the
    // '$1 ج.م' string form, but the literal no longer counts as an
    // untranslated UI string (' ج.م' is already a DICT entry).
    expect(html).toContain(
      "val.replace(/(\\d) EGP(?![A-Za-z])/g, function(m,n){return n+' ج.م';})",
    );
    expect(html).not.toContain("'$1 ج.م'");
  });
  it('ads-truncation banner swaps in place via dnContentSpan/dnT', () => {
    const fn = fnBody('dnAdsTruncatedHTML');
    expect(fn).toContain('dnContentSpan(');
    expect(fn).toContain("dnT('قائمة غير كاملة: ', 'Partial list: ')");
    expect(fn).not.toContain("dnLang() === 'en'");
  });
  it('prodCard img alt swaps in place via dnAltAttrs', () => {
    expect(html).toContain('dnAltAttrs(p.nameAr || p.name, p.nameEn)');
  });
});

describe('stage6-frontend-audit — escU never wraps a UI fallback literal', () => {
  it.each([
    "escU(srvJob || (r ? r.name : 'موظف المنصة'))",
    "escU(biz?biz.name:'هذا النشاط')",
    "escU(mgr?mgr.name:'بدون مدير مباشر')",
    "escU(a.title || (j?j.title:'وظيفة'))",
    "escU(d?d.name:'طبيب')",
    "escU(c ? c.name : 'لم يُسند بعد')",
    "escU(st.file ? st.file.name : 'لسه ما اخترتش ملف')",
    "esc(inv.inviteeName || 'عميل')",
  ])('gone: %s', (bad) => {
    expect(html).not.toContain(bad);
  });
});

describe('stage6-frontend-audit — DICT gaps closed, stale keys aligned', () => {
  it.each([
    "'فتح مركز الإشعارات':'Open the notifications centre'",
    "'عدد الأشخاص أكبر من سعة الطاولة':'The number of people is greater than the table capacity'",
    "'اتمسحت النسخة ونسختها الخارجية.':'The backup and its offsite copy were deleted.'",
    "'آخر دفعة استيراد اتتراجع عنها واتمسحت منتجاتها — مفيش دفعة قائمة للتراجع.'",
  ])('entry present: %s', (entry) => {
    expect(html).toContain(entry);
  });
  it('DICT keys match the exact strings the code emits', () => {
    expect(html).toContain('عملية قديمة بنفسك، اتأكد الأول');
    expect(html).not.toContain('عملية قديمة يدويًا، اتأكد الأول');
    expect(html).toContain(
      'هيتنقل بعد 7 أيام لو ما اعترضش.":"The number is registered',
    );
    expect(html).not.toContain(
      'هيتنقل بعد ٧ أيام لو ما اعترضش.":"The number is registered',
    );
  });
});

describe('stage6-frontend-audit — meta CSP mirrors _headers', () => {
  it('upgrade-insecure-requests present in meta like _headers (jest-triage union drift)', () => {
    const meta = html.match(
      /http-equiv="Content-Security-Policy" content="([^"]*)"/,
    );
    expect(meta?.[1]).toContain('upgrade-insecure-requests');
  });
});
