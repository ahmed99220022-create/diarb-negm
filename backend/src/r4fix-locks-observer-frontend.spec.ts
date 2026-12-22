// R4-D457/D458/D465/D466 — frontend pins + behaviour for the single-file
// frontend (cannot be driven by the HTTP suites; same pattern as
// r2fix-double-submit-frontend.spec.ts). Pure helpers are extracted from
// index.html and exercised in a vm sandbox; wiring is pinned by source.
//  D457 financial handlers hold a per-(handler+args) in-flight lock
//       (w6BusyWrap lockMode) released when their api() promises settle.
//  D458 ad idempotency key is stable per intent (scope + fingerprint),
//       regenerated only on content change or after confirmed success.
//  D465 no permanent body MutationObserver / full-page textContent scan;
//       targeted copy patching after render; fee list re-render skipped
//       when values are unchanged.
//  D466 W6_DRAFTS / availCache / priceCache are capped with eviction.
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);

/** Extract one top-level `function name(...) { ... }` by brace matching. */
function extractFn(name: string): string {
  const start = HTML.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`function ${name} not found`);
  let i = HTML.indexOf('{', start);
  let depth = 0;
  let inStr: string | null = null;
  let inLine = false;
  let inBlock = false;
  for (; i < HTML.length; i++) {
    const c = HTML[i];
    const n = HTML[i + 1] || '';
    if (inLine) {
      if (c === '\n') inLine = false;
      continue;
    }
    if (inBlock) {
      if (c === '*' && n === '/') {
        inBlock = false;
        i++;
      }
      continue;
    }
    if (inStr) {
      if (c === '\\') {
        i++;
        continue;
      }
      if (c === inStr) inStr = null;
      continue;
    }
    if (c === '/' && n === '/') {
      inLine = true;
      i++;
      continue;
    }
    if (c === '/' && n === '*') {
      inBlock = true;
      i++;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      inStr = c;
      continue;
    }
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return HTML.slice(start, i + 1);
    }
  }
  throw new Error(`unterminated function ${name}`);
}

describe('R4-D457 — financial handler locks', () => {
  it('all financial handlers are wrapped in lock mode', () => {
    for (const n of [
      'approveRefund',
      'approveCashRefund',
      'confirmRejectRefund',
      'createSettlement',
      'markSettlementPaid',
      'empCommMarkPaid',
      'confirmPaymentReceived',
      'markPaymentNotReceived',
      'w8OwnerConfirmReceipt',
      'w8OwnerRejectReceipt',
      'submitRecordPurchase',
      'w8ConfirmServiceBooking',
      'expSave',
    ]) {
      expect(HTML).toContain(`'${n}'`);
    }
    expect(HTML).toContain('].forEach(function(n){ w6BusyWrap(n, true); });');
    expect(HTML).toContain('var __w6finLocks = {};');
    // api() promises launched by the handler are captured for release
    expect(HTML).toContain('if(__w6apiCapture) __w6apiCapture.push(p);');
    // expense save additionally holds dnSubmitLock across photo upload
    expect(HTML).toContain("dnSubmitLock('exp-save')");
    expect(HTML).toContain("dnSubmitUnlock('exp-save')");
  });

  it('second call with same args is ignored while in flight; release on settle', async () => {
    const sandbox: Record<string, unknown> = {
      window: {},
      document: { contains: () => true },
      toast: () => undefined,
      setTimeout: () => 0,
      console,
    };
    sandbox.window = sandbox; // handlers live on window in the page
    let calls = 0;
    const resolvers: Array<() => void> = [];
    sandbox.approveRefund = () => {
      calls++;
      const p = new Promise<void>((res) => resolvers.push(res));
      // the real api() wrapper pushes into the capture array
      const capture = sandbox.__w6apiCapture as
        Array<Promise<void>> | null | undefined;
      if (capture) capture.push(p);
      return undefined; // financial handlers do not return their promise
    };
    vm.createContext(sandbox);
    vm.runInContext(
      'var __w6busyDepth = 0; var __w6finLocks = {}; var __w6clickBtn = null; var __w6apiCapture = null;\n' +
        extractFn('w6BusyWrap') +
        "\nw6BusyWrap('approveRefund', true);",
      sandbox,
    );
    const approveRefund = sandbox.approveRefund as (id: string) => void;
    approveRefund('r1');
    approveRefund('r1'); // double-click, same refund
    expect(calls).toBe(1);
    approveRefund('r2'); // different refund stays independent
    expect(calls).toBe(2);
    resolvers[0](); // first request settles
    await new Promise((r) => setImmediate(r));
    approveRefund('r1'); // retry after settle is allowed again
    expect(calls).toBe(3);
  });

  it('handler that launches no request (validation) releases immediately', () => {
    const sandbox: Record<string, unknown> = {
      document: { contains: () => true },
      toast: () => undefined,
      setTimeout: () => 0,
      console,
    };
    sandbox.window = sandbox;
    let calls = 0;
    sandbox.confirmRejectRefund = () => {
      calls++;
    }; // e.g. empty reason
    vm.createContext(sandbox);
    vm.runInContext(
      'var __w6busyDepth = 0; var __w6finLocks = {}; var __w6clickBtn = null; var __w6apiCapture = null;\n' +
        extractFn('w6BusyWrap') +
        "\nw6BusyWrap('confirmRejectRefund', true);",
      sandbox,
    );
    const confirmRejectRefund = sandbox.confirmRejectRefund as (
      id: string,
    ) => void;
    confirmRejectRefund('r1');
    confirmRejectRefund('r1');
    expect(calls).toBe(2);
  });
});

