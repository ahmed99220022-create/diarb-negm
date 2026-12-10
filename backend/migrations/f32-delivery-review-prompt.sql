-- ============================================================================
-- F32 DELIVERY (restored 2026-12-10) — automatic rating prompt
-- ============================================================================
-- orders."reviewSubmittedAt": stamped when the customer submits the
-- vendor review from a delivered order's prompt (once per order).
-- TypeORM synchronize adds the column on boot; this file is the
-- backstop for a DB_SYNCHRONIZE=false deploy. No new table, so no
-- RLS statement is needed here (src/rls.ts covers entity tables).
-- Safe to run repeatedly; guarded for an empty DB.
SELECT to_regclass('public.orders') IS NOT NULL AS has_orders \gset
\if :has_orders
ALTER TABLE orders ADD COLUMN IF NOT EXISTS "reviewSubmittedAt" timestamptz;
\endif
