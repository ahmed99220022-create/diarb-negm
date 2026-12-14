-- phase4-d3-ledger-sum-indexes.sql — Phase4 D-3 (local only).
--
-- walletBalance / remainingForRequest now read SQL SUM(amount)
-- instead of loading every wallet_ledger row and summing in JS.
-- These covering indexes make both sums index-only:
--   (userId, vendorId, amount)  — per-business wallet balance
--   (refundRequestId, amount)   — remaining on one refund request
-- The same names/columns are declared in src/entities.ts, so a
-- synchronize boot and this file converge on the same objects.
-- CREATE INDEX CONCURRENTLY: never take a write lock on the live
-- money table (perf-report-indexes precedent). Run on its own psql
-- invocation (run-all.sh does), never inside a transaction block.
-- Idempotent + empty-DB safe (guarded on the table existing).
-- No new table; RLS re-asserted on wallet_ledger in the same file
-- (AGENTS.md rule posture, no FORCE, no policies added).

SELECT to_regclass('public.wallet_ledger') IS NOT NULL AS d3_has_wallet_ledger \gset
\if :d3_has_wallet_ledger
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_wallet_ledger_user_vendor_amount"
  ON wallet_ledger ("userId", "vendorId", amount);
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_wallet_ledger_request_amount"
  ON wallet_ledger ("refundRequestId", amount);
ALTER TABLE wallet_ledger ENABLE ROW LEVEL SECURITY;
\endif