describe('R4-D458 — ad idempotency key stable per intent', () => {
  it('no per-attempt random ad key remains; every ad path is fingerprinted', () => {
    expect(HTML).not.toContain('newAdIdemKey');
    expect(HTML).toContain("var adIdemScope = 'listing:' + kind;");
    expect(HTML).toContain('adIdemKey(adIdemScope, adIdemFp)');
    for (const scope of ["'car'", "'vendor-ad'", "'customer-ad'"]) {
      expect(HTML).toContain(`adIdemKey(${scope}`);
    }
    for (const scope of [
      'adIdemScope',
      "'car'",
      "'vendor-ad'",
      "'customer-ad'",
    ]) {
      expect(HTML).toContain(`adIdemClear(${scope})`);
    }
  });

  it('same intent re-sends the same key; content change or success mints a new one', () => {
    const store = new Map<string, string>();
    const sandbox: Record<string, unknown> = {
      window: {},
      imgVal: () => '',
      console,
      // Team B: idem keys persist in localStorage now.
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, v),
        removeItem: (k: string) => void store.delete(k),
      },
    };
    vm.createContext(sandbox);
    vm.runInContext(
      [
        "var DN_IDEM_KEYS_KEY = 'dn-idem-keys-v1'; var DN_QUEUE_TTL_MS = 604800000; var DN_IDEM_TTL_MS = 30 * 24 * 60 * 60 * 1000; var __dnIdemSnapshot = {}; var __dnIdemExpiryWarned = false; var __dnIdemPersistWarned = false; var __dnIdemPersistFailed = false;",
        extractFn('dnIdemHash'),
        extractFn('dnIdemHashLegacy'),
        extractFn('dnIdemLoad'),
        extractFn('dnIdemSave'),
        extractFn('dnNewIdemKey'),
        extractFn('dnTokenClaims'),
        extractFn('dnIdemScope'),
        extractFn('dnIdemKey'),
        extractFn('dnIdemClear'),
        extractFn('adImgFp'),
        extractFn('adIdemKey'),
        extractFn('adIdemClear'),
      ].join('\n'),
      sandbox,
    );
    const adIdemKey = sandbox.adIdemKey as (
      scope: string,
      parts: unknown[],
    ) => string;
    const adIdemClear = sandbox.adIdemClear as (scope: string) => void;
    const parts = ['title', 200, 'wallet', 'receipt-1'];
    const k1 = adIdemKey('vendor-ad', parts);
    // ambiguous failure + manual retry with identical content
    expect(adIdemKey('vendor-ad', parts.slice())).toBe(k1);
    // content change = a different intent = new key
    const k2 = adIdemKey('vendor-ad', ['title', 200, 'wallet', 'receipt-2']);
    expect(k2).not.toBe(k1);
    // confirmed success clears, so an identical later ad is a new ad
    adIdemClear('vendor-ad');
    expect(
      adIdemKey('vendor-ad', ['title', 200, 'wallet', 'receipt-2']),
    ).not.toBe(k2);
    // scopes are independent
    expect(adIdemKey('car', parts)).not.toBe(adIdemKey('customer-ad', parts));
  });
});

