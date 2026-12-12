-- ULTIMATE-PERF (2026-12-12): indexes for the DB-paginated catalog
-- lists (GET /vendors, GET /vendors?q=, GET /products order by
-- createdAt DESC under status/category filters with SQL LIMIT).
-- Declared with the same names in src/entities.ts, so a synchronize
-- boot and this file converge on the same objects.
-- Run on live with CREATE INDEX CONCURRENTLY (below) — never let a
-- synchronize boot build them with a write lock on a live table.
-- Idempotent: safe to re-run. Empty-DB safe via psql \if guards.
-- RUN WITH psql on its own invocation (CONCURRENTLY cannot run in a
-- transaction block):
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f migrations/ultimate-perf-indexes.sql

SELECT to_regclass('public.vendors') IS NOT NULL AS uperf_has_vendors \gset
\if :uperf_has_vendors
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_uperf_vendors_status_created" ON "vendors" ("status", "createdAt");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_uperf_vendors_cat_status_created" ON "vendors" ("categoryId", "status", "createdAt");
\endif

SELECT to_regclass('public.products') IS NOT NULL AS uperf_has_products \gset
\if :uperf_has_products
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_uperf_products_created" ON "products" ("createdAt");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_uperf_products_vendor_created" ON "products" ("vendorId", "createdAt");
\endif
