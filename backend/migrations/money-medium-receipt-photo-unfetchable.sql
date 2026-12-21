-- Backstop for DB_SYNCHRONIZE=false deploys (house style: the
-- columns are added by synchronize; this file is the backstop).
--
-- Money-medium 2026-12-21 (item 11): a receipt photo the server
-- could not fetch (image dedup skipped, fail-open) is flagged on
-- the row itself so the reviewer sees the warning in the pending
-- queue / detail, not only in an owner audit row.
--
-- No new table — one boolean column on each of two existing
-- tables, so no RLS statement is needed (both already have RLS).
ALTER TABLE IF EXISTS payment_receipts
  ADD COLUMN IF NOT EXISTS "receiptPhotoUnfetchable" boolean NOT NULL DEFAULT false;
ALTER TABLE IF EXISTS subscription_payment_receipts
  ADD COLUMN IF NOT EXISTS "receiptPhotoUnfetchable" boolean NOT NULL DEFAULT false;
