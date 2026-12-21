-- Subs-wallet adv5 (2026-12-21): wallet spend/reversal uniqueness
-- removal + coupon/wallet CHECK constraints. No new table;
-- coupons + wallet_ledger already carry RLS (re-asserted below,
-- deny-all sweep later in the chain). Idempotent, empty-DB safe,
-- deletes nothing. NOT run on production by this branch.
--
-- Wallet P1-3: a second wallet spend on the same (order/booking,
-- refund request) is legitimate after a reprice (Rx price up /
-- order edit), and each spend gets its own reversal. The partial
-- UNIQUE indexes turned that into a 500. Drop them and keep
-- non-unique lookup twins (entity-declared with the same names).
-- Safety: wallet lock + remaining recomputed inside the spend
-- transaction; reversal all-or-nothing under the same lock.
SELECT to_regclass('public.wallet_ledger') IS NOT NULL AS has_wallet_ledger \gset
\if :has_wallet_ledger
DROP INDEX IF EXISTS "UQ_wallet_ledger_wallet_spend";
DROP INDEX IF EXISTS "UQ_wallet_ledger_spend_reversal";
DROP INDEX IF EXISTS "UQ_wallet_ledger_booking_spend";
DROP INDEX IF EXISTS "UQ_wallet_ledger_booking_reversal";
CREATE INDEX IF NOT EXISTS "IDX_wallet_ledger_wallet_spend"
  ON wallet_ledger ("orderId", "refundRequestId")
  WHERE "kind" = 'wallet_spend' AND "orderId" IS NOT NULL AND "refundRequestId" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "IDX_wallet_ledger_spend_reversal"
  ON wallet_ledger ("orderId", "refundRequestId")
  WHERE "kind" = 'spend_reversal' AND "orderId" IS NOT NULL AND "refundRequestId" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "IDX_wallet_ledger_booking_spend"
  ON wallet_ledger ("bookingId", "refundRequestId")
  WHERE "kind" = 'wallet_spend' AND "bookingId" IS NOT NULL AND "refundRequestId" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "IDX_wallet_ledger_booking_reversal"
  ON wallet_ledger ("bookingId", "refundRequestId")
  WHERE "kind" = 'spend_reversal' AND "bookingId" IS NOT NULL AND "refundRequestId" IS NOT NULL;

-- Wallet P2-4: kind domain + amount sign per kind. NOT VALID so
-- legacy rows can never break the migration; new/updated rows
-- are enforced immediately. Validate separately after a clean
-- reconciliation run.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'wallet_ledger_kind_sign_check') THEN
    ALTER TABLE wallet_ledger ADD CONSTRAINT wallet_ledger_kind_sign_check CHECK (
      ("kind" = 'refund_credit' AND amount > 0)
      OR ("kind" = 'spend_reversal' AND amount > 0)
      OR ("kind" = 'wallet_spend' AND amount < 0)
      OR ("kind" = 'cash_payout' AND amount < 0)
      OR ("kind" = 'vendor_payout' AND amount < 0)
    ) NOT VALID;
  END IF;
END $$;
ALTER TABLE wallet_ledger ENABLE ROW LEVEL SECURITY;
\endif

-- Wallet P2-4: coupon value domain (positive; pct at most 100;
-- known types only). NOT VALID for the same legacy reason.
SELECT to_regclass('public.coupons') IS NOT NULL AS has_coupons \gset
\if :has_coupons
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'coupons_value_check') THEN
    ALTER TABLE coupons ADD CONSTRAINT coupons_value_check CHECK (
      value > 0
      AND type IN ('pct', 'fixed')
      AND (type <> 'pct' OR value <= 100)
    ) NOT VALID;
  END IF;
END $$;
ALTER TABLE coupons ENABLE ROW LEVEL SECURITY;
\endif
