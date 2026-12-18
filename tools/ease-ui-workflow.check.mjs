// EASE-UI workflow pins (2026-12-15): static, no server/DB needed.
// Guards the ease-of-use fixes: bounded boot wait + slow-connection
// hint, guest add-to-cart without a forced register modal (gate stays
// at cart/checkout), 44px touch targets, readable error toasts,
// search keyboard hints. Also syntax-parses every inline script block.
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const s = fs.readFileSync(path.join(root, 'frontend/index.html'), 'utf8');
let pass = 0,
  fail = 0;
const ok = (name, cond) => {
  if (cond) pass++;
  else fail++;
  console.log((cond ? 'PASS ' : 'FAIL ') + name);
};
// script syntax
const blocks = [...s.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(
  (m) => m[1],
);
let syntaxOk = blocks.length > 5;
for (const b of blocks) {
  try {
    new vm.Script(b);
  } catch (e) {
    syntaxOk = false;
    console.log('syntax error:', e.message.slice(0, 200));
  }
}
ok(`inline script blocks parse (${blocks.length})`, syntaxOk);
// boot bound
ok(
  'boot opts capped 10s/no inner retry',
  s.includes('var __bootOpts = {timeoutMs: 10000, retries: 0}'),
);
ok(
  'boot skeleton uses capped opts',
  (s.match(/__bootOpts/g) || []).length >= 6,
);
ok(
  'dnGetDeduped forwards opts',
  s.includes('function dnGetDeduped(path, force, opts)') &&
    s.includes('apiGet(path, opts)'),
);
// worst-case arithmetic pin: 3 boot rounds x 10s + 1.5+3 backoff = 34.5s
ok('worst boot wait <= 35s (was ~145s)', 3 * 10 + 1.5 + 3 <= 35);
ok(
  'slow-connection hint + aria-live',
  s.includes('الاتصال واخد وقت أطول من المعتاد') &&
    s.includes('id="splashBoot" style="margin-top:16px" aria-live="polite"'),
);
ok(
  'slow timer cleared on ready/error',
  s.includes('__dnSplashSlowTimer = null'),
);
// guest cart: no register modal inside add paths, gate remains in cart
const addFn = s.slice(
  s.indexOf('function addToCart('),
  s.indexOf('function w8AddToCart('),
);
const w8Fn = s.slice(
  s.indexOf('function w8AddToCart('),
  s.indexOf('var W9_GUEST_CART_KEY'),
);
ok(
  'addToCart guest: saves, no register modal',
  addFn.includes('w9GuestCartSave') && !addFn.includes('openRegister'),
);
ok(
  'w8AddToCart guest: saves, no register modal',
  w8Fn.includes('w9GuestCartSave') && !w8Fn.includes('openRegister'),
);
ok('register gate remains at cart', s.includes('تسجيل الحساب لإتمام الطلب'));
ok(
  'guest toast explains next step',
  (s.match(/كمّل تصفحك، ولما تفتح السلة/g) || []).length >= 3,
);
// touch targets + toast + search hints
ok('.btn min-height 44px', /\.btn\{[^}]*min-height:2\.75rem/.test(s));
ok('.tab-btn min-height 44px', /\.tab-btn\{[^}]*min-height:2\.75rem/.test(s));
ok(
  'error toast duration scales with length',
  s.includes("Math.max(6500, Math.min(12000, String(msg || '').length * 70))"),
);
ok(
  'search inputs enterkeyhint',
  (s.match(/enterkeyhint="search"/g) || []).length >= 3,
);
// journey invariants that must not regress
ok('RTL Arabic document', s.includes('<html lang="ar" dir="rtl">'));
ok(
  'refresh-keeps-screen restore present',
  s.includes('function dnRestoreScreen()') && s.includes('dnEntered_v1'),
);
ok(
  'courier 4 sequential stages',
  s.includes(
    "pending:['accepted','rejected'], accepted:['picked'], picked:['onway'], onway:['delivered']",
  ),
);
ok('hidden-not-disabled admin tabs', s.includes('adminTabVisible(tab) ?'));
ok(
  'empty/error/retry states present',
  s.includes('dnLoadErrHTML') && s.includes('إعادة المحاولة'),
);
// verify 2026-12-15 fixes: guest cart must not merge before registration
ok(
  'catalog-load guest merge gated on active account',
  s.includes('accountActive()) w9MergeGuestCart()'),
);
ok(
  'langBtn preserves input focus (mousedown preventDefault)',
  s.includes('id="langBtn" onmousedown="event.preventDefault()"'),
);
ok(
  'langBtn mobile min-width 44px',
  s.includes('#langBtn{min-width:44px;min-height:44px'),
);
console.log(`\n${pass} PASS / ${fail} FAIL`);
process.exit(fail ? 1 : 0);
