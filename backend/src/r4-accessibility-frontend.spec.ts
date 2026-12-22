// جولة 4 — إصلاح عوائق الإتاحة السبعة (A1..A7) من تدقيق
// accessibility-rtl-audit.md: فحص واجهة ثابت + سلوك مستخرج + حساب
// تباين WCAG من قيم CSS الفعلية. بلا DB/HTTP — يقرأ
// frontend/index.html فقط، ويحافظ على كتل السكربت 40 وRTL.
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

// ---------- تباين WCAG من متغيرات CSS الفعلية ----------
function varsOf(block: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /--([a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{6})/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(block))) out[m[1]] = m[2].toLowerCase();
  return out;
}
const rootVars = varsOf(extract(/:root\{[\s\S]*?\n {2}\}/));
const darkMediaVars = varsOf(
  extract(/@media \(prefers-color-scheme: dark\)\{\s*:root\{[\s\S]*?\n {4}\}/),
);
const darkExplicitVars = varsOf(
  extract(/html\[data-theme="dark"\]\{[\s\S]*?\n {2}\}/),
);
const lightExplicitVars = varsOf(
  extract(/html\[data-theme="light"\]\{[\s\S]*?\n {2}\}/),
);
const darkEffective = { ...rootVars, ...darkMediaVars };
const darkExplicitEffective = { ...rootVars, ...darkExplicitVars };
// مظهر فاتح صريح فوق نظام داكن: قيم الفاتح يجب أن تتغلّب على الداكن.
const lightOverDarkSystem = { ...darkEffective, ...lightExplicitVars };

function luminance(hex: string): number {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const lin = c.map((x) =>
    x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4),
  );
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}
function contrast(a: string, b: string): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

describe('R4 accessibility A4 — contrast >= 4.5:1 for status/link text', () => {
  const pairs: Array<[string, string]> = [
    ['danger', 'danger-bg'],
    ['warn', 'warn-bg'],
    ['ok', 'ok-bg'],
    ['info', 'info-bg'],
    ['danger', 'surface'],
    ['warn', 'surface'],
    ['ok', 'surface'],
    ['info', 'surface'],
    ['warn', 'gold-bg'], // .demo-badge
    ['link', 'surface'],
    ['link', 'bg'],
    ['link', 'green-50'], // .btn-soft / .sheet-back / .cart-btn
  ];
  it.each([
    ['dark (system)', darkEffective],
    ['dark (explicit)', darkExplicitEffective],
    ['light', rootVars],
    ['light explicit over dark system', lightOverDarkSystem],
  ])('%s: every status/link pair passes', (_name, vars) => {
    for (const [fg, bg] of pairs) {
      expect(vars[fg]).toBeTruthy();
      expect(vars[bg]).toBeTruthy();
      expect(contrast(vars[fg], vars[bg])).toBeGreaterThanOrEqual(4.5);
    }
  });
  it('links use the theme-aware --link colour', () => {
    expect(html).toContain('a{color:var(--link)}');
    expect(html).toContain(
      '.btn-soft{background:var(--green-50);color:var(--link)',
    );
  });
});

describe('R4 accessibility A1 — Excel file picker keyboard reachable', () => {
  it('real button triggers the hidden input (image-upload pattern)', () => {
    expect(html).toContain(
      `<button class="btn btn-ghost" type="button" id="pf-import-btn" onclick="document.getElementById(\\'pf-import-file\\').click()">اختر ملف Excel أو CSV</button>`,
    );
    expect(html).not.toContain(
      '<label class="btn btn-ghost" style="cursor:pointer">اختر ملف Excel أو CSV<input id="pf-import-file"',
    );
  });
  it('chosen filename is announced and no-file error refocuses the button', () => {
    expect(html).toContain('id="pf-import-filename" aria-live="polite"');
    expect(html).toContain("document.getElementById('pf-import-btn')");
  });
});

describe('R4 accessibility A2 — keyboard alternative for ad card + order badge', () => {
  it('ad card carries a real open button with the ad title as its name', () => {
    expect(html).toContain('aria-label="فتح الإعلان: ');
    expect(html).toContain(
      "event.stopPropagation();adClick(\\''+escJs(a.id)+'\\')",
    );
    expect(html).toContain('>فتح الإعلان</button>');
  });
  it('order badge is a button, not a click-only span', () => {
    expect(html).toContain(
      `<button type="button" class="demo-badge" style="cursor:pointer;font-family:inherit" title="فتح الطلب" aria-label="فتح الطلب `,
    );
    expect(html).not.toContain(
      '<span class="demo-badge" style="cursor:pointer" title="فتح الطلب" onclick="w4OpsShowOrder(',
    );
  });
});

