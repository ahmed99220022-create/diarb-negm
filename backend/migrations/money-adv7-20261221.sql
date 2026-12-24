-- Money-adversarial-7 (2026-12-21) P2-6: wallet spend_reversal
-- links to the exact wallet_spend it undoes (reversesEntryId),
-- DB-unique per spend -- reversal integrity no longer rests only
-- on the advisory wallet lock. A second legitimate spend after
-- reprice still gets its own reversal row. Legacy reversals keep
-- NULL (planWalletSpendReversals retires earliest same-request
-- spends for them). No new table; RLS re-asserted in-file.
-- adv8 P1-6/P2-4: this file originally added the column as
-- varchar and re-created semantic2's index. The entity and the
-- convergent FK are uuid, so: column is uuid here, a
-- pre-existing varchar column (this file applied first on a
-- branch-trial DB) is converted (non-uuid values fail loudly,
-- never silently nulled -- sole documented exception, db8-
-- residual P2-2: empty/whitespace = no link converts to NULL
-- with a NOTICE count, see below), and the unique index is
-- owned by
-- 58AO semantic2 only (chain order guarantees it ran first;
-- verify-chain now forbids duplicate UQ_ names). Safe in
-- either application order; deletes nothing.
DO $$
DECLARE blank_links bigint;
BEGIN
  IF to_regclass('public.wallet_ledger') IS NULL THEN
    RAISE WARNING 'money-adv7: public.wallet_ledger absent (empty/partial DB) -- column NOT added';
    RETURN;
  END IF;
  ALTER TABLE public.wallet_ledger
    ADD COLUMN IF NOT EXISTS "reversesEntryId" uuid;
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = 'public' AND table_name = 'wallet_ledger'
               AND column_name = 'reversesEntryId' AND data_type <> 'uuid') THEN
    SELECT count(*) INTO blank_links FROM public.wallet_ledger
     WHERE "reversesEntryId" IS NOT NULL
       AND btrim("reversesEntryId"::text) = '';
    IF blank_links > 0 THEN
      RAISE NOTICE 'money-adv7: % blank reversesEntryId value(s) (empty/whitespace = no link) convert to NULL -- documented exception, counted here, not silent', blank_links;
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
    RAISE NOTICE 'money-adv7: reversesEntryId converted to uuid';
  END IF;
  ALTER TABLE public.wallet_ledger ENABLE ROW LEVEL SECURITY;
END $$;
