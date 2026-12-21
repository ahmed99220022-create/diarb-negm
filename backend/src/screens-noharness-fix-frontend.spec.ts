// Screens-noharness adversarial fix (2026-12-21) — P1-1/P1-2 + P2-1..P2-6
// pins on snapshot 0bd398d7 findings (86 surfaces without a harness).
import * as fs from 'fs';
import * as path from 'path';
import { runInNewContext } from 'vm';

const root = path.join(__dirname, '..', '..');
const HTML = fs.readFileSync(
  path.join(root, 'frontend', 'index.html'),
  'utf-8',
);

function seg(from: string, to: string): string {
  const start = HTML.indexOf(from);
  expect(start).toBeGreaterThan(-1);
  const end = HTML.indexOf(to, start);
  expect(end).toBeGreaterThan(start);
  return HTML.slice(start, end);
}

describe('P1-2 vendor secretary reaches working-hours tab', () => {
  it('_vtAllowed filter admits hours on the same condition as the button', () => {
    const filter = seg('var _vtAllowed = [];', 'var _vtForbidden');
    expect(filter).toContain(
      "if(t === 'hours') return teamCan('rescheduleBookings') || teamCan('manageResources');",
    );
    // the button strip below uses the identical condition — visible
    // button and reachable tab can never diverge again
    const strip = seg('var _tabPerm = {', 'var _stripBtn');
    expect(strip).toContain(
      "(teamCan('rescheduleBookings') || teamCan('manageResources'))",
    );
    expect(filter).not.toContain('hall/hours');
  });
});

describe('P1-1 EN translations restored', () => {
  it('representative merged strings have exact DICT entries', () => {
    for (const entry of [
      '"اتجاهات الوصول":"Directions"',
      '"كتم إشعارات الجهاز":"Mute device notifications"',
      '"كتم واتساب":"Mute WhatsApp"',
      '"نوع المستند":"Document type"',
      '"إرسال المستند للمراجعة":"Send the document for review"',
      '"تنظيف الصور غير المستخدمة":"Clean up unused images"',
      '"حالة ترجمة منتجاتي":"My products translation status"',
    ]) {
      expect(HTML).toContain(entry);
    }
  });
});

describe('P2-1 absent money never renders as 0.00', () => {
  it('no egp() call site coerces absent to 0', () => {
    expect(HTML.match(/egp\([^)]*\|\|\s*0\)/g)).toBeNull();
    expect(HTML).not.toContain('egp(Number(row.refundsOwed');
  });
  it('egp distinguishes absent from a real zero', () => {
    const line = HTML.split('\n').find((l) => l.startsWith('function egp(n){'));
    expect(line).toBeDefined();
    const egp = runInNewContext(line + '\n;egp;', { dnLang: () => 'en' }) as (
      n: unknown,
    ) => string;
    expect(egp(null)).toBe('Unavailable');
    expect(egp(undefined)).toBe('Unavailable');
    expect(egp('')).toBe('Unavailable');
    expect(egp(0)).toBe('0.00 EGP');
    expect(egp('12.5')).toBe('12.50 EGP');
  });
});

describe('P2-2 modal stack has no click-timing window and no silent drop', () => {
  it('intent flag replaces the 1000ms window; cap drops only with a toast', () => {
    expect(HTML).not.toContain('__dnModalClickInSheetAt');
    const open = seg('function openModal(html, opts){', 'MOBILE-RTL-A11Y');
    expect(open).not.toContain('< 1000');
    expect(open).toContain('__dnModalNavIntent');
    expect(open).toContain('__dnModalStack.length > 32');
    expect(open).toContain('toast(dnPick(');
    // closing everything clears a pending intent
    const close = seg(
      'function closeModal(fromPop, popOne){',
      'function dnModalFocusDescriptor',
    );
    expect(close).toContain('__dnModalNavIntent = false');
  });
});

describe('P2-3 single live renderAdmin', () => {
  it('exactly one definition remains', () => {
    expect(HTML.match(/function renderAdmin\(\)\{/g)).toHaveLength(1);
  });
});

describe('P2-4 no silent empty catch', () => {
  it('every formerly-empty catch routes to dnCatchLog, defined first', () => {
    expect(HTML.match(/catch\s*\(\s*\w+\s*\)\s*\{\s*\}/g)).toBeNull();
    expect(HTML.match(/catch\s*\{\s*\}/g)).toBeNull();
    expect(HTML).not.toContain('.catch(function(){})');
    const def = HTML.indexOf('function dnCatchLog(e){');
    expect(def).toBeGreaterThan(-1);
    // definition sits in the first head script, before any call site
    expect(def).toBeLessThan(HTML.indexOf('dnCatchLog(e);'));
    expect((HTML.match(/dnCatchLog\(/g) || []).length).toBeGreaterThan(2000);
  });
});

describe('P2-5 duplicate ids and aria names', () => {
  it('dnEnhanceInputs dedupes coexisting ids and names fields from labels', () => {
    const s = seg('function dnEnhanceInputs(root){', 'dnSetBtnBusy');
    expect(s).toContain("'__dup'");
    expect(s).toContain("closest('.field')");
    expect(s).toContain('__labelText');
  });
});

describe('P2-6 section extras explain themselves to guests', () => {
  it('guest gets a sign-in invite, signed-in non-customer an explanation', () => {
    const s = seg('function catExtraHTML(c){', 'function mobilesExtraHTML');
    expect(s).toContain('data-cat-extra-guest="1"');
    expect(s).toContain('onclick="openLogin()"');
    expect(s).toContain('onclick="openRegister()"');
    expect(s).toContain('data-cat-extra-role="1"');
    // sections without extras stay empty — no invite noise there
    expect(s).toContain('__extraCats.indexOf(c.id) < 0');
  });
});
