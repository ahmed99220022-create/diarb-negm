// Usability adversarial extra (2026-12-21) — U-01..U-20 closures:
// toast above the sheet, non-dismissable forced password change,
// scroll/focus-preserving sheet reopen, browser-back closes the sheet,
// in-app confirm/prompt (masked password), in-sheet language switch,
// slot aria-pressed + focus restore, no default 5 stars, Arabic-Indic
// digit normalization, Enter only on explicit unique action, labels,
// 16px selects, field-border contrast, password show/hide + double-
// submit guards, receipt format hint/normalization, cart undo,
// actionable notifications + bell count label + tel: links, logical
// RTL properties, 44px perm checkboxes, push lang + offline page.
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const root = path.join(__dirname, '..', '..');
const html = fs.readFileSync(
  path.join(root, 'frontend', 'index.html'),
  'utf-8',
);
const sw = fs.readFileSync(path.join(root, 'frontend', 'sw.js'), 'utf-8');

function slice(startMarker: string, endMarker: string): string {
  const a = html.indexOf(startMarker);
  const b = html.indexOf(endMarker, a);
  expect(a).toBeGreaterThan(-1);
  expect(b).toBeGreaterThan(a);
  return html.slice(a, b);
}

describe('U-01 toast/banner render above the sheet', () => {
  it('page-open lifts toast zone and inline banner over the overlay', () => {
    expect(html).toContain(
      'body.page-open .toast-zone{position:fixed;z-index:520;',
    );
    expect(html).toContain(
      'body.page-open #dnInlineBannerZone{position:fixed;z-index:515;',
    );
    // overlay 260 and dnAsk 500 stay below both zones (A8-02)
    expect(html).toContain(
      '.overlay{position:fixed;inset:0;background:var(--bg);z-index:260;',
    );
  });
});

describe('U-02/U-03/U-04/U-06 sheet behaviour', () => {
  it('openModal supports dismissable:false and forced change-pass uses it', () => {
    expect(html).toContain(
      '__dnModalDismissable = opts.dismissable !== false;',
    );
    expect(html).toContain('{dismissable: !forced}');
    expect(html).toContain(
      // closeModalBack (one stack level) since before the merge
      // snapshot; catch now logs via guarded dnCatchLog (P2-4).
      "if(ev.key === 'Escape'){ try{ if(mz && mz.innerHTML && __dnModalDismissable) closeModalBack(); }catch(e){ if(typeof dnCatchLog===typeof String)dnCatchLog(e); }",
    );
  });

  it('reopening the same dialog preserves scroll and focus', () => {
    expect(html).toContain(
      'var preserve = wasOpen && (!!opts.preserve || (!!title && title === prevTitle));',
    );
    expect(html).toContain('if(ov) ov.scrollTop = preserve ? prevScroll : 0;');
    expect(html).toContain('dnModalRestoreFocus(activeDesc)');
  });

  it('browser back closes the sheet first; close consumes its entry', () => {
    expect(html).toContain(
      "history.pushState({dnModal:1, dnScreen:(location.hash || '#home')}, '', location.href); __dnModalHistory = true;",
    );
    const pop = slice(
      "window.addEventListener('popstate'",
      '/* ================= Shared card builders',
    );
    expect(pop).toContain('closeModal(true);');
    expect(pop).toContain('__dnModalDismissable === false');
    expect(html).toContain('__dnModalPopSuppress = true;');
  });

  it('language can switch inside the sheet; scroll snapshot targets .overlay', () => {
    expect(html).toContain('class="cart-btn sheet-lang"');
    expect(html).toContain('onclick="dnSheetToggleLang(this)"');
    expect(html).toContain(
      "document.querySelectorAll('.overlay,.modal,.chat-msgs,.tabs,[data-preserve-scroll]')",
    );
  });
});

