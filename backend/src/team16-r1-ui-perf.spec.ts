// Team16 R1 (2026-12-12) — واجهة عربي RTL / أداء / استهلاك بيانات / PWA.
// العيوب المقاسة على main 03a8caa قبل الإصلاح:
//  1) لا gzip ولا Cache-Control على ردود الـAPI (vendors ‏93KB بدل 8.8KB).
//  2) صور القوائم/البطاقات كلها eager (لا loading=lazy إطلاقًا).
//  3) لا fetch handler في service worker (قابلية تثبيت PWA) ولا meta description.
import * as fs from 'fs';
import * as path from 'path';
import { gunzipSync } from 'zlib';
import { acceptsGzip, httpCompression } from './http-compression';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);
const SW = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'sw.js'),
  'utf-8',
);
const MANIFEST = JSON.parse(
  fs.readFileSync(
    path.join(__dirname, '..', '..', 'frontend', 'manifest.webmanifest'),
    'utf-8',
  ),
);

function mockRes() {
  const headers: Record<string, string> = {};
  const res: any = {
    statusCode: 200,
    sent: undefined as unknown,
    getHeader: (k: string) => headers[k.toLowerCase()],
    setHeader: (k: string, v: string) => {
      headers[k.toLowerCase()] = v;
    },
    removeHeader: (k: string) => {
      delete headers[k.toLowerCase()];
    },
    send(body: unknown) {
      res.sent = body;
      return res;
    },
  };
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  return { res, headers };
}

function run(req: any, body: unknown) {
  const { res, headers } = mockRes();
  httpCompression(req, res, () => undefined);
  res.send(body);
  return { res, headers };
}

const BIG = JSON.stringify({ rows: Array.from({ length: 500 }, (_, i) => ({ id: i, name: 'نشاط تجاري في ديرب نجم' })) });

describe('Team16 R1 — gzip + كاش إعادة التحقق', () => {
  it('يضغط JSON الكبير عند قبول gzip ويفكّ لنفس النص', () => {
    const { res, headers } = run(
      { method: 'GET', path: '/vendors', headers: { 'accept-encoding': 'gzip, deflate' } },
      BIG,
    );
    expect(headers['content-encoding']).toBe('gzip');
    expect(headers['vary']).toContain('Accept-Encoding');
    expect(headers['cache-control']).toBe('private, no-cache');
    expect(Buffer.isBuffer(res.sent)).toBe(true);
    expect((res.sent as Buffer).length).toBeLessThan(BIG.length / 5);
    expect(gunzipSync(res.sent as Buffer).toString('utf8')).toBe(BIG);
  });

  it('لا ضغط بلا قبول، ولا عند gzip;q=0، ولا للصغير', () => {
    for (const enc of [undefined, 'gzip;q=0', 'deflate']) {
      const { res, headers } = run(
        { method: 'GET', path: '/vendors', headers: { 'accept-encoding': enc } },
        BIG,
      );
      expect(headers['content-encoding']).toBeUndefined();
      expect(res.sent).toBe(BIG);
    }
    const small = run(
      { method: 'GET', path: '/health', headers: { 'accept-encoding': 'gzip' } },
      '{"ok":true}',
    );
    expect(small.headers['content-encoding']).toBeUndefined();
  });

  it('auth/backup لا تُخزَّن، وPOST بلا Cache-Control، ولا تجاوز لضبط المعالج', () => {
    const auth = run(
      { method: 'GET', path: '/auth/me', headers: {} },
      BIG,
    );
    expect(auth.headers['cache-control']).toBe('no-store');
    const post = run(
      { method: 'POST', path: '/orders', headers: { 'accept-encoding': 'gzip' } },
      BIG,
    );
    expect(post.headers['cache-control']).toBeUndefined();
    expect(post.headers['content-encoding']).toBe('gzip');
  });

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
    const sizes = MANIFEST.icons.map((i: any) => i.sizes);
    expect(sizes).toContain('192x192');
    expect(sizes).toContain('512x512');
  });

  it('صور القوائم كسولة التحميل، وSW فيه fetch شبكي بلا كاش', () => {
    const lazy = (HTML.match(/loading="lazy" decoding="async"/g) || []).length;
    expect(lazy).toBeGreaterThanOrEqual(8);
    expect(SW).toContain("addEventListener('fetch'");
    expect(SW).not.toContain('caches.open');
    expect(SW).not.toContain('cache.put');
  });
});
