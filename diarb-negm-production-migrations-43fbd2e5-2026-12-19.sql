-- ============================================================================
-- Diarb Negm — combined production migrations (ONE file, run once, in order)
-- Source branch : fix/platform-owner-servers-20261218
-- Source commit : 43fbd2e5e9075ef6f1063e526e7450e0aa24e607
-- Generated     : 2026-12-19 (Asia/Kuwait) from backend/migrations/ at that SHA
-- Order         : exactly run-all.sh order — the 7 not-yet-applied chain
--                 files (APPLY 1-7), then the 3 CONVERGENT files (8-10)
--                 that run-all.sh re-runs on every invocation.
-- Registry      : after each file, its schema_migrations row is upserted
--                 with the sha256 checksum of the ORIGINAL migration file,
--                 byte-identical to what run-all.sh records. Expected
--                 registry total after this file: 67 -> 74.
-- EXCLUDED      : manual/remove-estate-listing-fee.sql (gated estate-fee
--                 physical drop) is NOT in this file and must NOT be run
--                 without Ahmed's separate explicit approval.
-- Preconditions : pre-migration backup taken + restore-proven, and
--                 checksum-precheck state = 67 APPLIED-OK / these 7
--                 NOT-APPLIED / gated NOT-APPLIED (ultimate-db-hardening
--                 checksum refresh is expected: it is convergent).
-- Atomicity     : the whole file is ONE transaction (BEGIN..COMMIT); no
--                 statement here needs to run outside a transaction
--                 (no CREATE INDEX CONCURRENTLY). Any failure rolls back
--                 everything, including registry rows — fix the cause
--                 and re-run the whole file. Every statement is
--                 idempotent, so re-running after a successful run is
--                 also safe (convergent files simply re-assert).
-- psql note     : two files used psql-only conditionals; in
--                 this combined file they are replaced by equivalent
--                 pure-SQL DO guards (marked inline) so the file runs
--                 in the Supabase SQL editor as well as psql. Recorded
--                 checksums remain the original files' sha256.
-- ============================================================================

BEGIN;

-- run-all.sh preamble, verbatim semantics: uuid_generate_v4() shim only
-- when no provider function is resolvable (Supabase provides it).
DO $$ BEGIN IF to_regprocedure('uuid_generate_v4()') IS NULL THEN CREATE FUNCTION public.uuid_generate_v4() RETURNS uuid LANGUAGE sql VOLATILE AS $f$ SELECT gen_random_uuid() $f$; END IF; END $$;

-- run-all.sh preamble: registry table + checksum column + RLS.
CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS checksum text;
ALTER TABLE schema_migrations ENABLE ROW LEVEL SECURITY;

-- run-all.sh immutability guard for the 7 APPLY files: if one is already
-- recorded with a DIFFERENT checksum, stop (applied migrations are
-- immutable). Convergent files are exempt by design — run-all.sh
-- refreshes their checksum on every run.
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT v.name AS name, v.expected AS expected, sm.checksum AS recorded
    FROM (VALUES
      ('translation-lifecycle.sql', '4e78212a5e9388ac58d74a523bbd9392e16ae9d1585e7754a72d0cfcb1b1f73a'),
      ('emergency-delegation.sql', '4b4483e087240e2f8ed8f92e41abcf8938a6d34624247ac6fb3c1518b304934b'),
      ('gap-ops-d-delivery-snapshots.sql', '3ff29ce90cf8099a370d71099990ebe318f84e977689aaf32133ef7bcf2445fe'),
      ('gap-ops-e-past-booking-columns.sql', '7f6c48c5b62130491d5a31ce9c5ae1245fb7b309a2fec02be951d1c5acbf6d59'),
      ('gap-ops-f-escalation-stamps.sql', '7a0d7d7202a35e9da9d4c83a0c5e888cccac2d4369c74d31fa72935329ef8d4a'),
      ('gap-ops-g-pending-escalation.sql', '912ca52aaad2cb7afcb9d0d9bd6fa1e52cb7fba62c7a0a152f659fa46998a317'),
      ('rc-f1-settlement-recalc.sql', '96ebe4a31bca28372fb2b2e7cdf31f78ba0361ed2be8cde41d057f0ac7ba8d96')
    ) AS v(name, expected)
    JOIN schema_migrations sm ON sm.name = v.name
    WHERE sm.checksum IS NOT NULL AND sm.checksum <> v.expected
  LOOP
    RAISE EXCEPTION 'FAILED % — file changed after it was applied (recorded %, expected %). Applied migrations are immutable; stop and investigate.', r.name, r.recorded, r.expected;
  END LOOP;
END $$;


-- ============================================================================
-- [1/10] APPLY translation-lifecycle.sql
-- original size: 2520 bytes | sha256 (recorded checksum): 4e78212a5e9388ac58d74a523bbd9392e16ae9d1585e7754a72d0cfcb1b1f73a
-- ============================================================================
-- ============================================================================
-- Content translation lifecycle (Hassan+Sayed joint decision 2026-12-17).
-- Every content translation carries an explicit state that is never
-- hidden: pending (in progress, never shown as completed), completed
-- (present and valid for the current source version), failed (attempt
-- failed, reason + time kept), stale (source text changed after the
-- translation was built). Stored per translation: the original text
-- verbatim as its owner entered it, source/target language, the
-- source-version fingerprint (SHA-256 of the verbatim source) the
-- translation was built on, attempt time/state/failure reason, and
-- whether the owner edited it manually (owner review/edit stays
-- possible and is never auto-erased). Display policy when a
-- translation is missing/stale is Ahmed's decision, still pending:
-- configurable via TRANSLATION_DISPLAY_POLICY, default = current
-- behaviour. No paid provider (local dictionary translator).
-- New table => RLS enabled in THIS file (AGENTS.md rule; no
-- policies, no FORCE — deny-all sweep follows). Additive,
-- idempotent, empty-DB safe, deletes nothing.
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.content_translations (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  "entityTable" varchar(128) NOT NULL,
  "entityId" uuid,
  field varchar(128) NOT NULL,
  "sourceText" text NOT NULL,
  "sourceLang" varchar(2) NOT NULL,
  "targetLang" varchar(2) NOT NULL,
  "translatedText" text,
  "sourceVersion" varchar(64) NOT NULL,
  status varchar(16) NOT NULL DEFAULT 'pending',
  manual boolean NOT NULL DEFAULT false,
  "attemptAt" timestamptz NOT NULL DEFAULT now(),
  "failureReason" varchar(500),
  "reviewedBy" uuid,
  "reviewedAt" timestamptz,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "CHK_content_translation_status"
    CHECK (status IN ('pending', 'completed', 'failed', 'stale')),
  CONSTRAINT "CHK_content_translation_langs"
    CHECK ("sourceLang" IN ('ar', 'en') AND "targetLang" IN ('ar', 'en')
      AND "sourceLang" <> "targetLang"),
  CONSTRAINT "UQ_content_translation_field"
    UNIQUE ("entityTable", "entityId", field, "targetLang")
);
ALTER TABLE public.content_translations ENABLE ROW LEVEL SECURITY;
CREATE INDEX IF NOT EXISTS "IDX_content_translation_status"
  ON public.content_translations (status, "attemptAt");
