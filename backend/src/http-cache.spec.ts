// Perf (perf-gzip-etag) — gzip + ETag/304 + كاش القوائم العامة.
// اختبار على Express حقيقي بطلبات HTTP خام (مش supertest) عشان
// نشوف البايتات المضغوطة زي ما هي على السلك.
import * as http from 'http';
import { gunzipSync } from 'zlib';
import express from 'express';
import {
  httpPerfMiddleware,
  PublicResponseCache,
  acceptsGzip,
  etagFor,
  ifNoneMatchMatches,
  publicCacheRule,
  isSensitivePrivatePath,
  PUBLIC_CACHE_RULES,
} from './http-cache';

interface RawRes {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

function raw(
  port: number,
  path: string,
  headers: Record<string, string> = {},
  method = 'GET',
): Promise<RawRes> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path, method, headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c as Buffer));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        );
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe('http-cache: helpers', () => {
  it('acceptsGzip بيحترم q=0 والنجمة', () => {
    expect(acceptsGzip('gzip')).toBe(true);
    expect(acceptsGzip('br, gzip;q=0')).toBe(false);
    expect(acceptsGzip('*;q=0.5')).toBe(true);
    expect(acceptsGzip('br')).toBe(false);
    expect(acceptsGzip(undefined)).toBe(false);
  });

  it('ETag نسخة gzip مختلف عن identity، والمطابقة ضعيفة وبتفهم *', () => {
    const body = Buffer.from('{"a":1}');
    expect(etagFor(body, 'gzip')).not.toBe(etagFor(body, 'identity'));
    const etag = etagFor(body, 'identity');
    expect(ifNoneMatchMatches(etag, etag)).toBe(true);
    expect(ifNoneMatchMatches(`W/${etag}`, etag)).toBe(true);
    expect(ifNoneMatchMatches(`"other", ${etag}`, etag)).toBe(true);
    expect(ifNoneMatchMatches('*', etag)).toBe(true);
    expect(ifNoneMatchMatches('"nope"', etag)).toBe(false);
    expect(ifNoneMatchMatches(undefined, etag)).toBe(false);
  });

  it('allowlist القوائم العامة محافظة', () => {
    expect(publicCacheRule('/vendors')?.maxAgeSec).toBe(30);
    expect(publicCacheRule('/vendors/abc/products')).toBeTruthy();
    expect(publicCacheRule('/categories')).toBeTruthy();
    expect(publicCacheRule('/coupons')).toBeUndefined();
    expect(publicCacheRule('/couriers')).toBeUndefined();
    expect(publicCacheRule('/orders')).toBeUndefined();
    expect(publicCacheRule('/vendors/abc/payment-details')).toBeUndefined();
    expect(publicCacheRule('/auth/me')).toBeUndefined();
  });

  it('PublicResponseCache: TTL وسقف الحجم والمسح', () => {
    let now = 1_000_000;
    const cache = new PublicResponseCache(2, 10_000, () => now);
    cache.set('a', {
      body: Buffer.alloc(100),
      contentType: 'application/json',
      maxAgeSec: 30,
    });
    expect(cache.get('a')?.ageSec).toBe(0);
    now += 31_000;
    expect(cache.get('a')).toBeUndefined();
    cache.set('a', {
      body: Buffer.alloc(100),
      contentType: 'application/json',
      maxAgeSec: 30,
    });
    cache.set('b', {
      body: Buffer.alloc(100),
      contentType: 'application/json',
      maxAgeSec: 30,
    });
    cache.set('c', {
      body: Buffer.alloc(100),
      contentType: 'application/json',
      maxAgeSec: 30,
    });
    expect(cache.size).toBe(2);
    expect(cache.get('a')).toBeUndefined();
    cache.clear();
    expect(cache.size).toBe(0);
  });
});

