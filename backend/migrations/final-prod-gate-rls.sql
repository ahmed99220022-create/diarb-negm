-- ============================================================================
-- Final production gate — explicit RLS deny policies for coupons +
-- platform backup tables (2026-12-13, local branch final-prod-gate-rls).
--
-- Why: r2-forms-coupons.sql created `coupons` WITHOUT enabling RLS
-- (the only chain table created that way; boot-time rls.ts covered
-- it later, but a synchronize-off deploy running only the chain had
-- a window with RLS off), and platform-backup.sql enabled RLS with
-- no policies. RLS-enabled-with-no-policy already denies anon/
-- authenticated via PostgREST, but it is implicit: the Supabase
-- advisor reports it, and a future permissive policy or a stray
-- GRANT would silently open discount codes and full-platform
-- backup payloads. This file makes the posture explicit and
-- defence-in-depth for all three tables:
--   1. ENABLE ROW LEVEL SECURITY (never FORCE — see access model).
--   2. REVOKE ALL from PUBLIC and from anon/authenticated (when
--      those Supabase roles exist), so table privileges alone
--      cannot reach the rows even if RLS were ever disabled.
--   3. An explicit deny-all policy for anon/authenticated
--      (USING false / WITH CHECK false): read AND write denied,
--      stated in the catalog instead of implied by absence.
--
-- App access model (verified in code): the backend connects
-- directly to Postgres as the table-owning role (DATABASE_URL via
-- the Supabase session pooler) and authorizes in Nest guards/RBAC;
-- owners bypass RLS without FORCE, so the app keeps full access.
-- Nothing in the app uses PostgREST/anon/authenticated keys for
-- these tables (coupons are served by CouponsService, backups by
-- the owner-gated BackupService). service_role is untouched: it is
-- a server-side credential with BYPASSRLS, not an unauthorized
-- principal, and revoking it is not needed to close anon access.
--
-- Empty-DB safe (tables guarded on existence), idempotent
-- (policy dropped/recreated, REVOKE/ENABLE are no-ops when already
-- applied). Boot-time src/rls.ts enforces the same posture for
-- these tables on every boot, since nothing runs this chain in
-- the deploy path.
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

  FOREACH t IN ARRAY ARRAY['coupons', 'platform_backups', 'platform_backup_chunks']
  LOOP
    IF to_regclass('public.' || t) IS NULL THEN
      CONTINUE;
    END IF;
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