describe('R4 accessibility A3 — focus trap, Escape, focus restore', () => {
  it('modal: background inert on open, removed on close, Tab trapped', () => {
    expect(html).toContain('dnSetBackgroundInert(true)');
    expect(html).toContain('dnRefreshBackgroundInert()');
    expect(html).toContain("if(ev.key === 'Tab' && mz && mz.innerHTML)");
    expect(html).toContain(
      "dnFocusableIn(document.getElementById('toastZone'))",
    );
    // إعادة فتح حوار من داخل حوار لا تسرق عنصر الفتح الأصلي
    expect(html).toContain('!(mz0 && mz0.contains(__ae))'); // U-03 reopen keeps opener
  });
  it('splash: aria-modal, inert background, Escape enters, focus to start then main', () => {
    expect(html).toContain(
      '<div id="splash" role="dialog" aria-modal="true" aria-label="شاشة افتتاحية">',
    );
    expect(html).toContain('splashBgInert(true)');
    expect(html).toContain('splashBgInert(!!(mz0 && mz0.innerHTML));');
    expect(html).toContain("document.getElementById('splashStartBtn')");
    expect(html).toContain("app.setAttribute('tabindex','-1')");
  });

  it('dnTrapTab wraps at both ends and pulls stray focus back in', () => {
    const src = extract(/function dnTrapTab\(ev, container\)\{[\s\S]*?\n\}/);
    const focused: string[] = [];
    const mk = (id: string) => ({
      id,
      focus() {
        focused.push(id);
      },
    });
    const list = [mk('a'), mk('b'), mk('c')];
    const run = (active: unknown, shiftKey: boolean) => {
      let prevented = false;
      type Focusable = { id: string; focus: () => void };
      const factory = vm.compileFunction(`${src}; return dnTrapTab;`, [
        'document',
        'dnFocusableIn',
      ]) as unknown as (
        doc: { activeElement: unknown },
        focusableIn: () => Focusable[],
      ) => (
        ev: { shiftKey: boolean; preventDefault: () => void },
        container: Focusable[],
      ) => void;
      const dnTrapTab = factory({ activeElement: active }, () => list);
      dnTrapTab({ shiftKey, preventDefault: () => (prevented = true) }, list);
      return prevented;
    };
    expect(run(list[2], false)).toBe(true);
    expect(focused).toEqual(['a']);
    expect(run(list[0], true)).toBe(true);
    expect(focused).toEqual(['a', 'c']);
    expect(run({ id: 'outside' }, false)).toBe(true);
    expect(focused).toEqual(['a', 'c', 'a']);
    expect(run(list[1], false)).toBe(false); // وسط القائمة: Tab طبيعي
  });
});

describe('R4 accessibility A5 — switch focus ring + 44px target', () => {
  it('switch is 44px tall with a visible focus ring on the track', () => {
    expect(html).toContain('.switch{position:relative;width:48px;height:44px;');
    expect(html).toContain(
      '.switch input:focus-visible + .tr{outline:3px solid var(--green-600);outline-offset:2px}',
    );
    expect(html).toContain(
      '.switch .tr{position:absolute;inset-inline:0;top:50%;height:27px;',
    );
  });
});