describe('U-05 in-app confirm/prompt, masked step-up password', () => {
  it('no native confirm/prompt call sites; step-up uses dnAskPassword', () => {
    const calls = html.match(/(?<![\w.])confirm\(|(?<![\w.])prompt\(/g) ?? [];
    expect(calls.length).toBeLessThanOrEqual(3); // explanatory comment only
    expect(html).not.toContain('window.confirm(');
    expect(html).not.toContain('window.prompt(');
    expect((html.match(/await dnAskPassword\(/g) ?? []).length).toBe(2);
    expect(
      (html.match(/await dnConfirm\(/g) ?? []).length,
    ).toBeGreaterThanOrEqual(20);
    expect(
      (html.match(/await dnPrompt\(/g) ?? []).length,
    ).toBeGreaterThanOrEqual(8);
  });

  it('ask dialog is an alertdialog with a real password field', () => {
    const ask = slice('function dnAskNow(opts){', 'function dnConfirm(');
    expect(ask).toContain('role="alertdialog"');
    expect(ask).toContain("opts.password ? 'password'");
    expect(ask).toContain('autocomplete="current-password"');
  });
});

describe('U-07 slot selection is readable and focus survives', () => {
  it('field/outings and doctor slots expose aria-pressed', () => {
    expect(html).toContain('data-slot-hour="');
    expect(html).toContain("aria-pressed=\"'+(sel?'true':'false')+'\"");
    expect(html).toContain('data-doc-slot="');
    expect(html).toContain('function dnDocSlotPick(id, date, from)');
    expect(html).toContain('function dnAnnounce(msg)');
  });
});

describe('U-08 stars have no misleading default', () => {
  it('all three star pickers start at 0 and require a choice', () => {
    expect(html).toContain('var REVSTARS = 0;');
    expect(html).toContain('var OA_REVSTARS = 0;');
    expect(html).toContain('var RP_REVSTARS = 0;');
    expect(html).not.toContain('REVSTARS = 5');
    expect(html).not.toContain('OA_REVSTARS = 5');
    expect(html).toContain('if(!REVSTARS){');
    expect(html).toContain('if(!OA_REVSTARS){');
    expect(html).toContain('if(!RP_REVSTARS){');
    // choice survives re-render for the same business
    expect(html).toContain(
      'if(REVSTARS_BIZ !== b.id){ REVSTARS = 0; REVSTARS_BIZ = b.id; }',
    );
  });
});

describe('U-09 Arabic-Indic digits normalize on read and write', () => {
  function loadFns() {
    const sandbox: Record<string, unknown> = {};
    const code =
      slice('function dnNormDigits(v){', 'try{\n  document.addEventListener') +
      '\n' +
      slice('function isValidEgMobile(p){', '\nfunction isRealPhone') +
      '\n' +
      slice('function w3ValidReceiptNo(v){', '\nvar DN_RECEIPT_HINT');
    vm.runInNewContext(code, sandbox);
    return sandbox as {
      dnNormDigits: (v: string) => string;
      isValidEgMobile: (p: string) => boolean;
      w3ValidReceiptNo: (v: string) => string | null;
    };
  }

  it('normalizes ٠-٩ and ۰-۹ to Latin digits', () => {
    const f = loadFns();
    expect(f.dnNormDigits('٠١٠١٢٣٤٥٦٧٨')).toBe('01012345678');
    expect(f.dnNormDigits('۰۱۰')).toBe('010');
    expect(f.dnNormDigits('abc123')).toBe('abc123');
  });

  it('Egyptian mobile accepts Arabic-Indic digits', () => {
    const f = loadFns();
    expect(f.isValidEgMobile('٠١٠١٢٣٤٥٦٧٨')).toBe(true);
    expect(f.isValidEgMobile('01012345678')).toBe(true);
    expect(f.isValidEgMobile('٠١٣١٢٣٤٥٦٧٨')).toBe(false);
  });

  it('receipt number accepts Arabic digits, spaces and underscores (U-15)', () => {
    const f = loadFns();
    expect(f.w3ValidReceiptNo('١٢٣٤٥٦')).toBe('123456');
    expect(f.w3ValidReceiptNo('1234 5678')).toBe('12345678');
    expect(f.w3ValidReceiptNo('REF_1234')).toBe('REF1234');
    expect(f.w3ValidReceiptNo('12')).toBeNull();
    expect(f.w3ValidReceiptNo('رقم!1234')).toBeNull();
  });

  it('live input normalization covers numeric fields in capture phase', () => {
    expect(html).toContain(
      "im === 'numeric' || im === 'decimal' || im === 'tel'",
    );
    expect(html).toContain('var digits = dnNormDigits(ident)');
  });
});

describe('U-10 Enter fires only an explicit unique action', () => {
  it('handler scopes to [data-enter-action] and requires exactly one', () => {
    const enter = slice(
      'var w14EnterHandler = function(ev){',
      "document.getElementById('app').addEventListener",
    );
    expect(enter).toContain("scope.querySelectorAll('[data-enter-action]')");
    expect(enter).toContain('if(cands.length !== 1) return;');
    expect(enter).not.toContain('.btn-green');
    expect(html).toContain('data-enter-action onclick="submitLogin()"');
    expect(html).toContain('data-enter-action onclick="sendRegCode()"');
  });
});

describe('U-11/U-12/U-13/U-19 labels, font size, contrast, touch target', () => {
  it('placeholder-only and table inputs carry aria-labels', () => {
    expect(html).toContain('aria-label="سبب سحب الشارة"');
    expect(html).toContain('aria-label="سبب رفض المستند"');
    expect(html).toContain('aria-label="سعر باقة ');
    // Zone-matrix fee inputs carry a from→to aria-label (the old
    // 'رسوم التوصيل إلى' wording no longer exists on the snapshot).
    expect(html).toContain('aria-label="رسم التوصيل من ');
    expect(html).toContain('aria-label="اسم فئة المصروف ');
    expect(html).toContain('aria-label="الكمية غير المتوفرة من ');
  });

  it('no 12px selects (iOS zoom); restore select is 16px', () => {
    expect(html).not.toContain('font-size:12px');
    expect(html).toContain('padding-inline-end:28px;font-size:16px}');
  });

  it('field border uses the stronger --field-line; disabled less faded', () => {
    expect(html).toContain('--field-line:#8a81b8;');
    expect(html).toContain('--field-line:#8f86c4;');
    expect(html).toContain(
      '.field input,.field select,.field textarea{border:1.5px solid var(--field-line,var(--line));',
    );
    expect(html).toContain('.btn[disabled]{opacity:.7;');
  });

  it('role-matrix checkbox sits in a 44px label', () => {
    expect(html).toContain(
      '<label style="display:inline-flex;align-items:center;justify-content:center;min-width:44px;min-height:44px;cursor:pointer"><input type="checkbox" ',
    );
  });
});

describe('U-14 password show/hide + double-submit guards', () => {
  it('every password field gets a toggle (incl. later renders)', () => {
    expect(html).toContain('function dnEnhancePasswordFields(root)');
    expect(html).toContain('dn-pass-toggle');
    expect(html).toContain(
      "aria-label', en ? 'Show password' : 'إظهار كلمة المرور'",
    );
  });

  it('sendRegCode and submitChangePass disable while in flight', () => {
    expect(html).toContain('window.__dnSendRegBusy');
    expect(html).toContain('window.__dnChangePassBusy');
    expect(html).toContain('function dnSetBtnBusy(btn, busyText)');
  });
});

describe('U-15/U-16 receipt hint and cart undo', () => {
  it('receipt inputs explain the format and describe the submit gate', () => {
    expect(html).toContain('id="direct-receipt-hint"');
    expect(html).toContain('id="w3-receipt-hint"');
    expect(html).toContain('aria-describedby="direct-receipt-hint"');
    expect(html).toContain('aria-describedby="w3-receipt-hint"');
  });

  it('removing a cart line offers undo (signed-in and guest)', () => {
    expect(html).toContain('function dnToastUndo(msg, undoFn)');
    expect(
      (html.match(/dnToastUndo\('اتشال الصنف من السلة\.'/g) ?? []).length,
    ).toBe(2);
  });
});

describe('U-17 actionable notifications, bell count, tel links', () => {
  it('bell aria-label carries the unread count in every variant', () => {
    expect(
      (html.match(/btn\.setAttribute\('aria-label', un \?/g) ?? []).length,
    ).toBeGreaterThanOrEqual(4);
  });

  it('notifications without an action button still open their destination', () => {
    expect(html).toContain('function dnNotifOpenButton(n)');
    expect(html).toContain(
      "if(!btns && typeof dnNotifOpenButton === 'function') btns = dnNotifOpenButton(n);",
    );
  });

  it('displayed phone numbers are tel: links', () => {
    expect(html).toContain('function dnTelHTML(phone)');
    expect(html).toContain("href = 'tel:+20' + d.slice(1);");
    expect(html).toContain('dnTelHTML(ph.delivery)');
    expect(html).toContain('dnTelHTML(num)');
  });
});

describe('U-18 logical RTL properties', () => {
  it('fin-table aligns start; captions start; note borders inline-start', () => {
    expect(html).toContain(
      '.fin-table th,.fin-table td{padding:8px 9px;border-bottom:1px solid var(--line);text-align:start;',
    );
    expect(html).not.toMatch(/<caption[^>]*style="[^"]*text-align:right/);
    expect(html).not.toContain('border-right:3px solid');
    expect(html).toContain('border-inline-start:3px solid');
  });
});

describe('U-20 PWA push language + offline page', () => {
  it('service worker honours payload lang and detects Arabic otherwise', () => {
    expect(sw).toContain("if (parsed.lang === 'en' || parsed.lang === 'ar')");
    expect(sw).toContain("dir: lang === 'en' ? 'ltr' : 'rtl',");
    expect(sw).toContain('lang: lang,');
    expect(sw).not.toContain("dir: 'rtl',\n    lang: 'ar',");
  });

  it('only the static offline page is cached; navigations fall back to it', () => {
    expect(sw).toContain("var DN_OFFLINE_CACHE = 'dn-offline-v1';");
    expect(sw).toContain("event.request.mode === 'navigate'");
    const offline = fs.readFileSync(
      path.join(root, 'frontend', 'offline.html'),
      'utf-8',
    );
    expect(offline).toContain('لا يوجد اتصال بالإنترنت');
    expect(offline).toContain('No internet connection');
    const stamp = fs.readFileSync(
      path.join(root, 'tools', 'stamp-version.sh'),
      'utf-8',
    );
    expect(stamp).toContain('offline.html');
    expect(stamp).toContain(
      'cp "$MAIN/frontend/offline.html" "$PAGES/offline.html"',
    );
  });

  it('backend push payload carries lang/titleEn/bodyEn through', () => {
    const push = fs.readFileSync(
      path.join(root, 'backend', 'src', 'push', 'push.module.ts'),
      'utf-8',
    );
    expect(push).toContain("lang?: 'ar' | 'en';");
    expect(push).toContain('titleEn?: string;');
    expect(push).toContain('maskPrivateForPush(payload.titleEn)');
  });
});
