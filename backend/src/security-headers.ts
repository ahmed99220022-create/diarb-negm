// Ultimate-security + audit-api-edge M5 — baseline response
// headers for the JSON API. No helmet dependency: static headers
// on every response.
// - nosniff: a JSON/error body must never be sniffed as HTML.
// - DENY framing + CSP frame-ancestors: API responses (incl. the
//   signed private-photo proxy and backup download) must not be
//   framed by another origin.
// - no-referrer: signed private-photo URLs must not leak via
//   Referer to third parties.
// - CSP default-src 'none': the API serves JSON (and the one
//   WhatsApp return page, which needs only its inline style —
//   style-src 'unsafe-inline' covers it; no scripts anywhere).
//   The private-photo proxy sets its own stricter CSP on top.
// - Permissions-Policy: no device APIs from an API origin.
// - COOP same-origin-allow-popups: isolate the browsing context
//   without breaking the WhatsApp embedded-signup popup flow.
//   (CORP is deliberately NOT set: the frontend on github.io /
//   pages.dev legitimately <img>-loads signed private photos
//   cross-origin; CORP same-origin would break that.)
// - HSTS only on requests that actually arrived over HTTPS
//   (x-forwarded-proto from the platform edge, or req.secure) —
//   setting it on plain-HTTP local dev would be wrong, and the
//   header is ignored over HTTP anyway; sending it whenever TLS
//   terminated at Railway/Cloudflare means the API no longer
//   relies on unverified edge behaviour.
interface SecurityHeadersReq {
  headers?: Record<string, string | string[] | undefined>;
  secure?: boolean;
}
interface SecurityHeadersRes {
  setHeader?: (name: string, value: string) => void;
}

export function securityHeadersMiddleware() {
  return function securityHeaders(
    req: SecurityHeadersReq,
    res: SecurityHeadersRes,
    next: () => void,
  ): void {
    if (typeof res?.setHeader === 'function') {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      );
      res.setHeader(
        'Permissions-Policy',
        'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
      );
      res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
      const proto = String(req?.headers?.['x-forwarded-proto'] ?? '')
        .split(',')[0]
        .trim()
        .toLowerCase();
      if (proto === 'https' || req?.secure === true) {
        res.setHeader(
          'Strict-Transport-Security',
          'max-age=31536000; includeSubDomains',
        );
      }
    }
    next();
  };
}
