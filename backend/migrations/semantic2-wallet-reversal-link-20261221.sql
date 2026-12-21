-- Semantic2 P2-1 (2026-12-21): DB safety net for double wallet
-- spend reversal. Subs-wallet adv5 dropped the (order/booking,
-- refund request) partial uniques because a second spend on the
-- same parent+request after a reprice is legitimate and each
-- spend gets its own reversal — leaving double-reversal
-- prevention to the wallet advisory lock alone. A future
-- reversal path that forgot the lock would double-credit
-- silently. This links every NEW spend_reversal to the exact
-- wallet_spend entry it reverses and makes that link unique:
-- one spend can be reversed at most once at the DB level,
-- while N spends on the same parent+request still get N
-- reversals (each linked to its own spend). Legacy reversals
-- keep reversesEntryId NULL (partial index ignores them); the
-- code treats an unlinked legacy reversal conservatively
-- (all-or-nothing already-reversed, as before).
-- No new table; wallet_ledger already carries RLS (re-asserted
-- below, deny-all sweep later in the chain). Idempotent,
-- empty-DB safe, deletes nothing. NOT run on production here.
SELECT to_regclass('public.wallet_ledger') IS NOT NULL AS has_wallet_ledger \gset
\if :has_wallet_ledger
ALTER TABLE wallet_ledger
  ADD COLUMN IF NOT EXISTS "reversesEntryId" uuid;
-- Semantic-stage4 P2-S4-2: if the money7 twin was applied ALONE
-- first, the column already exists as varchar and the ADD above
-- is a no-op — convert it to uuid here (fail-closed: a non-uuid
-- value aborts loudly) instead of drifting silently from the
-- uuid entity. Neither twin has run on production; a local DB
-- that recorded the old content fails checksum-precheck loudly.
DO $$
DECLARE col_type text;
BEGIN
  SELECT data_type INTO col_type FROM information_schema.columns
   WHERE table_schema = 'public' AND table_name = 'wallet_ledger'
     AND column_name = 'reversesEntryId';
  IF col_type IN ('character varying', 'text') THEN
    ALTER TABLE wallet_ledger
      ALTER COLUMN "reversesEntryId" TYPE uuid
      USING NULLIF(btrim("reversesEntryId"), '')::uuid;
  ELSIF col_type IS DISTINCT FROM 'uuid' THEN
    RAISE EXCEPTION 'wallet_ledger.reversesEntryId type % is not uuid — refusing to continue (semantic-stage4 P2-S4-2)', col_type;
  END IF;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "UQ_wallet_ledger_reverses_entry"
  ON wallet_ledger ("reversesEntryId")
  WHERE "kind" = 'spend_reversal' AND "reversesEntryId" IS NOT NULL;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'wallet_ledger_reverses_kind_check') THEN
    ALTER TABLE wallet_ledger ADD CONSTRAINT wallet_ledger_reverses_kind_check CHECK (
      "kind" = 'spend_reversal' OR "reversesEntryId" IS NULL
    ) NOT VALID;
  END IF;
END $$;
ALTER TABLE wallet_ledger ENABLE ROW LEVEL SECURITY;
\endif
