-- ULTIMATE-PERF (2026-12-12): indexes for the DB-paginated catalog
-- lists (GET /vendors, GET /vendors?q=, GET /products order by
-- createdAt DESC under status/category filters with SQL LIMIT).
-- Declared with the same names in src/entities.ts, so a synchronize
-- boot and this file converge on the same objects.
-- Run on live with CREATE INDEX CONCURRENTLY (below) — never let a
-- synchronize boot build them with a write lock on a live table.
-- Idempotent: safe to re-run. Empty-DB safe AND partial-schema
-- safe: each index is guarded on table + ALL its columns existing
-- (verify-chain fixture tables are intentionally minimal; the
-- table-only guard failed there with column "status" missing —
-- fixed ultimate-integration final consolidation, before any
-- production application, so the checksum baseline is this text).
-- RUN WITH psql on its own invocation (CONCURRENTLY cannot run in a
-- transaction block):
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f ultimate-perf-indexes.sql

SELECT (SELECT count(*) FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'vendors'
    AND column_name IN ('status', 'createdAt')) = 2 AS uperf_has_vendors_status_created \gset
\if :uperf_has_vendors_status_created
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_uperf_vendors_status_created" ON "vendors" ("status", "createdAt");
\endif

SELECT (SELECT count(*) FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'vendors'
    AND column_name IN ('categoryId', 'status', 'createdAt')) = 3 AS uperf_has_vendors_cat_status_created \gset
\if :uperf_has_vendors_cat_status_created
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_uperf_vendors_cat_status_created" ON "vendors" ("categoryId", "status", "createdAt");
\endif

SELECT EXISTS (SELECT 1 FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'products'
    AND column_name = 'createdAt') AS uperf_has_products_created \gset
\if :uperf_has_products_created
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_uperf_products_created" ON "products" ("createdAt");
\endif

SELECT (SELECT count(*) FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'products'
    AND column_name IN ('vendorId', 'createdAt')) = 2 AS uperf_has_products_vendor_created \gset
\if :uperf_has_products_vendor_created
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_uperf_products_vendor_created" ON "products" ("vendorId", "createdAt");
\endif
