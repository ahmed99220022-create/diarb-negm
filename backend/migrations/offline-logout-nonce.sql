-- ============================================================================
-- Team B (offline logout) — users."logoutNonceHash"
-- ============================================================================
-- sha256 of the current session's revocation nonce (JWT `lo` claim).
-- POST /auth/logout-pending verifies a presented nonce against this
-- hash, then bumps tokenVersion and clears the column, so a logout
-- that happened offline completes on reconnect without the client
-- keeping its bearer token. The nonce itself is never stored.
--
-- Run BEFORE deploying code that reads/writes the column (the code
-- tolerates its absence best-effort, but pending logout only works
-- once the column exists). Existing table — RLS already enabled on
-- users; no new table, no policy change.
--
-- Safe to re-run; empty-DB safe (guarded on the users table existing).
SELECT to_regclass('public.users') IS NOT NULL AS has_users \gset
\if :has_users
ALTER TABLE users ADD COLUMN IF NOT EXISTS "logoutNonceHash" varchar;
\endif
