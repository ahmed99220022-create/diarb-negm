-- Bookings/catalog adv6 (2026-12-21, P2-26): English twin for the
-- product menu section. Idempotent, empty-DB safe (guarded on table
-- existence). No new table; RLS re-asserted on the touched table.
DO $$
BEGIN
  IF to_regclass('public.products') IS NOT NULL THEN
    ALTER TABLE public.products
      ADD COLUMN IF NOT EXISTS "menuSectionEn" varchar;
    ALTER TABLE public.products ENABLE ROW LEVEL SECURITY;
  END IF;
END $$;
