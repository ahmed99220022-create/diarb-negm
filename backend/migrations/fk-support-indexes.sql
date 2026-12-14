-- fk-support-indexes.sql — chain file 47 (Task E audit 2026-12-14).
--
-- Six FK columns had no supporting index, so every parent DELETE /
-- PK UPDATE seq-scanned the child table (and the SET NULL / CASCADE
-- action had to find its rows the slow way):
--   recurring_order_drafts."confirmedOrderId"  (FK_dbh_..._confirmedOrderId)
--   platform_costs."categoryId"                (FK_dbh_..._categoryId)
--   delivery_companies."ownerUserId"           (FK_dbh_..._ownerUserId)
--   recurring_orders."addressId"               (FK_dbh_..._addressId)
--   recurring_reminder_alerts."categoryId"     (FK_dbh_..._categoryId)
--   auth_refresh_tokens."replacedById"         (FK_dbh_..._replacedById,
--                                               added with the auth FKs)
-- Names match the @Index declarations in src/entities.ts exactly,
-- so a synchronize boot and this file converge on the same objects
-- (SQL-only indexes are dropped by synchronize — verified
-- 2026-12-12 — hence the entity declarations are the source of
-- truth and this file is the synchronize-off backstop).
-- CONCURRENTLY: never run inside a transaction block.
-- Idempotent + empty-DB safe (table+column guarded). No new tables,
-- so no RLS statement is needed (AGENTS.md rule is for new tables;
-- every table below already has RLS from the chain-end sweep).

SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='recurring_order_drafts' AND column_name='confirmedOrderId') AS fksi_drafts \gset
\if :fksi_drafts
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_dbh_drafts_confirmed_order" ON "recurring_order_drafts" ("confirmedOrderId");
\endif
SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='platform_costs' AND column_name='categoryId') AS fksi_costs \gset
\if :fksi_costs
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_dbh_platform_costs_category" ON "platform_costs" ("categoryId");
\endif
SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='delivery_companies' AND column_name='ownerUserId') AS fksi_companies \gset
\if :fksi_companies
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_dbh_delivery_companies_owner" ON "delivery_companies" ("ownerUserId");
\endif
SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='recurring_orders' AND column_name='addressId') AS fksi_rorders \gset
\if :fksi_rorders
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_dbh_recurring_orders_address" ON "recurring_orders" ("addressId");
\endif
SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='recurring_reminder_alerts' AND column_name='categoryId') AS fksi_alerts \gset
\if :fksi_alerts
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_dbh_recurring_reminder_category" ON "recurring_reminder_alerts" ("categoryId");
\endif
SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='auth_refresh_tokens' AND column_name='replacedById') AS fksi_refresh \gset
\if :fksi_refresh
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_auth_refresh_replaced_by" ON "auth_refresh_tokens" ("replacedById");
\endif
