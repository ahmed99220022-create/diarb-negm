-- Coverage-DB convergent (2026-12-21, adv coverage DB/migrations
-- P1-4/P1-7/P1-8 + P2-1/P2-8/P2-10/P2-11/P2-12). CONVERGENT:
-- re-runs on EVERY run-all.sh invocation (like
-- ultimate-db-hardening.sql), because (a) a synchronize boot
-- drops CHECKs that are not in entity metadata, and (b) the
-- conditional unique indexes below must be RE-CHECKED every
-- run: the original chain files (r3fix-settlement-unique,
-- ultimate-db-courier-unique, team-extra email) skip creation
-- when duplicates exist but are then recorded applied and never
-- re-run, so a cleaned-up duplicate set would stay unguarded
-- forever with no signal. Here a skipped guard RAISES WARNING
-- on every run until the duplicates are resolved and the index
-- lands. No rows are ever deleted or merged by this file: which
-- duplicate is correct is an owner/accountant decision. No new
-- table (RLS re-asserted on the legacy tables at the end; the
-- deny-all sweep is also dual-listed convergent in run-all.sh).
-- Empty-DB safe: every block guards on table/column existence.
-- Idempotent.
--
-- Status CHECKs mirror the union types in src/entities.ts
-- (values verified against code assignments 2026-12-21; derived
-- display states like refund 'awaiting_customer_confirmation'
-- are NOT stored and deliberately absent; columns that already
-- carry a CHECK in their own migration — phone_claims,
-- ai_product_image_variants, card-gateway statuses,
-- content_translations — are not duplicated here). Added
-- NOT VALID so legacy rows cannot block the run; the validate
-- block at the end attempts VALIDATE for every NOT VALID
-- constraint in public and warns (never silently passes) about
-- the rest. Adding a new status value in code REQUIRES adding
-- it here in the same change, or writes with the new value
-- fail closed.
DO $$
DECLARE ck record;
BEGIN
  FOR ck IN
    SELECT * FROM (VALUES
      ('users', 'status', '"status" IS NULL OR "status" IN (''active'',''blocked'',''suspended'',''banned'')', 'CK_cov_users_status'),
      ('vendors', 'status', '"status" IS NULL OR "status" IN (''pending'',''approved'',''rejected'',''suspended'')', 'CK_cov_vendors_status'),
      ('vendors', 'activationState', '"activationState" IS NULL OR "activationState" IN (''active'',''trial'',''pending_payment'',''paused_terms'',''pending_agreement'')', 'CK_cov_vendors_activationState'),
      ('orders', 'status', '"status" IS NULL OR "status" IN (''awaiting_payment_confirmation'',''new'',''confirmed'',''preparing'',''with_courier'',''on_way'',''delivered'',''cancelled'')', 'CK_cov_orders_status'),
      ('orders', 'paymentStatus', '"paymentStatus" IS NULL OR "paymentStatus" IN (''awaiting_payment_confirmation'',''receipt_submitted'',''paid'',''partially_paid'',''pending_cod'',''refunded'')', 'CK_cov_orders_paymentStatus'),
      ('orders', 'receiptStatus', '"receiptStatus" IS NULL OR "receiptStatus" IN (''pending'',''confirmed'',''rejected'')', 'CK_cov_orders_receiptStatus'),
      ('order_status_history', 'status', '"status" IS NULL OR "status" IN (''awaiting_payment_confirmation'',''new'',''confirmed'',''preparing'',''with_courier'',''on_way'',''delivered'',''cancelled'')', 'CK_cov_order_status_history_status'),
      ('bookings', 'status', '"status" IS NULL OR "status" IN (''awaiting_payment_confirmation'',''confirmed'',''cancelled'',''completed'',''no_show'')', 'CK_cov_bookings_status'),
      ('bookings', 'paymentStatus', '"paymentStatus" IS NULL OR "paymentStatus" IN (''awaiting_payment_confirmation'',''receipt_submitted'',''paid'',''partially_paid'',''pending_cod'',''refunded'')', 'CK_cov_bookings_paymentStatus'),
      ('bookings', 'receiptStatus', '"receiptStatus" IS NULL OR "receiptStatus" IN (''pending'',''confirmed'',''rejected'')', 'CK_cov_bookings_receiptStatus'),
      ('couriers', 'status', '"status" IS NULL OR "status" IN (''pending_approval'',''approved'',''rejected'',''suspended'')', 'CK_cov_couriers_status'),
      ('couriers', 'availability', '"availability" IS NULL OR "availability" IN (''available'',''busy'')', 'CK_cov_couriers_availability'),
      ('couriers', 'availabilitySource', '"availabilitySource" IS NULL OR "availabilitySource" IN (''manual'',''delivery'')', 'CK_cov_couriers_availabilitySource'),
      ('deliveries', 'status', '"status" IS NULL OR "status" IN (''pending'',''accepted'',''picked_up'',''on_way'',''delivered'',''cancelled'')', 'CK_cov_deliveries_status'),
      ('subscriptions', 'status', '"status" IS NULL OR "status" IN (''active'',''grace'',''past_due'',''suspended'',''cancelled'')', 'CK_cov_subscriptions_status'),
      ('subscription_payment_receipts', 'status', '"status" IS NULL OR "status" IN (''pending'',''confirmed'',''rejected'')', 'CK_cov_subscription_payment_receipts_status'),
      ('vendor_verifications', 'status', '"status" IS NULL OR "status" IN (''unverified'',''docs_pending'',''verified'',''trusted'',''premium_partner'')', 'CK_cov_vendor_verifications_status'),
      ('verification_documents', 'status', '"status" IS NULL OR "status" IN (''pending'',''approved'',''rejected'')', 'CK_cov_verification_documents_status'),
      ('support_tickets', 'status', '"status" IS NULL OR "status" IN (''new'',''under_review'',''in_progress'',''waiting_customer'',''resolved'',''closed'')', 'CK_cov_support_tickets_status'),
      ('vendor_team_members', 'status', '"status" IS NULL OR "status" IN (''active'',''inactive'')', 'CK_cov_vendor_team_members_status'),
      ('vendor_team_invitations', 'status', '"status" IS NULL OR "status" IN (''pending'',''accepted'',''rejected'',''cancelled'')', 'CK_cov_vendor_team_invitations_status'),
      ('company_tasks', 'status', '"status" IS NULL OR "status" IN (''open'',''in_progress'',''blocked'',''done'',''cancelled'')', 'CK_cov_company_tasks_status'),
      ('user_reports', 'status', '"status" IS NULL OR "status" IN (''new'',''actioned'',''dismissed'')', 'CK_cov_user_reports_status'),
      ('ad_campaigns', 'status', '"status" IS NULL OR "status" IN (''pending'',''approved'',''rejected'',''stopped'',''banned'')', 'CK_cov_ad_campaigns_status'),
      ('ad_campaigns', 'paymentStatus', '"paymentStatus" IS NULL OR "paymentStatus" IN (''unpaid'',''receipt_submitted'',''verified'',''paid'')', 'CK_cov_ad_campaigns_paymentStatus'),
      ('employees', 'accountStatus', '"accountStatus" IS NULL OR "accountStatus" IN (''active'',''suspended'',''on_leave'',''terminated'')', 'CK_cov_employees_accountStatus'),
      ('job_applications', 'status', '"status" IS NULL OR "status" IN (''review'',''accepted'',''rejected'')', 'CK_cov_job_applications_status'),
      ('payment_receipts', 'status', '"status" IS NULL OR "status" IN (''pending'',''confirmed'',''rejected'')', 'CK_cov_payment_receipts_status'),
      ('refund_requests', 'status', '"status" IS NULL OR "status" IN (''pending'',''approved'',''rejected'',''cash_pending_admin'',''settled_cash'',''settled_wallet'',''disputed'',''settled_customer'')', 'CK_cov_refund_requests_status'),
      ('viewing_requests', 'status', '"status" IS NULL OR "status" IN (''pending'',''confirmed'',''cancelled'',''rejected'',''expired'')', 'CK_cov_viewing_requests_status'),
      ('service_requests', 'status', '"status" IS NULL OR "status" IN (''open'',''accepted'',''assigned'',''confirmed'',''done'',''cancelled'',''expired'')', 'CK_cov_service_requests_status'), -- adv8 P1-1: sections7 lazy expiry
      ('service_request_quotes', 'status', '"status" IS NULL OR "status" IN (''open'',''chosen'',''withdrawn'')', 'CK_cov_service_request_quotes_status'),
      ('partial_offers', 'status', '"status" IS NULL OR "status" IN (''pending'',''accepted'',''rejected'',''void'')', 'CK_cov_partial_offers_status'),
      ('commission_statements', 'status', '"status" IS NULL OR "status" IN (''pending'',''partial'',''paid'')', 'CK_cov_commission_statements_status'),
      ('settlements', 'status', '"status" IS NULL OR "status" IN (''review'',''paid'',''debt'',''debt_settled'')', 'CK_cov_settlements_status'),
      ('recurring_orders', 'status', '"status" IS NULL OR "status" IN (''active'',''cancelled'')', 'CK_cov_recurring_orders_status'),
      ('recurring_order_drafts', 'status', '"status" IS NULL OR "status" IN (''pending'',''confirmed'',''expired'',''cancelled'')', 'CK_cov_recurring_order_drafts_status'),
      ('platform_backups', 'status', '"status" IS NULL OR "status" IN (''running'',''ready'',''failed'')', 'CK_cov_platform_backups_status'),
      ('booking_waitlist', 'status', '"status" IS NULL OR "status" IN (''waiting'',''notified'',''cancelled'',''expired'')', 'CK_cov_booking_waitlist_status'),
      ('card_gateway_checkout_sessions', 'settlementStatus', '"settlementStatus" IS NULL OR "settlementStatus" IN (''pending'',''settled'',''exception'')', 'CK_cov_card_gateway_checkout_sessions_settlementStatus'),
      ('vendors', 'closedFrom', '"closedFrom" IS NULL OR "closedFrom" = '''' OR "closedFrom" ~ ''^[0-9]{4}-[0-9]{2}-[0-9]{2}$''', 'CK_cov_vendors_closedFrom_fmt'),
      ('vendors', 'closedUntil', '"closedUntil" IS NULL OR "closedUntil" = '''' OR "closedUntil" ~ ''^[0-9]{4}-[0-9]{2}-[0-9]{2}$''', 'CK_cov_vendors_closedUntil_fmt'),
      ('commission_statements', 'lastRemindedOn', '"lastRemindedOn" IS NULL OR "lastRemindedOn" = '''' OR "lastRemindedOn" ~ ''^[0-9]{4}-[0-9]{2}-[0-9]{2}$''', 'CK_cov_commission_statements_lastRemindedOn_fmt'),
      ('commission_statements', 'extendedUntil', '"extendedUntil" IS NULL OR "extendedUntil" = '''' OR "extendedUntil" ~ ''^[0-9]{4}-[0-9]{2}-[0-9]{2}$''', 'CK_cov_commission_statements_extendedUntil_fmt'),
      ('settlements', 'paidDate', '"paidDate" IS NULL OR "paidDate" = '''' OR "paidDate" ~ ''^[0-9]{4}-[0-9]{2}-[0-9]{2}$''', 'CK_cov_settlements_paidDate_fmt'),
      ('receivable_alerts', 'dueDate', '"dueDate" IS NULL OR "dueDate" = '''' OR "dueDate" ~ ''^[0-9]{4}-[0-9]{2}-[0-9]{2}$''', 'CK_cov_receivable_alerts_dueDate_fmt')
    ) AS v(tbl, col, expr, conname)
  LOOP
    IF to_regclass('public.' || ck.tbl) IS NOT NULL
       AND EXISTS (SELECT 1 FROM information_schema.columns
                    WHERE table_schema = 'public'
                      AND table_name = ck.tbl
                      AND column_name = ck.col)
    THEN
      -- Stage5 independent DB audit P1: existence by name is NOT
      -- convergence. A DB that applied this file before a status
      -- value was added (e.g. service_requests 'expired', stage5)
      -- kept the OLD constraint forever — the checksum token +
      -- re-run changed nothing and writes of the new value failed
      -- the CHECK. Compare the literal set of the live definition
      -- with the literal set of the wanted expression; on any
      -- drift (value added OR removed) drop + re-add NOT VALID
      -- inside this file's transaction (the VALIDATE block below
      -- re-validates). Literal-set equality is exact for these
      -- status/format expressions, whose only literals are the
      -- allowed values.
      DECLARE
        existing_def text;
        want_lits text[];
        have_lits text[];
      BEGIN
        SELECT pg_get_constraintdef(oid) INTO existing_def
          FROM pg_constraint
         WHERE conname = ck.conname
           AND conrelid = ('public.' || ck.tbl)::regclass;
        IF existing_def IS NOT NULL THEN
          SELECT COALESCE(array_agg(m[1] ORDER BY m[1]), ARRAY[]::text[])
            INTO want_lits
            FROM regexp_matches(ck.expr, '''([^'']*)''', 'g') AS m;
          SELECT COALESCE(array_agg(m[1] ORDER BY m[1]), ARRAY[]::text[])
            INTO have_lits
            FROM regexp_matches(existing_def, '''([^'']*)''', 'g') AS m;
          IF want_lits IS DISTINCT FROM have_lits THEN
            EXECUTE format('ALTER TABLE public.%I DROP CONSTRAINT %I',
                           ck.tbl, ck.conname);
            existing_def := NULL;
          END IF;
        END IF;
        IF existing_def IS NULL THEN
          EXECUTE format('ALTER TABLE public.%I ADD CONSTRAINT %I CHECK (%s) NOT VALID',
                         ck.tbl, ck.conname, ck.expr);
        END IF;
      END;
    END IF;
  END LOOP;
