-- phase2-track-c-data-finance.sql — Phase2 track C (data + finance
-- audit on candidate f4a6579, local only).
--
-- 1. RLS for NON-ENTITY tables. r35-receipt-partial-unique-index.sql
--    copies live payment_receipts / bookings / orders rows into
--    *_r35_backup_20261202 tables (LIKE ... INCLUDING ALL + INSERT)
--    and creates them WITHOUT enabling RLS. They have no TypeORM
--    entity, so src/rls.ts (entity-derived) never covered them:
--    on Supabase a public-schema table with RLS off is readable
--    through the REST API by anon/authenticated (default
--    privileges) — receipt/order/booking PII + money rows outside
--    every entity-table protection. The estate-fee archive tables
--    and schema_migrations already enable RLS in their own SQL;
--    re-asserting here is idempotent. src/rls.ts now enforces the
--    same posture at boot (RLS_NON_ENTITY_TABLES) because the
--    migration chain does not run in the deploy path; this file is
--    the recorded, operator-run twin. Absent tables are skipped
--    (fresh DBs never created them). No FORCE — the backend owner
--    role bypasses RLS, same posture as every other table. No data
--    is deleted or altered; the backup tables themselves stay
--    until Ahmed's separate cleanup decision (RUNBOOK-r35).
--
-- 2. Subscription/commission receipt photo-hash uniqueness.
--    payment_receipts has a partial unique index on
--    receiptPhotoHash (S4: one receipt image never proves two live
--    payments), but subscription_payment_receipts only had the
--    service-side check-then-insert in checkDuesReceiptPhotoHash —
--    no DB backstop. Two dues receipts for different vendors (or
--    subscription vs commission, whose in-process lock keys
--    differ), or the same photo raced across instances, could both
--    land pending and both be confirmed: one transfer image
--    settling two obligations. This adds the same partial unique
--    index the entity now declares
--    (IDX_sub_receipts_live_photo_hash). If live duplicate hashes
--    already exist the index build FAILS LOUDLY (S4 discipline):
--    receipts are financial evidence, which row is genuine is a
--    human decision — resolve, then re-run; run-all.sh does not
--    record a failed file. A rejected row leaves the index, so the
--    same submitter may re-submit after rejection (service rule).
--
-- Empty-DB safe + idempotent. No new tables.
DO $$
DECLARE
  t text;
  roles text;
BEGIN
  SELECT string_agg(quote_ident(rolname), ', ') INTO roles
    FROM pg_roles WHERE rolname IN ('anon', 'authenticated');
  FOREACH t IN ARRAY ARRAY[
    'payment_receipts_r35_backup_20261202',
    'bookings_r35_backup_20261202',
    'orders_r35_backup_20261202',
    'ad_campaigns_estate_fee_archive',
    'app_config_archive',
    'estate_fee_archive_manifest',
    'schema_migrations'
  ]
  LOOP
    IF to_regclass('public.' || t) IS NULL THEN CONTINUE; END IF;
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

SELECT to_regclass('public.subscription_payment_receipts') IS NOT NULL AS has_sub_receipts \gset
\if :has_sub_receipts
-- Guard the column too: a pre-S4b-shaped table without
-- receiptPhotoHash must not fail the chain (synchronize / later
-- files own adding it; the index is created on the next run once
-- the column exists — but only if this file is re-run by hand,
-- since run-all records it applied. The entity index + boot
-- detector are the other two layers.)
SELECT EXISTS (
  SELECT 1 FROM information_schema.columns
  WHERE table_schema = 'public'
    AND table_name = 'subscription_payment_receipts'
    AND column_name = 'receiptPhotoHash'
) AS has_photo_hash \gset
\if :has_photo_hash
CREATE UNIQUE INDEX IF NOT EXISTS "IDX_sub_receipts_live_photo_hash"
  ON "subscription_payment_receipts" ("receiptPhotoHash")
  WHERE "status" IN ('pending', 'confirmed')
    AND "receiptPhotoHash" IS NOT NULL;
ALTER TABLE subscription_payment_receipts ENABLE ROW LEVEL SECURITY;
\endif
\endif

-- 3. One ad-ledger row per campaign. reviewAd (approve) and the
--    adReport backfill both check-then-insert with no DB backstop,
--    so concurrent approves — or an approve racing a report read —
--    wrote two ad_payments rows and double-counted ad revenue in
--    every finance surface. Partial unique index on adId (null
--    adId rows unrestricted); writers map 23505 to "already
--    recorded". Pre-existing duplicates fail this file loudly:
--    which row is the genuine receipt is a human decision, and
--    silently deleting revenue history is never a migration's job.
SELECT to_regclass('public.ad_payments') IS NOT NULL AS has_ad_payments \gset
\if :has_ad_payments
-- Column guard like the photo-hash section: a minimal/legacy
-- ad_payments shape without adId must not fail the chain.
SELECT EXISTS (
  SELECT 1 FROM information_schema.columns
  WHERE table_schema = 'public'
    AND table_name = 'ad_payments'
    AND column_name = 'adId'
) AS has_ad_id \gset
\if :has_ad_id
CREATE UNIQUE INDEX IF NOT EXISTS "UQ_ad_payments_ad_id"
  ON "ad_payments" ("adId")
  WHERE "adId" IS NOT NULL;
\endif
ALTER TABLE ad_payments ENABLE ROW LEVEL SECURITY;
\endif
