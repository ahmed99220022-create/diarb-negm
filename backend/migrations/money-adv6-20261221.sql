-- Money-adversarial-6 (2026-12-21) P1-1: bookings.originalAppointmentAt
-- — appointment before the customer's first self-reschedule, so
-- cancel-refund bands cannot be escaped by reschedule-then-cancel.
-- No new table (bookings keeps its RLS); deny-all sweep re-asserts.
-- Idempotent, empty-DB safe, deletes nothing.
ALTER TABLE IF EXISTS bookings
  ADD COLUMN IF NOT EXISTS "originalAppointmentAt" timestamptz;
