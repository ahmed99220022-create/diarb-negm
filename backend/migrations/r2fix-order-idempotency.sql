-- ============================================================================
-- R2-OBS-DOUBLE-SUBMIT — order purchase-intent idempotency key
-- ============================================================================
-- POST /orders (and /orders/open-request) accept a client-generated
-- `idempotencyKey`: one key per purchase intent, re-sent verbatim on
-- double-click / retry. The server stores it on the order and replays
-- the ORIGINAL order for the same customer + key instead of creating
-- a duplicate (concurrent submits serialise on an advisory lock in
-- createOrder; this unique index is the database backstop).
--
-- Railway boots with TypeORM `synchronize` (DB_SYNCHRONIZE unset),
-- which adds the column + index itself; this file is the backstop for
-- a DB_SYNCHRONIZE=false deploy. Safe to run repeatedly: IF NOT
-- EXISTS. Existing rows get NULL — Postgres allows many NULLs in a
-- unique index, so legacy/keyless orders never collide. No new
-- table, so no new RLS statement is needed (orders already has RLS).
--
--   psql "$DATABASE_URL" -f backend/migrations/r2fix-order-idempotency.sql
--
-- EMPTY-DB SAFE: guarded on the orders table existing, so the file
-- exits 0 on a database with no schema yet.
SELECT to_regclass('public.orders') IS NOT NULL AS has_orders \gset
\if :has_orders
ALTER TABLE orders ADD COLUMN IF NOT EXISTS "idempotencyKey" varchar;
CREATE UNIQUE INDEX IF NOT EXISTS "IDX_orders_user_idempotency"
  ON orders ("userId", "idempotencyKey");
\endif
