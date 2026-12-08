-- S4 + S4b (receipt-reference anti-fraud, 2026-12-07)
-- Backstop for the entity changes in backend/src/entities.ts, for a
-- DB_SYNCHRONIZE=false deploy. House style is synchronize:true, so
-- this file is the backstop / live runbook, NOT the primary path.
-- Run order matters (same discipline as R35):
--   1. DROP the old global receipt-number index FIRST — it blocks the
--      new per-method index on any DB where a live pair shares one
--      number across two different methods (legal under S4).
--   2. Backfill receiptNumberNorm from the raw numbers (same
--      normalisation as normalizeReceiptRef: trim, strip spaces /
--      dashes / dots, Arabic-Indic digits -> Western, uppercase).
--   3. Create the two new partial unique indexes.
-- Pre-boot detector (main.ts) checks the NEW key and fails fast with
-- the offending numbers before synchronize runs.
--
-- RUN WITH psql (the \if guards below are psql meta-commands):
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f backend/migrations/s4-receipt-antifraud.sql
-- EMPTY-DB SAFE (finish-32): every table-touching section is guarded
-- on that table existing, so the file exits 0 on a database with no
-- schema yet (fresh deploy) and is a no-op there — the columns/indexes
-- are created by synchronize on first boot instead.
--
-- BACKFILL CORRECTNESS (finish-32, F32-MIG-1): the normalised value is
-- NULLIF(..., '') — a receipt number that strips to nothing (' - . ',
-- '   ') normalises to NULL, exactly like normalizeReceiptRef in
-- src/receipt-antifraud.ts (which returns null for an empty result).
-- Without the NULLIF the backfill stored '' (empty string, NOT NULL),
-- so two such rows under one method collided on (method, '') and the
-- unique index build failed. The backfill also RECOMPUTES whenever the
-- stored norm differs from the helper's result (IS DISTINCT FROM), so
-- a stale/wrong norm is corrected on re-run instead of being kept
-- forever by the old "IS NULL" guard; rows whose receiptNumber is NULL
-- have a stale norm cleared to NULL.
--
-- NO CLEANUP STEP (finish-32, F32-MIG-2): unlike the R35 file, this
-- file has no dedupe transaction — if two LIVE rows normalise to the
-- same (method, norm), the CREATE UNIQUE INDEX in §4 fails loudly
-- (exit != 0, ON_ERROR_STOP=1) and the operator must resolve the pair
-- by hand first (receipts are financial evidence — never auto-reject).
-- Run the detector query in main.ts / the pre-boot log to see the pair.

-- 1. Drop the old R35 global index.
DROP INDEX IF EXISTS "IDX_payment_receipts_live_receipt_number";

-- 2. New columns (idempotent: IF NOT EXISTS).
SELECT to_regclass('public.payment_receipts') IS NOT NULL AS s4_has_pr \gset
\if :s4_has_pr
ALTER TABLE payment_receipts
  ADD COLUMN IF NOT EXISTS "receiptNumberNorm" varchar,
  ADD COLUMN IF NOT EXISTS "receiptPhotoHash" varchar(64),
  ADD COLUMN IF NOT EXISTS "crossMethodDuplicate" boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "payeeMismatch" boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "payeeMismatchDetail" varchar,
  ADD COLUMN IF NOT EXISTS "escalationNotifiedAt" timestamptz;
\endif

SELECT to_regclass('public.subscription_payment_receipts') IS NOT NULL AS s4_has_spr \gset
\if :s4_has_spr
ALTER TABLE subscription_payment_receipts
  ADD COLUMN IF NOT EXISTS "receiptNumberNorm" varchar;
\endif

SELECT to_regclass('public.users') IS NOT NULL AS s4_has_users \gset
\if :s4_has_users
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS "receiptFraudStrikes" integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "onlinePayLocked" boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "onlinePayLockedAt" timestamptz,
  ADD COLUMN IF NOT EXISTS "onlinePayLockReason" varchar;
