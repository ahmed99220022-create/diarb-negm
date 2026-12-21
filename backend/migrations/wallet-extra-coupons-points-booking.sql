-- Wallet-extra adversarial fixes (2026-12-21): coupon usage caps +
-- DIARB10 seed tombstone + points idempotency per user + booking
-- wallet credit. No new table (coupons/bookings/points_ledger_entries
-- already carry RLS from their creating migrations; the deny-all
-- sweep later in the chain re-asserts it). Idempotent.
--
-- P1-2: coupon caps. NULL = unlimited (explicit owner choice).
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS "maxUses" int;
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS "maxUsesPerUser" int;
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS "minSubtotal" numeric(10,2);
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS "firstOrderOnly" boolean NOT NULL DEFAULT false;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'coupons_caps_check') THEN
    ALTER TABLE coupons ADD CONSTRAINT coupons_caps_check CHECK (
      ("maxUses" IS NULL OR "maxUses" > 0)
      AND ("maxUsesPerUser" IS NULL OR "maxUsesPerUser" > 0)
      AND ("minSubtotal" IS NULL OR "minSubtotal" >= 0));
  END IF;
END $$;
-- DIARB10 was always advertised «خصم 10% على أول طلب»: make the
-- promise real on the existing row (once per customer, first order
-- only) without touching a cap the owner may already have set.
UPDATE coupons
   SET "firstOrderOnly" = true,
       "maxUsesPerUser" = COALESCE("maxUsesPerUser", 1)
 WHERE code = 'DIARB10';

-- P1-1: seed tombstone. The boot heal used to resurrect DIARB10
-- after the owner deleted/renamed it. Record that the seed decision
-- was already taken for this database; healCouponsSeed only seeds a
-- database with NO marker (fresh install) and then writes the marker.
-- app_config may not exist yet on an empty DB (synchronize creates
-- it) — guard like r2-forms-coupons guards orders.
SELECT to_regclass('public.app_config') IS NOT NULL AS has_app_config \gset
\if :has_app_config
INSERT INTO app_config (key, value, description)
SELECT 'coupons_seed_diarb10_v1', '{"seeded":true}'::jsonb,
       'DIARB10 seed already decided — deleting/renaming it is final'
WHERE NOT EXISTS (SELECT 1 FROM app_config WHERE key = 'coupons_seed_diarb10_v1');
\endif

-- P2-7: points idempotency unique per user, not globally. The old
-- global unique was an unnamed column constraint (points-ledger.sql
-- inline UNIQUE); drop it by lookup, add the composite unique.
-- Points stay OFF/hidden owner-only — this only fixes the foundation.
SELECT to_regclass('public.points_ledger_entries') IS NOT NULL AS has_points \gset
\if :has_points
DO $$
DECLARE c text;
BEGIN
  SELECT conname INTO c FROM pg_constraint
   WHERE conrelid = 'points_ledger_entries'::regclass
     AND contype = 'u'
     AND pg_get_constraintdef(oid) = 'UNIQUE ("idempotencyKey")';
  IF c IS NOT NULL THEN
    EXECUTE format('ALTER TABLE points_ledger_entries DROP CONSTRAINT %I', c);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'UQ_points_ledger_user_idempotency') THEN
    ALTER TABLE points_ledger_entries
      ADD CONSTRAINT "UQ_points_ledger_user_idempotency" UNIQUE ("userId", "idempotencyKey");
  END IF;
END $$;
\endif

-- P2-4: refund-wallet credit can be spent on a booking, not only an
-- order. bookings may not exist yet on an empty DB.
SELECT to_regclass('public.bookings') IS NOT NULL AS has_bookings \gset
\if :has_bookings
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS "walletCreditApplied" numeric(10,2) NOT NULL DEFAULT 0;
\endif

-- P1-4: coupon terms snapshot on the order for partial-accept
-- re-pricing (orders may not exist yet on an empty DB).
SELECT to_regclass('public.orders') IS NOT NULL AS has_orders \gset
\if :has_orders
ALTER TABLE orders ADD COLUMN IF NOT EXISTS "couponType" varchar;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS "couponValue" numeric(10,2);
\endif

-- P2-4 (cont.): booking link on wallet spends + one spend/reversal
-- per (booking, refund request), mirroring the order indexes.
SELECT to_regclass('public.wallet_ledger') IS NOT NULL AS has_wallet_ledger \gset
\if :has_wallet_ledger
ALTER TABLE wallet_ledger ADD COLUMN IF NOT EXISTS "bookingId" varchar;
CREATE UNIQUE INDEX IF NOT EXISTS "UQ_wallet_ledger_booking_spend"
  ON wallet_ledger ("bookingId", "refundRequestId")
  WHERE "kind" = 'wallet_spend' AND "bookingId" IS NOT NULL AND "refundRequestId" IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "UQ_wallet_ledger_booking_reversal"
  ON wallet_ledger ("bookingId", "refundRequestId")
  WHERE "kind" = 'spend_reversal' AND "bookingId" IS NOT NULL AND "refundRequestId" IS NOT NULL;
\endif
