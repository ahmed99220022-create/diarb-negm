-- Gap-ops E (2026-12-17) — past-confirmed booking sweep stamps.
-- Backstop for DB_SYNCHRONIZE=false deploys (house style: the
-- columns are added by synchronize; this file is the backstop, like
-- stale-order-reminder-columns.sql).
--
-- A confirmed booking whose appointment passed stayed 'confirmed'
-- forever. The sweep reminds the vendor (pastDueRemindedAt),
-- escalates to the owner (pastDueEscalatedAt), then auto-completes
-- after 7 days of silence; no-show is only ever marked by the
-- vendor, never auto (it would erase a collected sale).
--
-- No new table — two columns on bookings only, so no RLS needed
-- (the AGENTS.md rule covers new tables).
ALTER TABLE IF EXISTS bookings ADD COLUMN IF NOT EXISTS "pastDueRemindedAt" timestamptz;
ALTER TABLE IF EXISTS bookings ADD COLUMN IF NOT EXISTS "pastDueEscalatedAt" timestamptz;
