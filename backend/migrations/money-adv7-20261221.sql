-- Money-adversarial-7 (2026-12-21) P2-6: wallet spend_reversal
-- links to the exact wallet_spend it undoes (reversesEntryId),
-- DB-unique per spend — reversal integrity no longer rests only
-- on the advisory wallet lock. A second legitimate spend after
-- reprice still gets its own reversal row. Legacy reversals keep
-- NULL and the planner treats them all-or-nothing (semantic2
-- stricter rule, semantic-stage4 P2-S4-1). No new table
-- (wallet_ledger keeps its RLS; deny-all sweep re-asserts).
-- Semantic-stage4 P2-S4-2: this file originally added the column
-- as varchar and created the index unguarded, while its twin
-- semantic2-wallet-reversal-link-20261221.sql (earlier in the
-- chain) adds uuid — a DB that applied money7 ALONE stayed
-- varchar forever, silently drifting from the uuid entity, and
-- the index failed on an empty DB despite the "empty-DB safe"
-- claim. Neither file has run on production (stage4 candidate
-- unpublished), so both are corrected pre-publish: uuid type,
-- table-existence guard, and a fail-closed conversion/assertion
-- if a varchar column already exists (non-uuid values abort the
-- migration loudly, nothing is silently kept or dropped). A
-- local DB that recorded the OLD content fails checksum-precheck
-- loudly by design — fresh DB or operator decision, never a
-- silent rewrite.
SELECT to_regclass('public.wallet_ledger') IS NOT NULL AS has_wallet_ledger \gset
\if :has_wallet_ledger
ALTER TABLE wallet_ledger
  ADD COLUMN IF NOT EXISTS "reversesEntryId" uuid;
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
ALTER TABLE wallet_ledger ENABLE ROW LEVEL SECURITY;
\endif
