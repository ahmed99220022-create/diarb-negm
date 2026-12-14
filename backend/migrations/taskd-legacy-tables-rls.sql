-- Task D (2026-12-14): explicit RLS for the 4 legacy tables whose
-- creating migrations predate the AGENTS.md rule "every new table
-- enables RLS in its own migration":
--   coupons                              (r2-forms-coupons.sql)
--   payment_receipts_r35_backup_20261202 (r35-receipt-partial-unique-index.sql)
--   bookings_r35_backup_20261202         (r35-receipt-partial-unique-index.sql)
--   orders_r35_backup_20261202           (r35-receipt-partial-unique-index.sql)
-- Those files are already applied and checksum-immutable, so they
-- must NOT be edited (run-all.sh fails closed on checksum mismatch);
-- this appended chain file is the correction. Until now these tables
-- relied solely on the chain-end deny-all sweep
-- (rls-deny-all-tables.sql) and the boot-time rls.ts sweep — an
-- interrupted chain run between their creation and the sweep would
-- have left them without RLS. The r35 backup tables hold copies of
-- receipt/order/booking rows, so PUBLIC (and anon/authenticated when
-- those Supabase roles exist) are revoked as well.
-- Idempotent and empty-DB safe: tables may not exist (the r35
-- backups are only created when their source tables exist).
-- No FORCE, no policies (house posture; owner/backend role only).
DO $$
DECLARE
  t text;
  roles text;
BEGIN
  SELECT string_agg(quote_ident(rolname), ', ')
    INTO roles
    FROM pg_roles
   WHERE rolname IN ('anon', 'authenticated');
  FOREACH t IN ARRAY ARRAY['coupons',
                           'payment_receipts_r35_backup_20261202',
                           'bookings_r35_backup_20261202',
                           'orders_r35_backup_20261202']
  LOOP
    IF to_regclass('public.' || t) IS NULL THEN CONTINUE; END IF;
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    IF roles IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %s', t, roles);
    END IF;
  END LOOP;
END $$;