END $$;

-- Conditional unique guards, re-checked every run (P1-4/P2-11).
DO $$
DECLARE dup_groups integer;
BEGIN
  -- settlements: one row per vendor+period.
  IF to_regclass('public.settlements') IS NOT NULL
     AND EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'settlements'
                    AND column_name = 'vendorId')
     AND EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'settlements'
                    AND column_name = 'period')
     AND NOT EXISTS (SELECT 1 FROM pg_indexes
                      WHERE schemaname = 'public'
                        AND indexname = 'UQ_settlements_vendor_period') THEN
    SELECT count(*) INTO dup_groups FROM (
      SELECT 1 FROM public.settlements
       GROUP BY "vendorId", period HAVING count(*) > 1) d;
    IF dup_groups > 0 THEN
      RAISE WARNING 'coverage-db: % duplicate vendor+period settlement group(s) — UQ_settlements_vendor_period NOT created, no rows deleted; resolve manually, this warning repeats every run-all until the index exists', dup_groups;
    ELSE
      CREATE UNIQUE INDEX "UQ_settlements_vendor_period"
        ON public.settlements ("vendorId", period);
    END IF;
  END IF;

  -- couriers: one courier profile per user.
  IF to_regclass('public.couriers') IS NOT NULL
     AND EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'couriers'
                    AND column_name = 'userId')
     AND NOT EXISTS (SELECT 1 FROM pg_indexes
                      WHERE schemaname = 'public'
                        AND indexname = 'UQ_couriers_user_id') THEN
    SELECT count(*) INTO dup_groups FROM (
      SELECT 1 FROM public.couriers
       GROUP BY "userId" HAVING count(*) > 1) d;
    IF dup_groups > 0 THEN
      RAISE WARNING 'coverage-db: % duplicate userId courier group(s) — UQ_couriers_user_id NOT created, no rows deleted; resolve manually, this warning repeats every run-all until the index exists', dup_groups;
    ELSE
      CREATE UNIQUE INDEX "UQ_couriers_user_id"
        ON public.couriers ("userId");
    END IF;
  END IF;

  -- users: one account per email (case/space-insensitive).
  IF to_regclass('public.users') IS NOT NULL
     AND EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'users'
                    AND column_name = 'email')
     AND NOT EXISTS (SELECT 1 FROM pg_indexes
                      WHERE schemaname = 'public'
                        AND indexname = 'UQ_users_email_lower') THEN
    SELECT count(*) INTO dup_groups FROM (
      SELECT 1 FROM public.users
       WHERE email IS NOT NULL AND btrim(email) <> ''
       GROUP BY lower(btrim(email)) HAVING count(*) > 1) d;
    IF dup_groups > 0 THEN
      RAISE WARNING 'coverage-db: % duplicate email group(s) — UQ_users_email_lower NOT created, no accounts merged; resolve manually, this warning repeats every run-all until the index exists', dup_groups;
    ELSE
      CREATE UNIQUE INDEX "UQ_users_email_lower"
        ON public.users (lower(btrim(email)))
        WHERE email IS NOT NULL AND btrim(email) <> '';
    END IF;
  END IF;

  -- vendor_team_invitations: one PENDING invitation per
  -- vendor+invitee (P2-11; answered invitations stay as history).
  IF to_regclass('public.vendor_team_invitations') IS NOT NULL
     AND EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public'
                    AND table_name = 'vendor_team_invitations'
                    AND column_name = 'inviteeUserId')
     AND NOT EXISTS (SELECT 1 FROM pg_indexes
                      WHERE schemaname = 'public'
                        AND indexname = 'UQ_team_invitations_pending') THEN
    SELECT count(*) INTO dup_groups FROM (
      SELECT 1 FROM public.vendor_team_invitations
       WHERE status = 'pending'
       GROUP BY "vendorId", "inviteeUserId" HAVING count(*) > 1) d;
    IF dup_groups > 0 THEN
      RAISE WARNING 'coverage-db: % duplicate pending team-invitation group(s) — UQ_team_invitations_pending NOT created, no rows deleted; resolve manually, this warning repeats every run-all until the index exists', dup_groups;
    ELSE
      CREATE UNIQUE INDEX "UQ_team_invitations_pending"
        ON public.vendor_team_invitations ("vendorId", "inviteeUserId")
        WHERE status = 'pending';
    END IF;
  END IF;
