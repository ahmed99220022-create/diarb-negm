-- Finance audit #12: a refund request credits the wallet exactly
-- once. Partial unique index; duplicates (if any exist from the
-- pre-fix double-call bug) must be reconciled manually first —
-- this statement will fail loudly rather than delete money rows.
CREATE UNIQUE INDEX IF NOT EXISTS "UQ_wallet_ledger_refund_credit"
  ON wallet_ledger ("refundRequestId")
  WHERE "kind" = 'refund_credit' AND "refundRequestId" IS NOT NULL;
