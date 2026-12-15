-- global-money-wallet-ledger-immutable.sql — global money slice
-- (2026-12-15, local only; chain file 48, before the RLS sweep).
--
-- wallet_ledger is append-only money evidence: no code path updates
-- a row (corrections are new reversal rows), yet nothing at the DB
-- level stopped an UPDATE from rewriting amount/balanceAfter/kind
-- after the fact. This file makes that impossible and adds the two
-- missing idempotency backstops:
--   * BEFORE UPDATE trigger: any UPDATE raises. DELETE is NOT
--     blocked — owner user-deletion and the data-reset flow delete
--     ledger rows deliberately (admin.module / reset.module), and
--     blocking them would break those approved flows.
--   * Partial unique indexes: one wallet_spend and one
--     spend_reversal per (orderId, refundRequestId) — the same
--     names/columns are declared in src/entities.ts so a
--     synchronize boot and this file converge. Payout kinds stay
--     non-unique on purpose (reversal can reopen a settled request;
--     a second payout is then legitimate). Pre-existing duplicates
--     fail loudly rather than deleting money rows (audit #12
--     precedent) — reconcile via GET /finance/wallet-reconciliation.
-- No new table; RLS re-asserted on wallet_ledger in this same file
-- (AGENTS.md posture, no FORCE, no policies added).
-- Empty-DB safe (guarded on the table existing) + idempotent.

SELECT to_regclass('public.wallet_ledger') IS NOT NULL AS gm_has_wallet_ledger \gset
\if :gm_has_wallet_ledger
CREATE OR REPLACE FUNCTION public.wallet_ledger_immutable()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'wallet_ledger is append-only: UPDATE is forbidden (write a reversal row instead)'
    USING ERRCODE = 'raise_exception';
END;
$$;
DROP TRIGGER IF EXISTS trg_wallet_ledger_immutable ON wallet_ledger;
CREATE TRIGGER trg_wallet_ledger_immutable
  BEFORE UPDATE ON wallet_ledger
  FOR EACH ROW EXECUTE FUNCTION public.wallet_ledger_immutable();
CREATE UNIQUE INDEX IF NOT EXISTS "UQ_wallet_ledger_wallet_spend"
  ON wallet_ledger ("orderId", "refundRequestId")
  WHERE "kind" = 'wallet_spend' AND "orderId" IS NOT NULL AND "refundRequestId" IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "UQ_wallet_ledger_spend_reversal"
  ON wallet_ledger ("orderId", "refundRequestId")
  WHERE "kind" = 'spend_reversal' AND "orderId" IS NOT NULL AND "refundRequestId" IS NOT NULL;
ALTER TABLE wallet_ledger ENABLE ROW LEVEL SECURITY;
\endif
