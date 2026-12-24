// ADV5 UI fixes (2026-12-21): 3 P1 + 9 P2 from
// diarb-negm-adv5-ui-2026-12-21.md. SW behaviour is executed in a
// vm; pure helpers are extracted and executed; the rest is pinned.
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const ROOT = path.join(__dirname, '..', '..');
const HTML = fs.readFileSync(
  path.join(ROOT, 'frontend', 'index.html'),
  'utf-8',
);
const SW = fs.readFileSync(path.join(ROOT, 'frontend', 'sw.js'), 'utf-8');
const HEADERS = fs.readFileSync(
  path.join(ROOT, 'frontend', '_headers'),
  'utf-8',
);
const STAMP = fs.readFileSync(
  path.join(ROOT, 'tools', 'stamp-version.sh'),
  'utf-8',
);

function slice(from: string, to: string): string {
  const a = HTML.indexOf(from);
  const b = HTML.indexOf(to, a + from.length);
  expect(a).toBeGreaterThan(-1);
  expect(b).toBeGreaterThan(a);
  return HTML.slice(a, b);
}

describe('P1-1 no native confirm survives the merge', () => {
  it('window.confirm / bare confirm are gone; both sites use dnConfirm', () => {
    expect(HTML).not.toContain('window.confirm(');
    const noComments = HTML.replace(/\/\*[\s\S]*?\*\//g, '');
    expect(noComments.match(/(?<![\w.])confirm\(/g) ?? []).toHaveLength(0);
    expect(HTML).toContain('async function confirmCourierCashSettled(oid)');
    expect(HTML).toContain('async function aiImgApprove()');
    expect(
      slice('async function aiImgApprove()', 'function aiImgReject()'),
    ).toContain('await dnConfirm(dnPickContent(');
  });
});

describe('P1-3 every direct API fetch/XHR carries the build header', () => {
  it('each fetch(API_BASE site routes headers through dnApiHeaders', () => {
    const sites = [...HTML.matchAll(/fetch\(API_BASE/g)].map(
      (m) => m.index ?? 0,
    );
    expect(sites.length).toBeGreaterThan(10);
    for (const i of sites) {
      const window_ = HTML.slice(Math.max(0, i - 3000), i + 500);
      expect(window_).toContain('dnApiHeaders');
    }
  });
  it('each XHR POST to the API sets headers from dnApiHeaders', () => {
    const sites = [...HTML.matchAll(/xhr\.open\('POST', API_BASE/g)].map(
      (m) => m.index ?? 0,
    );
    expect(sites).toHaveLength(2);
    for (const i of sites) {
      expect(HTML.slice(Math.max(0, i - 900), i + 600)).toContain(
        'dnApiHeaders',
      );
    }
  });
  it('dnApiHeaders stamps X-DN-Build and cannot be overridden away', () => {
    const code = slice(
      'function dnApiHeaders(tok, extra){',
      '/* PWA P2-5: app base path',
    );
    const ctx: Record<string, unknown> = {
      DN_BUILD: 'abc1234',
      getToken: () => 'tok1',
    };
    vm.createContext(ctx);
    vm.runInContext(code + ';this.h = dnApiHeaders;', ctx);
    const h = ctx.h as (
      tok?: string | null,
      extra?: Record<string, string>,
    ) => Record<string, string>;
    expect(h()).toMatchObject({
      'X-DN-Build': 'abc1234',
      Authorization: 'Bearer tok1',
    });
    expect(h(null, { 'X-DN-Build': 'spoof' })['X-DN-Build']).toBe('abc1234');
    expect(h(null).Authorization).toBeUndefined();
  });
});

/* ---- service worker executed in a vm (P1-2) ---- */
function bootSw(fetchImpl: (req: { url: string }) => Promise<unknown>) {
  const handlers: Record<string, (e: never) => void> = {};
  const store = new Map<string, unknown>();
  const ctx: Record<string, unknown> = {
    console,
    URL,
    Promise,
    Response: class {
      constructor(
        public body: string,
        public init: unknown,
      ) {}
    },
    caches: {
      open: () =>
        Promise.resolve({
          add: (u: string) =>
            Promise.resolve(void store.set(u, { body: 'CACHED:' + u })),
          put: (u: string, r: unknown) => Promise.resolve(void store.set(u, r)),
          match: (u: string) => Promise.resolve(store.get(u)),
        }),
      match: (u: string) => Promise.resolve(store.get(u)),
      keys: () => Promise.resolve([]),
      delete: () => Promise.resolve(true),
    },
    fetch: fetchImpl,
  };
  ctx.self = ctx;
  ctx.location = { origin: 'https://example.github.io' };
  ctx.registration = {
    scope: 'https://example.github.io/diarb-negm/',
    showNotification: () => Promise.resolve(undefined),
    pushManager: { subscribe: () => Promise.reject(new Error('no')) },
  };
  ctx.clients = {
    claim: () => Promise.resolve(undefined),
    matchAll: () => Promise.resolve([]),
    openWindow: () => Promise.resolve(undefined),
  };
  ctx.skipWaiting = () => Promise.resolve(undefined);
  ctx.addEventListener = (name: string, fn: (e: never) => void) => {
    handlers[name] = fn;
  };
  vm.createContext(ctx);
  vm.runInContext(SW, ctx);
  const navigate = (url: string): Promise<unknown> => {
    let responded: Promise<unknown> | undefined;
    handlers.fetch({
      request: { method: 'GET', mode: 'navigate', url },
      respondWith: (p: Promise<unknown>) => {
        responded = p;
      },
    } as never);
    return responded as Promise<unknown>;
  };
  return { store, navigate };
}
const htmlRes = (body: string) => ({
  ok: true,
  body,
  headers: { get: () => 'text/html; charset=utf-8' },
  clone() {
    return htmlRes(body);
  },
});
const SCOPE = 'https://example.github.io/diarb-negm/';

describe('P1-2 shell cache is never poisoned by sibling pages', () => {
  it('privacy visit does not overwrite the shell; root visit does', async () => {
    const { store, navigate } = bootSw((req) =>
      Promise.resolve(htmlRes('PAGE:' + req.url)),
    );
    store.set(SCOPE, { body: 'SHELL' });
    await navigate(SCOPE + 'privacy.html?lang=en');
    // give the fire-and-forget cache put a tick
    await new Promise((r) => setTimeout(r, 10));
    expect((store.get(SCOPE) as { body: string }).body).toBe('SHELL');
    await navigate(SCOPE);
    await new Promise((r) => setTimeout(r, 10));
    expect((store.get(SCOPE) as { body: string }).body).toBe('PAGE:' + SCOPE);
  });
  it('offline privacy serves offline.html, offline root serves shell', async () => {
    const { store, navigate } = bootSw(() =>
      Promise.reject(new Error('offline')),
    );
    store.set(SCOPE, { body: 'SHELL' });
    store.set(SCOPE + 'offline.html', { body: 'OFFLINE' });
    await expect(navigate(SCOPE + 'privacy.html')).resolves.toMatchObject({
      body: 'OFFLINE',
    });
    await expect(navigate(SCOPE)).resolves.toMatchObject({ body: 'SHELL' });
    await expect(navigate(SCOPE + 'index.html')).resolves.toMatchObject({
      body: 'SHELL',
    });
    // extensionless SPA deep link offline -> shell, not offline.html
    await expect(navigate(SCOPE + 'orders/123')).resolves.toMatchObject({
      body: 'SHELL',
    });
  });
});

describe('P2-1/P2-2 version floor + queue hold', () => {
  it('minBuild is a floor with allowedBuilds; flag cleared + read in api()', () => {
    expect(HTML).toContain('v.allowedBuilds');
    expect(HTML).toContain('__belowFloor');
    expect(HTML).toContain('window.__dnUpdateRequired = false');
    expect(
      slice('function api(path, method, body, opts){', 'function apiGet'),
    ).toContain('window.__dnUpdateRequired');
    expect(STAMP).toContain('allowedBuilds');
    expect(STAMP).toContain('merge-base --is-ancestor');
  });
  it('426 holds the queue entry pending with an update label', () => {
    expect(HTML).toContain("r.lastError = 'update-required'");
    expect(HTML).toContain('update-required');
    const sync = slice(
      'function dnOfflineQueueSync(force){',
      'function dnQueueEntryLabel',
    );
    expect(sync.indexOf('err.status === 426')).toBeGreaterThan(-1);
    expect(sync.indexOf('err.status === 426')).toBeLessThan(
      sync.indexOf("r.state = 'failed'"),
    );
  });
});

describe('P2-3 push detach unified + sequenced', () => {
  it('one detach implementation; switch returns promise; setToken chains', () => {
    expect(
      HTML.match(/fetch\(API_BASE \+ '\/push\/subscriptions'/g),
    ).toHaveLength(1);
    expect(
      slice('function dnDetachPushOnLogout(){', '/* Notify-extra P2-8'),
    ).toContain('dnPushUnsubscribeOnLogout(tok)');
    expect(HTML).toContain('return dnPushUnsubscribeOnLogout(prevTok);');
    expect(HTML).toContain('__pushSwitch.then(function()');
  });
});

describe('P2-4 AI approve only a seen preview, once', () => {
  it('busy lock + imageUrl gate on approve/reject/generate + render', () => {
    const approve = slice(
      'async function aiImgApprove()',
      'function vendorProducts(b){',
    );
    expect(approve).toContain('AI_IMG.busy');
    expect(approve).toContain('!AI_IMG.imageUrl');
    expect(HTML).toContain("if(!AI_IMG.imageUrl) AI_IMG.state = 'failed';");
    expect(HTML).toContain('(AI_IMG.imageUrl && !AI_IMG.busy)');
  });
});

describe('P2-5 EN surfaces', () => {
  it('update toast, queue badge, push card, AI panel, chat, voice', () => {
    expect(HTML).toContain('You must update the app before continuing');
    expect(HTML).toContain('Cancel all pending');
    expect(HTML).toContain('App notifications');
    expect(HTML).toContain('AI-generated image — awaiting your approval');
    expect(HTML).toContain('Order chat — with ');
    expect(HTML).toContain('asstVoiceFor(__replyEn');
    expect(HTML).toContain('Listening… speak now');
  });
});

describe('P2-6 Arabic digits + separators + number fields', () => {
  it('dnNormDigits converts ٫/٬ and Eastern digits', () => {
    const code = slice(
      'function dnNormDigits(v){',
      '/* ADV5-UI P2-6: type=number',
    );
    const ctx: Record<string, unknown> = {};
    vm.createContext(ctx);
    vm.runInContext(code + ';this.f = dnNormDigits;', ctx);
    const f = ctx.f as (v: string) => string;
    expect(f('١٢٫٥')).toBe('12.5');
    expect(f('١٬٠٠٠')).toBe('1000');
    expect(f('۰۱۰')).toBe('010');
  });
  it('number fields are enhanced to text+inputmode at runtime', () => {
    expect(HTML).toContain('function dnEnhanceNumberFields(root)');
    expect(HTML).toContain("inp.setAttribute('type', 'text')");
    expect(HTML).toContain('data-dn-digits');
  });
});

describe('P2-7 duplicate top-level definitions', () => {
  it('budgetCanView/Manage defined once; stricter variants renamed', () => {
    expect(HTML.match(/^function budgetCanView\(\)/gm)).toHaveLength(1);
    expect(HTML.match(/^function budgetCanManage\(\)/gm)).toHaveLength(1);
    expect(HTML).toContain('function budgetReceivablesCanView()');
    expect(HTML).toContain('function budgetCashflowCanView()');
  });
  it('no NEW duplicate top-level function names beyond the documented overrides', () => {
    const counts = new Map<string, number>();
    // Top-level only: nested helpers (add/apply/done/fmt/iso/langOf
    // inside other functions, unindented in this file) are scoped,
    // not global shadowing. Track brace depth over code with
    // strings/comments blanked.
    const blanked = HTML.replace(
      /'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
      (m) => ' '.repeat(m.length),
    );
    let depth = 0;
    for (const line of blanked.split('\n')) {
      const m = /^(?:async )?function ([A-Za-z_$][\w$]*)\(/.exec(line);
      if (m && depth === 0) counts.set(m[1], (counts.get(m[1]) ?? 0) + 1);
      for (const ch of line) {
        if (ch === '{') depth++;
        else if (ch === '}') depth = Math.max(0, depth - 1);
      }
    }
    const dups = [...counts.entries()]
      .filter(([, n]) => n > 1)
      .map(([name]) => name)
      .sort();
    // Documented intentional overrides (later definition wins by
    // design — render/save replacements + early-boot label). Any
    // new name here is a merge-shadowing regression.
    expect(dups).toEqual(
      [
        'adminJoinRequests',
        'adminSubs',
        'approveJoinRequest',
        'courierName',
        'openNotifications',
        'renderRoleBar',
        'renderSearchPage',
        'saveCourierSetup',
        'saveProduct',
        'submitAdRequest',
        'submitListing',
        'taskForOrder',
        'vendorCourierBox',
        'vendorPay',
        'vendorRenewAd',
        'vendorRxCourierBox',
        'wfinActivationLabel',
        'listingsExtraHTML',
      ].sort(),
    );
  });
});

describe('P2-8/P2-9 hash while sheet open + PWA publish leftovers', () => {
  it('pending hash is stored and applied on close', () => {
    expect(HTML).toContain('__dnPendingNavHash');
    expect(
      slice(
        'function closeModal(fromPop, popOne){',
        'function dnModalFocusDescriptor',
      ),
    ).toContain('applyNavHash(true, __pendingHash)');
  });
  it('_headers + provenance cover offline/manifest-en; ?lang honoured', () => {
    expect(HEADERS).toContain('/offline.html\n  Cache-Control: no-cache');
    expect(HEADERS).toContain('/manifest-en.webmanifest');
    expect(STAMP).toContain(
      'privacy.html offline.html sw.js manifest.webmanifest manifest-en.webmanifest',
    );
    expect(HTML).toContain("new URLSearchParams(location.search).get('lang')");
  });
});
