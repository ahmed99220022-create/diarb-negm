// Team16 R1 (2026-12-12) — واجهة عربي RTL / أداء / استهلاك بيانات / PWA.
// العيوب المقاسة على main 03a8caa قبل الإصلاح:
//  1) لا gzip ولا Cache-Control على ردود الـAPI (vendors ‏93KB بدل 8.8KB).
//  2) صور القوائم/البطاقات كلها eager (لا loading=lazy إطلاقًا).
//  3) لا fetch handler في service worker (قابلية تثبيت PWA) ولا meta description.
import * as fs from 'fs';
import * as path from 'path';
import { acceptsGzip } from './http-cache';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);
const SW = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'sw.js'),
  'utf-8',
);
interface Manifest {
  lang: string;
  dir: string;
  display: string;
  icons: Array<{ sizes: string }>;
}
const MANIFEST = JSON.parse(
  fs.readFileSync(
    path.join(__dirname, '..', '..', 'frontend', 'manifest.webmanifest'),
    'utf-8',
  ),
) as Manifest;

// AUDIT-PERF: اختبارات gzip/Cache-Control انتقلت لـhttp-cache.spec +
// audit-perf.spec — middleware الضغط القديم (http-compression) اتشال
// لأنه كان بيكسر كاش القوائم العامة لعملاء gzip.
describe('Team16 R1 — gzip + كاش إعادة التحقق', () => {
  it('acceptsGzip يحترم q=0', () => {
    expect(acceptsGzip('gzip')).toBe(true);
    expect(acceptsGzip('br, gzip;q=0.5')).toBe(true);
    expect(acceptsGzip('gzip;q=0')).toBe(false);
    expect(acceptsGzip(undefined)).toBe(false);
  });
});

describe('Team16 R1 — واجهة/PWA', () => {
  it('عربي RTL + وصف meta + manifest عربي قابل للتثبيت', () => {
    expect(HTML).toContain('<html lang="ar" dir="rtl">');
    expect(HTML).toContain('name="description"');
    expect(MANIFEST.lang).toBe('ar');
    expect(MANIFEST.dir).toBe('rtl');
    expect(MANIFEST.display).toBe('standalone');
    const sizes = MANIFEST.icons.map((i) => i.sizes);
    expect(sizes).toContain('192x192');
    expect(sizes).toContain('512x512');
  });

  it('صور القوائم كسولة التحميل، وSW شبكي مع قشرة أوفلاين فقط', () => {
    const lazy = (HTML.match(/loading="lazy" decoding="async"/g) || []).length;
    expect(lazy).toBeGreaterThanOrEqual(8);
    expect(SW).toContain("addEventListener('fetch'");
    // PWA P1-6: only the shell document is cached (network-first
    // navigations); API/data responses are never cached.
    expect(SW).toContain('dn-shell-v1');
    expect(SW).toContain("event.request.mode === 'navigate'");
    expect(SW).not.toContain('/orders');
  });
});
