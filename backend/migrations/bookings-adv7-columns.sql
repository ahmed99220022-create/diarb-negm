-- ADV7 P2-7/P2-8 backstop for DB_SYNCHRONIZE=false deploys.
-- bookings.extraProductIds: extra service products chosen with a
-- service booking (idempotency content match).
-- bookings.paymentReminderSentAt: once-only payment-deadline
-- reminder stamp for awaiting-payment bookings.
-- No new table; RLS re-asserted in-file (adv8 P2-1) and the
-- deny-all sweep (59) re-asserts it again. Schema-qualified and
-- column-verified: on a partial DB WITH bookings the columns
-- must exist after this file or it fails loudly; on an empty DB
-- (verify-chain test 1) it warns and exits 0 like the rest of
-- the chain -- a registry row on an empty DB is not proof the
-- columns exist on a real one (fresh-DB gate rule, README).
DO $$
BEGIN
  IF to_regclass('public.bookings') IS NULL THEN
    RAISE WARNING 'bookings-adv7-columns: public.bookings absent (empty/partial DB) -- columns NOT added';
    RETURN;
  END IF;
  ALTER TABLE public.bookings ADD COLUMN IF NOT EXISTS "extraProductIds" jsonb;
  ALTER TABLE public.bookings ADD COLUMN IF NOT EXISTS "paymentReminderSentAt" timestamptz;
  ALTER TABLE public.bookings ENABLE ROW LEVEL SECURITY;
  IF (SELECT count(*) FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'bookings'
        AND column_name IN ('extraProductIds', 'paymentReminderSentAt')) <> 2 THEN
    RAISE EXCEPTION 'bookings-adv7-columns: columns missing after ALTER';
  END IF;
END $$;
