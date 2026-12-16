-- ============================================================================
-- Stored Arabic twins for English-authored content (EN->AR gap,
-- Ahmed 2026-12-16, local only). Content written in English used to
-- store English in both directions, so Arabic-screen viewers saw
-- English. These additive *Ar columns hold the stored Arabic
-- translation (filled on save by src/content-i18n.ts via
-- ContentI18nSubscriber, dictionary only, no external service, no
-- card) while the English original stays verbatim in its primary
-- field and in *En. Fields whose primary is already *Ar need no
-- twin. No new table; RLS re-asserted on every touched table (no
-- policies, no FORCE); empty-DB safe, idempotent, deletes nothing.
-- ============================================================================
DO $$
DECLARE
  t text;
  cols text[][] := ARRAY[
    ['vendors', 'descriptionAr'], ['vendors', 'hoursAr'],
    ['vendors', 'closedReasonAr'], ['vendors', 'areaAr'],
    ['products', 'descriptionAr'],
    ['delivery_companies', 'nameAr'],
    ['company_tasks', 'descriptionAr'],
    ['news_items', 'titleAr'], ['news_items', 'bodyAr'],
    ['ad_campaigns', 'descriptionAr'], ['ad_campaigns', 'featuresAr'],
    ['departments', 'descriptionAr'],
    ['jobs', 'titleAr'], ['jobs', 'companyNameAr'],
    ['jobs', 'locationAr'], ['jobs', 'typeAr'],
    ['jobs', 'salaryTextAr'], ['jobs', 'descriptionAr'],
    ['jobs', 'specializationAr'],
    ['coupons', 'descriptionAr'],
    ['seeker_profiles', 'titleAr'], ['seeker_profiles', 'specializationAr'],
    ['seeker_profiles', 'experienceAr'],
    ['banners', 'titleAr'], ['banners', 'textAr'],
    ['expense_categories', 'nameAr']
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
  IF to_regclass('public.news_items') IS NOT NULL THEN
    ALTER TABLE public.news_items ALTER COLUMN "bodyAr" TYPE text;
  END IF;
  IF to_regclass('public.banners') IS NOT NULL THEN
    ALTER TABLE public.banners ALTER COLUMN "textAr" TYPE text;
  END IF;
  IF to_regclass('public.ad_campaigns') IS NOT NULL THEN
    ALTER TABLE public.ad_campaigns
      ALTER COLUMN "descriptionAr" TYPE text,
      ALTER COLUMN "featuresAr" TYPE text;
  END IF;
END $$;
