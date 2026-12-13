# Offline per-session nonce / session-policy design (OFF-02, OFF-03, OFF-18)

Status: IMPLEMENTED at the final merge (2026-12-14) on
`integration/final-2026-12-14` (offline 67f0ac0 onto
auth-realtime 1951817), keep-both with sid PRIMARY:
`auth_sessions` is the session registry; `logout_nonces` is
absorbed into it via `sessionId` (one hash-only row per mint,
bound to the sid). Completing a pending offline logout stamps
the nonce row AND revokes that auth session (refresh generations
burned, realtime stream closed) — other devices stay signed in,
no tokenVersion bump. A revoked registry row never falls through
to the legacy `users.logoutNonceHash` slot (replay cannot
escalate to all-device); the slot remains only for pre-registry
nonces, whose completion central-revokes sessions too. Frontend:
one pending flag `{sub, sid, lo}` (legacy `{sid}` / `{sub, lo}`
flags and both storage keys honoured), both proofs attempted
(nonce + cookie logout-device), in-memory access token, queue
replay through api() with `__dnQueueReplay` suppressing the
step-up prompt (STEP_UP_REQUIRED holds the entry). Migration
chain renumbered once: auth 41, offline nonce 42, registry 43
(43 chain + 1 convergent = 44 rows). Session cap remains UNSET —
no pruning of active registry rows. OFF-18 legacy no-`sid`
tokens are rejected by the guard (one fresh sign-in).

## Problem

- OFF-02 (HIGH): `users.logoutNonceHash` is a single slot per user.
  Every `token()` mint overwrites it, so device-1's offline logout
  can never complete after device-2 signs in; device-1's token stays
  valid (proven live on 9246bcf). Completion also bumps
  `tokenVersion`, i.e. revokes ALL devices — there is no per-device
  revocation in the offline mechanism.
- OFF-03 (HIGH): auth branch and offline branch define the same
  globals (`dnPendingLogout`, `dnClearPendingLogout`,
  `dnAttemptPendingLogout`, `dnTokenClaims`,
  `DN_PENDING_LOGOUT_KEY`) with different storage keys/shapes and
  different completion semantics (per-device sid cookie
  `POST /auth/logout-device` vs all-device nonce
  `POST /auth/logout-pending`), in-memory vs localStorage access
  token, and queue replay bypasses refresh/step-up (10-min access
  tokens make replay 401; 401 currently means revoked/suspended and
  purges the entry — correct today, wrong after auth merge).
- OFF-18 (MED): pre-migration / legacy tokens have no `lo`;
  mitigated locally (persist retry, loud log, client logout warning)
  but forced re-login / telemetry is a rollout decision.

## Recommended design (to implement WITH auth, not before)

1. One session registry (auth branch's continuous-sessions table) is
   the single source: one row per session/device with `sid`,
   refresh-token hash, created/last-seen, revoked-at. RLS enabled in
   its migration; no policies (deny-all), matching house rule.
2. Access token carries `sid` (and short expiry). Guard checks the
   session row (cached) — revocation is per-session; `tokenVersion`
   remains only as the all-device kill switch (password change,
   owner disable).
3. Offline logout persists `{sub, sid, lo}` where `lo` is a
   per-session revocation nonce whose hash lives on the SESSION row
   (not the user row). `POST /auth/logout-pending` atomically
   revokes exactly that session (`WHERE sid AND nonceHash = :h AND
   revokedAt IS NULL`); a second device's sign-in cannot invalidate
   it, and completing it does not log out other devices.
   - Interim option if registry slips: `logout_nonces(userId,
     nonceHash, createdAt, expiresAt)` table, one row per mint,
     RLS in-migration, conditional delete + tokenVersion bump.
     This fixes completability but NOT per-device semantics, and
     adds a migration that the registry would then supersede —
     hence not implemented here.
4. Merge the frontend globals once: single
   `DN_PENDING_LOGOUT_KEY`, single shape `{sub, sid, lo}`, rename
   auth/offline duplicates, delete the losing mechanism. Queue
   replay must go through the refresh/step-up-aware `api()` path;
   only a post-refresh 401 is terminal (purge), an expiry 401
   refreshes and retries once. Step-up-required responses hold the
   entry (never auto-satisfy step-up from the queue).
5. Migration sequencing per OFF-19 note in
   `backend/migrations/README.md` (combined chain 43 rows,
   verify-chain on empty + fixture DBs at merge time).
6. Rollout: migration before code; tokens without `sid`/`lo`
   accepted until natural expiry or a decided forced re-login;
   count no-`sid` tokens in logs to size the tail.

## Acceptance tests for the auth merge (gate)

- Two devices: device-1 offline logout completes after device-2
  sign-in; device-1 token rejected after reconnect; device-2 stays
  signed in (per-device) unless all-device revocation was chosen.
- Revoked session's queued ops are purged, never replayed; expiry
  401 refreshes and replays exactly once; repeated sync sends
  nothing twice; no financial success shown without server 2xx.
- Account switch/logout on shared device leaves no prior-account
  queue bodies, tokens, or pending-logout for the wrong account
  (purge behaviour from OFF-09 fix retained).
- Session cap: still UNSET until explicitly decided — do not infer
  a cap from the registry schema.
