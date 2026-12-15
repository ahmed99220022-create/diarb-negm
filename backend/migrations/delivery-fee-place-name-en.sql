-- ============================================================================
-- Delivery place name in English (Ahmed 2026-12-15, local only).
-- The owner adds a delivery area in Arabic with its price; the English
-- version must show it in English automatically. placeNameEn is filled
-- on save by src/place-name-en.ts (known-place dictionary + generic
-- words + transliteration) and stays owner-editable. This file only
-- adds the column and backfills the seeded known places; any other
-- existing row is filled on its next save (NULL until then, the UI
-- falls back to the Arabic name — never a blank).
-- Additive only, no new table. RLS re-asserted on delivery_fees
-- (no policies, no FORCE — standing posture; deny-all sweep follows).
-- Empty-DB safe, idempotent.
-- ============================================================================
DO $$
BEGIN
  IF to_regclass('public.delivery_fees') IS NOT NULL THEN
    ALTER TABLE public.delivery_fees
      ADD COLUMN IF NOT EXISTS "placeNameEn" varchar;
    UPDATE public.delivery_fees SET "placeNameEn" = CASE "placeName"
      WHEN 'ديرب نجم' THEN 'Diarb Negm'
      WHEN 'داخل مدينة ديرب نجم' THEN 'Inside Diarb Negm City'
      WHEN 'صفط زريق' THEN 'Saft Zureiq'
      WHEN 'صفط زريق والقرى القريبة' THEN 'Saft Zureiq and Nearby Villages'
      WHEN 'بهنيا' THEN 'Bahnia'
      WHEN 'المناحريت' THEN 'Al-Manahrit'
      WHEN 'طحا المرج' THEN 'Taha Al-Marj'
      WHEN 'العصايد' THEN 'Al-Asayed'
      WHEN 'القرى البعيدة (بهنيا — المناحريت — طحا المرج — العصايد)'
        THEN 'Far Villages (Bahnia — Al-Manahrit — Taha Al-Marj — Al-Asayed)'
      WHEN 'عزبة / تجمع سكني بعيد' THEN 'Hamlet / Far Residential Area'
      ELSE "placeNameEn" END
     WHERE "placeNameEn" IS NULL;
    ALTER TABLE public.delivery_fees ENABLE ROW LEVEL SECURITY;
  END IF;
END $$;
