// ADV6 UI fixes (2026-12-21): 0 P0 / 0 P1 / 8 P2 from
// diarb-negm-adv6-ui-2026-12-21.md, on top of be1aa4d3 with the
// unmerged fix/ui-adv5-20261221 (118fafee) merged in. Pure helpers
// are extracted from the shipped file and executed in a vm; the
// rest is pinned statically.
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const ROOT = path.join(__dirname, '..', '..');
const HTML = fs.readFileSync(
  path.join(ROOT, 'frontend', 'index.html'),
  'utf-8',
);
const HEADERS = fs.readFileSync(
  path.join(ROOT, 'frontend', '_headers'),
  'utf-8',
);
const PRIVACY = fs.readFileSync(
  path.join(ROOT, 'frontend', 'privacy.html'),
  'utf-8',
);
const OFFLINE = fs.readFileSync(
  path.join(ROOT, 'frontend', 'offline.html'),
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
function lineOf(from: string): string {
  const a = HTML.indexOf(from);
  expect(a).toBeGreaterThan(-1);
  return HTML.slice(a, HTML.indexOf('\n', a));
}

describe('P2-1 CSP: exact connect-src, no frame-src, loopback stripped at publish', () => {
  it('meta + _headers carry no https:/wss: connect opening and frame-src none', () => {
    for (const policy of [HTML, HEADERS]) {
      expect(policy).not.toContain("connect-src 'self' https: wss:");
      expect(policy).not.toContain('frame-src https://www.google.com');
      expect(policy).toContain("frame-src 'none'");
      expect(policy).toContain(
        "connect-src 'self' https://diarb-negm-production.up.railway.app",
      );
    }
    expect(HEADERS).not.toContain('http://localhost');
    expect(HEADERS).not.toContain('http://127.0.0.1');
  });

  it('stamp-version strips the source-only loopback entries and refuses survivors', () => {
    expect(STAMP).toContain(
      "-e 's| http://127\\.0\\.0\\.1:\\* http://localhost:\\*||'",
    );
    expect(STAMP).toContain('CSP_LOOPBACK_LEFT');
    expect(STAMP).toContain('CSP_LOOPBACK_FINAL');
    expect(STAMP).toContain('refusing to publish');
  });

  it('the file has no iframe for frame-src to serve', () => {
    expect(HTML).not.toContain('<iframe');
  });
});

describe('P2-2 clickjacking frame guard on the headerless primary', () => {
  it('cross-origin framing hides the page and busts out; same-origin stays', () => {
    const guard = slice('ADV6-UI P2-2 clickjacking', '</script>');
    expect(guard).toContain('window.top===window.self');
    expect(guard).toContain('window.top.location.origin');
    expect(guard).toContain("document.documentElement.style.display='none'");
    expect(guard).toContain('window.top.location.replace');
    // Guard runs in <head>, before the app scripts.
    expect(HTML.indexOf('ADV6-UI P2-2')).toBeLessThan(
      HTML.indexOf('var API_BASE'),
    );
  });
});

describe('P2-3 expansion-centre links go through safeHref', () => {
  it('no dynamic expansion href is esc-only any more', () => {
    expect(HTML).not.toContain('href="\'+esc(svc.currentLink)');
    expect(HTML).not.toContain('href="\'+esc(svc.dashboardLink)');
    expect(HTML).toContain('safeHref(svc.currentLink)');
    expect(HTML).toContain('safeHref(svc.dashboardLink)');
    expect(HTML).toContain('if(!svc || !safeUrl(svc.currentLink)) return;');
  });
});

describe('P2-4 directionsUrl host gate before the Google Maps label', () => {
  const ctx: Record<string, unknown> = { URL };
  vm.createContext(ctx);
  vm.runInContext(
    [
      lineOf('function esc(s){'),
      slice('function safeUrl(u, opts){', 'function safeHref'),
      lineOf('var DN_MAPS_HOSTS'),
      slice('function dnDirectionsUrl(u){', 'function locationLinkHTML'),
      'this.dnDirectionsUrl = dnDirectionsUrl; this.dnDirectionsLabel = dnDirectionsLabel;',
    ].join('\n'),
    ctx,
  );
  const url = ctx.dnDirectionsUrl as (u: unknown) => string;
  const label = ctx.dnDirectionsLabel as (u: unknown) => string;

  it('accepts known maps hosts only', () => {
    expect(
      url('https://www.google.com/maps/dir/?api=1&destination=30.7,31.4'),
    ).toContain('google.com');
    expect(url('https://maps.apple.com/?daddr=30.7,31.4')).toContain(
      'apple.com',
    );
    expect(url('https://evil.example/maps')).toBe('');
    expect(url('https://www.google.com.evil.example/maps')).toBe('');
    expect(url('javascript:alert(1)')).toBe('');
    expect(url('https://user:pass@www.google.com/maps')).toBe('');
    expect(url(null)).toBe('');
  });

  it('labels Google only for Google hosts', () => {
    expect(label('https://www.google.com/maps')).toContain('جوجل مابس');
    expect(label('https://www.openstreetmap.org/')).not.toContain('جوجل مابس');
  });

  it('all three directions sites use the gate, none raw safeUrl', () => {
    expect(HTML).not.toContain('safeUrl(b.directionsUrl)');
    expect(HTML).not.toContain('safeUrl(pi.directionsUrl)');
    expect(
      (HTML.match(/dnDirectionsUrl\(/g) ?? []).length,
    ).toBeGreaterThanOrEqual(6);
  });
});

describe('P2-5 bidi controls stripped at the esc/escJs choke point', () => {
  const ctx: Record<string, unknown> = {};
  vm.createContext(ctx);
  vm.runInContext(
    [
      lineOf('function dnStripBidi(s){'),
      lineOf('function esc(s){'),
      lineOf('function escJs(s){'),
      slice('function isolateLtr(text){', 'function fmt(n){'),
      'this.esc = esc; this.escJs = escJs; this.isolateLtr = isolateLtr;',
    ].join('\n'),
    ctx,
  );
  const esc = ctx.esc as (s: unknown) => string;
  const escJs = ctx.escJs as (s: unknown) => string;
  const isolateLtr = ctx.isolateLtr as (s: unknown) => string;
  const BIDI = /[\u202A-\u202E\u2066-\u2069\u200E\u200F]/;

  it('esc/escJs drop overrides, embeddings, isolates and marks', () => {
    const spoof = 'محل \u202E123\u202C سعر \u2066x\u2069\u200F';
    expect(esc(spoof)).not.toMatch(BIDI);
    expect(esc(spoof)).toContain('محل');
    expect(escJs(spoof)).not.toMatch(BIDI);
    expect(esc('<b>\u202E')).toBe('&lt;b&gt;');
  });

  it('legitimate isolation is re-applied after escaping', () => {
    const out = isolateLtr(esc('طلب DN-12345 \u202Eمزيف'));
    expect(out).toContain('\u2066DN-12345\u2069');
    expect(out).not.toContain('\u202E');
    expect(HTML).toContain('isolateLtr(esc(msg))');
    expect(HTML).not.toContain('esc(isolateLtr(');
  });
});

describe('P2-6 gateway keys never kept as drafts after show-password', () => {
  const ctx: Record<string, unknown> = {};
  vm.createContext(ctx);
  vm.runInContext(
    [
      lineOf('var W6_DRAFT_SENSITIVE_RE'),
      lineOf('function w6DraftIdSensitive(id){'),
      slice('function w6DraftSensitive(el){', 'function w6ClearAllDrafts'),
      'this.byId = w6DraftIdSensitive; this.sensitive = w6DraftSensitive;',
    ].join('\n'),
    ctx,
  );
  const byId = ctx.byId as (id: string) => boolean;
  const sensitive = ctx.sensitive as (el: unknown) => boolean;

  it('the three reported gateway ids + hmac/webhook match', () => {
    for (const id of [
      'cg-kashier-api',
      'cg-paymob-public',
      'cg-generic-api',
      'cg-paymob-hmac',
      'cg-generic-webhook',
      'cg-kashier-secret',
    ]) {
      expect(byId(id)).toBe(true);
    }
    expect(byId('pf-name')).toBe(false);
    expect(byId('ot-key')).toBe(true);
  });

  it('data-sensitive marks a field whatever its id/type now is', () => {
    expect(sensitive({ id: 'x', name: '', dataset: { sensitive: '1' } })).toBe(
      true,
    );
    expect(sensitive({ id: 'pf-name', name: '', dataset: {} })).toBe(false);
  });

  it('gateway + expansion secret + password fields carry data-sensitive', () => {
    expect(HTML).toContain("type==='password'?' data-sensitive=\"1\"':''");
    expect(HTML).toContain("f.secret?' data-sensitive=\"1\"':''");
    expect(HTML).toContain("inp.setAttribute('data-sensitive', '1')");
  });
});

describe('P2-7 fmt/egp escaping, retry arg, hex colours', () => {
  const ctx: Record<string, unknown> = { dnLang: () => 'ar' };
  vm.createContext(ctx);
  vm.runInContext(
    [
      lineOf('function esc(s){'),
      lineOf('function escJs(s){'),
      lineOf('function safeColor(c, fallback){'),
      lineOf('function fmt(n){'),
      lineOf('function egp(n){'),
      slice(
        'function dnLoadErrHTML(msg, retryKey, retryArg){',
        'function dnStaleNoteHTML',
      ),
      'this.fmt = fmt; this.egp = egp; this.safeColor = safeColor; this.err = dnLoadErrHTML;',
    ].join('\n'),
    ctx,
  );
  const fmt = ctx.fmt as (n: unknown) => string;
  const egp = ctx.egp as (n: unknown) => string;
  const safeColor = ctx.safeColor as (c: unknown, f?: string) => string;
  const err = ctx.err as (m: string, k: string, a: unknown) => string;

  it('non-numeric fmt/egp output is escaped, Infinity is a dash', () => {
    expect(fmt('<img src=x onerror=alert(1)>')).not.toContain('<img');
    expect(fmt('…')).toBe('…');
    expect(fmt(1234)).toBe('1,234');
    expect(fmt(Infinity)).toBe('—');
    expect(egp('"><script>')).not.toContain('<script>');
    expect(egp(15.1)).toBe('15.10 ج.م');
    expect(egp(Infinity)).toBe('غير متاح'); // absent money is unavailable, never a fake dash/zero (F-06)
  });

  it('retry arg cannot break out of the inline handler', () => {
    const html = err('خطأ', 'vendorrefunds', 'x\');alert(1);//"');
    expect(html).not.toContain('");alert');
    expect(html).toContain('&quot;');
  });

  it('safeColor accepts only #rrggbb', () => {
    expect(safeColor('#4b3ca3')).toBe('#4b3ca3');
    expect(safeColor('red;position:fixed')).toBe('#4b3ca3');
    expect(safeColor('#fff')).toBe('#4b3ca3');
    expect(safeColor('"><svg onload=alert(1)>')).toBe('#4b3ca3');
    expect(safeColor(null, '#000000')).toBe('#000000');
  });

  it('every dynamic style colour site is gated', () => {
    for (const raw of [
      "background:'+esc(bn.color)",
      "solid '+esc(bn.color)",
      "color:'+esc(bn.color)",
      "--dn-accent:'+(p.color",
      "--dn-accent:'+l.color",
      "--dn-accent:'+b.colorFor",
      "--dn-accent:'+(c.color",
      "--dn-accent:'+(c?c.color",
    ]) {
      expect(HTML).not.toContain(raw);
    }
    expect(HTML).toContain('var col = safeColor(c.color);');
    expect((HTML.match(/safeColor\(/g) ?? []).length).toBeGreaterThanOrEqual(9);
  });
});

describe('P2-8 keyboard cards + privacy/offline CSP', () => {
  it('the five reported cards are focusable and Enter/Space activated', () => {
    expect((HTML.match(/onkeydown="dnCardKey\(event\)"/g) ?? []).length).toBe(
      5,
    );
    expect(
      (HTML.match(/role="button" tabindex="0" aria-label=/g) ?? []).length,
    ).toBeGreaterThanOrEqual(5);
    const ctx: Record<string, unknown> = {};
    vm.createContext(ctx);
    vm.runInContext(
      slice('function dnCardKey(ev){', '/* User-generated content') +
        ';this.k = dnCardKey;',
      ctx,
    );
    const k = ctx.k as (ev: unknown) => void;
    let clicks = 0;
    const card = { click: () => clicks++ };
    k({
      key: 'Enter',
      target: card,
      currentTarget: card,
      preventDefault: () => undefined,
    });
    k({
      key: ' ',
      target: card,
      currentTarget: card,
      preventDefault: () => undefined,
    });
    // Inner button keeps native behaviour: no card activation.
    k({
      key: 'Enter',
      target: {},
      currentTarget: card,
      preventDefault: () => undefined,
    });
    k({
      key: 'Tab',
      target: card,
      currentTarget: card,
      preventDefault: () => undefined,
    });
    expect(clicks).toBe(2);
  });

  it('privacy/offline ship a locked-down meta CSP before any script', () => {
    for (const page of [PRIVACY, OFFLINE]) {
      const cspAt = page.indexOf('http-equiv="Content-Security-Policy"');
      expect(cspAt).toBeGreaterThan(-1);
      expect(cspAt).toBeLessThan(page.indexOf('<script'));
      expect(page).toContain("default-src 'none'");
      expect(page).toContain("frame-src 'none'");
      expect(page).not.toContain('https:');
    }
  });
});
