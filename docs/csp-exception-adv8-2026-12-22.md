# CSP residual — documented exception (adv8-frontend P2-3) — NOT CLOSED

Status: **OPEN exception, not a closure.** Recorded 2026-12-22 by the
frontend8 fix team on top of stage4 `262b790d`. Nobody may cite this
file, the meta-CSP comment in `frontend/index.html`, or the
`frontend/_headers` comment as proof that P2-3 is fixed. Closing it
needs an explicit owner decision/approval (اعتماد المالك) for one of
the exit routes below, then a new SHA, frozen gate, and review —
evidence does not transfer across SHAs.

## Residuals still present in source

1. `script-src 'self' 'unsafe-inline'` and
   `style-src 'self' 'unsafe-inline' https://fonts.googleapis.com`
   (meta CSP in `frontend/index.html` and `frontend/_headers`).
   The app is one inline-script file with ~1,600 inline `onclick`
   handlers, so this CSP does not by itself contain XSS.
2. `img-src 'self' https: data: blob:` — vendors paste arbitrary
   https image URLs (validated server-side per code comments);
   any https host may serve an image to the page.
3. GitHub Pages (primary) sends no `_headers`: no HSTS and no
   `frame-ancestors` there (meta CSP + frame-busting only). The
   Cloudflare mirror sends both.
4. Loopback `connect-src` entries exist in the source meta CSP for
   the local gate/dev stack only; `tools/stamp-version.sh` strips
   them from the published file and refuses to publish if they
   survive. This is a source exception — verify on the stamped
   file, never on source alone.

## Compensating controls actually verified (adv8, static)

- `esc`/`escJs`/`safeUrl`/`safeHref`/`safeColor` discipline; zero
  `eval`/`new Function`/`document.write`/`insertAdjacentHTML`;
  `connect-src` pinned to the single API origin;
  `frame-src/object-src 'none'`, `base-uri/form-action 'self'`,
  `media-src` without `https:`, `font-src` without `data:`,
  `manifest-src 'self'` (security7 narrowing, present in stage4).
- These reduce risk; they do not make `'unsafe-inline'` safe and
  do not close the item.

## Exit routes (owner approval required before starting)

- A. Build step emitting per-deploy nonce/hash CSP and removing
  inline handlers/styles (large frontend change; needs its own
  gate + live browser pass in every role/language/size).
- B. Fixed image-host/domain decision, then narrow `img-src` to
  that host (plus `data:`/`blob:` previews) with a migration path
  for existing vendor image URLs.
- C. Custom domain in front of the primary so HSTS and
  `frame-ancestors` are actually sent there.

Until the owner approves a route and it ships verified on the exact
published SHA, P2-3 stays counted as an open P2 exception in every
report — never as fixed, never silently dropped.
