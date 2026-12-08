-- ============================================================================
-- R61 — per-order recipient mobile: orders.deliveryPhone
-- ============================================================================
-- The customer may send each order to a different person, so the
-- recipient number lives on the order itself (POST /orders
-- `deliveryPhone`), NOT on the address. Railway boots with TypeORM
-- `synchronize` (DB_SYNCHRONIZE unset), which adds the column itself;
-- this file is the backstop for a DB_SYNCHRONIZE=false deploy (VPS
-- path) and for any environment where synchronize is off.
--
-- Safe to run repeatedly: IF NOT EXISTS. Existing rows get NULL, which
-- is exactly what the presenters treat as "fall back to the chosen
-- address's phone, then the account phone".
--
--   psql "$DATABASE_URL" -f backend/migrations/r61-order-delivery-phone.sql
--
-- EMPTY-DB SAFE (finish-32): guarded on the orders table existing, so
-- the file exits 0 on a database with no schema yet.
SELECT to_regclass('public.orders') IS NOT NULL AS has_orders \gset
\if :has_orders
ALTER TABLE orders ADD COLUMN IF NOT EXISTS "deliveryPhone" varchar;
\endif
