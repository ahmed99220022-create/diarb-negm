-- Finish-line perf slice (2026-12-07): indexes for the report/list hot
-- paths (GET /admin/reports/bookings-counts, GET /admin/reports/revenue,
-- GET /finance/report, GET /finance/ledger, GET /orders, GET /bookings).
-- The same indexes are declared with explicit names in src/entities.ts,
-- so a synchronize boot and this file converge on the same objects.
-- Run on live with CREATE INDEX CONCURRENTLY (below) — never let a
-- synchronize boot build them with a write lock on a live table.
-- Idempotent: safe to re-run.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_perf_orders_created_at" ON "orders" ("createdAt");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_perf_orders_status" ON "orders" ("status");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_perf_orders_payment_status" ON "orders" ("paymentStatus");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_perf_orders_vendor_created" ON "orders" ("vendorId", "createdAt");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_perf_order_items_order" ON "order_items" ("orderId");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_perf_bookings_vendor" ON "bookings" ("vendorId");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_perf_bookings_created_at" ON "bookings" ("createdAt");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_perf_bookings_status" ON "bookings" ("status");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_perf_bookings_vendor_created" ON "bookings" ("vendorId", "createdAt");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_perf_audit_log_created_at" ON "audit_log" ("createdAt");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_perf_receipts_order" ON "payment_receipts" ("orderId");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_perf_receipts_booking" ON "payment_receipts" ("bookingId");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_perf_receipts_confirmed_at" ON "payment_receipts" ("confirmedAt");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_perf_ad_payments_paid_at" ON "ad_payments" ("paidAt");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_perf_deliveries_courier_created" ON "deliveries" ("courierId", "createdAt");
