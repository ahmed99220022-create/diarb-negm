// JSON body limits (uploads-extra P2-6, 2026-12-21).
//
// The global 2 MB JSON cap silently cut the promised 2 MB CV file
// at ~1.5 MB (base64 inflates it ~37%) with a generic 413 before
// the CV validator could answer in Arabic. Routes whose contract
// legitimately carries a large data URL get a route-scoped limit
// mounted BEFORE the global parser (body-parser skips an already
// parsed body); everything else keeps the tight global cap.
export const JSON_BODY_LIMIT = '2mb';
/** CV apply: 2 MB file → ~2.8 MB base64 + JSON overhead. */
export const CV_JSON_BODY_LIMIT = '3.2mb';

export function isLargeJsonRoute(
  method: string | undefined,
  path: string | undefined,
): boolean {
  if ((method ?? '').toUpperCase() !== 'POST') return false;
  const p = (path ?? '').split('?')[0].replace(/\/+$/, '');
  return /^\/jobs\/[^/]+\/apply$/.test(p);
}

export const PAYLOAD_TOO_LARGE_AR =
  'الملف أو البيانات كبيرة أوي — قلّل الحجم وحاول تاني';

/** Express error handler for body-parser failures: a 413 must
 *  reach the user as Arabic JSON, never the framework HTML page.
 *  Non-body-parser errors pass through. */
export function jsonBodyErrorHandler(
  err: unknown,
  _req: unknown,
  res: {
    status: (code: number) => { json: (body: unknown) => void };
  },
  next: (err?: unknown) => void,
): void {
  const e = err as { type?: string; status?: number; statusCode?: number };
  const status = e?.status ?? e?.statusCode;
  if (e?.type === 'entity.too.large' || status === 413) {
    res.status(413).json({
      statusCode: 413,
      code: 'payload-too-large',
      message: PAYLOAD_TOO_LARGE_AR,
    });
    return;
  }
  if (e?.type === 'entity.parse.failed' || status === 400) {
    res.status(400).json({
      statusCode: 400,
      code: 'bad-json',
      message: 'الطلب غير صحيح — راجع البيانات وحاول مرة أخرى',
    });
    return;
  }
  next(err);
}