describe('http-cache: middleware على Express حقيقي', () => {
  let server: http.Server;
  let port: number;
  let vendorCalls = 0;
  let privateCalls = 0;
  const bigList = Array.from({ length: 200 }, (_, i) => ({
    id: i,
    nameAr: `منتج رقم ${i} من سوق ديرب نجم`,
    price: 100 + i,
    description: 'وصف عربي طويل بيتكرر عشان الضغط يبان في القياس',
  }));

  beforeAll(async () => {
    const app = express();
    app.set('etag', false);
    app.use(httpPerfMiddleware());
    app.get('/products', (_req, res) => {
      vendorCalls += 1;
      res.json(bigList);
    });
    app.get('/vendors', (req, res) => {
      vendorCalls += 1;
      // الضيف مبيشوفش تليفون، المسجل بيشوف — زي التطبيق الحقيقي.
      res.json(
        req.headers.authorization
          ? [{ id: 1, phone: '01000000000' }]
          : [{ id: 1 }],
      );
    });
    app.get('/orders/mine', (_req, res) => {
      privateCalls += 1;
      res.json(bigList);
    });
    app.get('/private-list', (_req, res) => {
      res.json(bigList);
    });
    app.get('/download-bare', (_req, res) => {
      // No Cache-Control from the handler (financial report shape).
      res.setHeader('Content-Disposition', 'attachment; filename="r.csv"');
      res.json(bigList);
    });
    app.get('/health', (_req, res) => res.json({ ok: true }));
    app.get('/boom', (_req, res) => res.status(500).json({ message: 'خطأ' }));
    app.get('/download', (_req, res) => {
      res.setHeader('Content-Disposition', 'attachment; filename="x.json"');
      res.setHeader('Cache-Control', 'no-store');
      res.json(bigList);
    });
    app.post('/products', (_req, res) => res.status(201).json({ id: 999 }));
    app.post('/auth/login', (_req, res) => res.json({ token: 'x' }));
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((r) => server.on('listening', r));
    port = (server.address() as import('net').AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });

  it('gzip: الرد الكبير بيتضغط وبيتفك لنفس الجسم، مع Vary وETag مختلف', async () => {
    const identity = await raw(port, '/private-list');
    const gz = await raw(port, '/private-list', { 'Accept-Encoding': 'gzip' });
    expect(identity.headers['content-encoding']).toBeUndefined();
    expect(gz.headers['content-encoding']).toBe('gzip');
    expect(gz.body.length).toBeLessThan(identity.body.length / 3);
    expect(gunzipSync(gz.body).equals(identity.body)).toBe(true);
    expect(gz.headers.vary).toContain('Accept-Encoding');
    expect(gz.headers.etag).toBeTruthy();
    expect(gz.headers.etag).not.toBe(identity.headers.etag);
    expect(Number(gz.headers['content-length'])).toBe(gz.body.length);
  });

  it('الرد الصغير مبيتضغطش، وgzip;q=0 بيتمنع', async () => {
    const small = await raw(port, '/health', { 'Accept-Encoding': 'gzip' });
    expect(small.headers['content-encoding']).toBeUndefined();
    const refused = await raw(port, '/private-list', {
      'Accept-Encoding': 'gzip;q=0',
    });
    expect(refused.headers['content-encoding']).toBeUndefined();
  });

  it('ETag/304: إعادة التحقق بترد فاضية، والغلط بيرد 200', async () => {
    const first = await raw(port, '/private-list', {
      'Accept-Encoding': 'gzip',
    });
    const etag = first.headers.etag as string;
    const reval = await raw(port, '/private-list', {
      'Accept-Encoding': 'gzip',
      'If-None-Match': etag,
    });
    expect(reval.status).toBe(304);
    expect(reval.body.length).toBe(0);
    expect(reval.headers.etag).toBe(etag);
    const wrong = await raw(port, '/private-list', {
      'If-None-Match': '"nope"',
    });
    expect(wrong.status).toBe(200);
    expect(wrong.body.length).toBeGreaterThan(0);
  });

  it('الخاص الحساس: private, no-store — عمره ما يبقى public ولا يتخزن على الجهاز', async () => {
    const r = await raw(port, '/orders/mine', { Authorization: 'Bearer x' });
    expect(r.headers['cache-control']).toBe('private, no-store');
    expect(r.headers.etag).toBeUndefined();
    expect(privateCalls).toBeGreaterThan(0);
  });

  it('القائمة العامة: public max-age + كاش سيرفر (الطلب التاني HIT من غير handler)', async () => {
    const before = vendorCalls;
    const first = await raw(port, '/products', { 'Accept-Encoding': 'gzip' });
    expect(first.headers['cache-control']).toContain('public, max-age=30');
    expect(first.headers['x-cache']).toBe('MISS');
    expect(first.headers.vary).toContain('Authorization');
    const second = await raw(port, '/products', { 'Accept-Encoding': 'gzip' });
    expect(second.headers['x-cache']).toBe('HIT');
    expect(second.headers.age).toBeDefined();
    expect(second.body.equals(first.body)).toBe(true);
    expect(vendorCalls).toBe(before + 1);
    // إعادة تحقق على الـHIT: 304 من الكاش نفسه.
    const reval = await raw(port, '/products', {
      'Accept-Encoding': 'gzip',
      'If-None-Match': second.headers.etag as string,
    });
    expect(reval.status).toBe(304);
    expect(vendorCalls).toBe(before + 1);
    // query مختلف = مدخل مختلف.
    const other = await raw(port, '/products?vendorId=1');
    expect(other.headers['x-cache']).toBe('MISS');
  });

  it('المسجل عمره ما ياخد نسخة الضيف من الكاش ولا يخزّن نسخته', async () => {
    const guest = await raw(port, '/vendors');
    expect(guest.body.toString()).not.toContain('01000000000');
    const authed = await raw(port, '/vendors', { Authorization: 'Bearer x' });
    expect(authed.body.toString()).toContain('01000000000');
    expect(authed.headers['cache-control']).toBe('private, no-cache');
    expect(authed.headers['x-cache']).toBeUndefined();
    const guestAgain = await raw(port, '/vendors');
    expect(guestAgain.headers['x-cache']).toBe('HIT');
    expect(guestAgain.body.toString()).not.toContain('01000000000');
  });

  it('mutation ناجحة بتمسح الكاش، وتسجيل الدخول لأ', async () => {
    await raw(port, '/products');
    const hit = await raw(port, '/products');
    expect(hit.headers['x-cache']).toBe('HIT');
    await raw(port, '/auth/login', {}, 'POST');
    const stillHit = await raw(port, '/products');
    expect(stillHit.headers['x-cache']).toBe('HIT');
    await raw(port, '/products', {}, 'POST');
    const miss = await raw(port, '/products');
    expect(miss.headers['x-cache']).toBe('MISS');
  });

  it('الأخطاء والتنزيلات: no-store ومن غير ضغط ولا كاش', async () => {
    const boom = await raw(port, '/boom', { 'Accept-Encoding': 'gzip' });
    expect(boom.status).toBe(500);
    expect(boom.headers['cache-control']).toBe('no-store');
    const dl = await raw(port, '/download', { 'Accept-Encoding': 'gzip' });
    expect(dl.headers['content-encoding']).toBeUndefined();
    expect(dl.headers['cache-control']).toBe('no-store');
    expect((JSON.parse(dl.body.toString()) as unknown[]).length).toBe(200);
  });

  it('HEAD: هيدرز بس، وContent-Length بيطابق GET (الجسم بيتحذف قبلنا)', async () => {
    const get = await raw(port, '/private-list');
    const head = await raw(port, '/private-list', {}, 'HEAD');
    expect(head.body.length).toBe(0);
    expect(head.headers['content-length']).toBe(get.headers['content-length']);
    expect(head.headers['cache-control']).toBe('private, no-cache');
  });

  it('PWA P2-8/P2-10: تنزيل بلا ترويسة ياخد no-store، وقدم القوائم العامة محدود', async () => {
    const dl = await raw(port, '/download-bare', { 'Accept-Encoding': 'gzip' });
    expect(dl.headers['cache-control']).toBe('private, no-store');
    expect(isSensitivePrivatePath('/wallet/me')).toBe(true);
    expect(isSensitivePrivatePath('/finance/reports')).toBe(true);
    expect(isSensitivePrivatePath('/products')).toBe(false);
    for (const rule of PUBLIC_CACHE_RULES) {
      expect(rule.maxAgeSec + rule.swrSec).toBeLessThanOrEqual(60);
    }
    const pub = await raw(port, '/products');
    expect(pub.headers['cache-control']).toContain('stale-while-revalidate=30');
  });
});
