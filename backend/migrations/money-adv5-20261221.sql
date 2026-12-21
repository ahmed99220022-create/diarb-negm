-- Money-adversarial-5 (2026-12-21): coupon identity + floor snapshot
-- on orders (P2-1/P2-4). No new table (orders keeps its RLS); the
-- deny-all sweep later in the chain re-asserts it. Idempotent.
ALTER TABLE IF EXISTS orders
  ADD COLUMN IF NOT EXISTS "couponId" uuid;
ALTER TABLE IF EXISTS orders
  ADD COLUMN IF NOT EXISTS "couponMinSubtotal" numeric(10,2);
CREATE INDEX IF NOT EXISTS idx_orders_coupon_id
  ON orders ("couponId") WHERE "couponId" IS NOT NULL;
