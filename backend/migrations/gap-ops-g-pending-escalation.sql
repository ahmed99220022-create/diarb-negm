-- ============================================================================
-- Gap ops G (2026-12-17) — ticket idempotency + pending-escalation stamps
-- ============================================================================
-- 1. support_tickets."idempotencyKey": POST /tickets accepts a client
--    idempotency key (same contract as orders, r2fix-order-idempotency):
--    same creator + same key replays the original complaint instead of
--    a duplicate ticket + duplicate owner bell. Unique index is the
--    database backstop for concurrent submits; NULLs never collide.
-- 2. "pendingEscalatedAt" on vendors / ad_campaigns / support_tickets /
--    vendor_team_invitations / company_tasks: the exactly-once claim
--    stamp for OpsService.escalatePendingOps (pending vendor join,
--    pending free ad, stale ticket, pending team invitation, overdue
--    task). The sweep CAS-claims (still-pending + stamp IS NULL)
--    before notifying, exactly like payment_receipts.
--    "escalationNotifiedAt" (s4-receipt-antifraud.sql).
--
-- synchronize adds these itself; this file is the backstop for a
-- DB_SYNCHRONIZE=false deploy. Safe to run repeatedly: IF NOT EXISTS.
-- No new table, so no new RLS statement is needed (all five tables
-- already have RLS). EMPTY-DB SAFE: ALTER TABLE IF EXISTS / guarded
-- index, so the file exits 0 on a database with no schema yet.
--
--   psql "$DATABASE_URL" -f backend/migrations/gap-ops-g-pending-escalation.sql
ALTER TABLE IF EXISTS support_tickets ADD COLUMN IF NOT EXISTS "idempotencyKey" varchar;
ALTER TABLE IF EXISTS support_tickets ADD COLUMN IF NOT EXISTS "pendingEscalatedAt" timestamptz;
ALTER TABLE IF EXISTS vendors ADD COLUMN IF NOT EXISTS "pendingEscalatedAt" timestamptz;
ALTER TABLE IF EXISTS ad_campaigns ADD COLUMN IF NOT EXISTS "pendingEscalatedAt" timestamptz;
ALTER TABLE IF EXISTS vendor_team_invitations ADD COLUMN IF NOT EXISTS "pendingEscalatedAt" timestamptz;
ALTER TABLE IF EXISTS company_tasks ADD COLUMN IF NOT EXISTS "pendingEscalatedAt" timestamptz;
SELECT to_regclass('public.support_tickets') IS NOT NULL AS has_tickets \gset
\if :has_tickets
CREATE UNIQUE INDEX IF NOT EXISTS "IDX_tickets_creator_idempotency"
  ON support_tickets ("createdById", "idempotencyKey");
\endif
