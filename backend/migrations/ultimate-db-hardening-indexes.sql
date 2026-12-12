-- ultimate-db-hardening-indexes.sql — FK-lookup indexes for columns
-- that had none (delete cascades / joins seq-scanned). Names match
-- the @Index declarations in src/entities.ts exactly, so a
-- synchronize boot and this file converge on the same objects
-- (SQL-only indexes are dropped by synchronize — verified
-- 2026-12-12 — hence the entity declarations are the source of
-- truth and this file is the synchronize-off backstop).
-- CONCURRENTLY: never run inside a transaction block.
-- Idempotent + empty-DB safe (table+column guarded). No new tables.

SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='users' AND column_name='scopeVendorId') AS dbh_u \gset
\if :dbh_u
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_dbh_users_scope_vendor" ON "users" ("scopeVendorId");
\endif
SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='order_items' AND column_name='productId') AS dbh_oi \gset
\if :dbh_oi
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_dbh_order_items_product" ON "order_items" ("productId");
\endif
SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='favorites' AND column_name='targetType') AS dbh_fav \gset
\if :dbh_fav
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_dbh_favorites_target" ON "favorites" ("targetType", "targetId");
\endif
SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='support_tickets' AND column_name='bookingId') AS dbh_tix \gset
\if :dbh_tix
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_dbh_tickets_booking" ON "support_tickets" ("bookingId");
\endif
SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='service_requests' AND column_name='vendorId') AS dbh_sr \gset
\if :dbh_sr
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_dbh_service_requests_vendor" ON "service_requests" ("vendorId");
\endif
SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='recurring_order_drafts' AND column_name='vendorId') AS dbh_dr \gset
\if :dbh_dr
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_dbh_drafts_vendor" ON "recurring_order_drafts" ("vendorId");
\endif
SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='recurring_expense_generations' AND column_name='costId') AS dbh_gen \gset
\if :dbh_gen
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_dbh_generations_cost" ON "recurring_expense_generations" ("costId");
\endif
