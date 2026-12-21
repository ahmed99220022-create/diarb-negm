-- Coverage1 (2026-12-21): banner campaign window/link/idempotency +
-- recurring-order create idempotency. Columns + partial unique
-- indexes only; NO new table. RLS re-asserted on both touched
-- tables (deny-all sweep after this file covers them too).
ALTER TABLE IF EXISTS banners
  ADD COLUMN IF NOT EXISTS "startsAt" timestamptz;
ALTER TABLE IF EXISTS banners
  ADD COLUMN IF NOT EXISTS "endsAt" timestamptz;
ALTER TABLE IF EXISTS banners
  ADD COLUMN IF NOT EXISTS "linkUrl" varchar(2048);
ALTER TABLE IF EXISTS banners
  ADD COLUMN IF NOT EXISTS "idempotencyKey" varchar(128);
CREATE UNIQUE INDEX IF NOT EXISTS "IDX_banners_idempotency_key"
  ON banners ("idempotencyKey")
  WHERE "idempotencyKey" IS NOT NULL;
ALTER TABLE IF EXISTS banners ENABLE ROW LEVEL SECURITY;

ALTER TABLE IF EXISTS recurring_orders
  ADD COLUMN IF NOT EXISTS "idempotencyKey" varchar(128);
CREATE UNIQUE INDEX IF NOT EXISTS "IDX_recurring_orders_user_idempotency"
  ON recurring_orders ("userId", "idempotencyKey")
  WHERE "idempotencyKey" IS NOT NULL;
ALTER TABLE IF EXISTS recurring_orders ENABLE ROW LEVEL SECURITY;
