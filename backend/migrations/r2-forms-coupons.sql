-- ============================================================================
-- Fix round 2 (D7) — server-side coupons + order discount columns
-- ============================================================================
-- Railway boots with TypeORM `synchronize` (DB_SYNCHRONIZE unset),
-- which creates the table / columns itself; this file is the backstop
-- for a DB_SYNCHRONIZE=false deploy (VPS path) and for any environment
-- where synchronize is off.
--
-- Safe to run repeatedly: IF NOT EXISTS / unique index guarded.
-- Existing orders get discount 0 / couponCode NULL, which is exactly
-- what the presenters already treat as "no coupon".
--
-- EMPTY-DB SAFE (finish-32): the coupons table + DIARB10 seed work on
-- a database with no schema yet; only the orders ALTERs are guarded on
-- the orders table existing. NOTE: the coupons id default needs
-- uuid_generate_v4() — provided by pgcrypto or by the uuid shim the
-- harness creates per database (see run-all-final.sh mkdb); the app
-- itself needs the same function for every uuid PK, so this is not a
-- new requirement.
--
--   psql "$DATABASE_URL" -f backend/migrations/r2-forms-coupons.sql
CREATE TABLE IF NOT EXISTS coupons (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  code varchar NOT NULL,
  type varchar NOT NULL CHECK (type IN ('pct', 'fixed')),
  value numeric(10,2) NOT NULL,
  description varchar,
  active boolean NOT NULL DEFAULT true,
  "vendorId" varchar,
  "expiresAt" timestamptz,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "IDX_coupons_code_unique" ON coupons (code);
CREATE INDEX IF NOT EXISTS "IDX_coupons_vendorId" ON coupons ("vendorId");

-- The DIARB10 seed the boot heal also guarantees (keeps the coupon
-- customers already know working on a synchronize-off deploy too).
INSERT INTO coupons (code, type, value, description, active)
SELECT 'DIARB10', 'pct', 10, 'خصم 10% على أول طلب', true
WHERE NOT EXISTS (SELECT 1 FROM coupons WHERE code = 'DIARB10');

SELECT to_regclass('public.orders') IS NOT NULL AS has_orders \gset
\if :has_orders
ALTER TABLE orders ADD COLUMN IF NOT EXISTS discount numeric(10,2) NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS "couponCode" varchar;
\endif