-- registry row for translation-lifecycle.sql (same upsert run-all.sh performs)
INSERT INTO schema_migrations (name, checksum) VALUES ('translation-lifecycle.sql', '4e78212a5e9388ac58d74a523bbd9392e16ae9d1585e7754a72d0cfcb1b1f73a')
  ON CONFLICT (name) DO UPDATE SET checksum = EXCLUDED.checksum;


-- ============================================================================
-- [2/10] APPLY emergency-delegation.sql
-- original size: 1366 bytes | sha256 (recorded checksum): 4b4483e087240e2f8ed8f92e41abcf8938a6d34624247ac6fb3c1518b304934b
-- ============================================================================
-- ============================================================================
-- Emergency delegation (R6, 2026-12-17): the activity owner may delegate
-- emergency scheduling management for NAMED bookable resources to one
-- team member for at most 72 hours. The record lives as jsonb on the
-- delegate's vendor_team_members row: {id, grantedBy, grantedAt,
-- expiresAt, resourceIds[], revokedAt, revokedBy}. Semantics are
-- read-time in src/emergency-delegation.ts (72h cap enforced there even
-- for a stored record claiming longer; revoke/expiry re-read on every
-- request). NULL = no delegation = exact legacy behaviour.
--
-- Additive only: one nullable jsonb column on an existing table. No new
-- table, nothing dropped, existing rows untouched. RLS re-asserted on
-- vendor_team_members in this same file (no policies, no FORCE — the
-- standing posture; the deny-all sweep after this file and boot
-- src/rls.ts enforce REVOKE + deny policy). Empty-DB safe (guarded on
-- table existence), idempotent.
-- ============================================================================
DO $$
BEGIN
  IF to_regclass('public.vendor_team_members') IS NOT NULL THEN
    ALTER TABLE public.vendor_team_members
      ADD COLUMN IF NOT EXISTS "emergencyDelegation" jsonb;
    ALTER TABLE public.vendor_team_members ENABLE ROW LEVEL SECURITY;
  END IF;
END $$;
-- registry row for emergency-delegation.sql (same upsert run-all.sh performs)
INSERT INTO schema_migrations (name, checksum) VALUES ('emergency-delegation.sql', '4b4483e087240e2f8ed8f92e41abcf8938a6d34624247ac6fb3c1518b304934b')
  ON CONFLICT (name) DO UPDATE SET checksum = EXCLUDED.checksum;


-- ============================================================================
-- [3/10] APPLY gap-ops-d-delivery-snapshots.sql
-- original size: 1227 bytes | sha256 (recorded checksum): 3ff29ce90cf8099a370d71099990ebe318f84e977689aaf32133ef7bcf2445fe
-- ============================================================================
-- ============================================================================
-- Gap-ops D (2026-12-17): accept-time snapshots on deliveries.
-- Company billing read the courier's CURRENT affiliation, so a courier
-- switching companies (or being deleted) rewrote past commissions.
-- The job now carries companyId/companyName/courierName as they were
-- when the courier accepted it; billing reads the snapshot, and
-- delivered history keeps the courier's name after his record is
-- deleted. Additive nullable columns on an existing table (RLS
-- already on, re-asserted below), empty-DB safe, idempotent,
-- deletes nothing. Legacy rows stay NULL: billing falls back to the
-- courier's current affiliation for those, and deleteCourier
-- backfills the snapshot before unlinking.
-- ============================================================================
DO $$
BEGIN
  IF to_regclass('public.deliveries') IS NOT NULL THEN
    ALTER TABLE public.deliveries
      ADD COLUMN IF NOT EXISTS "companyIdSnapshot" uuid,
      ADD COLUMN IF NOT EXISTS "companyNameSnapshot" varchar,
      ADD COLUMN IF NOT EXISTS "courierNameSnapshot" varchar;
    ALTER TABLE public.deliveries ENABLE ROW LEVEL SECURITY;
  END IF;
END $$;
-- registry row for gap-ops-d-delivery-snapshots.sql (same upsert run-all.sh performs)
INSERT INTO schema_migrations (name, checksum) VALUES ('gap-ops-d-delivery-snapshots.sql', '3ff29ce90cf8099a370d71099990ebe318f84e977689aaf32133ef7bcf2445fe')
  ON CONFLICT (name) DO UPDATE SET checksum = EXCLUDED.checksum;


-- ============================================================================
-- [4/10] APPLY gap-ops-e-past-booking-columns.sql
-- original size: 849 bytes | sha256 (recorded checksum): 7f6c48c5b62130491d5a31ce9c5ae1245fb7b309a2fec02be951d1c5acbf6d59
-- ============================================================================
-- Gap-ops E (2026-12-17) — past-confirmed booking sweep stamps.
-- Backstop for DB_SYNCHRONIZE=false deploys (house style: the
-- columns are added by synchronize; this file is the backstop, like
-- stale-order-reminder-columns.sql).
--
-- A confirmed booking whose appointment passed stayed 'confirmed'
-- forever. The sweep reminds the vendor (pastDueRemindedAt),
-- escalates to the owner (pastDueEscalatedAt), then auto-completes
-- after 7 days of silence; no-show is only ever marked by the
-- vendor, never auto (it would erase a collected sale).
--
-- No new table — two columns on bookings only, so no RLS needed
-- (the AGENTS.md rule covers new tables).
ALTER TABLE IF EXISTS bookings ADD COLUMN IF NOT EXISTS "pastDueRemindedAt" timestamptz;
ALTER TABLE IF EXISTS bookings ADD COLUMN IF NOT EXISTS "pastDueEscalatedAt" timestamptz;
-- registry row for gap-ops-e-past-booking-columns.sql (same upsert run-all.sh performs)
INSERT INTO schema_migrations (name, checksum) VALUES ('gap-ops-e-past-booking-columns.sql', '7f6c48c5b62130491d5a31ce9c5ae1245fb7b309a2fec02be951d1c5acbf6d59')
  ON CONFLICT (name) DO UPDATE SET checksum = EXCLUDED.checksum;


-- ============================================================================
-- [5/10] APPLY gap-ops-f-escalation-stamps.sql
-- original size: 945 bytes | sha256 (recorded checksum): 7a0d7d7202a35e9da9d4c83a0c5e888cccac2d4369c74d31fa72935329ef8d4a
-- ============================================================================
-- Backstop for DB_SYNCHRONIZE=false deploys (house style: the
-- columns are added by synchronize; this file is the backstop, like
-- stale-order-reminder-columns.sql).
--
-- Gap ops F (2026-12-17): 1-hour escalation claim stamps for
-- subscription/commission dues receipts and paid-ad receipts. The
-- escalation sweep CAS-claims (pending + stamp IS NULL) before
-- notifying, so concurrent sweeps escalate once and a receipt
-- decided mid-sweep never escalates — the same guard
-- payment_receipts."escalationNotifiedAt" already carries.
--
-- No new table here — one column on each of two existing tables,
-- so no RLS statement is needed (the ~/AGENTS.md rule is for new
-- tables; both tables already have RLS enabled).
ALTER TABLE IF EXISTS subscription_payment_receipts
  ADD COLUMN IF NOT EXISTS "escalationNotifiedAt" timestamptz;
ALTER TABLE IF EXISTS ad_campaigns
  ADD COLUMN IF NOT EXISTS "escalationNotifiedAt" timestamptz;
