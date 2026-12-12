-- Audit-arch2 (2026-12-12): second hot-path index pass. These FK-ish
-- lookup columns had no index (seq scan per read/delete as tables
-- grow): users by custom role, vendor booking list OR-legs
-- (resourceId/productId — the partial field-only unique index
-- cannot serve general queries), subscriptions by plan (plan-delete
-- reference count), delivery fees by zone, payment confirmations
-- by order (admin cascade delete). Same explicit names in
-- src/entities.ts so synchronize and this file converge.
-- No new tables — RLS posture unchanged (rls.ts re-asserts at boot).
-- Run on live BEFORE deploying the code, CONCURRENTLY, so a
-- synchronize boot never builds them under a write lock.
-- Idempotent, empty-DB safe, and partial-schema safe: each index
-- is guarded on BOTH table and column existing (verify-chain
-- fixture tables are intentionally minimal).
-- Never run inside a transaction block (CONCURRENTLY forbids it).

SELECT EXISTS (SELECT 1 FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'users'
    AND column_name = 'customRoleId') AS arch2_has_users_role \gset
\if :arch2_has_users_role
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_arch2_users_custom_role" ON "users" ("customRoleId");
\endif

SELECT EXISTS (SELECT 1 FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'bookings'
    AND column_name = 'resourceId') AS arch2_has_bookings_resource \gset
\if :arch2_has_bookings_resource
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_arch2_bookings_resource" ON "bookings" ("resourceId");
\endif

SELECT EXISTS (SELECT 1 FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'bookings'
    AND column_name = 'productId') AS arch2_has_bookings_product \gset
\if :arch2_has_bookings_product
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_arch2_bookings_product" ON "bookings" ("productId");
\endif

SELECT EXISTS (SELECT 1 FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'subscriptions'
    AND column_name = 'planId') AS arch2_has_subs_plan \gset
\if :arch2_has_subs_plan
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_arch2_subscriptions_plan" ON "subscriptions" ("planId");
\endif

SELECT EXISTS (SELECT 1 FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'delivery_fees'
    AND column_name = 'zoneId') AS arch2_has_fees_zone \gset
\if :arch2_has_fees_zone
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_arch2_delivery_fees_zone" ON "delivery_fees" ("zoneId");
\endif

SELECT EXISTS (SELECT 1 FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'payment_confirmations'
    AND column_name = 'orderId') AS arch2_has_pc_order \gset
\if :arch2_has_pc_order
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_arch2_payment_confirmations_order" ON "payment_confirmations" ("orderId");
\endif
