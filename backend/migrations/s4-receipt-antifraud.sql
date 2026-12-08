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

-- 1. Drop the old R35 global index.
DROP INDEX IF EXISTS "IDX_payment_receipts_live_receipt_number";

-- 2. New columns (idempotent: IF NOT EXISTS).
ALTER TABLE payment_receipts
  ADD COLUMN IF NOT EXISTS "receiptNumberNorm" varchar,
  ADD COLUMN IF NOT EXISTS "receiptPhotoHash" varchar(64),
  ADD COLUMN IF NOT EXISTS "crossMethodDuplicate" boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "payeeMismatch" boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "payeeMismatchDetail" varchar,
  ADD COLUMN IF NOT EXISTS "escalationNotifiedAt" timestamptz;

ALTER TABLE subscription_payment_receipts
  ADD COLUMN IF NOT EXISTS "receiptNumberNorm" varchar;

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS "receiptFraudStrikes" integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "onlinePayLocked" boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "onlinePayLockedAt" timestamptz,
  ADD COLUMN IF NOT EXISTS "onlinePayLockReason" varchar;

ALTER TABLE vendors
  ADD COLUMN IF NOT EXISTS "wrongfulRejectStrikes" integer NOT NULL DEFAULT 0;

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS "payDetailsSnapshot" jsonb;

ALTER TABLE bookings
  ADD COLUMN IF NOT EXISTS "payDetailsSnapshot" jsonb;

ALTER TABLE refund_requests
  ADD COLUMN IF NOT EXISTS "originalMethod" varchar,
  ADD COLUMN IF NOT EXISTS "originalReference" varchar;

-- 3. Backfill the normalised references (same normalisation as the
--    server helper normalizeReceiptRef).
UPDATE payment_receipts
SET "receiptNumberNorm" = upper(
  translate(
    regexp_replace(trim("receiptNumber"), '[\s\-–—_.]', '', 'g'),
    '٠١٢٣٤٥٦٧٨٩', '0123456789'))
WHERE "receiptNumber" IS NOT NULL
  AND "receiptNumberNorm" IS NULL;

UPDATE subscription_payment_receipts
SET "receiptNumberNorm" = upper(
  translate(
    regexp_replace(trim("receiptNumber"), '[\s\-–—_.]', '', 'g'),
    '٠١٢٣٤٥٦٧٨٩', '0123456789'))
WHERE "receiptNumber" IS NOT NULL
  AND "receiptNumberNorm" IS NULL;

-- 4. New partial unique indexes (S4 rule: unique per payment method;
--    receipt photo hash unique across ALL methods, live rows only).
CREATE UNIQUE INDEX IF NOT EXISTS "IDX_payment_receipts_live_method_ref"
  ON payment_receipts ("method", "receiptNumberNorm")
  WHERE "status" IN ('pending','confirmed')
    AND "receiptNumberNorm" IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS "IDX_payment_receipts_live_photo_hash"
  ON payment_receipts ("receiptPhotoHash")
  WHERE "status" IN ('pending','confirmed')
    AND "receiptPhotoHash" IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS "IDX_sub_receipts_live_method_ref"
  ON subscription_payment_receipts ("method", "receiptNumberNorm")
  WHERE "status" IN ('pending','confirmed')
    AND "receiptNumberNorm" IS NOT NULL;