\endif

SELECT to_regclass('public.vendors') IS NOT NULL AS s4_has_vendors \gset
\if :s4_has_vendors
ALTER TABLE vendors
  ADD COLUMN IF NOT EXISTS "wrongfulRejectStrikes" integer NOT NULL DEFAULT 0;
\endif

SELECT to_regclass('public.orders') IS NOT NULL AS s4_has_orders \gset
\if :s4_has_orders
ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS "payDetailsSnapshot" jsonb;
\endif

SELECT to_regclass('public.bookings') IS NOT NULL AS s4_has_bookings \gset
\if :s4_has_bookings
ALTER TABLE bookings
  ADD COLUMN IF NOT EXISTS "payDetailsSnapshot" jsonb;
\endif

SELECT to_regclass('public.refund_requests') IS NOT NULL AS s4_has_refunds \gset
\if :s4_has_refunds
ALTER TABLE refund_requests
  ADD COLUMN IF NOT EXISTS "originalMethod" varchar,
  ADD COLUMN IF NOT EXISTS "originalReference" varchar;
\endif

-- 3. Backfill the normalised references (same normalisation as the
--    server helper normalizeReceiptRef — see header note F32-MIG-1).
\if :s4_has_pr
UPDATE payment_receipts pr
SET "receiptNumberNorm" = computed.norm
FROM (
  SELECT id,
    NULLIF(upper(
      translate(
        regexp_replace(trim("receiptNumber"), '[\s\-–—_.]', '', 'g'),
        '٠١٢٣٤٥٦٧٨٩', '0123456789')), '') AS norm
  FROM payment_receipts
  WHERE "receiptNumber" IS NOT NULL
) AS computed
WHERE pr.id = computed.id
  AND pr."receiptNumberNorm" IS DISTINCT FROM computed.norm;
UPDATE payment_receipts
SET "receiptNumberNorm" = NULL
WHERE "receiptNumber" IS NULL AND "receiptNumberNorm" IS NOT NULL;
\endif

\if :s4_has_spr
UPDATE subscription_payment_receipts spr
SET "receiptNumberNorm" = computed.norm
FROM (
  SELECT id,
    NULLIF(upper(
      translate(
        regexp_replace(trim("receiptNumber"), '[\s\-–—_.]', '', 'g'),
        '٠١٢٣٤٥٦٧٨٩', '0123456789')), '') AS norm
  FROM subscription_payment_receipts
  WHERE "receiptNumber" IS NOT NULL
) AS computed
WHERE spr.id = computed.id
  AND spr."receiptNumberNorm" IS DISTINCT FROM computed.norm;
UPDATE subscription_payment_receipts
SET "receiptNumberNorm" = NULL
WHERE "receiptNumber" IS NULL AND "receiptNumberNorm" IS NOT NULL;
\endif

-- 4. New partial unique indexes (S4 rule: unique per payment method;
--    receipt photo hash unique across ALL methods, live rows only).
\if :s4_has_pr
CREATE UNIQUE INDEX IF NOT EXISTS "IDX_payment_receipts_live_method_ref"
  ON payment_receipts ("method", "receiptNumberNorm")
  WHERE "status" IN ('pending','confirmed')
    AND "receiptNumberNorm" IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS "IDX_payment_receipts_live_photo_hash"
  ON payment_receipts ("receiptPhotoHash")
  WHERE "status" IN ('pending','confirmed')
    AND "receiptPhotoHash" IS NOT NULL;
\endif

\if :s4_has_spr
CREATE UNIQUE INDEX IF NOT EXISTS "IDX_sub_receipts_live_method_ref"
  ON subscription_payment_receipts ("method", "receiptNumberNorm")
  WHERE "status" IN ('pending','confirmed')
    AND "receiptNumberNorm" IS NOT NULL;
\endif
