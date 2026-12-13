# Continuous sessions — auth policy (local integration, 2026-12-13)

Product rule (Ahmed): **sign in once, stay signed in — no periodic
password prompt.** This replaces the single 30-day (or no-expiry) JWT
kept in `localStorage`.

## Design

| Piece | Policy |
|---|---|
| Access token | JWT, **10 minutes**, `typ=access`, `sid` = registry session, `tv`, `auth_time`. Web: memory only. Auto-renewed ~1 min before expiry, on visibility return, and once on a 401. |
| Refresh token | Opaque `dnr.<sid>.<256-bit secret>`, **single-use rotation**, SHA-256 **hash-only** in `auth_refresh_tokens` (one row per generation). **No idle/inactivity expiry by default for any role, admin included** (2026-12-14 decision; the former 180d/30d sliding windows are retired). Idle window and absolute cap are both opt-in env only (below); unset = session refreshes however long the device was idle. |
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
  scheduler deletes revoked rows >7 days (and expired rows only
  for buckets with an opt-in idle/cap). With no expiry configured,
  live sessions and their refresh generations (reuse detection)
  are retained until revoked — growth is one row per rotation.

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

## Phase2 track B hardening (local branch `phase2/track-b-auth`, on 71f56c8)

Audit fixes, tests-first (`backend/src/auth/phase2-auth-hardening.spec.ts`, 21 tests):

- **Mobile-header HttpOnly bypass (fixed):** delivery keyed off the
  client-supplied `x-dn-client` header, so flipping it to `mobile` on
  a cookie refresh returned a web session's refresh token in the
  JS-readable body (XSS exfiltration). Channel is now bound to the
  session's client kind fixed at sign-in: web sessions only ever
  redeem/re-issue via cookie, mobile only via body; mismatch = 401.
  Cookie `Max-Age` matches actual session expiry, capped at 400 days (browser cookie-lifetime cap; re-issued on every login/refresh, so it slides).
- **Step-up tiers:** Tier 0 ordinary; Tier 1 = password proof ≤15 min
  (`STEP_UP_TIER1_ACTIONS` in session-policy): impersonate (sid-less
  call previously SKIPPED the gate), sessions/revoke-all,
  **logout-all (was a revoke-all bypass)**, admin reset-password,
  admin session revoke, admin disable, admin delete-user, role assign.
  Tier 2 = password in-request (change-password, platform reset —
  the reset proof stamps the session stepped-up for its inner
  tier-1 paths). Expired/no-sid sessions cannot step up; future
  `authTime` no longer satisfies forever; impersonation tokens
  cannot list/revoke real sessions.
- **Step-up coverage (auth/stepup-coverage):** the former follow-ups
  are now tier-1 at the service layer, so alternate routes cannot
  bypass: backup create/download/delete (list/status tier-0; the
  raw-fetch download prompts + retries once), role create/update/
  delete + user grant/revoke (backup-grant via role edit), owner
  payment details + `POST /admin/config` (same key via config),
  vendor bank/payment details, vendor approval via approve /
  status / active-toggle / create-by-owner / grant-sell, fees &
  subscription (terms, change-fees, trial, tiers, plans, delivery
  fees + matrix, suspend/cancel/reactivate/freeze, receipt
  confirm/reject, cash-paid recording, commission delegate),
  employee create/status-change/delete/reset/temp-password (the
  ops alternate to admin reset/disable), member email/phone
  rewrite, manual activation, hosting payment/switch, seed-demo.
  Sid-less (impersonation/legacy) actors fail closed on all of
  them. (Cap policy: see integrated note below — unset by default.)