-- registry row for gap-ops-f-escalation-stamps.sql (same upsert run-all.sh performs)
INSERT INTO schema_migrations (name, checksum) VALUES ('gap-ops-f-escalation-stamps.sql', '7a0d7d7202a35e9da9d4c83a0c5e888cccac2d4369c74d31fa72935329ef8d4a')
  ON CONFLICT (name) DO UPDATE SET checksum = EXCLUDED.checksum;


-- ============================================================================
-- [6/10] APPLY gap-ops-g-pending-escalation.sql
-- original size: 2271 bytes | sha256 (recorded checksum): 912ca52aaad2cb7afcb9d0d9bd6fa1e52cb7fba62c7a0a152f659fa46998a317
-- ============================================================================
-- ============================================================================
-- Gap ops G (2026-12-17) — ticket idempotency + pending-escalation stamps
-- ============================================================================
-- 1. support_tickets."idempotencyKey": POST /tickets accepts a client
--    idempotency key (same contract as orders, r2fix-order-idempotency):
--    same creator + same key replays the original complaint instead of
--    a duplicate ticket + duplicate owner bell. Unique index is the
--    database backstop for concurrent submits; NULLs never collide.
-- 2. "pendingEscalatedAt" on vendors / ad_campaigns / support_tickets /
--    vendor_team_invitations / company_tasks: the exactly-once claim
--    stamp for OpsService.escalatePendingOps (pending vendor join,
--    pending free ad, stale ticket, pending team invitation, overdue
--    task). The sweep CAS-claims (still-pending + stamp IS NULL)
--    before notifying, exactly like payment_receipts.
--    "escalationNotifiedAt" (s4-receipt-antifraud.sql).
--
-- synchronize adds these itself; this file is the backstop for a
-- DB_SYNCHRONIZE=false deploy. Safe to run repeatedly: IF NOT EXISTS.
-- No new table, so no new RLS statement is needed (all five tables
-- already have RLS). EMPTY-DB SAFE: ALTER TABLE IF EXISTS / guarded
-- index, so the file exits 0 on a database with no schema yet.
--
--   psql "$DATABASE_URL" -f backend/migrations/gap-ops-g-pending-escalation.sql
ALTER TABLE IF EXISTS support_tickets ADD COLUMN IF NOT EXISTS "idempotencyKey" varchar;
ALTER TABLE IF EXISTS support_tickets ADD COLUMN IF NOT EXISTS "pendingEscalatedAt" timestamptz;
ALTER TABLE IF EXISTS vendors ADD COLUMN IF NOT EXISTS "pendingEscalatedAt" timestamptz;
ALTER TABLE IF EXISTS ad_campaigns ADD COLUMN IF NOT EXISTS "pendingEscalatedAt" timestamptz;
ALTER TABLE IF EXISTS vendor_team_invitations ADD COLUMN IF NOT EXISTS "pendingEscalatedAt" timestamptz;
ALTER TABLE IF EXISTS company_tasks ADD COLUMN IF NOT EXISTS "pendingEscalatedAt" timestamptz;
-- [combined-file transform] psql conditional replaced by an equivalent
-- pure-SQL DO guard so this file runs in a SQL editor, not only psql.
DO $$
BEGIN
  IF to_regclass('public.support_tickets') IS NOT NULL THEN
    CREATE UNIQUE INDEX IF NOT EXISTS "IDX_tickets_creator_idempotency"
      ON support_tickets ("createdById", "idempotencyKey");
  END IF;
END $$;
-- registry row for gap-ops-g-pending-escalation.sql (same upsert run-all.sh performs)
INSERT INTO schema_migrations (name, checksum) VALUES ('gap-ops-g-pending-escalation.sql', '912ca52aaad2cb7afcb9d0d9bd6fa1e52cb7fba62c7a0a152f659fa46998a317')
  ON CONFLICT (name) DO UPDATE SET checksum = EXCLUDED.checksum;


