-- ============================================================================
-- RLS default privileges — close the future-table window (2026-12-14, D-4).
--
-- Why: rls-deny-all-tables.sql (file 45) + the boot sweep in
-- src/rls.ts revoke PUBLIC/anon/authenticated grants on every
-- public table that EXISTS at sweep time. But Supabase default
-- privileges hand anon/authenticated (and PUBLIC, where granted)
-- privileges on every public-schema table created AFTER the sweep
-- — by a later migration, a synchronize boot, or the dashboard —
-- until the next boot/chain run. With RLS enabled in the creating
-- migration (AGENTS.md rule: every new table enables RLS in its
-- own migration, no policies, no FORCE) those grants alone cannot
-- read rows; a table created WITHOUT RLS in that window is
-- readable through the REST API. That window is what this file
-- closes: it revokes the default privileges themselves, so a
-- future table inherits no API grants at creation time.
--
-- Posture (mirrored at every boot by src/rls.ts):
--   ALTER DEFAULT PRIVILEGES FOR ROLE <creator> [IN SCHEMA public]
--     REVOKE ALL ON TABLES / SEQUENCES / FUNCTIONS
--     FROM PUBLIC [, anon] [, authenticated]
-- BOTH scopes — global and schema-public — are revoked: verified
-- on PG 16, a schema-only revoke leaves a global default grant
-- in force for future public tables, and cannot suppress the
-- built-in PUBLIC EXECUTE on future functions at all (revoking
-- it in the schema entry deletes the entry and the built-in
-- returns); only the global revoke closes those. Consequence,
-- accepted: future objects these creators make in ANY schema
-- inherit no PUBLIC/anon/authenticated privileges (owner and
-- service_role grants are preserved).
-- for every creator role whose defaults this connection may
-- alter: the role running the chain (current_user — the
-- migration/synchronize creator) plus postgres and
-- supabase_admin when they exist and differ. anon/authenticated
-- are revoked only when they exist (local throwaway PG has
-- neither; PUBLIC-only there, no error). A creator role the
-- connection may not alter (not a member) is skipped with a
-- NOTICE naming it — never silently claimed; failure for
-- current_user itself aborts the file. The owner/backend role
-- and service_role are never grantees of the revoke, so backend
-- access is preserved; service_role (server-side, BYPASSRLS) is
-- untouched.
--
-- This does NOT replace RLS-in-the-creating-migration: a future
-- table must still enable RLS in its own file (AGENTS.md), and
-- the boot discovery sweep still gives every existing table the
-- explicit deny posture. Residual, stated plainly: a table
-- created by a role whose default privileges neither this file
-- nor the boot could alter (e.g. supabase_admin, if the backend
-- is not a member — see the NOTICE / boot-log
-- defaultPrivilegesSkipped) still relies on that rule + the next
-- sweep.
--
-- Empty-DB safe, idempotent (revoking a default privilege that
-- was never granted is a no-op), deletes nothing, no FORCE.
-- ============================================================================
DO $$
DECLARE
  creator text;
  scope text;
  grantees text;
BEGIN
  -- Grantees: PUBLIC always; the Supabase API roles only when
  -- they exist (REVOKE from a nonexistent role errors), and
  -- never the role running this file (owner/backend preserved).
  SELECT 'PUBLIC' || COALESCE(
           ', ' || string_agg(quote_ident(rolname), ', '), '')
    INTO grantees
    FROM pg_roles
   WHERE rolname IN ('anon', 'authenticated')
     AND rolname <> current_user;

  -- Creators: current_user first (its failure must abort), then
  -- the known Supabase creator roles when they exist and differ.
  FOR creator IN
    SELECT current_user
    UNION ALL
    SELECT rolname FROM pg_roles
     WHERE rolname IN ('postgres', 'supabase_admin')
       AND rolname <> current_user
  LOOP
    BEGIN
      FOREACH scope IN ARRAY ARRAY['', ' IN SCHEMA public']
      LOOP
        EXECUTE format(
          'ALTER DEFAULT PRIVILEGES FOR ROLE %I%s '
          'REVOKE ALL ON TABLES FROM %s', creator, scope, grantees);
        EXECUTE format(
          'ALTER DEFAULT PRIVILEGES FOR ROLE %I%s '
          'REVOKE ALL ON SEQUENCES FROM %s', creator, scope, grantees);
        EXECUTE format(
          'ALTER DEFAULT PRIVILEGES FOR ROLE %I%s '
          'REVOKE ALL ON FUNCTIONS FROM %s', creator, scope, grantees);
      END LOOP;
      RAISE NOTICE 'default privileges revoked for creator role % (grantees: %)',
        creator, grantees;
    EXCEPTION WHEN insufficient_privilege THEN
      IF creator = current_user THEN
        RAISE;
      END IF;
      RAISE NOTICE 'default privileges NOT revoked for creator role %: '
        'connection may not alter them (not a member); tables it '
        'creates still need RLS in their creating migration + the '
        'boot sweep', creator;
    END;
  END LOOP;
END $$;
