// CSP/XSS dynamic closure (Hassan P1, 2026-12-18).
// GitHub Pages (the primary host) ignores frontend/_headers, so the
// CSP must also ship as a <meta http-equiv> in index.html itself,
// before any script, mirroring the _headers policy (frame-ancestors
// is header-only and ignored in meta, so it stays in _headers).
// Behavioural XSS checks run the real esc/escJs/safeUrl from the
// shipped file in a vm against stored-XSS payloads.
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

function metaCsp(): string {
  const m = HTML.match(
    /<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]*)"/,
  );
  return m ? m[1] : '';
}

function directives(policy: string): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const part of policy.split(';')) {
    const tokens = part.trim().split(/\s+/).filter(Boolean);
    if (tokens.length) map.set(tokens[0], tokens.slice(1));
  }
  return map;
}

function extractFn(name: string): string {
  const start = HTML.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`function ${name} not found`);
  // esc/escJs are one-liners; safeUrl ends at the first closing brace
  // in column 0. Regex literals make naive brace counting unreliable.
  if (name === 'safeUrl') {
    const end = HTML.indexOf('\n}\n', start);
    if (end < 0) throw new Error(`unterminated function ${name}`);
    return HTML.slice(start, end + 2);
  }
  const end = HTML.indexOf('\n', start);
  return HTML.slice(start, end);
}

describe('CSP shipped in index.html (GitHub Pages primary)', () => {
  it('meta CSP exists before the first script', () => {
    const metaAt = HTML.indexOf('http-equiv="Content-Security-Policy"');
    const scriptAt = HTML.indexOf('<script');
    expect(metaAt).toBeGreaterThan(-1);
    expect(metaAt).toBeLessThan(scriptAt);
  });

  it('meta CSP locks down objects, base and forms; no eval/wildcard script', () => {
    const d = directives(metaCsp());
    expect(d.get('default-src')).toEqual(["'self'"]);
    expect(d.get('object-src')).toEqual(["'none'"]);
    expect(d.get('base-uri')).toEqual(["'self'"]);
    expect(d.get('form-action')).toEqual(["'self'"]);
    const script = d.get('script-src') ?? [];
    expect(script).not.toContain("'unsafe-eval'");
    expect(script).not.toContain('*');
    expect(script).not.toContain('https:');
    expect(script).toContain("'self'");
  });

  it('meta CSP mirrors the _headers policy except frame-ancestors, source-only loopback, publish-stamped upgrade', () => {
    const headerLine = HEADERS.split('\n').find((l) =>
      l.trim().startsWith('Content-Security-Policy:'),
    );
    expect(headerLine).toBeTruthy();
    const headerPolicy = (headerLine as string)
      .split('Content-Security-Policy:')[1]
      .trim();
    const fromHeaders = directives(headerPolicy);
    const fromMeta = directives(metaCsp());
    for (const [name, values] of fromHeaders) {
      if (name === 'frame-ancestors') continue;
      if (name === 'upgrade-insecure-requests') {
        // Source meta omits it (local http gate; security8 CSP
        // exception doc) and tools/stamp-version.sh adds it to
        // the published meta exactly once, fail-closed, so the
        // published policy mirrors _headers. Pinned here and in
        // security8-fix-20261222.spec.ts (source side).
        expect(fromMeta.has(name)).toBe(false);
        const stamp = fs.readFileSync(
          path.join(__dirname, '..', '..', 'tools', 'stamp-version.sh'),
          'utf-8',
        );
        expect(stamp).toContain('CSP_UPGRADE_STAMPED');
        expect(stamp).toContain('CSP_UPGRADE_FINAL');
        continue;
      }
      if (name === 'connect-src') {
        // ADV6-UI P2-1: source meta additionally carries the two
        // loopback entries for the local gate/dev stack;
        // stamp-version.sh strips them from the published file, so
        // production meta == _headers exactly.
        expect(fromMeta.get(name)).toEqual([
          ...values,
          'http://127.0.0.1:*',
          'http://localhost:*',
        ]);
        continue;
      }
      expect(fromMeta.get(name)).toEqual(values);
    }
  });

  it('connect-src is exact (ADV6-UI P2-1 + adv6-sec P2-1, OCR self-hosted): API only, loopback source-only', () => {
    // The gate/dev environment serves the backend over plain http on
    // loopback; without these two entries the source meta CSP blocks
    // it (Chromium Arabic 6/15 on the 5acd601e gate first run).
    // Production must not carry them: _headers never had them and
    // stamp-version.sh strips them from the published meta (pinned
    // in ui-adv6-fix-20261221.spec.ts). No https:/wss: wide opening:
    // every fetch/XHR in the file goes to the API origin, same-origin
    // version.json (OCR is self-hosted same-origin since
    // capacity-debt; no jsDelivr fetch remains).
    const headerLine = HEADERS.split('\n').find((l) =>
      l.trim().startsWith('Content-Security-Policy:'),
    );
    const headerPolicy = (headerLine as string)
      .split('Content-Security-Policy:')[1]
      .trim();
    const pinned = ["'self'", 'https://diarb-negm-production.up.railway.app'];
    // Mirror (production): exactly the pinned set — no https:/wss:
    // wildcard, no loopback.
    expect(directives(headerPolicy).get('connect-src')).toEqual(pinned);
    // Source meta: pinned + loopback only (stripped at publish).
    expect(directives(metaCsp()).get('connect-src')).toEqual([
      ...pinned,
      'http://127.0.0.1:*',
      'http://localhost:*',
    ]);
    // The publish strip is wired and fail-closed.
    const stamp = fs.readFileSync(
      path.join(__dirname, '..', '..', 'tools', 'stamp-version.sh'),
      'utf-8',
    );
    expect(stamp).toContain('CSP_LOOPBACK_LEFT');
    expect(stamp).toContain('CSP_LOOPBACK_FINAL');
    for (const policy of [metaCsp(), headerPolicy]) {
      const d = directives(policy);
      expect(d.get('frame-src')).toEqual(["'none'"]);
      const connect = d.get('connect-src') ?? [];
      expect(connect).not.toContain('https:');
      expect(connect).not.toContain('wss:');
      expect(connect).not.toContain('http:');
      expect(connect).not.toContain('*');
    }
  });

  it('referrer meta is no-referrer (Pages serves no Referrer-Policy)', () => {
    expect(HTML).toContain('<meta name="referrer" content="no-referrer"');
  });
});

