-- ===========================================================================
-- OFF-02 (2026-12-14) — per-session logout-nonce registry.
-- users."logoutNonceHash" is a single slot per user: every sign-in
-- overwrote it, so device-1's offline logout could never complete
-- after device-2 signed in and device-1's copied token stayed valid
-- (proven live on 9246bcf). One row per token mint (sha256 hash
-- only, never the nonce) fixes completability AND per-device
-- semantics: POST /auth/logout-pending stamps "revokedAt" on exactly
-- that session's row, the guards reject tokens whose `lo` row is
-- revoked/missing, other devices stay signed in, and tokenVersion
-- remains the all-device kill switch.
--
-- Designed to rebase onto the auth session registry: at the auth
-- merge, auth_sessions absorbs this (sid-keyed revocation) and this
-- table is dropped by a later migration. Session cap stays UNSET —
-- no pruning of active rows is decided here.
--
-- Run BEFORE deploying code that reads/writes the table (the guard
-- fails closed for `lo` tokens when the row cannot be found; legacy
-- no-`lo` tokens are unaffected). RLS enabled in this same
-- migration per AGENTS.md (no policies, no FORCE — backend owner
-- bypasses, public REST API cannot read it). Idempotent and
-- empty-DB safe (guarded on the users table existing, like
-- offline-logout-nonce.sql). Deletes nothing.
-- ===========================================================================
SELECT to_regclass('public.users') IS NOT NULL AS has_users \gset
\if :has_users
CREATE TABLE IF NOT EXISTS logout_nonces (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "userId" uuid NOT NULL,
  "nonceHash" varchar(64) NOT NULL,
  "tokenVersion" integer NOT NULL DEFAULT 0,
  "revokedAt" timestamptz,
  "createdAt" timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "IDX_logout_nonces_hash" ON logout_nonces ("nonceHash");
CREATE INDEX IF NOT EXISTS "IDX_logout_nonces_user" ON logout_nonces ("userId", "revokedAt");
ALTER TABLE logout_nonces ENABLE ROW LEVEL SECURITY;
\endif
