-- News/events/government adversarial-extra (2026-12-21) P2-3/P2-5:
-- event date/place/expiry + source/cat/location translation columns
-- on news_items. Columns only — no new table; RLS on news_items
-- already enabled (deny-all sweep re-asserts). Empty-DB safe,
-- idempotent, deletes nothing.
ALTER TABLE IF EXISTS public.news_items
  ADD COLUMN IF NOT EXISTS "sourceEn" varchar,
  ADD COLUMN IF NOT EXISTS "sourceAr" varchar,
  ADD COLUMN IF NOT EXISTS "catEn" varchar,
  ADD COLUMN IF NOT EXISTS "catAr" varchar,
  ADD COLUMN IF NOT EXISTS "eventDate" timestamptz,
  ADD COLUMN IF NOT EXISTS "location" varchar,
  ADD COLUMN IF NOT EXISTS "locationEn" varchar,
  ADD COLUMN IF NOT EXISTS "locationAr" varchar,
  ADD COLUMN IF NOT EXISTS "expiresAt" timestamptz;
DO $$
BEGIN
  IF to_regclass('public.news_items') IS NOT NULL THEN
    ALTER TABLE public.news_items ENABLE ROW LEVEL SECURITY;
  END IF;
END $$;