-- ============================================================================
-- [7/10] APPLY rc-f1-settlement-recalc.sql
-- original size: 1669 bytes | sha256 (recorded checksum): 96ebe4a31bca28372fb2b2e7cdf31f78ba0361ed2be8cde41d057f0ac7ba8d96
-- ============================================================================
-- RC-F1 (2026-12-18) — server-recomputed settlements.
--
-- settlements gains nullable periodStart/periodEnd (Cairo days),
-- commissionAmt (commission owed deducted), fingerprint (SHA-256 of
-- the canonical signed source lines, re-verified at mark-paid) and
-- calcVersion. All nullable, NO backfill: legacy rows from the
-- client-snapshot era stay valid as-is (a legacy review row without
-- dates blocks new creation in code until paid/deleted).
-- settlement_lines holds the signed provenance lines
-- (Σ amount = net). RLS enabled in this same file (AGENTS.md rule).
-- Idempotent (IF NOT EXISTS everywhere) and safe on a database
-- where settlements does not exist yet (empty-DB chain run).
CREATE TABLE IF NOT EXISTS settlement_lines (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  "settlementId" uuid NOT NULL,
  kind varchar(32) NOT NULL,
  "sourceType" varchar(32),
  "sourceId" varchar,
  amount numeric(12,2) NOT NULL,
  "createdAt" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "IDX_settlement_lines_settlement"
  ON settlement_lines ("settlementId");
ALTER TABLE settlement_lines ENABLE ROW LEVEL SECURITY;

-- [combined-file transform] psql conditional replaced by an equivalent
-- pure-SQL DO guard so this file runs in a SQL editor, not only psql.
DO $$
BEGIN
  IF to_regclass('public.settlements') IS NOT NULL THEN
    ALTER TABLE settlements ADD COLUMN IF NOT EXISTS "periodStart" date;
    ALTER TABLE settlements ADD COLUMN IF NOT EXISTS "periodEnd" date;
    ALTER TABLE settlements ADD COLUMN IF NOT EXISTS "commissionAmt" numeric(12,2);
    ALTER TABLE settlements ADD COLUMN IF NOT EXISTS fingerprint varchar(64);
    ALTER TABLE settlements ADD COLUMN IF NOT EXISTS "calcVersion" int;
    ALTER TABLE settlements ENABLE ROW LEVEL SECURITY;
  END IF;
END $$;
-- registry row for rc-f1-settlement-recalc.sql (same upsert run-all.sh performs)
INSERT INTO schema_migrations (name, checksum) VALUES ('rc-f1-settlement-recalc.sql', '96ebe4a31bca28372fb2b2e7cdf31f78ba0361ed2be8cde41d057f0ac7ba8d96')
  ON CONFLICT (name) DO UPDATE SET checksum = EXCLUDED.checksum;


-- ============================================================================
-- [8/10] CONVERGE ultimate-db-hardening.sql
-- original size: 24117 bytes | sha256 (recorded checksum): bae2fb74712250c4578293e9dfb981aa9ba6f3e6a3aed15b646bcf22cc21b3e8
-- ============================================================================
-- ultimate-db-hardening.sql — FK + CHECK hardening, phase 2.
--
-- WHAT: 23 foreign keys for the uuid-typed relationship columns
-- (class B in fk-classification.json) + domain CHECK constraints
-- (money >= 0, percent 0..100, lat/lng ranges, stars 1..5, ...).
-- Every constraint is added NOT VALID: existing rows are NOT scanned
-- (pre-existing orphans/violations cannot block or fail this file),
-- but every NEW write and every parent DELETE is enforced from the
-- moment it runs. Run validation/orphan-scan.sql, clean what it
-- reports, then VALIDATE CONSTRAINT each one (validation/
-- validate-constraints.sql) to make them fully trusted.
--
-- WHEN: only after synchronize is OFF in production. Verified
-- 2026-12-12 on throwaway PG: a synchronize boot DROPS FKs/CHECKs/
-- indexes that are not in entity metadata, so running this while
-- synchronize is on is harmless but futile — the next boot removes
-- them and schema_migrations would still say "applied". That is why
-- run-all.sh re-runs this file on EVERY invocation (convergent list)
-- instead of trusting the tracking table for it.
--
-- Idempotent + empty-DB safe: each constraint is added only when
-- both tables/columns exist and the constraint is absent.
-- Rollback: ultimate-db-hardening-rollback.sql (drops exactly these).
-- No new tables -> no RLS statement needed (AGENTS.md rule is for
-- new tables; rls.ts re-asserts RLS on entity tables at boot).

DO $$
DECLARE
  fk record;
BEGIN
  FOR fk IN
    SELECT * FROM (VALUES
      ('couriers', 'companyId', 'delivery_companies', 'SET NULL', 'FK_dbh_couriers_companyId'),
      ('delivery_companies', 'vendorId', 'vendors', 'SET NULL', 'FK_dbh_delivery_companies_vendorId'),
      ('delivery_companies', 'ownerUserId', 'users', 'SET NULL', 'FK_dbh_delivery_companies_ownerUserId'),
      ('deliveries', 'courierId', 'couriers', 'SET NULL', 'FK_dbh_deliveries_courierId'),
      ('reviews', 'courierId', 'couriers', 'SET NULL', 'FK_dbh_reviews_courierId'),
      ('reviews', 'orderId', 'orders', 'SET NULL', 'FK_dbh_reviews_orderId'),
      ('platform_costs', 'categoryId', 'expense_categories', 'SET NULL', 'FK_dbh_platform_costs_categoryId'),
      ('recurring_orders', 'addressId', 'addresses', 'SET NULL', 'FK_dbh_recurring_orders_addressId'),
      ('recurring_expense_rules', 'categoryId', 'expense_categories', 'RESTRICT', 'FK_dbh_recurring_expense_rules_categoryId'),
      ('recurring_order_drafts', 'confirmedOrderId', 'orders', 'SET NULL', 'FK_dbh_recurring_order_drafts_confirmedOrderId'),
      ('recurring_expense_generations', 'ruleId', 'recurring_expense_rules', 'CASCADE', 'FK_dbh_recurring_expense_generations_ruleId'),
      ('recurring_expense_generations', 'costId', 'platform_costs', 'CASCADE', 'FK_dbh_recurring_expense_generations_costId'),
      ('recurring_reminder_alerts', 'ruleId', 'recurring_expense_rules', 'CASCADE', 'FK_dbh_recurring_reminder_alerts_ruleId'),
      ('recurring_reminder_alerts', 'categoryId', 'expense_categories', 'SET NULL', 'FK_dbh_recurring_reminder_alerts_categoryId'),
      ('budgets', 'categoryId', 'expense_categories', 'RESTRICT', 'FK_dbh_budgets_categoryId'),
      ('budget_alerts', 'categoryId', 'expense_categories', 'CASCADE', 'FK_dbh_budget_alerts_categoryId'),
      ('platform_backup_chunks', 'backupId', 'platform_backups', 'CASCADE', 'FK_dbh_platform_backup_chunks_backupId'),
      -- Auth/session registries (class B in fk-classification.json;
      -- classified CASCADE/SET NULL there but no migration ever
      -- created these FKs, so deleting a user/session left live
      -- session, refresh and logout-nonce orphans — Task E audit
      -- 2026-12-14). Rotation inserts the successor token before
      -- stamping replacedById, so the self-FK cannot break refresh.
      ('auth_sessions', 'userId', 'users', 'CASCADE', 'FK_dbh_auth_sessions_userId'),
      ('auth_refresh_tokens', 'sessionId', 'auth_sessions', 'CASCADE', 'FK_dbh_auth_refresh_tokens_sessionId'),
      ('auth_refresh_tokens', 'userId', 'users', 'CASCADE', 'FK_dbh_auth_refresh_tokens_userId'),
      ('auth_refresh_tokens', 'replacedById', 'auth_refresh_tokens', 'SET NULL', 'FK_dbh_auth_refresh_tokens_replacedById'),
      ('logout_nonces', 'userId', 'users', 'CASCADE', 'FK_dbh_logout_nonces_userId'),
      ('settlement_lines', 'settlementId', 'settlements', 'CASCADE', 'FK_dbh_settlement_lines_settlementId'),
      ('logout_nonces', 'sessionId', 'auth_sessions', 'CASCADE', 'FK_dbh_logout_nonces_sessionId'),
      -- Timed option toggles (2026-12-15): vendor/user-scope rows
      -- are meaningless once their vendor/user is gone.
      ('option_toggles', 'vendorId', 'vendors', 'CASCADE', 'FK_dbh_option_toggles_vendorId'),
      ('option_toggles', 'userId', 'users', 'CASCADE', 'FK_dbh_option_toggles_userId'),
      -- AI product-image variants (2026-12-15): a pending variant is
      -- meaningless once its vendor is gone; productId is nullable
      -- (pre-save add flow) so it SET NULLs instead.
      ('ai_product_image_variants', 'vendorId', 'vendors', 'CASCADE', 'FK_dbh_ai_product_image_variants_vendorId'),
      ('ai_product_image_variants', 'productId', 'products', 'SET NULL', 'FK_dbh_ai_product_image_variants_productId'),
      -- Card gateway OFF foundation (2026-12-16): payer history is
      -- RESTRICT; refund/dispute die with their session; webhook
      -- audit survives with SET NULL. Guarded by table/column
      -- existence, so pre-card DBs skip safely.
      ('card_gateway_checkout_sessions', 'userId', 'users', 'RESTRICT', 'FK_dbh_card_session_userId'),
      ('card_gateway_refunds', 'checkoutSessionId', 'card_gateway_checkout_sessions', 'CASCADE', 'FK_dbh_card_refund_session'),
      ('card_gateway_disputes', 'checkoutSessionId', 'card_gateway_checkout_sessions', 'CASCADE', 'FK_dbh_card_dispute_session'),
      ('card_gateway_webhook_events', 'checkoutSessionId', 'card_gateway_checkout_sessions', 'SET NULL', 'FK_dbh_card_webhook_session')
    ) AS v(tbl, col, target, on_delete, conname)
  LOOP
    IF to_regclass('public.' || fk.tbl) IS NOT NULL
       AND to_regclass('public.' || fk.target) IS NOT NULL
       AND EXISTS (SELECT 1 FROM information_schema.columns
                    WHERE table_schema = 'public' AND table_name = fk.tbl
                      AND column_name = fk.col)
       AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = fk.conname)
    THEN
      EXECUTE format(
        'ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY (%I) REFERENCES %I(id) ON DELETE %s NOT VALID',
        fk.tbl, fk.conname, fk.col, fk.target, fk.on_delete);
    END IF;
  END LOOP;
END $$;

DO $$
DECLARE
  ck record;