END $$;

-- VALIDATE attempts (P1-7): FK_dbh_/CK_dbh_/CK_cov_ and every
-- other NOT VALID constraint in public (coupons_type_check,
-- quantity_type checks, FK_platform_backup_chunks_backup, ...)
-- are validated when existing rows allow it; failures warn with
-- the constraint name and stay NOT VALID (still enforcing new
-- writes) instead of limbo-ing unreported. Fix the rows
-- validation/orphan-scan.sql names, then re-run run-all.sh.
DO $$
DECLARE c record; ok int := 0; failed int := 0;
BEGIN
  FOR c IN SELECT conname, conrelid::regclass AS tbl
             FROM pg_constraint
            WHERE connamespace = 'public'::regnamespace
              AND contype IN ('f', 'c')
              AND NOT convalidated
            ORDER BY conname
  LOOP
    BEGIN
      EXECUTE format('ALTER TABLE %s VALIDATE CONSTRAINT %I', c.tbl, c.conname);
      ok := ok + 1;
    EXCEPTION WHEN OTHERS THEN
      failed := failed + 1;
      RAISE WARNING 'coverage-db: constraint % on % still NOT VALID: %', c.conname, c.tbl, SQLERRM;
    END;
  END LOOP;
  IF ok + failed > 0 THEN
    RAISE NOTICE 'coverage-db: validated % constraint(s), % still NOT VALID', ok, failed;
  END IF;
