-- ============================================================================
-- Fix D (2026-12-15) — session-revocation FAILs: session tokenVersion +
-- DB-backed login-lockout counters.
-- ============================================================================
-- 1. auth_sessions."tokenVersion": the users.tokenVersion the session was
--    minted under. Guard + refresh require equality, so a login racing a
--    central revoke (row created after the revoke snapshot, tokenVersion
--    then bumped) can never refresh into the new version. Backfilled from
--    users for existing rows so live sessions survive; NULL remains only
--    where the user row is gone (guard already rejects those).
-- 2. auth_lockout_counters: one row per sha256-hashed limiter key so the
--    login lockout budget is shared across replicas and survives restarts
--    with scale flags OFF. RLS enabled HERE, in the creating migration
--    (AGENTS.md rule), no policies, no FORCE; PUBLIC/anon/authenticated
--    revoked when those roles exist. The chain's deny-all sweep (next
--    files) and boot rls.ts re-assert the full posture.
--
-- Empty-DB safe (guarded on table existence for the column; the new table
-- is created unconditionally), idempotent, deletes nothing. Run BEFORE
-- deploying code that selects auth_sessions."tokenVersion" on a
-- synchronize-off database.
SELECT to_regclass('public.auth_sessions') IS NOT NULL AS has_sessions \gset
\if :has_sessions
ALTER TABLE auth_sessions ADD COLUMN IF NOT EXISTS "tokenVersion" integer;
SELECT to_regclass('public.users') IS NOT NULL AS has_users \gset
\if :has_users
UPDATE auth_sessions s SET "tokenVersion" = COALESCE(u."tokenVersion", 0)
  FROM users u
 WHERE u.id = s."userId" AND s."tokenVersion" IS NULL;
\endif
\endif

CREATE TABLE IF NOT EXISTS auth_lockout_counters (
  "keyHash" varchar(64) PRIMARY KEY,
  "count" integer NOT NULL DEFAULT 0,
  "windowStart" timestamptz NOT NULL,
  "windowMs" integer NOT NULL,
  "updatedAt" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "IDX_auth_lockout_window"
  ON auth_lockout_counters ("windowStart");
ALTER TABLE auth_lockout_counters ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON auth_lockout_counters FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON auth_lockout_counters FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON auth_lockout_counters FROM authenticated';
  END IF;
END $$;
