-- ADV7 P2-7/P2-8 backstop for DB_SYNCHRONIZE=false deploys.
-- bookings.extraProductIds: extra service products chosen with a
-- service booking (idempotency content match).
-- bookings.paymentReminderSentAt: once-only payment-deadline
-- reminder stamp for awaiting-payment bookings.
-- No new table here — two columns on bookings only, so no RLS
-- statement is needed (the AGENTS.md rule covers new tables;
-- bookings already has RLS and the deny-all sweep re-asserts it).
ALTER TABLE IF EXISTS bookings ADD COLUMN IF NOT EXISTS "extraProductIds" jsonb;
ALTER TABLE IF EXISTS bookings ADD COLUMN IF NOT EXISTS "paymentReminderSentAt" timestamptz;
