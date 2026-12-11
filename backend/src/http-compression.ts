// Team16 R1 (2026-12-12) — gzip + إعادة تحقق الكاش لردود الـAPI.
//
// العيب المقاس على بيئة الاختبار (main 03a8caa): لا ضغط إطلاقًا —
// GET /vendors?withSubs=1 = 93,070 بايت و/products = 125,787 بايت
// رغم Accept-Encoding: gzip، ولا Cache-Control على أي رد، فكل
// polling (30 ث) يعيد تنزيل الحمولة كاملة. بـgzip تصبح 8,840 /
// 13,341 بايت (~90% أقل)، ومع ETag + no-cache يرد الخادم 304
// بلا جسم عند عدم التغيّر (كان الـETag موجودًا أصلًا من Express
// لكن بلا Cache-Control لا يخزّن المتصفح الرد ليعيد التحقق منه).
//
// التنفيذ بلا حزمة جديدة (zlib المدمجة): نغلّف res.send فقط —
// res.json في Express ينادي this.send بعد ضبط Content-Type،
// فالضغط يحدث قبل حساب Express للـETag وطول المحتوى وفحص
// If-None-Match (304)، فيكون الـETag خاصًا بالنسخة المضغوطة.
// المسارات المتدفقة (النسخ الاحتياطي application/gzip، الصور)
// لا تمر بـres.send بنص/Buffer قابل للضغط هنا فلا تُمسّ.
import { gzipSync } from 'zlib';

const MIN_BYTES = 1024;
const COMPRESSIBLE =
  /^(application\/json|text\/|application\/javascript|image\/svg\+xml)/i;
// مسارات لا تُخزَّن أبدًا حتى في كاش المتصفح الخاص.
const NO_STORE = /^\/(auth|backup)(\/|$)/;

export function acceptsGzip(header: unknown): boolean {
  if (typeof header !== 'string') return false;
  // «gzip;q=0» تعني الرفض صراحة — لا نضغط.
  return header
    .split(',')
    .some((part) => {
      const [name, ...params] = part.trim().split(';');
      if (name.trim().toLowerCase() !== 'gzip') return false;
      return !params.some((p) => /^\s*q\s*=\s*0(\.0*)?\s*$/.test(p));
    });
}

export function httpCompression(req: any, res: any, next: () => void): void {
  const originalSend = res.send.bind(res);
  res.send = function (body: unknown) {
    try {
      const status = res.statusCode || 200;
      const type = String(res.getHeader?.('Content-Type') ?? '');
      const isTextual =
        typeof body === 'string' || Buffer.isBuffer(body);
      // كاش إعادة التحقق: GET ناجح فقط، وبلا تجاوز أي Cache-Control
      // ضبطه المعالج نفسه (النسخ الاحتياطي no-store مثلًا).
      if (
        req.method === 'GET' &&
        status >= 200 &&
        status < 300 &&
        !res.getHeader?.('Cache-Control')
      ) {
        res.setHeader(
          'Cache-Control',
          NO_STORE.test(String(req.path ?? req.url ?? ''))
            ? 'no-store'
            : 'private, no-cache',
        );
      }
      if (
        isTextual &&
        req.method !== 'HEAD' &&
        status !== 204 &&
        status !== 304 &&
        !res.getHeader?.('Content-Encoding') &&
        !res.getHeader?.('Content-Range') &&
        COMPRESSIBLE.test(type || 'text/html') &&
        acceptsGzip(req.headers?.['accept-encoding'])
      ) {
        const buf = Buffer.isBuffer(body)
          ? body
          : Buffer.from(body as string, 'utf8');
        if (buf.length >= MIN_BYTES) {
          const gz = gzipSync(buf, { level: 6 });
          if (gz.length < buf.length) {
            res.setHeader('Content-Encoding', 'gzip');
            const vary = String(res.getHeader?.('Vary') ?? '');
            if (!/accept-encoding/i.test(vary)) {
              res.setHeader(
                'Vary',
                vary ? vary + ', Accept-Encoding' : 'Accept-Encoding',
              );
            }
            res.removeHeader?.('Content-Length');
            return originalSend(gz);
          }
        }
      }
    } catch {
      // أي فشل في الضغط لا يكسر الرد — يُرسل كما هو.
    }
    return originalSend(body);
  };
  next();
}
