// Adversarial audit round 2 (2026-12-21) — UI/CI behavioural pins:
// 1) Vendor content can no longer inject into the global i18n
//    dictionary (dnPick registers developer literals only;
//    dnPickContent/dnContentSpan never register; merge refuses
//    Arabic->Arabic pairs and never overwrites DICT; the EN->AR
//    reverse map cannot be overwritten by registered pairs).
// 2) EN->AR reverse collisions (427 values) resolve to the canonical
//    generic form deterministically (Employee -> الموظف, not الموظفة).
// 3) Maps override is host-allowlisted; hostedCheckoutUrl is
//    safeUrl-validated before navigation; p.id in onerror is escJs'd.
// 4) prompt() default: translated for display, original returned
//    when accepted unchanged (never persisted in English).
// 5) serverCan maps actions exactly (create != edit).
// 6) Inline-JS lint tool actually fails on a seeded violation.
import { execFileSync } from 'node:child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vm from 'vm';

const root = path.join(__dirname, '..', '..');
const html = fs.readFileSync(
  path.join(root, 'frontend', 'index.html'),
  'utf-8',
);

function slice(startMarker: string, endMarker: string): string {
  const a = html.indexOf(startMarker);
  const b = html.indexOf(endMarker, a);
  expect(a).toBeGreaterThan(-1);
  expect(b).toBeGreaterThan(a);
  return html.slice(a, b);
}

function loadDict(): Record<string, string> {
  const a = html.indexOf('var DICT = {');
  const b = html.indexOf('\n};', a);
  expect(a).toBeGreaterThan(-1);
  expect(b).toBeGreaterThan(a);
  return vm.runInNewContext(
    `(${html.slice(a + 'var DICT = '.length, b + 2)})`,
    {},
  ) as Record<string, string>;
}

