// Logo asset extraction (2026-12-22): the splash/brand logo was a
// ~14.9KB base64 webp data-URI inside frontend/index.html, pushing
// the shell over the frontend-size budget (raw 6,300,000 / gzip-9
// 1,700,000 — budget NOT raised). It now ships as a fingerprinted
// same-origin .webp with the identical bytes, precached and served
// cache-first by sw.js so the first offline paint of the cached
// shell still shows it. These pins keep every half wired: asset
// bytes/name, index reference, SW precache + fetch branch, stamp
// publish lists (primary + mirror share the publish dir), _headers
// cache rule, and CSP img-src 'self' coverage.
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

const ROOT = path.join(__dirname, '..', '..');
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf-8');
const HTML = read('frontend/index.html');
const SW = read('frontend/sw.js');
const STAMP = read('tools/stamp-version.sh');
const HEADERS = read('frontend/_headers');

const LOGO = 'logo-54008947910a.webp';
const LOGO_SHA256 =
  '54008947910a8624e52e338ba10173b8db61089d8fb5190b499dab7c04244609';

describe('logo asset extraction', () => {
  it('asset exists with the exact extracted bytes; name is its fingerprint', () => {
    const buf = fs.readFileSync(path.join(ROOT, 'frontend', LOGO));
    expect(buf.subarray(0, 4).toString()).toBe('RIFF');
    expect(buf.subarray(8, 12).toString()).toBe('WEBP');
    const sha = crypto.createHash('sha256').update(buf).digest('hex');
    expect(sha).toBe(LOGO_SHA256);
    expect(LOGO).toBe(`logo-${sha.slice(0, 12)}.webp`);
  });

  it('index.html references the asset via the app base, no webp data-URI left', () => {
    expect(HTML).not.toContain('data:image/webp');
    expect(HTML).toContain(`dnAppBasePath()`);
    expect(HTML).toContain(`'${LOGO}"`);
    // Deep-link safe: base path, not a bare relative src that would
    // resolve under the route on a 404-fallback document.
    const line = HTML.split('\n').find((l) => l.includes('function logoSVG'));
    expect(line).toBeDefined();
    expect(line).toContain('onerror=');
  });

  it('sw.js precaches the logo, keeps its cache on activate, serves it cache-first', () => {
    expect(SW).toContain(`var DN_LOGO_FILE = '${LOGO}';`);
    expect(SW).toContain('cache.add(dnLogoUrl())');
    expect(SW).toContain('n !== DN_LOGO_CACHE');
    expect(SW).toContain('event.request.url === dnLogoUrl()');
    // Everything else stays network-only (no data caching).
    expect(SW).toContain('event.respondWith(fetch(event.request));');
  });

  it('stamp-version preflights, copies, moves and provenance-lists the asset', () => {
    // preflight + stage-copy + move lists (3) + provenance list (1)
    // + header comment (1): a publish without the asset must fail
    // before writing, on the primary and the mirror alike.
    expect(STAMP.split(LOGO).length - 1).toBeGreaterThanOrEqual(5);
    expect(STAMP).toContain('refusing to publish index.html alone');
  });

  it('CSP img-src self covers the asset; _headers caches fingerprinted webp hard', () => {
    expect(HTML).toContain("img-src 'self' https: data:;");
    expect(HEADERS).toContain("img-src 'self' https: data:;");
    // D24-14: immutable only for the fingerprinted logo itself,
    // never a blanket /*.webp rule (unfingerprinted webp uploads
    // must not be cached for a year).
    expect(HEADERS).toContain(
      '/logo-54008947910a.webp\n  Cache-Control: public, max-age=31536000, immutable',
    );
    expect(HEADERS).not.toContain('\n/*.webp\n');
  });
});
