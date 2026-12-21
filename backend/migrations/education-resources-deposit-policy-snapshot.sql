-- Education/resources adv-extra (2026-12-21) P1-9: hall deposit
-- refund-policy snapshot on the booking row, so editing the
-- resource policy text after booking cannot change a live
-- booking's refund bands. No new table (bookings RLS already on).
ALTER TABLE IF EXISTS bookings ADD COLUMN IF NOT EXISTS "depositRefundPolicySnapshot" text;
