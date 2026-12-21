-- Capacity extra prep (adv5-backup P2-7, 2026-12-21): the
-- transactional half of capacity-extra, split out of
-- capacity-extra-indexes.sql. That file contains CREATE INDEX
-- CONCURRENTLY, so run-all.sh runs it WITHOUT a transaction
-- wrapper — a late index failure used to leave the extension +
-- audit columns applied with the file unrecorded (partial
-- apply). Here they apply atomically and are recorded before
-- any concurrent index starts; the indexes file is then purely
-- idempotent CONCURRENTLY statements.
--
-- pg_trgm is a TRUSTED extension (PostgreSQL 13+): the database
-- owner can create it without superuser, and Supabase allows it
-- for the postgres role. If the target role cannot create it,
-- THIS file fails loudly and recorded-nothing, before any index
-- work — prove it on a production-shaped environment first
-- (see migrations/README.md publish checklist).
-- No new table; audit_log RLS already enabled (re-asserted).

CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- Audit search columns (also added by audit-hash-chain.sql, which
-- runs convergent AFTER this file; add-if-missing so the indexes
-- in capacity-extra-indexes.sql never fail on a fresh chain).
-- Unbounded varchar on purpose (coverage P1-6): the entity and
-- the fresh-schema baseline are unbounded, so a varchar(255)
-- here would make the column type depend on which path created
-- it first and drift forever.
ALTER TABLE public.audit_log ADD COLUMN IF NOT EXISTS "actorName" varchar;
ALTER TABLE public.audit_log ADD COLUMN IF NOT EXISTS "resourceName" varchar;
ALTER TABLE public.audit_log ENABLE ROW LEVEL SECURITY;