BEGIN
  FOR ck IN
    SELECT * FROM (VALUES
      ('products', 'price', '"price" >= 0', 'CK_dbh_products_price'),
      ('card_gateway_checkout_sessions', 'amountMinor', '"amountMinor" > 0', 'CK_dbh_card_session_amount'),
      ('card_gateway_checkout_sessions', 'refundedMinor', '"refundedMinor" >= 0', 'CK_dbh_card_session_refunded'),
      ('card_gateway_checkout_sessions', 'disputedMinor', '"disputedMinor" >= 0', 'CK_dbh_card_session_disputed'),
      ('card_gateway_refunds', 'amountMinor', '"amountMinor" > 0', 'CK_dbh_card_refund_amount'),
      ('card_gateway_disputes', 'amountMinor', '"amountMinor" > 0', 'CK_dbh_card_dispute_amount'),
      ('products', 'oldPrice', '"oldPrice" >= 0', 'CK_dbh_products_oldPrice'),
      ('order_items', 'priceSnapshot', '"priceSnapshot" >= 0', 'CK_dbh_order_items_priceSnapshot'),
      ('order_items', 'total', '"total" >= 0', 'CK_dbh_order_items_total'),
      ('order_items', 'quantity', '"quantity" > 0', 'CK_dbh_order_items_quantity'),
      ('orders', 'subtotal', '"subtotal" >= 0', 'CK_dbh_orders_subtotal'),
      ('orders', 'discount', '"discount" >= 0', 'CK_dbh_orders_discount'),
      ('orders', 'deliveryFee', '"deliveryFee" >= 0', 'CK_dbh_orders_deliveryFee'),
      ('orders', 'total', '"total" >= 0', 'CK_dbh_orders_total'),
      ('orders', 'walletCreditApplied', '"walletCreditApplied" >= 0', 'CK_dbh_orders_walletCreditApplied'),
      -- Design216 ease (553ba92): server-computed split-payment
      -- snapshot + per-unit extras total; amounts due / extras can
      -- never be negative (legacy rows default 0). Columns added by
      -- design216-ease-order-extras-policy.sql, chained BEFORE this
      -- convergent file in run-all.sh; NOT VALID + column-exists
      -- guard keep re-runs and pre-column DBs safe. No new table,
      -- so no RLS statement (orders/order_items already RLS-on).
      ('orders', 'amountDueNow', '"amountDueNow" >= 0', 'CK_dbh_orders_amountDueNow'),
      ('orders', 'balanceDue', '"balanceDue" >= 0', 'CK_dbh_orders_balanceDue'),
      ('order_items', 'extrasTotal', '"extrasTotal" >= 0', 'CK_dbh_order_items_extrasTotal'),
      ('bookings', 'totalPrice', '"totalPrice" >= 0', 'CK_dbh_bookings_totalPrice'),
      ('bookings', 'depositPaid', '"depositPaid" >= 0', 'CK_dbh_bookings_depositPaid'),
      ('bookings', 'paidAmount', '"paidAmount" >= 0', 'CK_dbh_bookings_paidAmount'),
      ('bookings', 'paidOnlineAmount', '"paidOnlineAmount" >= 0', 'CK_dbh_bookings_paidOnlineAmount'),
      ('bookings', 'paidCashAmount', '"paidCashAmount" >= 0', 'CK_dbh_bookings_paidCashAmount'),
      ('reviews', 'stars', '"stars" BETWEEN 1 AND 5', 'CK_dbh_reviews_stars'),
      ('vendors', 'commissionPercent', '"commissionPercent" BETWEEN 0 AND 100', 'CK_dbh_vendors_commissionPercent'),
      ('vendors', 'lat', '"lat" BETWEEN -90 AND 90', 'CK_dbh_vendors_lat'),
      ('vendors', 'lng', '"lng" BETWEEN -180 AND 180', 'CK_dbh_vendors_lng'),
      ('vendors', 'ratingAvg', '"ratingAvg" BETWEEN 0 AND 5', 'CK_dbh_vendors_ratingAvg'),
      ('couriers', 'lat', '"lat" BETWEEN -90 AND 90', 'CK_dbh_couriers_lat'),
      ('couriers', 'lng', '"lng" BETWEEN -180 AND 180', 'CK_dbh_couriers_lng'),
      ('couriers', 'ratingAvg', '"ratingAvg" BETWEEN 0 AND 5', 'CK_dbh_couriers_ratingAvg'),
      ('delivery_fees', 'fee', '"fee" >= 0', 'CK_dbh_delivery_fees_fee'),
      ('delivery_fee_matrix', 'fee', '"fee" >= 0', 'CK_dbh_delivery_fee_matrix_fee'),
      ('deliveries', 'fee', '"fee" >= 0', 'CK_dbh_deliveries_fee'),
      ('deliveries', 'deliveryCodeAttempts', '"deliveryCodeAttempts" >= 0', 'CK_dbh_deliveries_deliveryCodeAttempts'),
      ('subscription_plans', 'priceMonthly', '"priceMonthly" >= 0', 'CK_dbh_subscription_plans_priceMonthly'),
      ('subscription_payments', 'amount', '"amount" >= 0', 'CK_dbh_subscription_payments_amount'),
      ('subscription_payment_receipts', 'amount', '"amount" >= 0', 'CK_dbh_subscription_payment_receipts_amount'),
      ('payment_receipts', 'amount', '"amount" >= 0', 'CK_dbh_payment_receipts_amount'),
      ('commission_statements', 'amount', '"amount" >= 0', 'CK_dbh_commission_statements_amount'),
      ('commission_statements', 'paidAmount', '"paidAmount" >= 0', 'CK_dbh_commission_statements_paidAmount'),
      ('settlements', 'sales', '"sales" >= 0', 'CK_dbh_settlements_sales'),
      ('settlements', 'commissionAmt', '"commissionAmt" >= 0', 'CK_dbh_settlements_commissionAmt'),
      ('settlements', 'calcVersion', '"calcVersion" >= 1', 'CK_dbh_settlements_calcVersion'),
      ('settlements', 'refundsAmt', '"refundsAmt" >= 0', 'CK_dbh_settlements_refundsAmt'),
      ('coupons', 'value', '"value" >= 0', 'CK_dbh_coupons_value'),
      ('ad_campaigns', 'price', '"price" >= 0', 'CK_dbh_ad_campaigns_price'),
      ('ad_payments', 'amount', '"amount" >= 0', 'CK_dbh_ad_payments_amount'),
      ('refund_requests', 'amount', '"amount" >= 0', 'CK_dbh_refund_requests_amount'),
      ('bookable_resources', 'pricePerUnit', '"pricePerUnit" >= 0', 'CK_dbh_bookable_resources_pricePerUnit'),
      ('bookable_resources', 'depositAmount', '"depositAmount" >= 0', 'CK_dbh_bookable_resources_depositAmount'),
      ('hall_pricing', 'dayPrice', '"dayPrice" >= 0', 'CK_dbh_hall_pricing_dayPrice'),
      ('hall_pricing', 'nightPrice', '"nightPrice" >= 0', 'CK_dbh_hall_pricing_nightPrice'),
      ('employee_commission_rates', 'ratePercent', '"ratePercent" BETWEEN 0 AND 100', 'CK_dbh_employee_commission_rates_ratePercent'),
      ('platform_costs', 'amount', '"amount" >= 0', 'CK_dbh_platform_costs_amount'),
      ('budgets', 'amount', '"amount" >= 0', 'CK_dbh_budgets_amount'),
      ('delivery_companies', 'commissionPercent', '"commissionPercent" BETWEEN 0 AND 100', 'CK_dbh_delivery_companies_commissionPercent'),
      ('delivery_companies', 'subscriptionAmountMonthly', '"subscriptionAmountMonthly" >= 0', 'CK_dbh_delivery_companies_subscriptionAmountMonthly'),
      ('recurring_orders', 'dayOfWeek', '"dayOfWeek" BETWEEN 0 AND 6', 'CK_dbh_recurring_orders_dayOfWeek'),
      ('recurring_expense_rules', 'dayOfMonth', '"dayOfMonth" BETWEEN 1 AND 31', 'CK_dbh_recurring_expense_rules_dayOfMonth'),
      ('recurring_expense_rules', 'amount', '"amount" >= 0', 'CK_dbh_recurring_expense_rules_amount'),
      ('service_requests', 'timeHour', '"timeHour" BETWEEN 0 AND 23', 'CK_dbh_service_requests_timeHour'),
      ('viewing_hours', 'slotMinutes', '"slotMinutes" > 0', 'CK_dbh_viewing_hours_slotMinutes'),
      ('service_request_quotes', 'price', '"price" >= 0', 'CK_dbh_service_request_quotes_price'),
      ('partial_offers', 'proposedRefund', '"proposedRefund" >= 0', 'CK_dbh_partial_offers_proposedRefund'),
      -- Phase2 track C: money/percent columns the first hardening
      -- pass missed (decimal columns with no CHECK anywhere — a
      -- negative receipt/refund/ad-paid amount was storable by any
      -- writer that skipped the service guards). Signed-by-design
      -- columns stay unchecked: wallet_ledger.amount (+credit/
      -- -debit), settlements.net. budget_alerts.usedPercent can
      -- legitimately exceed 100, so it is >= 0 only.
      ('vendors', 'depositAmount', '"depositAmount" >= 0', 'CK_dbh_vendors_depositAmount'),
      ('orders', 'purchaseAmount', '"purchaseAmount" >= 0', 'CK_dbh_orders_purchaseAmount'),
      ('orders', 'deliveryLat', '"deliveryLat" BETWEEN -90 AND 90', 'CK_dbh_orders_deliveryLat'),
      ('orders', 'deliveryLng', '"deliveryLng" BETWEEN -180 AND 180', 'CK_dbh_orders_deliveryLng'),
      ('orders', 'commissionRateSnapshot', '"commissionRateSnapshot" BETWEEN 0 AND 100', 'CK_dbh_orders_commissionRateSnapshot'),
      ('orders', 'cashOnDeliveryFee', '"cashOnDeliveryFee" >= 0', 'CK_dbh_orders_cashOnDeliveryFee'),
      ('orders', 'receiptAmount', '"receiptAmount" >= 0', 'CK_dbh_orders_receiptAmount'),
      ('orders', 'refundAmount', '"refundAmount" >= 0', 'CK_dbh_orders_refundAmount'),
      ('bookable_resources', 'nightPricePerUnit', '"nightPricePerUnit" >= 0', 'CK_dbh_bookable_resources_nightPricePerUnit'),
      ('bookings', 'commissionRateSnapshot', '"commissionRateSnapshot" BETWEEN 0 AND 100', 'CK_dbh_bookings_commissionRateSnapshot'),
      ('bookings', 'vendorDepositAmount', '"vendorDepositAmount" >= 0', 'CK_dbh_bookings_vendorDepositAmount'),
      ('bookings', 'receiptAmount', '"receiptAmount" >= 0', 'CK_dbh_bookings_receiptAmount'),
      ('delivery_company_rate_history', 'subscriptionAmountMonthly', '"subscriptionAmountMonthly" >= 0', 'CK_dbh_delivery_company_rate_history_subscriptionAmountMonthly'),
      ('delivery_company_rate_history', 'commissionPercent', '"commissionPercent" BETWEEN 0 AND 100', 'CK_dbh_delivery_company_rate_history_commissionPercent'),
      ('delivery_company_payments', 'amount', '"amount" >= 0', 'CK_dbh_delivery_company_payments_amount'),
      ('plan_price_history', 'priceMonthly', '"priceMonthly" >= 0', 'CK_dbh_plan_price_history_priceMonthly'),
      ('vendor_terms_history', 'amountMonthly', '"amountMonthly" >= 0', 'CK_dbh_vendor_terms_history_amountMonthly'),
      ('vendor_terms_history', 'commissionPercent', '"commissionPercent" BETWEEN 0 AND 100', 'CK_dbh_vendor_terms_history_commissionPercent'),
      ('vendor_verifications', 'avgRating', '"avgRating" BETWEEN 0 AND 5', 'CK_dbh_vendor_verifications_avgRating'),
      ('ad_campaigns', 'itemPrice', '"itemPrice" >= 0', 'CK_dbh_ad_campaigns_itemPrice'),
      ('ad_campaigns', 'paidAmount', '"paidAmount" >= 0', 'CK_dbh_ad_campaigns_paidAmount'),
      ('payment_confirmations', 'amount', '"amount" >= 0', 'CK_dbh_payment_confirmations_amount'),
      ('hall_pricing', 'winterDayPrice', '"winterDayPrice" >= 0', 'CK_dbh_hall_pricing_winterDayPrice'),
      ('hall_pricing', 'winterNightPrice', '"winterNightPrice" >= 0', 'CK_dbh_hall_pricing_winterNightPrice'),
      ('hall_pricing', 'springDayPrice', '"springDayPrice" >= 0', 'CK_dbh_hall_pricing_springDayPrice'),
      ('hall_pricing', 'springNightPrice', '"springNightPrice" >= 0', 'CK_dbh_hall_pricing_springNightPrice'),
      ('hall_pricing', 'summerDayPrice', '"summerDayPrice" >= 0', 'CK_dbh_hall_pricing_summerDayPrice'),
      ('hall_pricing', 'summerNightPrice', '"summerNightPrice" >= 0', 'CK_dbh_hall_pricing_summerNightPrice'),
      ('hall_pricing', 'autumnDayPrice', '"autumnDayPrice" >= 0', 'CK_dbh_hall_pricing_autumnDayPrice'),
      ('hall_pricing', 'autumnNightPrice', '"autumnNightPrice" >= 0', 'CK_dbh_hall_pricing_autumnNightPrice'),
      ('hall_pricing', 'thursdayPremiumPercent', '"thursdayPremiumPercent" >= 0', 'CK_dbh_hall_pricing_thursdayPremiumPercent'),
      ('refund_requests', 'originalTotal', '"originalTotal" >= 0', 'CK_dbh_refund_requests_originalTotal'),
      ('wallet_ledger', 'balanceAfter', '"balanceAfter" >= 0', 'CK_dbh_wallet_ledger_balanceAfter'),
      ('recurring_order_drafts', 'subtotal', '"subtotal" >= 0', 'CK_dbh_recurring_order_drafts_subtotal'),
      ('recurring_order_drafts', 'deliveryFee', '"deliveryFee" >= 0', 'CK_dbh_recurring_order_drafts_deliveryFee'),
      ('recurring_order_drafts', 'total', '"total" >= 0', 'CK_dbh_recurring_order_drafts_total'),
      ('receivable_alerts', 'amount', '"amount" >= 0', 'CK_dbh_receivable_alerts_amount'),
      ('recurring_reminder_alerts', 'amount', '"amount" >= 0', 'CK_dbh_recurring_reminder_alerts_amount'),
      ('budget_alerts', 'usedPercent', '"usedPercent" >= 0', 'CK_dbh_budget_alerts_usedPercent'),
      ('budget_alerts', 'planned', '"planned" >= 0', 'CK_dbh_budget_alerts_planned'),
      ('budget_alerts', 'actual', '"actual" >= 0', 'CK_dbh_budget_alerts_actual'),
      -- Cross-column invariants the services already maintain:
      -- a commission statement can never be paid past its amount.
      ('commission_statements', 'paidAmount', '"paidAmount" <= "amount"', 'CK_dbh_commission_statements_paid_le_amount'),
      -- Task E audit 2026-12-14: every remaining numeric entity
      -- column that is a count/duration/size/version gets a domain
      -- CHECK, so the only unchecked numeric columns are the two
      -- signed-by-design ones (wallet_ledger.amount,
      -- settlements.net). Guarded by
      -- src/db-constraints-coverage.spec.ts.
      ('vendors', 'trialDays', '"trialDays" >= 0', 'CK_dbh_vendors_trialDays'),
      ('vendors', 'prepMinutes', '"prepMinutes" >= 0', 'CK_dbh_vendors_prepMinutes'),
      ('vendors', 'pickupWindowMinutes', '"pickupWindowMinutes" >= 0', 'CK_dbh_vendors_pickupWindowMinutes'),
      ('bookable_resources', 'maxBookingsPerHalfHour', '"maxBookingsPerHalfHour" >= 0', 'CK_dbh_bookable_resources_maxBookingsPerHalfHour'),
      ('bookable_resources', 'maxBookingsPerHour', '"maxBookingsPerHour" >= 0', 'CK_dbh_bookable_resources_maxBookingsPerHour'),
      ('bookable_resources', 'nightFromHour', '"nightFromHour" BETWEEN 0 AND 23', 'CK_dbh_bookable_resources_nightFromHour'),
      ('bookable_resources', 'followUpCount', '"followUpCount" >= 0', 'CK_dbh_bookable_resources_followUpCount'),
      ('bookings', 'followUpOrdinal', '"followUpOrdinal" >= 0', 'CK_dbh_bookings_followUpOrdinal'),
      ('deliveries', 'prepMinutes', '"prepMinutes" >= 0', 'CK_dbh_deliveries_prepMinutes'),
      ('deliveries', 'pickupWindowMinutes', '"pickupWindowMinutes" >= 0', 'CK_dbh_deliveries_pickupWindowMinutes'),
      ('delivery_fees', 'etaMin', '"etaMin" >= 0', 'CK_dbh_delivery_fees_etaMin'),
      ('ad_campaigns', 'sizeSqm', '"sizeSqm" >= 0', 'CK_dbh_ad_campaigns_sizeSqm'),
      ('platform_backups', 'sizeBytes', '"sizeBytes" >= 0', 'CK_dbh_platform_backups_sizeBytes'),
      ('platform_backups', 'formatVersion', '"formatVersion" >= 0', 'CK_dbh_platform_backups_formatVersion'),
      ('platform_backups', 'tablesCount', '"tablesCount" >= 0', 'CK_dbh_platform_backups_tablesCount'),
      ('platform_backups', 'rowsTotal', '"rowsTotal" >= 0', 'CK_dbh_platform_backups_rowsTotal'),
      ('platform_backups', 'attemptNo', '"attemptNo" >= 0', 'CK_dbh_platform_backups_attemptNo'),
      ('platform_backup_chunks', 'seq', '"seq" >= 0', 'CK_dbh_platform_backup_chunks_seq'),
      ('auth_refresh_tokens', 'generation', '"generation" >= 0', 'CK_dbh_auth_refresh_tokens_generation'),
      ('auth_refresh_tokens', 'graceRedemptions', '"graceRedemptions" >= 0', 'CK_dbh_auth_refresh_tokens_graceRedemptions'),
      ('logout_nonces', 'tokenVersion', '"tokenVersion" >= 0', 'CK_dbh_logout_nonces_tokenVersion'),
      ('auth_sessions', 'tokenVersion', '"tokenVersion" >= 0', 'CK_dbh_auth_sessions_tokenVersion'),
      ('auth_lockout_counters', 'count', '"count" >= 0', 'CK_dbh_auth_lockout_counters_count'),
      -- points_ledger_entries.points stays signed (earn +,
      -- redeem/reverse/expire -) under its own <> 0 CHECK in
      -- points-ledger.sql + entity @Check, so no CK_dbh row.
      -- (amountDueNow/balanceDue/extrasTotal CK rows are above,
      -- beside the other orders money checks; merge dedupe.)
      ('auth_lockout_counters', 'windowMs', '"windowMs" > 0', 'CK_dbh_auth_lockout_counters_windowMs')
    ) AS v(tbl, col, expr, conname)
  LOOP
    IF to_regclass('public.' || ck.tbl) IS NOT NULL
       AND EXISTS (SELECT 1 FROM information_schema.columns
                    WHERE table_schema = 'public' AND table_name = ck.tbl
                      AND column_name = ck.col)
       AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = ck.conname)
    THEN
      EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I CHECK (%s) NOT VALID',
                     ck.tbl, ck.conname, ck.expr);
    END IF;
  END LOOP;
