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

  it('meta CSP mirrors the _headers policy except header-only frame-ancestors', () => {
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
      expect(fromMeta.get(name)).toEqual(values);
    }
  });

  it('connect-src allows loopback http only, never general http (gate/dev backend)', () => {
    // The gate/dev environment serves the backend over plain http on
    // loopback; without these two entries the meta CSP blocks it
    // (Chromium Arabic 6/15 on the 5acd601e gate first run).
    // Loopback-only: production (https) is unaffected and no general
    // http:/ws:/* opening is introduced.
    const headerLine = HEADERS.split('\n').find((l) =>
      l.trim().startsWith('Content-Security-Policy:'),
    );
    const headerPolicy = (headerLine as string)
      .split('Content-Security-Policy:')[1]
      .trim();
    for (const policy of [metaCsp(), headerPolicy]) {
      const connect = directives(policy).get('connect-src') ?? [];
      expect(connect).toContain("'self'");
      expect(connect).toContain('https:');
      expect(connect).toContain('wss:');
      expect(connect).toContain('http://127.0.0.1:*');
      expect(connect).toContain('http://localhost:*');
      expect(connect).not.toContain('http:');
      expect(connect).not.toContain('ws:');
      expect(connect).not.toContain('*');
      for (const src of connect) {
        if (src.startsWith('http://')) {
          expect(['http://127.0.0.1:*', 'http://localhost:*']).toContain(src);
        }
      }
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
