-- Money-adversarial-7 (2026-12-21) P2-6: wallet spend_reversal
-- links to the exact wallet_spend it undoes (reversesEntryId),
-- DB-unique per spend — reversal integrity no longer rests only
-- on the advisory wallet lock. A second legitimate spend after
-- reprice still gets its own reversal row. Legacy reversals keep
-- NULL (planWalletSpendReversals retires earliest same-request
-- spends for them). No new table (wallet_ledger keeps its RLS;
-- deny-all sweep re-asserts). Idempotent, empty-DB safe,
-- deletes nothing.
ALTER TABLE IF EXISTS wallet_ledger
  ADD COLUMN IF NOT EXISTS "reversesEntryId" varchar;
CREATE UNIQUE INDEX IF NOT EXISTS "UQ_wallet_ledger_reverses_entry"
  ON wallet_ledger ("reversesEntryId")
  WHERE "kind" = 'spend_reversal' AND "reversesEntryId" IS NOT NULL;
