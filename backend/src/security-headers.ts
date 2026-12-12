// Ultimate-security — baseline response headers for the JSON API.
// No helmet dependency: three static headers on every response.
// - nosniff: a JSON/error body must never be sniffed as HTML.
// - DENY framing: API responses (incl. signed private-photo proxy
//   and backup download) must not be framed by another origin.
// - no-referrer: signed private-photo URLs must not leak via
//   Referer to third parties.
// No blanket CSP here: the one HTML page (WhatsApp embedded-signup
// return) uses inline styles, and the private-photo proxy already
// sets its own CSP. HSTS is left to the platform edge
// (Railway/Cloudflare terminate TLS); setting it here on plain-HTTP
// local dev would be wrong.
export function securityHeadersMiddleware() {
  return function securityHeaders(_req: unknown, res: any, next: () => void): void {
    if (typeof res?.setHeader === 'function') {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader('Referrer-Policy', 'no-referrer');
    }
    next();
  };
}
