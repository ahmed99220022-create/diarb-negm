// Blocker-privacy — frontend drafts/storage/SRI pins + behaviour.
//  - W6_DRAFTS never captures code/payment/identity fields and is
//    cleared on logout, account switch and impersonation transitions.
//  - localStorage drafts (join/ad/wizard) expire after 7 days; legacy
//    drafts without savedAt are deleted, not restored.
//  - Wizard draft never persists bank/wallet/insta, and legacy payment
//    fields in a stored draft are ignored on apply.
//  - Tesseract script + worker load with SRI (hashes cross-checked
//    jsDelivr vs unpkg for 5.1.1 on 2026-12-13); core/lang CDN files
//    remain unverified by library design (documented in index.html).
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);
const HEADERS = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', '_headers'),
  'utf-8',
);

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
    if (inStr) {
      if (c === '\\') {
        i++;
        continue;
      }
      if (c === inStr) inStr = null;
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

describe('blocker-privacy — W6 drafts sensitive exclusion', () => {
  it('sensitive ids/autocomplete are never drafted; normal fields are', () => {
    const sandbox: Record<string, unknown> = {
      W6_DRAFTS: {},
      W6_DRAFT_EXCLUDE: { 'mine-f-type': true, 'mine-f-status': true },
      console,
    };
    sandbox.window = sandbox;
    const re = HTML.match(/var W6_DRAFT_SENSITIVE_RE = (\/[^;]+;)/);
    expect(re).toBeTruthy();
    vm.createContext(sandbox);
    vm.runInContext(
      `var W6_DRAFT_SENSITIVE_RE = ${re![1]}\n` +
        extractFn('w6DraftIdSensitive') +
        extractFn('w6DraftSensitive') +
        extractFn('w6ClearAllDrafts') +
        extractFn('w6PruneDrafts') +
        'var W6_DRAFTS_MAX = 200;\n' +
        extractFn('w6DraftSave'),
      sandbox,
    );
    const api = sandbox as unknown as {
      W6_DRAFTS: Record<string, string | undefined>;
      w6DraftSave: (e: unknown) => void;
      w6ClearAllDrafts: () => void;
    };
    const save = (id: string, value: string, ac = '') =>
      api.w6DraftSave({
        target: {
          id,
          name: '',
          value,
          type: 'text',
          dataset: {},
          getAttribute: (k: string) => (k === 'autocomplete' ? ac : null),
        },
      });
    for (const id of [
      'rg-code',
      'w3code-abc',
      'ob-bank',
      'ob-wallet',
      'ob-instapay',
      'mf-instapay',
      'w11-jr-license',
      'w3-receipt-no',
      'cp-code',
      'opd-bank',
      'x-otp',
      'user-pin',
    ]) {
      save(id, 'secret-value');
      expect(api.W6_DRAFTS[id]).toBeUndefined();
    }
    save('plain-field', 'x', 'one-time-code');
    expect(api.W6_DRAFTS['plain-field']).toBeUndefined();
    save('jrs-biz', 'محل');
    expect(api.W6_DRAFTS['jrs-biz']).toBe('محل');
    api.w6ClearAllDrafts();
    expect(Object.keys(api.W6_DRAFTS)).toHaveLength(0);
  });

  it('logout / account switch / impersonation clear drafts', () => {
    expect(HTML).toContain('dnClearAccountDrafts(prevCid)');
    // doLogout + empLogout both clear before session teardown
    expect(
      HTML.split('dnClearAccountDrafts((S.account && S.account.customerId)')
        .length - 1,
    ).toBe(2);
    expect(HTML.split('w6ClearAllDrafts()').length - 1).toBeGreaterThanOrEqual(
      3,
    );
  });
});

describe('blocker-privacy — stored draft expiry + payment strip', () => {
  it('dnDraftFresh: 7-day TTL, legacy/no-stamp deleted', () => {
    const removed: string[] = [];
    const sandbox: Record<string, unknown> = {
      localStorage: { removeItem: (k: string) => removed.push(k) },
      console,
    };
    vm.createContext(sandbox);
    vm.runInContext(
      'var DN_DRAFT_TTL_MS = 7 * 24 * 60 * 60 * 1000;\n' +
        extractFn('dnDraftFresh'),
      sandbox,
    );
    const api = sandbox as unknown as {
      dnDraftFresh: (d: unknown, k: string) => boolean;
    };
    const now = Date.now();
    expect(api.dnDraftFresh({ savedAt: now - 1000 }, 'k1')).toBe(true);
    expect(api.dnDraftFresh({ savedAt: now - 8 * 864e5 }, 'k2')).toBe(false);
    expect(api.dnDraftFresh({ biz: 'x' }, 'k3')).toBe(false);
    expect(api.dnDraftFresh(null, 'k4')).toBe(false);
    expect(removed).toEqual(['k2', 'k3', 'k4']);
  });

  it('all four stored drafts stamp savedAt and check freshness', () => {
    expect(HTML.split('savedAt: Date.now()').length - 1).toBe(4); // + product quick-add draft (Ahmed ease 2026-12-15)
    expect(
      HTML.split('if(!dnDraftFresh(dd, key)) return null;').length - 1,
    ).toBe(3);
  });

  it('wizard draft does not persist or restore payment fields', () => {
    const saveStart = HTML.indexOf('function obSaveDraft()');
    const saveBody = HTML.slice(
      saveStart,
      HTML.indexOf('function obLoadDraft()', saveStart),
    );
    expect(saveBody).not.toContain('bank: d.bank');
    expect(saveBody).not.toContain('wallet: d.wallet');
    expect(saveBody).not.toContain('insta: d.insta');
    const applyStart = HTML.indexOf('function obApplyDraft(ob)');
    const applyBody = HTML.slice(applyStart, applyStart + 3000);
    expect(applyBody).not.toContain('draft.d.wallet');
    expect(applyBody).not.toContain("['bank', 'insta']");
  });
});

describe('blocker-privacy — SRI + headers', () => {
  it('tesseract is self-hosted + SRI-pinned, no CDN code in the OCR worker', () => {
    // Capacity-debt (supply-adv5 P1-1 closed): script, worker, core
    // WASM and language data are same-origin vendored bytes pinned
    // by frontend/vendor/tesseract-5.1.1/SHA256SUMS.
    expect(HTML).toContain(
      "var W3_TESS_SRI = 'sha384-GJqSu7vueQ9qN0E9yLPb3Wtpd7OrgK8KmYzC8T1IysG1bcvxvIO4qtYR/D3A991F';",
    );
    expect(HTML).toContain('s.integrity = W3_TESS_SRI;');
    expect(HTML).toContain("vendor/tesseract-5.1.1/");
    expect(HTML).toContain("workerPath: w3TessBase() + 'worker.min.js'");
    expect(HTML).toContain('workerBlobURL: false');
    expect(HTML).not.toContain('cdn.jsdelivr.net');
    expect(HTML).not.toContain('unpkg.com');
  });

  it('mirror headers: HSTS/COOP/CORP/no-referrer, mic allowed for self', () => {
    expect(HEADERS).toContain('Strict-Transport-Security: max-age=31536000');
    expect(HEADERS).toContain('Referrer-Policy: no-referrer');
    expect(HEADERS).toContain('Cross-Origin-Opener-Policy: same-origin');
    expect(HEADERS).toContain('microphone=(self)');
    const perm = HEADERS.split('\n').find((l) =>
      l.includes('Permissions-Policy'),
    );
    expect(perm).not.toContain('microphone=()');
  });
});