describe('R4 accessibility A6 — field errors linked, required where starred', () => {
  it('register/login/change-password/ad-pay fields are required + described', () => {
    for (const id of [
      'rg-name',
      'rg-email',
      'rg-phone',
      'rg-pass',
      'lg-email',
      'lg-pass',
      'cp-old',
      'cp-new',
      'cp-new2',
      'ar-title',
      'ca-title',
    ]) {
      expect(html).toContain(
        `id="${id}" required aria-describedby="${id}-err"`,
      );
      expect(html).toContain(`id="${id}-err"`);
    }
    expect(html).toContain(
      `id="'+pfx+'-method" required aria-describedby="'+pfx+'-method-err"`,
    );
    expect(html).toContain(
      `id="'+pfx+'-receipt" required aria-describedby="'+pfx+'-receipt-err"`,
    );
    for (const id of ['ar-type', 'ca-type']) {
      expect(html).toContain(`<select id="${id}" required>`);
    }
  });
  it('validation routes through dnFieldError (focus + aria-invalid)', () => {
    for (const call of [
      "dnFieldError('rg-name'",
      "dnFieldError('rg-email'",
      "dnFieldError('rg-phone'",
      "dnFieldError('rg-pass'",
      "dnFieldError('lg-email'",
      "dnFieldError('lg-pass'",
      "dnFieldError(pfx+'-method'",
      "dnFieldError(pfx+'-receipt'",
      "dnFieldError('ar-title'",
      "dnFieldError('ca-title'",
    ]) {
      expect(html).toContain(call);
    }
    expect(html).toContain("el.setAttribute('aria-invalid','true')");
    expect(html).toContain(
      "t.getAttribute('aria-invalid') === 'true') dnClearFieldError(t)",
    );
  });

  it('dnFieldError sets invalid + describedby + message + focus', () => {
    const src = extract(/function dnFieldError\(id, msg\)\{[\s\S]*?\n\}/);
    const attrs: Record<string, string> = {};
    let focused = false;
    const err = { id: 'rg-email-err', className: '', textContent: '' };
    const el = {
      id: 'rg-email',
      parentNode: null,
      getAttribute: (k: string) => attrs[k] ?? null,
      setAttribute: (k: string, v: string) => (attrs[k] = v),
      focus: () => (focused = true),
    };
    const toasts: unknown[] = [];
    const factory = vm.compileFunction(`${src}; return dnFieldError;`, [
      'document',
      'toast',
    ]) as unknown as (
      doc: {
        getElementById: (id: string) => unknown;
        createElement: () => unknown;
      },
      toast: (msg: string, isErr: boolean) => number,
    ) => (id: string, msg: string) => boolean;
    const dnFieldError = factory(
      {
        getElementById: (id: string) =>
          id === 'rg-email' ? el : id === 'rg-email-err' ? err : null,
        createElement: () => ({ ...err }),
      },
      (msg: string, isErr: boolean) => toasts.push([msg, isErr]),
    );
    expect(dnFieldError('rg-email', 'أدخل إيميلًا صحيحًا.')).toBe(false);
    expect(attrs['aria-invalid']).toBe('true');
    expect(attrs['aria-describedby']).toBe('rg-email-err');
    expect(err.textContent).toBe('أدخل إيميلًا صحيحًا.');
    expect(focused).toBe(true);
    expect(toasts).toEqual([['أدخل إيميلًا صحيحًا.', true]]);
  });
});

describe('R4 accessibility A7 — programmatic labels on money/recurring/code/chat/matrix', () => {
  it('vendor payment fields name method + field', () => {
    expect(html).toContain(`aria-label="' + esc(m.label) + ' — رقم التحويل"`);
    expect(html).toContain(
      `aria-label="' + esc(m.label) + ' — اسم صاحب الحساب كما يظهر عند الدفع"`,
    );
    expect(html).toContain('aria-label="تحويل بنكي — اسم البنك"');
  });
  it('recurring-order labels are bound with for=', () => {
    for (const id of [
      'rec-name',
      'rec-vendor',
      'rec-day',
      'rec-time',
      'rec-addr',
      'rec-dtype',
      'rec-pay',
    ]) {
      expect(html).toContain(`<label for="${id}">`);
    }
  });
  it('delivery code and order chat inputs are named', () => {
    expect(html).toContain('aria-label="كود تأكيد التسليم (6 أرقام)"');
    expect(html).toContain("esc(dnPickContent('اكتب رسالة إلى ' + other"); // ADV5 EN surface
  });
  it('fee matrix cells and delete buttons name the zone pair; table captioned', () => {
    expect(html).toContain(
      `aria-label="رسم التوصيل من '+esc(w3MatrixZoneName(o))+' إلى '+esc(w3MatrixZoneName(d))+' (جنيه)"`,
    );
    expect(html).toContain(
      `aria-label="إلغاء السعر الصريح من '+esc(w3MatrixZoneName(o))+' إلى '+esc(w3MatrixZoneName(d))+'"`,
    );
    expect(html).toContain('<caption class="small muted"');
    expect(html).toContain('<th scope="col"');
    expect(html).toContain('<th scope="row"');
  });
});

describe('R4 accessibility — invariants kept', () => {
  it('43 script blocks, Arabic RTL document', () => {
    // 41 + AR/EN switch head script + i18n engine block (2026-12-15)
    expect((html.match(/<\/script>/g) || []).length).toBe(45); // merge re-sum 2026-12-15: +content-i18n block, one engine
    expect(html).toContain('<html lang="ar" dir="rtl">');
  });
});