END $$;

-- Convergent recreation of the platform-backup chunk FK (release
-- audit 2026-12-13). FK_platform_backup_chunks_backup is owned by
-- platform-backup.sql / BackupService.ensureSchema and is NOT in
-- entity metadata (PlatformBackupChunk has no relation), so a
-- synchronize boot drops it — and platform-backup.sql is a
-- run-once chain file, so run-all.sh would skip it and never
-- recreate the FK. This file is the convergent list entry, so the
-- recreation lives here: absent + tables present -> re-add
-- ON DELETE CASCADE, validated when no orphan chunks exist,
-- NOT VALID (still enforcing new writes; validation/
-- validate-constraints.sql picks it up) when orphans would
-- otherwise block the whole migration run. The FK_dbh_ twin above
-- stays: it is the hardening-owned copy, this is the named
-- backup-owned one ensureSchema looks for. Rollback file does not
-- drop this constraint (it predates hardening).
DO $$
BEGIN
  IF to_regclass('public.platform_backup_chunks') IS NOT NULL
     AND to_regclass('public.platform_backups') IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM pg_constraint
                      WHERE conname = 'FK_platform_backup_chunks_backup')
  THEN
    IF EXISTS (SELECT 1 FROM public.platform_backup_chunks c
                WHERE NOT EXISTS (SELECT 1 FROM public.platform_backups b
                                   WHERE b."id" = c."backupId"))
    THEN
      ALTER TABLE public.platform_backup_chunks
        ADD CONSTRAINT "FK_platform_backup_chunks_backup"
        FOREIGN KEY ("backupId") REFERENCES public.platform_backups ("id")
        ON DELETE CASCADE NOT VALID;
      RAISE NOTICE 'FK_platform_backup_chunks_backup recreated NOT VALID (orphan chunks present)';
    ELSE
      ALTER TABLE public.platform_backup_chunks
        ADD CONSTRAINT "FK_platform_backup_chunks_backup"
        FOREIGN KEY ("backupId") REFERENCES public.platform_backups ("id")
        ON DELETE CASCADE;
    END IF;
  END IF;
