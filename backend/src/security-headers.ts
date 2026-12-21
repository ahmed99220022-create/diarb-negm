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
// - HSTS only on requests that actually arrived over HTTPS, as
//   Express itself resolved it: req.secure honours the configured
//   'trust proxy' hop count (trust-proxy.ts, set in main.ts before
//   this middleware), so X-Forwarded-Proto counts only from the
//   trusted platform hop. The raw header is never read here —
//   a directly-exposed instance must not let a client spoof it
//   (Hassan batch 2). Plain-HTTP local dev gets no HSTS.
interface SecurityHeadersReq {
  /** Express-resolved TLS flag (trust-proxy aware). Deliberately
   *  no headers field: raw x-forwarded-proto is not consulted. */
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
      if (req?.secure === true) {
        res.setHeader(
          'Strict-Transport-Security',
          'max-age=31536000; includeSubDomains',
        );
      }
    }
    next();
  };
}