END $$;

-- Legacy RLS window (P2-1/P2-12): coupons + the three r35 backup
-- copies were created without RLS in their (immutable) chain
-- files and only covered later in the chain; schema_migrations
-- is created by run-all.sh itself. Re-assert ENABLE + REVOKE
-- here every run so an interrupted chain or a single-file run
-- cannot leave them exposed. The full deny-all sweep
-- (rls-deny-all-tables.sql) is dual-listed convergent too.
DO $$
DECLARE t text; r text;
BEGIN
  FOREACH t IN ARRAY ARRAY['coupons',
                           'bookings_r35_backup_20261202',
                           'orders_r35_backup_20261202',
                           'payment_receipts_r35_backup_20261202',
                           'schema_migrations']
  LOOP
    IF to_regclass('public.' || t) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
      FOREACH r IN ARRAY ARRAY['anon', 'authenticated']
      LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
          EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', t, r);
        END IF;
      END LOOP;
    END IF;
  END LOOP;
END $$;

-- Double-FK cleanup (P2-9): platform_backup_chunks.backupId
-- carried both FK_platform_backup_chunks_backup (owner,
-- platform-backup.sql) and FK_dbh_platform_backup_chunks_backupId
-- (hardening twin, now removed from ultimate-db-hardening.sql).
-- Drop the twin only when the owner FK exists, so the column is
-- never left without an FK; if the owner FK is missing, the
-- hardening convergent recreation (earlier in run-all's
-- CONVERGENT list) re-adds it and the next run drops the twin.
DO $$
BEGIN
  IF to_regclass('public.platform_backup_chunks') IS NOT NULL
     AND EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'FK_platform_backup_chunks_backup')
     AND EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'FK_dbh_platform_backup_chunks_backupId')
  THEN
    ALTER TABLE public.platform_backup_chunks
      DROP CONSTRAINT "FK_dbh_platform_backup_chunks_backupId";
    RAISE NOTICE 'coverage-db: dropped duplicate FK_dbh_platform_backup_chunks_backupId (FK_platform_backup_chunks_backup remains)';
  END IF;
END $$;
