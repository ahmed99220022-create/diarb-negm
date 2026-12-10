// جولة 4 — إصلاح عوائق الإتاحة السبعة (A1..A7) من تدقيق
// accessibility-rtl-audit.md: فحص واجهة ثابت + سلوك مستخرج + حساب
// تباين WCAG من قيم CSS الفعلية. بلا DB/HTTP — يقرأ
// frontend/index.html فقط، ويحافظ على كتل السكربت 40 وRTL.
import * as fs from 'fs';
import * as path from 'path';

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
const rootVars = varsOf(extract(/:root\{[\s\S]*?\n {6}\}/));
const darkMediaVars = varsOf(
  extract(/@media \(prefers-color-scheme: dark\)\{\s*:root\{[\s\S]*?\n {8}\}/),
);
const darkExplicitVars = varsOf(
  extract(/html\[data-theme="dark"\]\{[\s\S]*?\n {6}\}/),
);
const lightExplicitVars = varsOf(
  extract(/html\[data-theme="light"\]\{[\s\S]*?\n {6}\}/),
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
    expect(html).toContain('.btn-soft{background:var(--green-50);color:var(--link)');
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
    expect(html).toContain("event.stopPropagation();adClick(\\''+a.id+'\\')");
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
    expect(html).toContain('dnSetBackgroundInert(false)');
    expect(html).toContain("if(ev.key === 'Tab' && mz && mz.innerHTML)");
    expect(html).toContain('dnFocusableIn(document.getElementById(\'toastZone\'))');
    // إعادة فتح حوار من داخل حوار لا تسرق عنصر الفتح الأصلي
    expect(html).toContain('!(__mz0 && __mz0.contains(__ae))');
  });
  it('splash: aria-modal, inert background, Escape enters, focus to start then main', () => {
    expect(html).toContain(
      '<div id="splash" role="dialog" aria-modal="true" aria-label="شاشة افتتاحية">',
    );
    expect(html).toContain('splashBgInert(true)');
    expect(html).toContain('splashBgInert(false)');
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
      const dnTrapTab = new Function(
        'document',
        'dnFocusableIn',
        `${src}; return dnTrapTab;`,
      )({ activeElement: active }, () => list);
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
      '.switch input:focus-visible + .tr{outline:3px solid var(--gold);outline-offset:2px}',
    );
    expect(html).toContain('.switch .tr{position:absolute;inset-inline:0;top:50%;height:27px;');
  });
});

describe('R4 accessibility A6 — field errors linked, required where starred', () => {
  it('register/login/change-password/ad-pay fields are required + described', () => {
    for (const id of [
      'rg-name', 'rg-email', 'rg-phone', 'rg-pass',
      'lg-email', 'lg-pass',
      'cp-old', 'cp-new', 'cp-new2',
      'ar-title', 'ca-title',
    ]) {
      expect(html).toContain(`id="${id}" required aria-describedby="${id}-err"`);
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
      "dnFieldError('rg-name'", "dnFieldError('rg-email'",
      "dnFieldError('rg-phone'", "dnFieldError('rg-pass'",
      "dnFieldError('lg-email'", "dnFieldError('lg-pass'",
      "dnFieldError(pfx+'-method'", "dnFieldError(pfx+'-receipt'",
      "dnFieldError('ar-title'", "dnFieldError('ca-title'",
    ]) {
      expect(html).toContain(call);
    }
    expect(html).toContain("el.setAttribute('aria-invalid','true')");
    expect(html).toContain("t.getAttribute('aria-invalid') === 'true') dnClearFieldError(t)");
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
    const dnFieldError = new Function(
      'document',
      'toast',
      `${src}; return dnFieldError;`,
    )(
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
      'rec-name', 'rec-vendor', 'rec-day', 'rec-time',
      'rec-addr', 'rec-dtype', 'rec-pay',
    ]) {
      expect(html).toContain(`<label for="${id}">`);
    }
  });
  it('delivery code and order chat inputs are named', () => {
    expect(html).toContain('aria-label="كود تأكيد التسليم (6 أرقام)"');
    expect(html).toContain(`aria-label="اكتب رسالة إلى '+esc(other)+'"`);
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
  it('40 script blocks, Arabic RTL document', () => {
    expect((html.match(/<\/script>/g) || []).length).toBe(40);
    expect(html).toContain('<html lang="ar" dir="rtl">');
  });
});