describe('stored-XSS payloads through the real escapers', () => {
  const sandbox: Record<string, unknown> = {};
  vm.createContext(sandbox);
  vm.runInContext(
    [extractFn('esc'), extractFn('escJs'), extractFn('safeUrl')].join('\n'),
    sandbox,
  );
  const esc = sandbox.esc as (s: unknown) => string;
  const escJs = sandbox.escJs as (s: unknown) => string;
  const safeUrl = sandbox.safeUrl as (
    u: unknown,
    o?: Record<string, boolean>,
  ) => string;

  it('esc neutralises tag and attribute-breakout payloads', () => {
    for (const p of [
      '<script>alert(1)</script>',
      '"><img src=x onerror=alert(1)>',
      "'-alert(1)-'",
      '<svg onload=alert(1)>',
    ]) {
      const out = esc(p);
      expect(out).not.toContain('<');
      expect(out).not.toContain('>');
      expect(out).not.toContain('"');
      expect(out).not.toContain("'");
    }
  });

  it('escJs cannot break out of a single-quoted handler string', () => {
    const out = escJs("x');alert(1);//\n\\");
    expect(out).not.toMatch(/(?<!\\)'/);
    expect(out).not.toContain('\n');
  });

  it('safeUrl refuses script-bearing schemes', () => {
    for (const u of [
      'javascript:alert(1)',
      'JaVaScRiPt:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'http://example.com/x',
      '//evil.example/x',
      'https://example.com/"onmouseover="alert(1)',
    ]) {
      expect(safeUrl(u)).toBe('');
      expect(safeUrl(u, { img: true })).toBe('');
    }
    expect(safeUrl('https://www.google.com/maps?q=x')).toContain('https://');
    expect(safeUrl('data:image/svg+xml;base64,PHN2Zz4=', { image: true })).toBe(
      '',
    );
  });
});
