// AUDIT-PERF (2026-12-12, main fbcfbe7) — عيبين مقاسين لايف:
// 1) middleware ضغط تاني (httpCompression) كان مركّب بعد httpPerf:
//    بيضغط gzipSync وبيحط private,no-cache + Content-Encoding، فـhttpPerf
//    يعمل bypass وكاش القوائم العامة عمره ما يتعبّى لعملاء gzip (كل
//    المتصفحات). لايف: GET /vendors?limit=20 بـgzip = 1.54ث وسيط وبلا
//    X-Cache، بينما طلب identity واحد عبّى الكاش واللي بعده HIT فوري.
// 2) httpPerf كان بيجمّع رد SSE في الذاكرة لحد قفل الاتصال، فأحداث
//    /push/events مبتوصلش أبدًا (التحديث اللحظي ميت رغم الاتصال المفتوح).
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import express from 'express';
import { httpPerfMiddleware } from './http-cache';

function raw(
  port: number,
  p: string,
  headers: Record<string, string> = {},
): Promise<{
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: p, headers },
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

describe('audit-perf: تركيب الـmiddleware في main', () => {
  const MAIN = fs.readFileSync(path.join(__dirname, 'main.ts'), 'utf-8');
  it('httpPerf بس — مفيش middleware ضغط تاني بيكسر الكاش العام', () => {
    // Global-scale: httpPerf may receive CDN options from env
    // flags (default off = {}), still the ONLY compression/cache
    // middleware mounted.
    expect(MAIN).toMatch(/app\.use\(\s*httpPerfMiddleware\(/);
    expect(MAIN.match(/app\.use\(\s*httpPerfMiddleware\(/g)).toHaveLength(1);
    expect(MAIN).not.toContain('app.use(httpCompression)');
    expect(fs.existsSync(path.join(__dirname, 'http-compression.ts'))).toBe(
      false,
    );
  });
});

describe('audit-perf: كاش عام لعميل gzip + SSE streaming', () => {
  let server: http.Server;
  let port: number;
  let vendorCalls = 0;

  beforeAll(async () => {
    const app = express();
    app.set('etag', false);
    app.use(httpPerfMiddleware());
    app.get('/vendors', (_req, res) => {
      vendorCalls += 1;
      res.json(
        Array.from({ length: 50 }, (_, i) => ({
          id: i,
          nameAr: 'نشاط تجاري في ديرب نجم '.repeat(4),
        })),
      );
    });
    app.get('/push/events', (_req, res) => {
      res.setHeader('Content-Type', 'text/event-stream');
      res.write('event: dn\ndata: {"kind":"notification"}\n\n');
      setTimeout(() => res.end(), 400);
    });
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((r) => server.on('listening', r));
    const addr = server.address();
    port = typeof addr === 'object' && addr ? addr.port : 0;
  });

  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });

  it('طلبات gzip متكررة: أول MISS وبعدين HIT من غير handler، وCC عام', async () => {
    const first = await raw(port, '/vendors', { 'accept-encoding': 'gzip' });
    expect(first.headers['x-cache']).toBe('MISS');
    expect(first.headers['cache-control']).toContain('public');
    expect(first.headers['content-encoding']).toBe('gzip');
    for (let i = 0; i < 4; i++) {
      const r = await raw(port, '/vendors', { 'accept-encoding': 'gzip' });
      expect(r.headers['x-cache']).toBe('HIT');
      expect(r.body.equals(first.body)).toBe(true);
    }
    expect(vendorCalls).toBe(1);
  });

  it('SSE: أول حدث يوصل فورًا مش عند قفل الاتصال', async () => {
    const t0 = Date.now();
    const firstChunkMs = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          path: '/push/events',
          headers: { accept: 'text/event-stream' },
        },
        (res) => {
          res.once('data', () => {
            resolve(Date.now() - t0);
            req.destroy();
          });
          res.on('error', () => undefined);
        },
      );
      req.on('error', reject);
      req.end();
    });
    expect(firstChunkMs).toBeLessThan(200);
  });

  it('SSE من غير Accept مطابق برضه streaming (Content-Type بيكفي)', async () => {
    const t0 = Date.now();
    const firstChunkMs = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port, path: '/push/events' },
        (res) => {
          res.once('data', () => {
            resolve(Date.now() - t0);
            req.destroy();
          });
          res.on('error', () => undefined);
        },
      );
      req.on('error', reject);
      req.end();
    });
    expect(firstChunkMs).toBeLessThan(200);
  });
});
