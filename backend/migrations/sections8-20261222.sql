-- Sections8 (2026-12-22) ADV8 P2-X1: party size on a table waitlist
-- row. Column only; no new table, so no RLS statement is needed
-- (booking_waitlist already has RLS from the deny-all sweep).
ALTER TABLE IF EXISTS booking_waitlist
  ADD COLUMN IF NOT EXISTS guests integer;
