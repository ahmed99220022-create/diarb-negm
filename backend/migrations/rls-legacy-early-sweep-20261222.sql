-- Adv8-backup P2-3 (2026-12-22): early RLS sweep.
--
-- The two oldest chain files create tables without RLS in the
-- same file: r2-forms-coupons.sql (coupons, chain step 1) and
-- r35-receipt-partial-unique-index.sql (the three
-- *_r35_backup_20261202 copies, step 3). Those files are
-- already applied in production and therefore IMMUTABLE
-- (run-all.sh checksum gate: editing an applied file stops
-- the chain with MISMATCH), so the fix cannot go inside them.
-- fresh-schema-convergence.sql (step 36) and
-- archive-estate-listing-fee.sql (step 11) DO enable RLS in
-- the same file via DO-loop over their created tables — the
-- adv8 literal grep undercounted them; the per-table gate in
-- backup-adv8.spec.ts now proves that shape.
--
-- Until this file, coupons + the r35 copies only gained RLS
-- at step 36 / the penultimate deny-all sweep / boot sweep:
-- an interrupted fresh chain (or a single-file run) on
-- Supabase left them exposed in between. This file sits
-- immediately after archive-estate-listing-fee.sql (step 11)
-- and dynamically enables RLS + revokes PUBLIC/anon/
-- authenticated on EVERY public table that exists at that
-- point, shrinking the window to the first 11 chain files.
-- Tables created later carry RLS in their own file (gate-
-- pinned) and the deny-all sweep + boot sweep remain the
-- final posture. Idempotent, empty-DB safe, deletes nothing,
-- no FORCE, no policies (same posture as the deny-all sweep's
-- ENABLE+REVOKE half; deny policies stay with that sweep).
DO $$
DECLARE
  t text;
  r text;
BEGIN
  FOR t IN
    SELECT tablename FROM pg_tables WHERE schemaname = 'public'
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    FOREACH r IN ARRAY ARRAY['anon', 'authenticated']
    LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
        EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', t, r);
      END IF;
    END LOOP;
  END LOOP;
END $$;
