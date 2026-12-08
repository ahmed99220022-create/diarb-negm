-- ============================================================================
-- R56 (NEW-3) — logout revokes the JWT server-side: users.tokenVersion
-- ============================================================================
-- The guard compares the JWT's `tv` claim against this column and rejects
-- a mismatch, and POST /auth/logout increments it. Railway boots with
-- TypeORM `synchronize` (DB_SYNCHRONIZE unset), which adds the column
-- itself; this file is the backstop for a DB_SYNCHRONIZE=false deploy
-- (VPS path) and for any environment where synchronize is off.
--
-- Safe to run repeatedly: IF NOT EXISTS + a 0 backfill for the default.
-- Existing rows get 0, which is exactly the version pre-fix tokens count
-- as (a token without `tv` is treated as version 0), so no live session
-- is killed by running this file.
--
--   psql "$DATABASE_URL" -f backend/migrations/r56-token-version.sql
--
-- EMPTY-DB SAFE (finish-32): guarded on the users table existing, so
-- the file exits 0 on a database with no schema yet.
SELECT to_regclass('public.users') IS NOT NULL AS has_users \gset
\if :has_users
ALTER TABLE users ADD COLUMN IF NOT EXISTS "tokenVersion" integer NOT NULL DEFAULT 0;
UPDATE users SET "tokenVersion" = 0 WHERE "tokenVersion" IS NULL;
\endif
