-- Food/restaurants extra audit fixes (2026-12-21, F-04/F-08/F-14/F-15).
-- Columns only (no new table, so no new RLS statement needed).
-- Idempotent + empty-DB safe (IF EXISTS / IF NOT EXISTS throughout),
-- matching house style: TypeORM synchronize also adds these, this file
-- is the explicit production path.
ALTER TABLE IF EXISTS products
  ADD COLUMN IF NOT EXISTS "menuSection" varchar(80),
  ADD COLUMN IF NOT EXISTS "sortOrder" integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "sizePrices" jsonb,
  ADD COLUMN IF NOT EXISTS extras jsonb,
  ADD COLUMN IF NOT EXISTS "expiryDate" date,
  ADD COLUMN IF NOT EXISTS "batchCode" varchar(80);
ALTER TABLE IF EXISTS bookable_resources
  ADD COLUMN IF NOT EXISTS seats integer,
  ADD COLUMN IF NOT EXISTS "maxBookingHours" integer;
ALTER TABLE IF EXISTS bookings
  ADD COLUMN IF NOT EXISTS guests integer;
-- Fractional kilo/liter stock + order quantities (F-14).
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'products' AND column_name = 'stock'
      AND data_type <> 'numeric'
  ) THEN
    ALTER TABLE products ALTER COLUMN stock TYPE numeric(12,3);
  END IF;
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'order_items' AND column_name = 'quantity'
      AND data_type <> 'numeric'
  ) THEN
    ALTER TABLE order_items ALTER COLUMN quantity TYPE numeric(12,3);
  END IF;
END $$;
