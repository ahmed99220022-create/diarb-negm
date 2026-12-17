-- Backstop for DB_SYNCHRONIZE=false deploys (house style: the
-- columns are added by synchronize; this file is the backstop, like
-- stale-order-reminder-columns.sql).
--
-- Gap ops F (2026-12-17): 1-hour escalation claim stamps for
-- subscription/commission dues receipts and paid-ad receipts. The
-- escalation sweep CAS-claims (pending + stamp IS NULL) before
-- notifying, so concurrent sweeps escalate once and a receipt
-- decided mid-sweep never escalates — the same guard
-- payment_receipts."escalationNotifiedAt" already carries.
--
-- No new table here — one column on each of two existing tables,
-- so no RLS statement is needed (the ~/AGENTS.md rule is for new
-- tables; both tables already have RLS enabled).
ALTER TABLE IF EXISTS subscription_payment_receipts
  ADD COLUMN IF NOT EXISTS "escalationNotifiedAt" timestamptz;
ALTER TABLE IF EXISTS ad_campaigns
  ADD COLUMN IF NOT EXISTS "escalationNotifiedAt" timestamptz;
