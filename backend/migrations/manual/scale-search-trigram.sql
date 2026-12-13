-- Global-scale search indexes (pg_trgm) — MANUAL / ACTIVATION ONLY.
--
-- NOT in run-all.sh and must NOT be run on production as part of a
-- general migration run. Run deliberately at activation time
-- (docs/global-scale-activation-checklist.md), off-peak, after a
-- backup, one statement at a time if the tables are large:
-- CREATE INDEX CONCURRENTLY cannot run inside a transaction block
-- and each index build scans its table once.
--
-- Why: vendor/product/job/user search is ILIKE '%term%' (with an
-- Arabic translate() fold on names). Without trigram indexes that
-- is a sequential scan per search — fine at town scale, fatal at
-- global scale. Expression indexes match the exact fold the
-- catalog query uses (catalog.module.ts nameArFold/ownerNameFold)
-- so the planner can actually use them.
--
-- Idempotent (IF NOT EXISTS). No new table, so no RLS statement
-- is needed. Rollback: DROP INDEX CONCURRENTLY IF EXISTS <name>;
-- for each index below, then optionally DROP EXTENSION pg_trgm;

CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- Vendor search: translate("nameAr", ...) ILIKE '%..%'
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_scale_vendors_namear_trgm
  ON vendors USING gin ((translate("nameAr", 'إأآٱةىؤئ', 'ااااهيوي')) gin_trgm_ops);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_scale_vendors_description_trgm
  ON vendors USING gin (description gin_trgm_ops);

-- Owner-name search joins users on the same fold.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_scale_users_fullname_trgm
  ON users USING gin ((translate("fullName", 'إأآٱةىؤئ', 'ااااهيوي')) gin_trgm_ops);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_scale_users_email_trgm
  ON users USING gin (email gin_trgm_ops);

-- Product / pharmacy search: "nameAr" ILIKE, description ILIKE.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_scale_products_namear_trgm
  ON products USING gin ("nameAr" gin_trgm_ops);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_scale_products_description_trgm
  ON products USING gin (description gin_trgm_ops);

-- Jobs search: title/companyName/description/location ILike.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_scale_jobs_title_trgm
  ON jobs USING gin (title gin_trgm_ops);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_scale_jobs_company_trgm
  ON jobs USING gin ("companyName" gin_trgm_ops);

-- Notification inbox search: "titleAr"/"bodyAr" ILIKE.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_scale_notifications_title_trgm
  ON notifications USING gin ("titleAr" gin_trgm_ops);

-- Verify after running (expect index scans, not seq scans):
--   EXPLAIN SELECT id FROM vendors
--    WHERE translate("nameAr", 'إأآٱةىؤئ', 'ااااهيوي') ILIKE '%مطعم%';
