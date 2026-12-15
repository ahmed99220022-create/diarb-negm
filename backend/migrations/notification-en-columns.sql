-- ============================================================================
-- Notification English columns (EN residue 2026-12-15, local only).
-- Notifications were stored Arabic-only (titleAr/bodyAr), so an
-- English-screen user saw Arabic notifications. Additive nullable
-- titleEn/bodyEn, filled on save by ContentI18nSubscriber
-- (titleAr/bodyAr pairs in src/content-i18n.ts, dictionary +
-- transliteration, no external service, no card). Old rows stay
-- null; frontend falls back to Arabic + DICT. No new table.
-- RLS re-asserted on notifications in this file (no policies, no
-- FORCE — standing posture; deny-all sweep follows in chain).
-- Empty-DB safe, idempotent, deletes nothing.
-- ============================================================================
DO $$
BEGIN
  IF to_regclass('public.notifications') IS NOT NULL THEN
    ALTER TABLE public.notifications
      ADD COLUMN IF NOT EXISTS "titleEn" varchar,
      ADD COLUMN IF NOT EXISTS "bodyEn" text;
    ALTER TABLE public.notifications ENABLE ROW LEVEL SECURITY;
  END IF;
END $$;