END $$;
-- registry row for ultimate-db-hardening.sql (same upsert run-all.sh performs)
INSERT INTO schema_migrations (name, checksum) VALUES ('ultimate-db-hardening.sql', 'bae2fb74712250c4578293e9dfb981aa9ba6f3e6a3aed15b646bcf22cc21b3e8')
  ON CONFLICT (name) DO UPDATE SET checksum = EXCLUDED.checksum, applied_at = now();


-- ============================================================================
-- [9/10] CONVERGE audit-append-only.sql
-- original size: 1043 bytes | sha256 (recorded checksum): ef1f70507944577093c73a8b2d8dc929374f7c9d8b866e90d49ccf99aa331ffd
-- ============================================================================
-- Audit log append-only at the DATABASE level (batch gaps
-- 2026-12-15). Mirror of src/audit-append-only.ts (the boot path
-- enforces the same SQL on every boot because nothing runs this
-- chain in the deploy path; this file covers synchronize-off
-- deploys). UPDATE/DELETE/TRUNCATE on audit_log raise; INSERT
-- stays open. Idempotent. No new table (nothing to RLS-enable).
CREATE OR REPLACE FUNCTION public.audit_log_append_only()
RETURNS trigger
LANGUAGE plpgsql
AS $fn$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only: % is forbidden', TG_OP
    USING ERRCODE = 'raise_exception';
