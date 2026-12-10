-- ============================================================================
-- R3-D503 — order idempotency content fingerprint
-- ============================================================================
-- Same customer + same idempotencyKey + DIFFERENT content (items /
-- address / note / coupon / payment method / phone) must be an
-- Arabic 409, not a silent replay of the original order. The server
-- stores a SHA-256 fingerprint of the canonical purchase content
-- (backend/src/order-idempotency.ts) on the order at creation and
-- compares it on every key reuse. NULL = legacy/keyless order
-- (stored fields are compared instead).
--
-- Railway boots with TypeORM `synchronize` (DB_SYNCHRONIZE unset),
-- which adds the column itself; this file is the backstop for a
-- DB_SYNCHRONIZE=false deploy. Safe to run repeatedly: IF NOT
-- EXISTS. No new table, so no new RLS statement is needed (orders
-- already has RLS).
--
--   psql "$DATABASE_URL" -f backend/migrations/r3fix-order-idempotency-fingerprint.sql
--
-- EMPTY-DB SAFE: guarded on the orders table existing, so the file
-- exits 0 on a database with no schema yet.
SELECT to_regclass('public.orders') IS NOT NULL AS has_orders \gset
\if :has_orders
ALTER TABLE orders ADD COLUMN IF NOT EXISTS "idempotencyFingerprint" varchar(64);
\endif