describe('R4-D465 — no permanent observer / full-page scan', () => {
  it('body MutationObserver and body.textContent scan are gone', () => {
    expect(HTML).not.toContain('__w5obs');
    expect(HTML).not.toContain('w5ScheduleSweep');
    expect(HTML).not.toContain('document.body.textContent');
    // Four observers only: the short-lived modal one that
    // disconnects itself on success, the AR/EN i18n one (runs
    // ONLY while English is active), and two field-enhancement
    // ones that scan ONLY added subtrees (number/password/input
    // fields) — never a body.textContent full-page scan.
    expect(HTML.match(/new MutationObserver/g) ?? []).toHaveLength(4);
    expect(HTML).toContain('dnEnhanceNumberFields(node)');
    expect(HTML).toContain('dnEnhancePasswordFields(document)');
    expect(HTML).toContain('obs.disconnect()');
    expect(HTML).toContain("if(lang !== 'en' || applying) return;");
    expect(HTML).toContain('function stopObserver()');
  });

  it('copy is fixed at the template source and patched targetedly', () => {
    expect(HTML).toContain(
      '<h2>دليل الأعضاء وأصحاب الأنشطة والموظفين — بحث وملف كامل</h2>',
    );
    expect(HTML).not.toContain('دليل الأعضاء والتجار والموظفين');
    expect(HTML).toContain("appRoot.querySelectorAll('.demo-badge')");
  });

  it('unchanged fee list does not re-render the page', () => {
    expect(HTML).toContain(
      'if(feeSig && feeSig === window.__w5FeeSig) return true;',
    );
  });
});

describe('R4-D466 — bounded caches', () => {
  it('caps are wired into every cache write path', () => {
    expect(HTML).toContain('var W6_DRAFTS_MAX = 200;');
    expect(HTML).toContain('var W6_CACHE_MAX = 160;');
    expect(HTML).toContain('w6PruneDrafts();');
    expect(HTML).toContain('w6PruneAvailCaches();');
    // both earlier-layer priceCache writers prune too
    expect(
      HTML.match(
        /if\(typeof w6PruneAvailCaches === 'function'\) w6PruneAvailCaches\(\);/g,
      ) ?? [],
    ).toHaveLength(2);
  });

  it('w6CacheCap evicts oldest entries down to the cap', () => {
    const sandbox: Record<string, unknown> = { console };
    vm.createContext(sandbox);
    vm.runInContext(extractFn('w6CacheCap'), sandbox);
    const cache: Record<string, { at: number }> = {};
    for (let i = 0; i < 10; i++) cache['k' + i] = { at: i };
    const w6CacheCap = sandbox.w6CacheCap as (
      cache: Record<string, { at: number }>,
      cap: number,
    ) => void;
    w6CacheCap(cache, 4);
    expect(Object.keys(cache).sort()).toEqual(['k6', 'k7', 'k8', 'k9']);
    w6CacheCap(cache, 4); // under cap: no-op
    expect(Object.keys(cache)).toHaveLength(4);
  });

  it('w6PruneDrafts caps drafts keeping the newest', () => {
    const sandbox: Record<string, unknown> = { console };
    vm.createContext(sandbox);
    vm.runInContext(
      'var W6_DRAFTS = {}; var W6_DRAFTS_MAX = 200;\n' +
        extractFn('w6PruneDrafts'),
      sandbox,
    );
    const drafts = sandbox.W6_DRAFTS as Record<string, string>;
    for (let i = 0; i < 260; i++) drafts['f' + i] = 'v' + i;
    (sandbox.w6PruneDrafts as () => void)();
    expect(Object.keys(drafts)).toHaveLength(200);
    expect(drafts['f259']).toBe('v259');
    expect(drafts['f0']).toBeUndefined();
  });
});

describe('script blocks', () => {
  it('all 45 frontend script blocks parse', () => {
    const blocks: string[] = [];
    let cur: string[] | null = null;
    for (const line of HTML.split('\n')) {
      const t = line.trim();
      if (t === '<script>') cur = [];
      else if (t.startsWith('<script>/*'))
        cur = [line.replace('<script>', '')];
      else if (t === '</script>' && cur) {
        blocks.push(cur.join('\n'));
        cur = null;
      } else if (cur && t.endsWith('</script>')) {
        // Head block whose closing tag shares the last code line.
        cur.push(line.replace('</script>', ''));
        blocks.push(cur.join('\n'));
        cur = null;
      } else if (cur) cur.push(line);
      else if (t.startsWith('<script>') && t.endsWith('</script>'))
        blocks.push(t.slice(8, -9));
    }
    expect(blocks).toHaveLength(45); // 44 + content-i18n block, ONE engine (merge 2026-12-15)
    for (const b of blocks) expect(() => new vm.Script(b)).not.toThrow();
  });
});