END;
$fn$;
DROP TRIGGER IF EXISTS trg_audit_log_append_only ON public.audit_log;
CREATE TRIGGER trg_audit_log_append_only
  BEFORE UPDATE OR DELETE ON public.audit_log
  FOR EACH ROW EXECUTE FUNCTION public.audit_log_append_only();
DROP TRIGGER IF EXISTS trg_audit_log_no_truncate ON public.audit_log;
CREATE TRIGGER trg_audit_log_no_truncate
  BEFORE TRUNCATE ON public.audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION public.audit_log_append_only();
-- registry row for audit-append-only.sql (same upsert run-all.sh performs)
INSERT INTO schema_migrations (name, checksum) VALUES ('audit-append-only.sql', 'ef1f70507944577093c73a8b2d8dc929374f7c9d8b866e90d49ccf99aa331ffd')
  ON CONFLICT (name) DO UPDATE SET checksum = EXCLUDED.checksum, applied_at = now();


-- ============================================================================
-- [10/10] CONVERGE platform-backup.sql
-- original size: 2473 bytes | sha256 (recorded checksum): 15fd4e780b558368e5112d7a692a78891443f700d60b8d6f7deba9f4c986ca3a
-- ============================================================================
-- النسخة الاحتياطية الكاملة (أحمد 2026-12-11) — جداول تخزين النسخ.
-- أسماء الأعمدة camelCase مقتبسة مطابقة لما ينشئه TypeORM synchronize
-- من entities.ts، فالهجرة والـsynchronize يتقاربان على نفس المخطط.
-- RLS مفعّلة في هذه الهجرة نفسها، بلا policies وبلا FORCE (قاعدة
-- AGENTS.md) — وتُفرض أيضًا عند الإقلاع (rls.ts + BackupService).
CREATE TABLE IF NOT EXISTS public.platform_backups (
  "id" uuid NOT NULL DEFAULT gen_random_uuid(),
  "kind" varchar(10) NOT NULL,
  "status" varchar(10) NOT NULL DEFAULT 'running',
  "nightlyDateCairo" date,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "finishedAt" timestamptz,
  "createdBy" uuid,
  "fileName" varchar NOT NULL,
  "sizeBytes" bigint NOT NULL DEFAULT 0,
  "sha256" varchar(64),
  "formatVersion" int NOT NULL DEFAULT 1,
  "appCommit" varchar NOT NULL,
  "tablesCount" int NOT NULL DEFAULT 0,
  "rowsTotal" bigint NOT NULL DEFAULT 0,
  "manifest" jsonb,
  "error" varchar,
  "attemptNo" int NOT NULL DEFAULT 1,
  "heartbeatAt" timestamptz,
  "leaseToken" uuid,
  CONSTRAINT "PK_platform_backups" PRIMARY KEY ("id")
);
CREATE TABLE IF NOT EXISTS public.platform_backup_chunks (
  "backupId" uuid NOT NULL,
  "seq" int NOT NULL,
  "data" bytea NOT NULL,
  CONSTRAINT "PK_platform_backup_chunks" PRIMARY KEY ("backupId", "seq"),
  CONSTRAINT "FK_platform_backup_chunks_backup" FOREIGN KEY ("backupId")
    REFERENCES public.platform_backups ("id") ON DELETE CASCADE
);
-- قفل الإنشاء الواحد: صف running وحيد في المنصة كلها.
CREATE UNIQUE INDEX IF NOT EXISTS "UQ_platform_backups_one_running"
  ON public.platform_backups ((1)) WHERE "status" = 'running';
-- ليلة واحدة جارية/جاهزة لكل تاريخ قاهرة؛ failed لا تحجز الليلة
-- فإعادة المحاولة تُدرج صفًا جديدًا ويبقى أثر الفشل ظاهرًا.
CREATE UNIQUE INDEX IF NOT EXISTS "UQ_platform_backups_nightly_date"
  ON public.platform_backups ("nightlyDateCairo")
  WHERE "kind" = 'nightly' AND "status" IN ('running', 'ready');
CREATE INDEX IF NOT EXISTS "IDX_platform_backups_status_created"
  ON public.platform_backups ("status", "createdAt");
ALTER TABLE public.platform_backups ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.platform_backup_chunks ENABLE ROW LEVEL SECURITY;
-- registry row for platform-backup.sql (same upsert run-all.sh performs)
INSERT INTO schema_migrations (name, checksum) VALUES ('platform-backup.sql', '15fd4e780b558368e5112d7a692a78891443f700d60b8d6f7deba9f4c986ca3a')
  ON CONFLICT (name) DO UPDATE SET checksum = EXCLUDED.checksum, applied_at = now();


COMMIT;

-- ============================================================================
-- Post-run verification (read-only; run after COMMIT, expect):
--   schema_migrations_total = 74
--   the 10 rows below present with the checksums in their banners
--   gated_rows = 0 (estate-fee drop still NOT applied)
-- ============================================================================
SELECT count(*) AS schema_migrations_total FROM schema_migrations;
SELECT name, checksum, applied_at FROM schema_migrations
WHERE name IN ('translation-lifecycle.sql', 'emergency-delegation.sql', 'gap-ops-d-delivery-snapshots.sql', 'gap-ops-e-past-booking-columns.sql', 'gap-ops-f-escalation-stamps.sql', 'gap-ops-g-pending-escalation.sql', 'rc-f1-settlement-recalc.sql', 'ultimate-db-hardening.sql', 'audit-append-only.sql', 'platform-backup.sql') ORDER BY name;
SELECT count(*) AS gated_rows FROM schema_migrations
WHERE name = 'remove-estate-listing-fee.sql';
