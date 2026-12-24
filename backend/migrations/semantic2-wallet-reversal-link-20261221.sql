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
ALTER TABLE public.wallet_ledger
  ADD COLUMN IF NOT EXISTS "reversesEntryId" uuid;
-- adv8 P1-6: a DB that applied money-adv7 (58AP) FIRST carries
-- this column as varchar; ADD IF NOT EXISTS above is then a
-- silent no-op and the convergent FK (varchar->uuid) fails
-- every run. Converge the type here, in whichever order the
-- two files ran: non-uuid legacy values fail LOUDLY (operator
-- cleans them; never silently nulled -- money linkage).
-- db8-residual P2-2, the ONE explicit exception: an empty /
-- whitespace-only string means "no link" in the legacy varchar
-- shape, so it converts to NULL -- but NOT silently: the count
-- is NOTICE'd below before conversion. Any other non-uuid
-- value still fails the cast loudly and nothing is nulled.
DO $$
DECLARE blank_links bigint;
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = 'public' AND table_name = 'wallet_ledger'
               AND column_name = 'reversesEntryId' AND data_type <> 'uuid') THEN
    SELECT count(*) INTO blank_links FROM public.wallet_ledger
     WHERE "reversesEntryId" IS NOT NULL
       AND btrim("reversesEntryId"::text) = '';
    IF blank_links > 0 THEN
      RAISE NOTICE 'semantic2: % blank reversesEntryId value(s) (empty/whitespace = no link) convert to NULL -- documented exception, counted here, not silent', blank_links;
    END IF;
    IF EXISTS (SELECT 1 FROM public.wallet_ledger
       WHERE "reversesEntryId" IS NOT NULL
         AND btrim("reversesEntryId"::text) <> ''
         AND btrim("reversesEntryId"::text) !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$') THEN
      RAISE EXCEPTION 'reversesEntryId holds non-uuid values -- clean them manually; money linkage is never silently nulled';
    END IF;
    ALTER TABLE public.wallet_ledger
      ALTER COLUMN "reversesEntryId" TYPE uuid
      USING NULLIF(btrim("reversesEntryId"::text), '')::uuid;
    RAISE NOTICE 'semantic2: reversesEntryId converted to uuid (money-first DB converged)';
  END IF;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "UQ_wallet_ledger_reverses_entry"
  ON public.wallet_ledger ("reversesEntryId")
  WHERE "kind" = 'spend_reversal' AND "reversesEntryId" IS NOT NULL;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'wallet_ledger_reverses_kind_check') THEN
    ALTER TABLE public.wallet_ledger ADD CONSTRAINT wallet_ledger_reverses_kind_check CHECK (
      "kind" = 'spend_reversal' OR "reversesEntryId" IS NULL
    ) NOT VALID;
  END IF;
END $$;
ALTER TABLE public.wallet_ledger ENABLE ROW LEVEL SECURITY;
\endif