- **Refresh races:** grace (leeway) redemptions capped at 3 per token
  (atomic counter) — one token could fork unlimited parallel live
  branches inside 15 s. Web client serializes refresh across tabs
  with Web Locks. Refresh rate-limit is failure-only (reserving every
  refresh 429'd concurrent tabs). Revoke landing mid-refresh wins
  (conditional session update; minted token burned).
- **Retention/indexes:** prune deletes revoked>7d + expired>7d in
  bounded 1000-row batches — but expiry-based pruning applies only
  to a role bucket with an opt-in idle/cap configured; with both
  unset (default) idle sessions are never pruned by age;
  rotation extends used-row expiry so reuse detection lives as long
  as the session; new indexes `IDX_auth_sessions_expires/revoked`,
  `IDX_auth_refresh_expires`; `graceRedemptions` column (migration
  idempotent `ADD COLUMN IF NOT EXISTS`).
- **Absolute session cap + idle window:** **both unset/disabled by
  default for every role, including owner/admin** (Ahmed/ChatGPT
  2026-12-14: continuous login, no periodic password, **no
  weekly/monthly inactivity logout**) — no hard-coded default for
  either, no 90d cap, no 30d/180d idle. Each exists only when
  explicitly configured via env (days; unset/empty/0 = off):
  `AUTH_ABSOLUTE_SESSION_DAYS_ADMIN` /
  `AUTH_ABSOLUTE_SESSION_DAYS_CUSTOMER` (from session creation) and
  `AUTH_IDLE_SESSION_DAYS_ADMIN` / `AUTH_IDLE_SESSION_DAYS_CUSTOMER`
  (from last use, sliding on rotation). Enforcement is by policy
  (`sessionPolicyExpired`), not the stored `expiresAt` column alone:
  with both unset the stored value is a far-future sentinel and a
  legacy row stored under the retired idle windows still refreshes,
  passes the guard, lists, and is not pruned by age. Burned refresh
  generations (password change/logout: `expiresAt <= usedAt`) stay
  dead with no grace redemption. Rotation, reuse detection,
  revocation, suspension and step-up are unaffected either way.
  Browser limit: web cookie lifetime is capped by browsers
  (~400 days, Chrome) and re-issued on every refresh, so a web
  device idle longer than the browser cap may lose the cookie and
  need one sign-in — server-side the session itself never expires.
- **Multi-instance revocation:** guard + refresh check the DB on
  every request (no in-process session cache), so revocation is
  instance-independent; proven locally by two service/guard instances
  over shared repos (revoke on B kills A; rotation on A + reuse on B
  central-revokes). NOT instance-independent: login/step-up/refresh
  failure budgets are process-local maps (effective limit × instances)
  and the 6h prune runs on every instance (idempotent batched
  deletes). Real proof before scale-out: two backend processes on one
  throwaway PG — login via A, revoke via B, assert A 401s immediately;
  rotate via A, replay after leeway via B, assert central revoke;
  measure guard DB cost. Shared lockout counter (DB/Redis) is a
  pre-multi-instance follow-up.

## Session proof + TLS verification (auth remediation team 3, local)

`backend/src/auth/session-proof.spec.ts` (11 tests) proves over two
separate service/guard instances sharing repositories: 10-min access,
rotation + reuse-after-leeway central revoke, concurrent cross-instance
refresh race (1 rotation + capped grace, no central revoke), revoke-one
and revoke-all killing **unexpired** access on the other instance,
password-change invalidation, real `AdminService.setUserStatus`
disable invalidation (re-activation does not resurrect), mobile channel
binding, secure-storage contract (web persists no token in JS storage;
mobile = Keychain/Keystore), and retention pruning incl. refresh rows
of pruned sessions.

TLS defect fixed: DB connections previously disabled certificate
verification (`ssl` with verification off in the TypeORM pool, three
pre-boot raw pg clients, and `tools/schema-drift.js`; the scheduler
leader-lock had no ssl option at all). `resolveDbSsl`
(`backend/src/db-config.ts`) now always verifies for a remote DB host
(localhost stays plain for dev/throwaway PG), and production boot
refuses `NODE_TLS_REJECT_UNAUTHORIZED=0` / weak `sslmode` in DB URLs.
**Deploy note:** if the provider's DB certificate is not publicly
chained (Supabase offers a downloadable CA cert), set
`DATABASE_SSL_CA` to that CA PEM before deploying or the verified
connection will fail closed. Live TLS handshake against the real
pooler is NOT TESTED locally. No absolute-cap duration was set or
changed by this team.

## Integrated candidate (auth/integrated, local only)

Merges `auth/cap-unset` (2157662) + `auth/stepup-coverage` (129a97e)
+ `auth/session-proof` (a09b293) onto track B 368a36b. No textual
conflicts; overlapping files (`auth.module.ts`, `session-policy.ts`,
this doc) auto-merged and were re-verified: **absolute cap remains
UNSET by default for every role incl. admin** (opt-in env only).
Verified locally: `tsc -p tsconfig.build.json` clean; targeted jest
(all `src/auth/*.spec.ts` + agree-race + r4-massassign +
reset-atomicity) 14 suites / 197 tests pass. Not pushed/deployed.

Remaining auth gaps (not fixed here):
- **Offline logout:** fixed on isolated branch `auth/offline-logout`
  (off 791b218, not merged): the frontend persists a sid-bound
  pending-logout flag (`dnPendingLogout_v1`, no credential) BEFORE
  the revoke attempt; `dnRefreshSession()` refuses to refresh while
  it stands (boot cannot resurrect via the HttpOnly cookie) and
  instead retries `POST /auth/logout-device`, which revokes this
  device authenticated by the refresh credential alone (cookie web /
  body mobile, channel-bound, hash-matched, idempotent, CSRF-gated;
  a newer explicit sign-in supersedes and is never revoked by the
  stale flag). Retries also fire on `online`/visibility; other tabs
  drop their access token via the `storage` event. Tests:
  `backend/src/auth/offline-logout.spec.ts` (24) incl. multi-device
  and two-instance revocation through this path, plus VM-extracted
  frontend behaviour: restart-offline (boot never refreshes, flag
  stands), reconnect (revoke completes, no resurrection), server-500
  keeps the flag, account-switch completes the pending revoke before
  a session-creating call overwrites the cookie, and GET-cache is
  never inherited across sids. Suspended-reconnect: refresh refusal
  for a non-active/unverified/capped account happens BEFORE the
  presented generation is claimed/burned, so an unsuspend retry
  cannot read as refresh-reuse and central-revoke other devices.
  Real two-process/PG and real-browser offline proof remain NOT TESTED.
- **Impersonation refresh:** by design none — sid-less 10-min access
  only, tier-1 fail-closed, audited; owner must re-impersonate after
  expiry, and a leaked impersonation token cannot be individually
  revoked before expiry (only employee tokenVersion bump kills it).
  Frontend defect fixed on `auth/offline-logout`: imp tokens no
  longer schedule a refresh and `dnRefreshSession()` fails closed
  while impersonating (the browser cookie is the owner's, so a
  refresh would have silently swapped in the owner's token).
- **Device/session cap:** none — `createSession` imposes no per-user
  active-session limit or oldest-session eviction (new-device
  notification + manual revoke only); needs a product decision on
  the cap value per role before implementing.
- Also carried over: shared (DB/Redis) login-lockout counter is a
  pre-multi-instance follow-up; live DB TLS handshake NOT TESTED.
