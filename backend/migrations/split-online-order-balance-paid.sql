-- Split-online second receipt (orders): record how/when the
-- remaining online balance was collected. Additive, idempotent.
ALTER TABLE IF EXISTS orders ADD COLUMN IF NOT EXISTS "balancePaidMethod" varchar;
ALTER TABLE IF EXISTS orders ADD COLUMN IF NOT EXISTS "balancePaidAt" timestamptz;
ALTER TABLE IF EXISTS orders ENABLE ROW LEVEL SECURITY;