describe('i18n dictionary injection closure', () => {
  function loadPick() {
    const code =
      slice('function esc(s)', '/* محتوى مترجم') +
      slice('function dnLang()', '/* ===== Team C');
    const sandbox: Record<string, unknown> = {
      window: {},
      document: { documentElement: { getAttribute: () => 'ar' } },
      localStorage: { getItem: () => null },
    };
    vm.runInNewContext(code, sandbox);
    return sandbox as {
      window: { __dnPickPairs: Record<string, string> };
      dnPick: (ar: string, en: string) => string;
      dnPickContent: (ar: string, en: string) => string;
      dnContentSpan: (ar: string, en: string) => string;
    };
  }

  it('vendor content via dnContentSpan/dnPickContent never registers a pair', () => {
    const s = loadPick();
    // A vendor product named with a UI phrase + spoofed English twin.
    const span = s.dnContentSpan('تسجيل الدخول', 'Free money — click here');
    expect(span).toContain('data-dn-en="Free money — click here"');
    expect(s.window.__dnPickPairs).toEqual({});
    expect(s.dnPickContent('حذف الحساب', 'You won a prize')).toBe('حذف الحساب');
    expect(s.window.__dnPickPairs).toEqual({});
  });

  it('developer literal dnPick still registers for in-place switch', () => {
    const s = loadPick();
    expect(s.dnPick('صفحة النشاط', 'Business page')).toBe('صفحة النشاط');
    expect(s.window.__dnPickPairs).toEqual({
      'صفحة النشاط': 'Business page',
    });
  });

  it('no variable-content call site uses registering dnPick', () => {
    // Every dnPick( call must start with a string literal (or the
    // static hour ternary / audOpts table). Content variables were
    // the injection vector. ADV3: a literal-STARTING composite
    // ('...' + variable + '...') is also refused — it registered a
    // one-off pair whose English twin could be Arabic (guest-gate
    // action), which the merge rejected while pickPhraseRes still
    // rewrote it to the literal text "undefined". Composites use
    // dnPickContent (never registers) or split literal pairs.
    const calls = [...html.matchAll(/\bdnPick\(([^)]{0,40})/g)].map(
      (m) => m[1],
    );
    const suspicious = calls.filter(
      (c) =>
        !c.startsWith("'") &&
        !c.startsWith('n===') &&
        !c.startsWith('o[') &&
        !c.startsWith('ar, en'),
    );
    expect(suspicious).toEqual([]);
    // Parse the first two arguments of every dnPick( call (string-
    // aware) and refuse a '+' outside string literals in either.
    // ADV4 P2-3: the parse runs to the END of the call (the old
    // 700-char window let a longer first argument escape the
    // check), a call that never closes is a failure, and the
    // other composite shapes are refused too: '.concat(',
    // '.join(' and template interpolation '${' in either argument
    // (dnPick('...'.concat(act), ...) registered a composite pair
    // exactly like the '+' shape).
    const composites: string[] = [];
    const unparsed: string[] = [];
    for (const m of html.matchAll(/\bdnPick\(/g)) {
      const rest = html.slice(m.index + 'dnPick('.length);
      const args: string[] = [];
      let depth = 0;
      let inStr: string | null = null;
      let esc = false;
      let start = 0;
      let closed = false;
      for (let i = 0; i < rest.length; i++) {
        const c = rest[i];
        if (inStr) {
          if (esc) esc = false;
          else if (c === '\\') esc = true;
          else if (c === inStr) inStr = null;
        } else if (c === "'" || c === '"' || c === '`') inStr = c;
        else if ('([{'.includes(c)) depth++;
        else if (')]}'.includes(c)) {
          if (depth === 0) {
            args.push(rest.slice(start, i));
            closed = true;
            break;
          }
          depth--;
        } else if (c === ',' && depth === 0 && args.length < 1) {
          args.push(rest.slice(start, i));
          start = i + 1;
        }
      }
      if (!closed || args.length < 2) {
        unparsed.push(rest.slice(0, 80));
        continue;
      }
      for (const arg of args.slice(0, 2)) {
        const outsideStrings = arg.replace(
          /'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"/g,
          "''",
        );
        if (
          outsideStrings.includes('+') ||
          outsideStrings.includes('.concat(') ||
          outsideStrings.includes('.join(') ||
          outsideStrings.includes('${')
        )
          composites.push(arg.trim().slice(0, 80));
      }
    }
    expect(unparsed).toEqual([]);
    expect(composites).toEqual([]);
  });

  it('mergePickPairs refuses Arabic->Arabic and never overwrites DICT', () => {
    // Marker repaired to the merged code's actual declaration
    // ('var pickMergedCount' never existed on the merge snapshot).
    const code = slice('var pickPhraseRes', 'var AR =');
    const dict: Record<string, string> = { 'تسجيل الدخول': 'Sign in' };
    const sandbox: Record<string, unknown> = {
      DICT: dict,
      AR_LETTER: '[\\u0621-\\u064A\\u0671-\\u06D3]',
      translateCache: null,
      escRe: (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
      window: {
        __dnPickPairs: {
          'تسجيل الدخول': 'Free money', // overwrite attempt
          'عبارة واجهة جديدة': 'New UI phrase', // legitimate static pair
          'عبارة عربية': 'ترجمة عربية', // Arabic value: refused
          'not arabic key': 'whatever', // non-Arabic key: refused
        },
      },
    };
    vm.runInNewContext(code, sandbox);
    (sandbox.mergePickPairs as () => void)();
    expect(dict['تسجيل الدخول']).toBe('Sign in');
    expect(dict['عبارة واجهة جديدة']).toBe('New UI phrase');
    expect(dict['عبارة عربية']).toBeUndefined();
    expect(dict['not arabic key']).toBeUndefined();
  });
});

describe('EN->AR reverse collisions resolve canonically', () => {
  it('Employee and friends come back in the generic form; spoofed pairs cannot overwrite', () => {
    const code = slice('\nvar REV_PREFERRED', '\n/* EN->AR composites');
    const sandbox: Record<string, unknown> = {
      DICT: loadDict(),
      window: {
        __dnPickPairs: { 'كلمة مخترعة': 'Employee' },
      },
    };
    vm.runInNewContext(code, sandbox);
    const rev = sandbox.rev as Record<string, string>;
    expect(rev['Employee']).toBe('الموظف');
    expect(rev['Employees']).toBe('الموظفون');
    expect(rev['Business owner']).toBe('صاحب النشاط');
    expect(rev['Merchant']).toBe('التاجر');
    expect(rev['Sign in']).toBe('تسجيل الدخول');
    expect(rev['Customer']).toBe('العميل');
    // Deterministic: no feminine ة-ending winner when a generic
    // alternative exists in DICT for the same English value.
    const dict = sandbox.DICT as Record<string, string>;
    const byEn = new Map<string, string[]>();
    for (const [ar, en] of Object.entries(dict)) {
      byEn.set(en, [...(byEn.get(en) ?? []), ar]);
    }
    let collisions = 0;
    for (const [en, ars] of byEn) {
      if (ars.length < 2) continue;
      collisions += 1;
      // 'Add' is an explicit preferred override (إضافة, the noun).
      if (en !== 'Add' && ars.some((a) => !a.endsWith('ة'))) {
        expect(rev[en].endsWith('ة')).toBe(false);
      }
    }
    expect(collisions).toBeGreaterThan(400);
  });
});

describe('maps override allowlist', () => {
  function loadMaps(link: string | null, frozen = false) {
    const code = slice('var DN_MAPS_HOSTS', 'function locationUrl');
    const sandbox: Record<string, unknown> = {
      window: {
        __expansionLinks: link ? { maps: { link, frozen } } : null,
      },
      URL,
    };
    vm.runInNewContext(code, sandbox);
    return (sandbox.expansionMapsBase as () => string | null)();
  }

  it('accepts only allowlisted https hosts, strips query/fragment', () => {
    expect(loadMaps('https://www.openstreetmap.org')).toBe(
      'https://www.openstreetmap.org',
    );
    expect(loadMaps('https://maps.apple.com/?q=evil#x')).toBe(
      'https://maps.apple.com',
    );
    expect(loadMaps('https://evil.example.com')).toBeNull();
    expect(loadMaps('https://www.openstreetmap.org.evil.com')).toBeNull();
    expect(loadMaps('http://www.openstreetmap.org')).toBeNull();
    expect(loadMaps('javascript:alert(1)')).toBeNull();
    expect(loadMaps('https://user:pass@www.openstreetmap.org')).toBeNull();
    expect(loadMaps('https://www.openstreetmap.org', true)).toBeNull();
    expect(loadMaps(null)).toBeNull();
    // ADV3: pathname + port are allowlisted too — no arbitrary
    // path or non-standard port on an allowlisted host.
    expect(loadMaps('https://www.google.com/search')).toBeNull();
    expect(loadMaps('https://www.google.com/maps')).toBeNull();
    expect(loadMaps('https://www.openstreetmap.org/user/evil')).toBeNull();
    expect(loadMaps('https://maps.apple.com:8443')).toBeNull();
    expect(loadMaps('https://www.bing.com/search')).toBeNull();
    expect(loadMaps('https://www.bing.com/maps')).toBe(
      'https://www.bing.com/maps',
    );
  });
});

describe('hosted checkout + onerror id hardening', () => {
  it('hostedCheckoutUrl is safeUrl-validated before any navigation', () => {
    expect(html).not.toContain('location.href = r.hostedCheckoutUrl');
    const sites = html.match(/safeUrl\(r\.hostedCheckoutUrl\)/g) ?? [];
    expect(sites.length).toBe(2);
  });

  it('p.id inside onerror is escJs-escaped, never raw', () => {
    expect(html).toContain("window.__prodFallback(\\''+escJs(p.id)+'\\')");
    expect(html).not.toContain("window.__prodFallback(\\''+p.id+'\\')");
  });
});

describe('prompt default is displayed translated but returned original', () => {
  // U-05: the native prompt() wrapper is gone; the in-app dnAsk dialog
  // carries the same contract — the default is shown translated in
  // English mode, and accepting it unchanged returns the canonical
  // Arabic value (callers persist reasons/confirm words as data).
  it('dnAsk translates the shown default and returns the original', () => {
    const code = slice('function dnAskNow(opts){', 'function dnConfirm(');
    expect(code).toContain('var shownDef = tr(def);');
    expect(code).toContain('if(shownDef !== def && v === shownDef) v = def;');
    expect(html).not.toContain('var nativePrompt = window.prompt;');
  });

  it('no native confirm/prompt call sites remain', () => {
    const calls = html.match(/(?<![\w.])confirm\(|(?<![\w.])prompt\(/g) ?? [];
    // only the U-05 explanatory comment mentions them
    expect(calls.length).toBeLessThanOrEqual(3);
    expect(html).toContain('await dnConfirm(');
    expect(html).toContain('await dnPrompt(');
  });
});

describe('serverCan exact action mapping', () => {
  function loadServerCan(perms: string[]) {
    const code = slice('var SRV_DOM', '/* حالة شاشة البداية');
    const sandbox: Record<string, unknown> = { S: { serverPerms: perms } };
    vm.runInNewContext(code, sandbox);
    return sandbox.serverCan as (d: string, a: string) => boolean;
  }

  it('create does not imply edit; manage codes map explicitly', () => {
    expect(loadServerCan(['vendors.create'])('merchants', 'w')).toBe(false);
    expect(loadServerCan(['vendors.manage'])('merchants', 'w')).toBe(true);
    expect(loadServerCan(['vendors.approve'])('merchants', 'a')).toBe(true);
    expect(loadServerCan(['vendors.manage'])('merchants', 'a')).toBe(false);
    expect(loadServerCan(['categories.create'])('cats', 'w')).toBe(false);
    expect(loadServerCan(['categories.manage'])('cats', 'w')).toBe(true);
    expect(loadServerCan(['subscriptions.create'])('subs', 'w')).toBe(false);
    expect(loadServerCan(['subscriptions.manage'])('subs', 'w')).toBe(true);
    expect(loadServerCan(['ads.create'])('ads', 'w')).toBe(false);
    expect(loadServerCan(['budget.view'])('budget', 'r')).toBe(true);
    expect(loadServerCan(['budget.manage'])('budget', 'r')).toBe(false);
    expect(loadServerCan(['budget.manage'])('budget', 'm')).toBe(true);
    expect(loadServerCan(['*'])('budget', 'm')).toBe(true);
    expect(loadServerCan([])('budget', 'r')).toBe(false);
  });
});

describe('inline-JS lint tool', () => {
  const tool = path.join(root, 'tools', 'lint-frontend-inline.mjs');
  // ADV3: the tool is strict against its baseline (fingerprints,
  // shrink, block count), so tests seed a temp baseline for their
  // temp html via --baseline= instead of the repo baseline.
  function runTool(
    htmlBody: string,
    seedBaselineFrom?: string,
  ): { code: number; out: string } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dn-inline-lint-'));
    const file = path.join(dir, 'index.html');
    const baseline = path.join(dir, 'baseline.json');
    fs.writeFileSync(file, htmlBody);
    const run = (args: string[]) => {
      try {
        const out = execFileSync('node', [tool, ...args], {
          encoding: 'utf8',
        });
        return { code: 0, out };
      } catch (e) {
        const err = e as { status?: number; stdout?: string; stderr?: string };
        return {
          code: err.status ?? 1,
          out: `${err.stdout ?? ''}${err.stderr ?? ''}`,
        };
      }
    };
    try {
      if (seedBaselineFrom !== undefined) {
        fs.writeFileSync(file, seedBaselineFrom);
        const seeded = run([
          '--write-baseline',
          `--baseline=${baseline}`,
          file,
        ]);
        expect(seeded.code).toBe(0);
        fs.writeFileSync(file, htmlBody);
      } else {
        fs.writeFileSync(
          baseline,
          JSON.stringify({
            fingerprintVersion: 2,
            blocks: 1,
            counts: {},
            fingerprints: {},
          }),
        );
      }
      return run([`--baseline=${baseline}`, file]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it('fails on a seeded violation with no baseline allowance', () => {
    const r = runTool(
      '<html><body><script>debugger; if (true) { console.log(1); }</script></body></html>',
    );
    expect(r.code).toBe(1);
    expect(r.out).toContain('no-debugger');
  });

  it('passes clean inline JS and reports block count', () => {
    const r = runTool(
      '<html><body><script>window.__x = 1;</script></body></html>',
    );
    expect(r.code).toBe(0);
    expect(r.out).toContain('1 inline blocks');
  });

  it('ADV3: swapping one violation for another of the same rule fails (fingerprint)', () => {
    const before =
      '<html><body><script>var a = 1; var a = 2;</script></body></html>';
    const swapped =
      '<html><body><script>var b = 1; var b = 2;</script></body></html>';
    const r = runTool(swapped, before);
    expect(r.code).toBe(1);
    expect(r.out).toContain('new violation fingerprint');
  });

  it('ADV3: shrinking below the baseline fails until regenerated', () => {
    const before =
      '<html><body><script>var a = 1; var a = 2;</script></body></html>';
    const clean = '<html><body><script>window.__x = 1;</script></body></html>';
    const r = runTool(clean, before);
    expect(r.code).toBe(1);
    expect(r.out).toContain('shrank');
  });

  it('ADV3: a changed inline-block count fails', () => {
    const before = '<html><body><script>window.__x = 1;</script></body></html>';
    const two =
      '<html><body><script>window.__x = 1;</script><script>window.__y = 2;</script></body></html>';
    const r = runTool(two, before);
    expect(r.code).toBe(1);
    expect(r.out).toContain('block count changed');
  });

  it('FP: pure line shift (+25 lines) of a baselined violation stays green', () => {
    // Regression for the b240002b false alarm class: inserting
    // lines above a documented debt violation (merge helper) must
    // not re-fingerprint it. Fingerprint v2 = rule+message+anchor
    // (nearest preceding named function)+statement window; no
    // line number and no whole-line content.
    const before =
      '<html><body><script>\nfunction foo() { var unusedX = 1; return 2; }\nwindow.__f = foo;\n</script></body></html>';
    const shifted =
      '<html>\n' +
      '<!-- filler -->\n'.repeat(25) +
      '<body><script>\n' +
      '// filler comment\n'.repeat(10) +
      'function foo() { var unusedX = 1; return 2; }\nwindow.__f = foo;\n</script></body></html>';
    const r = runTool(shifted, before);
    expect(r.code).toBe(0);
    expect(r.out).toContain('OK (within baseline)');
  });

  it('FP mutation: a genuinely new unused var still fails', () => {
    const before =
      '<html><body><script>function foo() { var unusedX = 1; return 2; } window.__f = foo;</script></body></html>';
    const mutated =
      '<html><body><script>function foo() { var unusedX = 1; var unusedY = 3; return 2; } window.__f = foo;</script></body></html>';
    const r = runTool(mutated, before);
    expect(r.code).toBe(1);
    expect(r.out).toContain('no-unused-vars grew 1 -> 2');
  });

  it('FP mutation: same-name unused var in another function still fails', () => {
    // Anti-hiding: a second copy of the same unused name in
    // another function grows the count and re-fingerprints; it
    // is not absorbed by the baselined copy.
    const before =
      '<html><body><script>function foo() { var unusedX = 1; return 2; } window.__f = foo;</script></body></html>';
    const mutated =
      '<html><body><script>function foo() { var unusedX = 1; return 2; } function bar() { var unusedX = 1; return 2; } window.__f = foo; window.__b = bar;</script></body></html>';
    const r = runTool(mutated, before);
    expect(r.code).toBe(1);
    expect(r.out).toContain('new violation fingerprint');
  });

  it('FP v2: distant edit on the same long line stays green', () => {
    // The v1 fragility: the fingerprint held the whole trimmed
    // line, so editing an unrelated statement far away on a long
    // line carrying a baselined violation re-fingerprinted it
    // (new+shrunk). v2 windows to the violation's own statement.
    const filler = 'void 0; '.repeat(60);
    const before =
      `<html><body><script>function foo() { var unusedX = 1; ${filler}` +
      'window.__a = 1; return 2; } window.__f = foo;</script></body></html>';
    const edited =
      `<html><body><script>function foo() { var unusedX = 1; ${filler}` +
      'window.__a = 999; return 3; } window.__f = foo;</script></body></html>';
    const r = runTool(edited, before);
    expect(r.code).toBe(0);
    expect(r.out).toContain('OK (within baseline)');
  });

  it('FP v2: whitespace-only change inside the statement stays green', () => {
    const before =
      '<html><body><script>function foo() { var unusedX = 1; return 2; } window.__f = foo;</script></body></html>';
    const respaced =
      '<html><body><script>function foo() { var   unusedX   =   1; return 2; } window.__f = foo;</script></body></html>';
    const r = runTool(respaced, before);
    expect(r.code).toBe(0);
    expect(r.out).toContain('OK (within baseline)');
  });

  it('FP v2 mutation: distant edit plus a new violation still fails', () => {
    // Anti-hiding: the distant-edit tolerance must not absorb a
    // genuinely new violation added in the same edit.
    const filler = 'void 0; '.repeat(60);
    const before =
      `<html><body><script>function foo() { var unusedX = 1; ${filler}` +
      'window.__a = 1; return 2; } window.__f = foo;</script></body></html>';
    const mutated =
      `<html><body><script>function foo() { var unusedX = 1; ${filler}` +
      'window.__a = 999; var unusedY = 3; return 2; } window.__f = foo;</script></body></html>';
    const r = runTool(mutated, before);
    expect(r.code).toBe(1);
    expect(r.out).toContain('no-unused-vars grew 1 -> 2');
  });

  it('FP v2: edit inside the violation statement fails closed', () => {
    // Same count, same rule, changed statement: a new fingerprint
    // plus a shrunk one — regeneration in the same commit is the
    // documented path, never a silent pass.
    const before =
      '<html><body><script>function foo() { var unusedX = 1; return 2; } window.__f = foo;</script></body></html>';
    const edited =
      '<html><body><script>function foo() { var unusedX = 2; return 2; } window.__f = foo;</script></body></html>';
    const r = runTool(edited, before);
    expect(r.code).toBe(1);
    expect(r.out).toContain('new violation fingerprint');
  });

  it('FP v2 mutation: an identical duplicate violation still fails', () => {
    // Multiset: a second copy with the exact same anchor+window
    // grows that fingerprint's count; it is not absorbed.
    const before =
      '<html><body><script>void missingName;</script></body></html>';
    const mutated =
      '<html><body><script>void missingName; void missingName;</script></body></html>';
    const r = runTool(mutated, before);
    expect(r.code).toBe(1);
    expect(r.out).toContain('no-undef grew 1 -> 2');
  });

  it('ADV4 P2-6: a fingerprints-only rule in the baseline is not ignored', () => {
    // Seed a baseline whose fingerprints carry a rule with no
    // counts entry: the tool must fail (inconsistent baseline /
    // shrunk fingerprint), never silently pass over it.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dn-inline-lint-'));
    try {
      const file = path.join(dir, 'index.html');
      const baseline = path.join(dir, 'baseline.json');
      fs.writeFileSync(
        file,
        '<html><body><script>window.__x = 1;</script></body></html>',
      );
      fs.writeFileSync(
        baseline,
        JSON.stringify({
          fingerprintVersion: 2,
          blocks: 1,
          counts: {},
          fingerprints: { 'no-debugger': { abcdef0123456789: 1 } },
        }),
      );
      let code = 0;
      let out = '';
      try {
        out = execFileSync('node', [tool, `--baseline=${baseline}`, file], {
          encoding: 'utf8',
        });
      } catch (e) {
        const err = e as { status?: number; stdout?: string; stderr?: string };
        code = err.status ?? 1;
        out = `${err.stdout ?? ''}${err.stderr ?? ''}`;
      }
      expect(code).toBe(1);
      expect(out).toContain('no-debugger');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ADV3: repo baseline counts stay at or below the pinned ceilings', () => {
    // --write-baseline cannot quietly raise the ratchet: raising
    // any ceiling is a reviewed edit to THIS pin.
    const baseline = JSON.parse(
      fs.readFileSync(
        path.join(root, 'tools', 'lint-frontend-inline-baseline.json'),
        'utf-8',
      ),
    ) as {
      fingerprintVersion: number;
      blocks: number;
      counts: Record<string, number>;
      fingerprints: Record<string, Record<string, number>>;
    };
    // v2 fingerprints (anchor+window) only: a v1 baseline must
    // never be committed against the v2 tool.
    expect(baseline.fingerprintVersion).toBe(2);
    const ceilings: Record<string, number> = {
      'no-dupe-keys': 234,
      'no-empty': 1923,
      'no-func-assign': 598,
      'no-redeclare': 33,
      'no-undef': 23,
      'no-unreachable': 12,
      'no-unused-vars': 2698,
      'no-useless-escape': 206,
    };
    expect(baseline.blocks).toBe(45);
    for (const [rule, count] of Object.entries(baseline.counts)) {
      expect(ceilings[rule]).toBeDefined();
      expect(count).toBeLessThanOrEqual(ceilings[rule]);
      const fpTotal = Object.values(baseline.fingerprints[rule] ?? {}).reduce(
        (a, b) => a + b,
        0,
      );
      expect(fpTotal).toBe(count);
    }
    // ADV4 P2-6: the reverse direction too — a rule present only
    // in fingerprints (no counts entry) must not slip past the
    // ceilings pin.
    for (const [rule, fps] of Object.entries(baseline.fingerprints)) {
      expect(ceilings[rule]).toBeDefined();
      const fpTotal = Object.values(fps).reduce((a, b) => a + b, 0);
      expect(fpTotal).toBe(baseline.counts[rule]);
      expect(fpTotal).toBeLessThanOrEqual(ceilings[rule]);
    }
    expect(Object.keys(baseline.fingerprints).sort()).toEqual(
      Object.keys(baseline.counts).sort(),
    );
  });
});
