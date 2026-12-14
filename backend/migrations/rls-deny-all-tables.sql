-- ============================================================================
-- RLS deny-all sweep — EVERY public table (2026-12-14, Gate A fix).
--
-- Why: the explicit deny posture (REVOKE + deny_anon_authenticated
-- policy) used to cover only a hardcoded list —
-- coupons/platform_backups/platform_backup_chunks in
-- final-prod-gate-rls.sql (file 35) and fresh-schema-convergence.sql
-- (file 36), the non-entity backup/archive tables in
-- phase2-track-c-data-finance.sql (file 40) — while
-- auth_sessions/auth_refresh_tokens (file 41, refresh-token hashes +
-- device registry) and logout_nonces (file 43) got ENABLE ROW LEVEL
-- SECURITY only, and src/rls.ts repeated the same hardcoded list at
-- boot while its log claimed all five sensitive tables. RLS-enabled
-- with no policy already default-denies anon/authenticated, so this
-- was belt-and-braces drift, not an open table — but a hardcoded
-- list is exactly how the next sensitive table ships without the
-- explicit posture.
--
-- This file is the chain-end sweep: it discovers every table in the
-- public schema from pg_tables at run time (entity, sensitive,
-- non-entity backup/archive, schema_migrations, and any table a
-- future earlier chain file creates) and applies one consistent
-- posture to all of them:
--   1. ENABLE ROW LEVEL SECURITY (never FORCE — the backend connects
--      as table owner and bypasses RLS; Nest guards/RBAC authorize).
--   2. REVOKE ALL from PUBLIC and from anon/authenticated (when
--      those Supabase roles exist), so table privileges alone cannot
--      reach the rows even if RLS were ever disabled.
--   3. An explicit deny-all policy for anon/authenticated
--      (USING false / WITH CHECK false): read AND write denied,
--      stated in the catalog instead of implied by absence.
-- service_role is untouched (server-side, BYPASSRLS).
--
-- Applied migration files are checksum-immutable, so the older
-- narrower files stay as they are; this sweep + the boot-time
-- discovery sweep in src/rls.ts (same posture, every boot) bring
-- every table to the same end state on every path: chain-only
-- (synchronize-off), synchronize boot, and production boot gate.
-- A table created by a FUTURE migration after this file must still
-- enable RLS in its own file (AGENTS.md rule) — and boot discovery
-- covers it on the next boot regardless of any list.
--
-- Empty-DB safe (no public tables = no-op), idempotent (policy
-- dropped/recreated, REVOKE/ENABLE are no-ops when already
-- applied), deletes nothing.
-- ============================================================================
DO $$
DECLARE
  t text;
  roles text;
BEGIN
  -- Supabase API roles, only those that exist (local throwaway PG
  -- has neither; the PUBLIC revoke + RLS still apply there).
  SELECT string_agg(quote_ident(rolname), ', ')
    INTO roles
    FROM pg_roles
   WHERE rolname IN ('anon', 'authenticated');

  FOR t IN
    SELECT tablename FROM pg_tables
     WHERE schemaname = 'public'
     ORDER BY tablename
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    IF roles IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %s', t, roles);
      EXECUTE format('DROP POLICY IF EXISTS deny_anon_authenticated ON public.%I', t);
      EXECUTE format(
        'CREATE POLICY deny_anon_authenticated ON public.%I '
        'FOR ALL TO %s USING (false) WITH CHECK (false)', t, roles);
    END IF;
  END LOOP;
END $$;
