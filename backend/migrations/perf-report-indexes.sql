-- Finish-line perf slice (2026-12-07): indexes for the report/list hot
-- paths (GET /admin/reports/bookings-counts, GET /admin/reports/revenue,
-- GET /finance/report, GET /finance/ledger, GET /orders, GET /bookings).
-- The same indexes are declared with explicit names in src/entities.ts,
-- so a synchronize boot and this file converge on the same objects.
-- Run on live with CREATE INDEX CONCURRENTLY (below) — never let a
-- synchronize boot build them with a write lock on a live table.
-- Idempotent: safe to re-run.
-- RUN WITH psql (the \if guards below are psql meta-commands):
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f backend/migrations/perf-report-indexes.sql
-- EMPTY-DB SAFE (finish-32): each table's indexes are guarded on that
-- table existing, so the file exits 0 on a database with no schema yet
-- (fresh deploy) and is a no-op there. CONCURRENTLY cannot run inside
-- a transaction/DO block, hence the psql \if guards instead.
-- NOTE: run this file on its own psql invocation — never inside a
-- transaction block (psql -1) and never concatenated with other files
-- in one -f run that wraps them in a transaction.

SELECT to_regclass('public.orders') IS NOT NULL AS perf_has_orders \gset
\if :perf_has_orders
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_perf_orders_created_at" ON "orders" ("createdAt");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_perf_orders_status" ON "orders" ("status");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_perf_orders_payment_status" ON "orders" ("paymentStatus");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_perf_orders_vendor_created" ON "orders" ("vendorId", "createdAt");
\endif

SELECT to_regclass('public.order_items') IS NOT NULL AS perf_has_order_items \gset
\if :perf_has_order_items
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_perf_order_items_order" ON "order_items" ("orderId");
\endif

SELECT to_regclass('public.bookings') IS NOT NULL AS perf_has_bookings \gset
\if :perf_has_bookings
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_perf_bookings_vendor" ON "bookings" ("vendorId");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_perf_bookings_created_at" ON "bookings" ("createdAt");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_perf_bookings_status" ON "bookings" ("status");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_perf_bookings_vendor_created" ON "bookings" ("vendorId", "createdAt");
\endif

SELECT to_regclass('public.audit_log') IS NOT NULL AS perf_has_audit_log \gset
\if :perf_has_audit_log
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_perf_audit_log_created_at" ON "audit_log" ("createdAt");
\endif

SELECT to_regclass('public.payment_receipts') IS NOT NULL AS perf_has_receipts \gset
\if :perf_has_receipts
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_perf_receipts_order" ON "payment_receipts" ("orderId");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_perf_receipts_booking" ON "payment_receipts" ("bookingId");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_perf_receipts_confirmed_at" ON "payment_receipts" ("confirmedAt");
\endif

SELECT to_regclass('public.ad_payments') IS NOT NULL AS perf_has_ad_payments \gset
\if :perf_has_ad_payments
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_perf_ad_payments_paid_at" ON "ad_payments" ("paidAt");
\endif

SELECT to_regclass('public.deliveries') IS NOT NULL AS perf_has_deliveries \gset
\if :perf_has_deliveries
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_perf_deliveries_courier_created" ON "deliveries" ("courierId", "createdAt");
\endif