// ---------- دلتا المراجعة: D434 + بقايا D439 + طيّ المقترحات ----------
describe('R4-D434 delta — splash Escape respects the boot gate', () => {
  it('Escape enters only when start is visible and enabled (ready)', () => {
    expect(html).toContain(
      "var ready = !!(btn && !btn.disabled && btn.style.display !== 'none'",
    );
    expect(html).toContain('if(ready){ hideSplash();');
    // أثناء loading/error/الاسترداد: التركيز لزر إعادة المحاولة/الاسترداد، لا إخفاء
    expect(html).toContain(
      "var rec = document.getElementById('dnHealBtn') || s.querySelector('#splashBoot button');",
    );
    expect(html).not.toContain(
      "if(ev.key === 'Escape'){ ev.preventDefault(); hideSplash();",
    );
  });
  it('modal above splash owns Escape; only the real start button hides splash on click', () => {
    expect(html).toContain('if(mzE && mzE.innerHTML) return;');
    expect(html).toContain(
      "if(!startBtn && n.id === 'splashStartBtn') startBtn = n;",
    );
    expect(html).not.toContain(
      "n.classList.contains('splash-btn')) startBtn = n",
    );
  });
  it('recovery and retry buttons receive focus when injected', () => {
    expect(html).toContain(
      "splashBgInert(true);\n  var hb = document.getElementById('dnHealBtn');",
    );
    expect(html).toContain('if(hb) try{ hb.focus({preventScroll:true}); }');
    expect(html).toContain(
      "var rb = box ? box.querySelector('button') : null;",
    );
    expect(html).toContain('rb.focus({preventScroll:true})');
  });
  it('inert is recomputed from splash/modal state, never blindly cleared', () => {
    const src = extract(/function dnRefreshBackgroundInert\(\)\{[\s\S]*?\n\}/);
    const calls: boolean[] = [];
    const mk = (splashHide: boolean, modalHtml: string) =>
      (
        vm.compileFunction(`${src}; return dnRefreshBackgroundInert;`, [
          'document',
          'dnSetBackgroundInert',
        ]) as unknown as (
          doc: { getElementById: (id: string) => unknown },
          setInert: (on: boolean) => number,
        ) => () => void
      )(
        {
          getElementById: (id: string) =>
            id === 'splash'
              ? { classList: { contains: () => splashHide } }
              : { innerHTML: modalHtml },
        },
        (on: boolean) => calls.push(on),
      )();
    mk(false, ''); // افتتاح ظاهر
    mk(true, '<div class="overlay"></div>'); // حوار مفتوح
    mk(true, ''); // لا شيء
    expect(calls).toEqual([true, true, false]);
    expect(html).toContain('splashBgInert(!!(mz0 && mz0.innerHTML));');
  });
});

describe('R4-D439-1/9 — qty and star buttons have programmatic names', () => {
  it('no −/+ button without aria-label anywhere', () => {
    const btns = html.match(/<button[^>]*>[−+]<\/button>/g) || [];
    expect(btns.length).toBeGreaterThanOrEqual(8);
    for (const b of btns) expect(b).toContain('aria-label=');
    expect(html).toContain('aria-label="تقليل كمية \'+esc(l.name)+\'"');
    expect(html).toContain('aria-label="زيادة كمية \'+esc(l.name)+\'"');
  });
  it('favourite stars (vendor/category/product) carry aria-label with the name', () => {
    expect(html).toContain(
      "aria-label=\"'+(_fav?'إزالة من المفضلة: ':'إضافة إلى المفضلة: ')+esc(b.name)+'\"",
    );
    expect(html).toContain('esc(c.name)+\'" onclick="toggleFavCat(');
    expect(html).toContain(
      "aria-label=\"'+(_pfav?'إزالة من المفضلة: ':'إضافة إلى المفضلة: ')+esc(p.name)+'\"",
    );
  });
});

