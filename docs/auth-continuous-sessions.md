# Continuous sessions — auth policy (local integration, 2026-12-13)

Product rule (Ahmed): **sign in once, stay signed in — no periodic
password prompt.** This replaces the single 30-day (or no-expiry) JWT
kept in `localStorage`.

## Design

| Piece | Policy |
|---|---|
| Access token | JWT, **10 minutes**, `typ=access`, `sid` = registry session, `tv`, `auth_time`. Web: memory only. Auto-renewed ~1 min before expiry, on visibility return, and once on a 401. |
| Refresh token | Opaque `dnr.<sid>.<256-bit secret>`, **single-use rotation**, SHA-256 **hash-only** in `auth_refresh_tokens` (one row per generation). Sliding idle expiry: **180 days** (30 for admin), extended on every rotation — active users never re-enter a password. |
| Reuse detection | Presenting an already-rotated token after a **15 s concurrent-tab leeway** = theft signal: central revoke (all sessions + `tokenVersion` bump) + security notification. Within leeway it rotates again (tab race). |
| Device registry | `auth_sessions`: one row per device (label, client, fingerprint/IP hashes — never raw UA/IP), created/last-used/expires, risk flag. Guard checks the row **every request**, so revoke is immediate. |
| User controls | `GET /auth/sessions`, `DELETE /auth/sessions/:id`, `POST /auth/sessions/revoke-all` (`exceptCurrent` supported, step-up required). Logout = this device; `all=true` = everywhere. |
| Admin controls | `GET /admin/users/:id/sessions`, `DELETE /admin/users/:id/sessions/:sessionId`, `POST /admin/users/:id/sessions/revoke-all` (owner + hierarchy ceiling, audited). **Disable/ban and admin/employee password reset centrally revoke all sessions.** |
| Password change | Revokes every other device; this device continues with a rotated refresh (old ones burned incl. expiry, so leeway cannot resurrect them). |
| Risk / step-up | Fingerprint change on refresh flags `stepUpRequired` — ordinary use continues, sensitive actions (impersonate, revoke-all) require `POST /auth/step-up` password proof; freshness window 15 min. New-device sign-in notifies the holder. |
| Impersonation | 10-min access only, **no refresh, no registry session** — cannot renew itself; guard already blocks account-sensitive actions. |
| Legacy tokens | No-`sid` tokens are rejected: **one fresh sign-in** after deploy, then continuous. Frontend purges the legacy `localStorage` token. |

## Cookies (web) and mobile storage

- Web refresh token travels **only** as `dn_refresh` cookie:
  `HttpOnly; Secure; SameSite=None; Partitioned; Path=/auth`.
  Frontend (GitHub/Cloudflare Pages) and API (Railway) are different
  origins, so `SameSite=None` + credentialed fetch is required;
  `Partitioned` (CHIPS) keeps it working under third-party-cookie
  blocking. Same-site deployments may set `AUTH_COOKIE_SAMESITE=lax`.
  Local http dev gets a non-Secure Lax cookie.
- CSRF: cookie-authenticated endpoints require the `X-DN-Client`
  custom header (a cross-site form cannot set it) and an allowlisted
  `Origin` when present. CORS stays an explicit origin allowlist —
  now with `credentials: true` for those origins only.
- Mobile (`X-DN-Client: mobile|android|ios`): refresh token returns
  in the body **once per rotation** and must be stored in platform
  secure storage — iOS Keychain / Android Keystore (e.g. Capacitor
  Secure Storage), never AsyncStorage/localStorage/plain files.
  Access token stays in memory. Send `{refreshToken}` to
  `POST /auth/refresh`; replace the stored value on every rotation.

## Risks and mitigations

- **Refresh-token theft** → rotation + reuse detection revokes the
  family/account sessions; hash-only storage makes a DB leak useless.
- **XSS** → no persistent credential is JS-readable (memory access +
  HttpOnly refresh). XSS can still act within the live page — CSP /
  output encoding remain the primary defence.
- **Cross-site cookie dependence** → if a browser blocks the
  partitioned cookie, refresh fails and the user signs in again
  (fail-closed, no silent downgrade to localStorage). A same-site
  custom domain (`AUTH_COOKIE_SAMESITE=lax`) removes this class.
- **Guard DB cost** → one extra indexed session lookup per guarded
  request (user lookup already existed). At scale, cache
  `sid → revoked/expires` briefly or join the two lookups.
- **Clock skew** → 10-min access + leeway absorb normal skew.
- **Step-up UX** → sensitive actions after 15 min return
  `403 … STEP_UP_REQUIRED`; the frontend prompts for the password,
  calls `POST /auth/step-up`, and retries once. «أجهزتي المسجّلة»
  in the account screen lists/revokes devices.
- **Session table growth** → `pruneExpiredSessions` on the 6 h
  scheduler deletes rows expired >7 days.

## Rollout (not done here — local only)

1. Run `backend/migrations/auth-continuous-sessions.sql` (in
   `run-all.sh` chain; RLS + deny posture in the same migration).
2. Deploy backend + frontend together (old frontend's stored token
   is rejected; new frontend purges it and uses the cookie).
3. Expect one fresh sign-in per user; then continuous.
4. Verify: login → cookie flags → refresh rotation → sessions list →
   revoke device → disable account → password change.

Rollback: redeploy previous build; session tables are additive and
can stay. Users sign in once again under the old policy.

## Acceptance tests

`backend/src/auth/continuous-session.spec.ts` — 14 tests covering
TTL/claims, hash-only storage, rotation, reuse revocation, leeway,
sliding expiry, per-device logout, central revoke, password change,
admin disable/reset revoke, registry privacy, risk step-up, cookie/
CSRF/mobile contract, legacy + impersonation rejection.
