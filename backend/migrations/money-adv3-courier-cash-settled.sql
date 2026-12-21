-- Money-adversarial-3 P2-6: vendor confirmation that the courier
-- handed over door cash (split_cash balance / COD total), so the
-- courier statement debt can clear. Column only — no new table,
-- RLS on orders already enabled.
ALTER TABLE IF EXISTS public.orders
  ADD COLUMN IF NOT EXISTS "courierCashSettledAt" timestamptz;