describe('R4-D439-2 + D436 fold — focus indicators >= 3:1', () => {
  it('search box and fields get a visible focus ring; switch ring strengthened', () => {
    // الافتراضي أخضر (صفحتا البحث على خلفية فاتحة/داكنة)، والذهبي داخل
    // hero الداكنة فقط — الذهبي على الفاتح 2.45:1 دون عتبة 3:1 (D439-2).
    expect(html).toContain(
      '.search-box:focus-within{outline:3px solid var(--green-600);outline-offset:2px}',
    );
    expect(html).toContain(
      '.hero .search-box:focus-within{outline:3px solid var(--gold);outline-offset:2px}',
    );
    // لا قاعدة ذهبية غير مقيدة بـhero تعود (غير مسبوقة بـ'.hero ')
    expect(html).not.toMatch(
      /(?<!\.hero )\.search-box:focus-within\{outline:3px solid var\(--gold\)/,
    );
    expect(html).toContain(
      '.field input:focus-visible,.field select:focus-visible,.field textarea:focus-visible{box-shadow:0 0 0 3px var(--green-600)}',
    );
    // green-600 الافتراضي ≥3:1 على خلفيتي صفحتي البحث (فاتح وداكن،
    // صريح ونظام) وعلى سطح الصندوق الأبيض/الداكن
    for (const vars of [rootVars, lightOverDarkSystem]) {
      expect(contrast(vars['green-600'], vars['bg'])).toBeGreaterThanOrEqual(3);
      expect(
        contrast(vars['green-600'], vars['surface']),
      ).toBeGreaterThanOrEqual(3);
    }
    for (const vars of [darkEffective, darkExplicitEffective]) {
      expect(contrast(vars['green-600'], vars['bg'])).toBeGreaterThanOrEqual(3);
      expect(
        contrast(vars['green-600'], vars['surface']),
      ).toBeGreaterThanOrEqual(3);
    }
    // الذهبي داخل hero ≥3:1 على طرفي تدرّجها (green-800 إلى green-950)
    expect(
      contrast(rootVars['gold'], rootVars['green-950']),
    ).toBeGreaterThanOrEqual(3);
    expect(
      contrast(rootVars['gold'], rootVars['green-800']),
    ).toBeGreaterThanOrEqual(3);
  });
});

describe('R4-D439-3 — tabs carry aria-current + focus key (mini form)', () => {
  it('every tab-btn template (40) marks the active one and is focus-restorable', () => {
    // 40 = mine 15 + vendor 20 + job 2 + wfin 3 (profile/settings
    // included, CUS-098). The old 41 pin never matched a 41st
    // template; the exact focus-key list below is stronger than a
    // count — a dropped, renamed or aria-less tab fails by name.
    expect((html.match(/class="tab-btn/g) || []).length).toBe(40);
    expect((html.match(/aria-current="true"/g) || []).length).toBe(40);
    const focusKeys = [
      ...html.matchAll(
        /data-focus-key="((?:mine|vendor|job|wfin|admin)-[^"]+)"/g,
      ),
    ].map((m) => m[1]);
    expect(focusKeys).toEqual([
      'mine-orders',
      'mine-favorites',
      'mine-reports',
      'mine-payments',
      'mine-tracking',
      'mine-wallet',
      'mine-loyalty',
      'mine-addresses',
      'mine-baskets',
      'mine-apps',
      'mine-ads',
      'mine-help',
      'mine-join',
      'mine-profile',
      'mine-settings',
      'vendor-products',
      'vendor-orders',
      'vendor-bookings',
      'vendor-payments',
      'vendor-field',
      'vendor-hall',
      'vendor-tables',
      'vendor-doctor',
      'vendor-rx',
      'vendor-jobs',
      'vendor-svc',
      'vendor-svcreq',
      'vendor-sub',
      'vendor-reports',
      'vendor-hours',
      'vendor-paydetails',
      'vendor-ads',
      'vendor-team',
      'vendor-customers',
      'vendor-offers',
      'job-offers',
      'job-seek',
      'wfin-courier-all',
      'wfin-courier-active',
      'wfin-courier-done',
    ]);
    expect(html).not.toContain('role="tab"'); // لا دلالة تبويب كاملة بلا tabpanel
  });
});

describe('R4-D439-4 — render focus: aria-live off #app, staged restore', () => {
  it('#app no longer announces whole re-renders; toast live region stays', () => {
    // audit-ui: tabindex=-1 + aria-label (skip-link target); still NO aria-live on #app.
    expect(html).toContain(
      '<main class="wrap" id="app" tabindex="-1" aria-label="محتوى المنصة"></main>',
    );
    expect(html).not.toContain('id="app" aria-live');
    expect(html).toContain('id="toastZone" aria-live="polite"');
  });
  it('capture/restore: key restore, h1 on page change, never while typing/modal/splash', () => {
    const cap = extract(/function dnCaptureRenderFocus\(app\)\{[\s\S]*?\n\}/);
    const res = extract(
      /function dnRestoreRenderFocus\(app, saved, pageChanged\)\{[\s\S]*?\n\}/,
    );
    const focused: string[] = [];
    const tabEl = { focus: () => focused.push('tab') };
    const h1El = {
      attrs: {} as Record<string, string>,
      setAttribute(
        this: { attrs: Record<string, string> },
        k: string,
        v: string,
      ) {
        this.attrs[k] = v;
      },
      focus: () => focused.push('h1'),
    };
    const app = {
      contains: (el: unknown) => !!(el as { inside?: boolean })?.inside,
      querySelector: (sel: string) =>
        sel.includes('data-focus-key') ? tabEl : h1El,
    };
    type FocusFns = {
      dnCaptureRenderFocus: (app: unknown) => unknown;
      dnRestoreRenderFocus: (
        app: unknown,
        saved: unknown,
        pageChanged: boolean,
      ) => void;
    };
    const run = (doc: unknown, saved: unknown, pageChanged: boolean) =>
      (
        vm.compileFunction(
          `${cap}\n${res}; return {dnCaptureRenderFocus, dnRestoreRenderFocus};`,
          ['document'],
        ) as unknown as (doc: unknown) => FocusFns
      )(doc).dnRestoreRenderFocus(app, saved, pageChanged);
    const clearDoc = {
      activeElement: { tagName: 'BODY' },
      getElementById: (id: string) =>
        id === 'splash'
          ? { classList: { contains: () => true } }
          : { innerHTML: '' },
    };
    run(clearDoc, { key: 'mine-orders', typing: false }, false);
    expect(focused).toEqual(['tab']); // استعادة موضعية بالتبويب
    run(clearDoc, null, true);
    expect(focused).toEqual(['tab', 'h1']); // تنقّل كبير -> عنوان القسم
    expect(h1El.attrs['tabindex']).toBe('-1');
    run(clearDoc, { key: null, typing: true }, true);
    expect(focused).toEqual(['tab', 'h1']); // كتابة جارية: لا سرقة
    run(clearDoc, null, false);
    expect(focused).toEqual(['tab', 'h1']); // polling بنفس الصفحة: لا شيء
    const modalDoc = {
      activeElement: { tagName: 'BODY' },
      getElementById: (id: string) =>
        id === 'splash'
          ? { classList: { contains: () => true } }
          : { innerHTML: '<div class="overlay"></div>' },
    };
    run(modalDoc, { key: 'mine-orders', typing: false }, true);
    expect(focused).toEqual(['tab', 'h1']); // حوار مفتوح: التركيز له
    // capture: داخل #app بمفتاح أو أثناء كتابة بس
    const capture = (ae: unknown) =>
      (
        vm.compileFunction(`${cap}; return dnCaptureRenderFocus;`, [
          'document',
        ]) as unknown as (doc: {
          activeElement: unknown;
        }) => (app: unknown) => unknown
      )({ activeElement: ae })(app);
    expect(
      capture({
        inside: true,
        tagName: 'BUTTON',
        getAttribute: () => 'vendor-orders',
      }),
    ).toEqual({ key: 'vendor-orders', typing: false });
    expect(
      capture({ inside: true, tagName: 'INPUT', getAttribute: () => null }),
    ).toEqual({ key: null, typing: true });
    expect(
      capture({ inside: true, tagName: 'BUTTON', getAttribute: () => null }),
    ).toBeNull();
    expect(
      capture({ inside: false, tagName: 'INPUT', getAttribute: () => null }),
    ).toBeNull();
  });
});

describe('R4-D439-5 — Enter inside dialogs, ambiguity-guarded', () => {
  it('same handler bound to #app and #modalZone', () => {
    expect(html).toContain(
      "document.getElementById('app').addEventListener('keydown', w14EnterHandler);",
    );
    expect(html).toContain(
      "__mzEnter.addEventListener('keydown', w14EnterHandler);",
    );
    expect(html).toContain('if(cands.length !== 1) return;'); // U-10: unique explicit action everywhere
  });
  it('handler behaviour: modal single action fires once, ambiguity/inline/checkbox skip', () => {
    const src = extract(/var w14EnterHandler = function\(ev\)\{[\s\S]*?\n \};/);
    const mkBtn = (enterAction = false) => ({
      disabled: false,
      clicks: 0,
      getClientRects: () => [1],
      getAttribute: (k: string) =>
        k === 'data-enter-action' && enterAction ? '' : null,
      click(this: { clicks: number }) {
        this.clicks++;
      },
    });
    const run = (opts: {
      inModal: boolean;
      cands: ReturnType<typeof mkBtn>[];
      type?: string;
      onkeydown?: string | null;
    }) => {
      // U-10: the real selector only returns [data-enter-action] buttons
      const scope = {
        querySelectorAll: (sel: string) =>
          sel.includes('data-enter-action')
            ? opts.cands.filter(
                (b) => b.getAttribute('data-enter-action') !== null,
              )
            : opts.cands,
      };
      const target = {
        tagName: 'INPUT',
        type: opts.type || 'text',
        form: null,
        getAttribute: (k: string) =>
          k === 'onkeydown' ? (opts.onkeydown ?? null) : null,
        closest: (sel: string) =>
          sel === '#modalZone' ? (opts.inModal ? {} : null) : scope,
      };
      let prevented = false;
      const handler = (
        vm.compileFunction(`${src}; return w14EnterHandler;`, [
          'document',
        ]) as unknown as (doc: {
          getElementById: () => unknown;
        }) => (ev: unknown) => void
      )({ getElementById: () => scope });
      handler({
        key: 'Enter',
        defaultPrevented: false,
        target,
        preventDefault: () => (prevented = true),
      });
      return prevented;
    };
    const one = [mkBtn(true)];
    expect(run({ inModal: true, cands: one })).toBe(true);
    expect(one[0].clicks).toBe(1); // نموذج حوار: إرسال مرة واحدة
    const plain = [mkBtn()];
    expect(run({ inModal: true, cands: plain })).toBe(false);
    expect(plain[0].clicks).toBe(0); // U-10: زر أخضر غير صريح لا يُفعَّل
    const two = [mkBtn(true), mkBtn(true)];
    expect(run({ inModal: true, cands: two })).toBe(false);
    expect(two[0].clicks + two[1].clicks).toBe(0); // غموض في الحوار: لا فعل
    const appTwo = [mkBtn(), mkBtn(true)];
    expect(run({ inModal: false, cands: appTwo })).toBe(true);
    expect(appTwo[1].clicks).toBe(1); // #app: الصريح الوحيد بس
    expect(appTwo[0].clicks).toBe(0);
    const appPlain = [mkBtn(), mkBtn()];
    expect(run({ inModal: false, cands: appPlain })).toBe(false);
    expect(appPlain[0].clicks + appPlain[1].clicks).toBe(0); // U-10 خارج الحوار كمان
    const inline = [mkBtn()];
    expect(
      run({
        inModal: true,
        cands: inline,
        onkeydown: "if(event.key==='Enter')asstSend()",
      }),
    ).toBe(false);
    expect(inline[0].clicks).toBe(0); // المساعد/البحث بمعالج مضمّن يُتخطى
    const cb = [mkBtn()];
    expect(run({ inModal: true, cands: cb, type: 'checkbox' })).toBe(false);
    expect(cb[0].clicks).toBe(0);
  });
});

describe('R4-D439-6 — data tables captioned, column headers scoped', () => {
  it('44 tables, 44 captions, every th scoped (+excel preview +permissions preview, merge 2026-12-15)', () => {
    expect((html.match(/<table(?=[ >])/g) || []).length).toBe(44);
    expect((html.match(/<caption/g) || []).length).toBe(44);
    const ths = (html.match(/<th(?=[ >])/g) || []).length;
    const scoped = (html.match(/<th scope="(?:col|row)"/g) || []).length;
    expect(ths).toBeGreaterThan(200);
    expect(scoped).toBe(ths);
  });
});

describe('R4-D439-7 — standalone perm checkboxes enlarged, label-wrapped untouched', () => {
  it('table-cell checkboxes 22px + cell padding; wrapped ones keep 17px', () => {
    expect(
      (
        html.match(
          /width:22px;height:22px;accent-color:var\(--link\);min-height:0;cursor:pointer/g,
        ) || []
      ).length,
    ).toBe(2);
    expect(
      (html.match(/<td style="padding:10px"><input type="checkbox"/g) || [])
        .length,
    ).toBe(0); // U-19: both renderers label-wrap a 44px target now
    expect(
      (
        html.match(
          /min-(?:width|height):44px;min-(?:height|width):44px;cursor:pointer"><input type="checkbox"/g,
        ) || []
      ).length,
    ).toBeGreaterThanOrEqual(2);
    expect(html).toContain(
      'style="width:17px;height:17px;accent-color:var(--link)"',
    );
  });
});

describe('R4-D439-8 — phone display LTR-isolated', () => {
  it('remaining esc(phone) sites are option/value/href/already-isolated only', () => {
    const lines = html
      .split('\n')
      // ADV5: dnPickContent prose mentioning phone numbers is
      // not a phone-number display site.
      .filter(
        (l) =>
          /esc\([^)]*(phone|contact)/.test(l) && !l.includes('dnPickContent'),
      );
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) {
      expect(l).toMatch(/<option|value=|dir="ltr"|contactTitle|href="tel:/);
    }
    expect(html).toContain("icon('tel')+ltr(b.phone)");
    expect(html).toContain("ltr(it.customerPhone)+'</a>'");
  });
});

describe('R4 folds — D435 ad pill contrast, D437 rg-code', () => {
  it('sponsored/ad-type pill uses theme warn pair (>= 4.5 both themes)', () => {
    expect(html).not.toContain('background:#f3e5b8;color:#8a6d1f');
    expect(
      (
        html.match(
          /class="pill" style="background:var\(--warn-bg\);color:var\(--warn\)"/g,
        ) || []
      ).length,
    ).toBe(3);
    expect(
      contrast(rootVars['warn'], rootVars['warn-bg']),
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrast(darkEffective['warn'], darkEffective['warn-bg']),
    ).toBeGreaterThanOrEqual(4.5);
  });
  it('rg-code required + described + field-error focus like other starred fields', () => {
    expect(html).toContain(
      'id="rg-code" required aria-describedby="rg-code-err"',
    );
    expect(html).toContain('id="rg-code-err"');
    expect(html).toContain("dnFieldError('rg-code', 'أدخل كود التفعيل.');");
  });
});

// ---------- BATCH4-OUTLINE-20261217: لا outline حول عنوان مركّز برمجيًا ----------
// CUS-023/026/029 (وكل الشاشات عمليًا): dnRestoreRenderFocus بيركّز h1
// بـtabindex="-1" عند كل تنقّل، والقاعدتان العامتان
// (:focus-visible و[tabindex]:focus-visible) كانتا بترسما حوله outline
// بنفسجي (--green-600). الإصلاح: مؤشر التركيز للعناصر التفاعلية بس،
// وهدف التركيز البرمجي غير التفاعلي بلا outline إطلاقًا.
describe('BATCH4-OUTLINE — programmatic heading focus paints no outline', () => {
  const GOLD_RULE =
    'a:focus-visible,button:focus-visible,input:focus-visible,select:focus-visible,textarea:focus-visible,summary:focus-visible,[role="button"]:focus-visible,[tabindex]:not([tabindex="-1"]):focus-visible{outline:3px solid var(--gold);outline-offset:2px}';
  const GREEN_RULE =
    'button:focus-visible,a:focus-visible,summary:focus-visible,[role="button"]:focus-visible,[tabindex]:not([tabindex="-1"]):focus-visible{outline:3px solid var(--green-600);outline-offset:2px}';
  const SUPPRESS_RULE =
    '[tabindex="-1"]:not(a):not(button):not(input):not(select):not(textarea):not(summary):not([role="button"]):focus{outline:none}';

  it('no bare :focus-visible or unqualified [tabindex]:focus-visible rule remains', () => {
    // القاعدة العامة القديمة (كانت تلتقط h1/#app المركّزين برمجيًا)
    expect(html).not.toMatch(/(^|\n)\s*:focus-visible\{outline/);
    expect(html).not.toContain('[tabindex]:focus-visible');
  });

  it('interactive elements keep a clear focus-visible ring', () => {
    expect(html).toContain(GOLD_RULE);
    expect(html).toContain(GREEN_RULE);
    // كل عنصر تفاعلي مذكور صراحة في قاعدة التركيز
    for (const sel of [
      'a:focus-visible',
      'button:focus-visible',
      'input:focus-visible',
      'select:focus-visible',
      'textarea:focus-visible',
      '[tabindex]:not([tabindex="-1"]):focus-visible',
    ]) {
      expect(GOLD_RULE).toContain(sel);
    }
    // حقول .field تحتفظ بحلقتها الخاصة فوق ذلك
    expect(html).toContain(
      '.field input:focus-visible,.field select:focus-visible,.field textarea:focus-visible{box-shadow:0 0 0 3px var(--green-600)}',
    );
  });

  it('non-interactive tabindex="-1" targets get outline:none, interactive ones excluded', () => {
    expect(html).toContain(SUPPRESS_RULE);
    for (const tag of [
      'a',
      'button',
      'input',
      'select',
      'textarea',
      'summary',
    ]) {
      expect(SUPPRESS_RULE).toContain(`:not(${tag})`);
    }
    expect(SUPPRESS_RULE).toContain(':not([role="button"])');
    // قاعدة الإلغاء بعد قاعدتي الحلقة حتى تتغلّب على أي outline افتراضي
    expect(html.indexOf(SUPPRESS_RULE)).toBeGreaterThan(
      html.indexOf(GREEN_RULE),
    );
    expect(html.indexOf(SUPPRESS_RULE)).toBeGreaterThan(
      html.indexOf(GOLD_RULE),
    );
  });

  it('the programmatic focus sites the rule protects still exist (h1 + #app)', () => {
    // تنقّل كبير -> تركيز عنوان القسم h1 بـtabindex="-1"
    expect(html).toContain(
      "hd.setAttribute('tabindex','-1'); hd.focus({preventScroll:true});",
    );
    // skip-link / ما بعد الافتتاح -> تركيز #app بـtabindex="-1"
    expect(html).toContain(
      '<main class="wrap" id="app" tabindex="-1" aria-label="محتوى المنصة"></main>',
    );
    // لا قاعدة أخرى ترسم outline على h1 أو #app نفسه (داخل <style> بس،
    // بلا التعليقات — نصوص JS فيها h1/outline لأغراض أخرى)
    const css = extract(/<style>[\s\S]*?<\/style>/).replace(
      /\/\*[\s\S]*?\*\//g,
      '',
    );
    expect(css).not.toMatch(/h1[^{]*\{[^}]*outline\s*:\s*(?!none)/);
    expect(css).not.toMatch(/#app:focus[^{]*\{[^}]*outline\s*:\s*(?!none)/);
  });
});
