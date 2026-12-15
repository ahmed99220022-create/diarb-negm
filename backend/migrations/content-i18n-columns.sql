-- ============================================================================
-- Content auto-translation columns (Ahmed 2026-12-15, local only).
-- Anyone adding products/services/activities/classifieds/jobs/events
-- in Arabic or English: the app shows it in the viewer's screen
-- language. English fields are filled on save by
-- src/content-i18n.ts (dictionary + transliteration, no external
-- service, no card) via ContentI18nSubscriber, and stay editable by
-- the content owner. Original text is preserved in its own field.
-- Additive only, no new table. RLS re-asserted on every touched
-- table (no policies, no FORCE — standing posture; the deny-all
-- sweep follows in the chain). Empty-DB safe, idempotent.
-- ============================================================================
DO $$
DECLARE
  t text;
  cols text[][] := ARRAY[
    ['vendors', 'descriptionEn'], ['vendors', 'hoursEn'],
    ['vendors', 'closedReasonEn'], ['vendors', 'areaEn'],
    ['products', 'nameEn'], ['products', 'descriptionEn'],
    ['bookable_resources', 'nameEn'],
    ['delivery_companies', 'nameEn'],
    ['subscription_plans', 'nameEn'],
    ['company_tasks', 'titleEn'], ['company_tasks', 'descriptionEn'],
    ['news_items', 'titleEn'], ['news_items', 'bodyEn'],
    ['ad_campaigns', 'titleEn'], ['ad_campaigns', 'descriptionEn'],
    ['ad_campaigns', 'featuresEn'],
    ['departments', 'nameEn'], ['departments', 'descriptionEn'],
    ['jobs', 'titleEn'], ['jobs', 'companyNameEn'],
    ['jobs', 'locationEn'], ['jobs', 'typeEn'],
    ['jobs', 'salaryTextEn'], ['jobs', 'descriptionEn'],
    ['jobs', 'specializationEn'],
    ['coupons', 'descriptionEn'],
    ['seeker_profiles', 'titleEn'], ['seeker_profiles', 'specializationEn'],
    ['seeker_profiles', 'experienceEn'],
    ['banners', 'titleEn'], ['banners', 'textEn'],
    ['expense_categories', 'nameEn']
  ];
  i int;
BEGIN
  FOR i IN 1 .. array_length(cols, 1) LOOP
    t := cols[i][1];
    IF to_regclass('public.' || t) IS NOT NULL THEN
      EXECUTE format(
        'ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS %I varchar',
        t, cols[i][2]);
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    END IF;
  END LOOP;
  -- body/text/features translations keep the text type of the original.
  IF to_regclass('public.news_items') IS NOT NULL THEN
    ALTER TABLE public.news_items
      ALTER COLUMN "bodyEn" TYPE text;
  END IF;
  IF to_regclass('public.banners') IS NOT NULL THEN
    ALTER TABLE public.banners
      ALTER COLUMN "textEn" TYPE text;
  END IF;
  IF to_regclass('public.ad_campaigns') IS NOT NULL THEN
    ALTER TABLE public.ad_campaigns
      ALTER COLUMN "descriptionEn" TYPE text,
      ALTER COLUMN "featuresEn" TYPE text;
  END IF;
END $$;
