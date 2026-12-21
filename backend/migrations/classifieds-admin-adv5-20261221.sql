-- Classifieds + admin/reports adv5 fixes (2026-12-21).
-- Idempotent, empty-DB safe (guarded on table existence).
-- New table job_application_attempts enables RLS in THIS file
-- (AGENTS.md rule); every touched table re-asserts RLS.
DO $$
BEGIN
  -- Jobs/applications/seekers long text (DTOs allow 2000-5000 chars;
  -- varchar(255) 500'd) + job close/expiry + seeker expiry.
  IF to_regclass('public.jobs') IS NOT NULL THEN
    ALTER TABLE public.jobs
      ALTER COLUMN description TYPE text,
      ADD COLUMN IF NOT EXISTS status varchar NOT NULL DEFAULT 'open',
      ADD COLUMN IF NOT EXISTS "expiresAt" timestamptz,
      ADD COLUMN IF NOT EXISTS "closedAt" timestamptz;
    IF EXISTS (SELECT 1 FROM information_schema.columns
                WHERE table_schema='public' AND table_name='jobs'
                  AND column_name='descriptionEn') THEN
      ALTER TABLE public.jobs ALTER COLUMN "descriptionEn" TYPE text;
    END IF;
    IF EXISTS (SELECT 1 FROM information_schema.columns
                WHERE table_schema='public' AND table_name='jobs'
                  AND column_name='descriptionAr') THEN
      ALTER TABLE public.jobs ALTER COLUMN "descriptionAr" TYPE text;
    END IF;
    ALTER TABLE public.jobs ENABLE ROW LEVEL SECURITY;
  END IF;

  IF to_regclass('public.job_applications') IS NOT NULL THEN
    ALTER TABLE public.job_applications
      ALTER COLUMN notes TYPE text,
      ALTER COLUMN summary TYPE text;
    ALTER TABLE public.job_applications ENABLE ROW LEVEL SECURITY;
  END IF;

  IF to_regclass('public.seeker_profiles') IS NOT NULL THEN
    ALTER TABLE public.seeker_profiles
      ALTER COLUMN experience TYPE text,
      ALTER COLUMN notes TYPE text,
      ADD COLUMN IF NOT EXISTS "expiresAt" timestamptz;
    IF EXISTS (SELECT 1 FROM information_schema.columns
                WHERE table_schema='public' AND table_name='seeker_profiles'
                  AND column_name='experienceEn') THEN
      ALTER TABLE public.seeker_profiles ALTER COLUMN "experienceEn" TYPE text;
    END IF;
    IF EXISTS (SELECT 1 FROM information_schema.columns
                WHERE table_schema='public' AND table_name='seeker_profiles'
                  AND column_name='experienceAr') THEN
      ALTER TABLE public.seeker_profiles ALTER COLUMN "experienceAr" TYPE text;
    END IF;
    -- Legacy profiles get the same 90-day listing window from their
    -- last save; re-saving renews. Nothing is deleted.
    UPDATE public.seeker_profiles
       SET "expiresAt" = "updatedAt" + interval '90 days'
     WHERE "expiresAt" IS NULL;
    ALTER TABLE public.seeker_profiles ENABLE ROW LEVEL SECURITY;
  END IF;

  -- Application-attempt ledger (20/day cap counts attempts, so
  -- withdraw+reapply no longer erases them).
  CREATE TABLE IF NOT EXISTS public.job_application_attempts (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    "userId" varchar NOT NULL,
    "jobId" varchar NOT NULL,
    "createdAt" timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS "IDX_job_application_attempts_user_created"
    ON public.job_application_attempts ("userId", "createdAt");
  CREATE INDEX IF NOT EXISTS "IDX_job_application_attempts_user_job_created"
    ON public.job_application_attempts ("userId", "jobId", "createdAt");
  ALTER TABLE public.job_application_attempts ENABLE ROW LEVEL SECURITY;
  REVOKE ALL ON public.job_application_attempts FROM PUBLIC;
  DO $adv8revoke$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
      EXECUTE 'REVOKE ALL ON public.job_application_attempts FROM anon';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
      EXECUTE 'REVOKE ALL ON public.job_application_attempts FROM authenticated';
    END IF;
  END $adv8revoke$;

  -- Ad review note long text.
  IF to_regclass('public.ad_campaigns') IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM information_schema.columns
                WHERE table_schema='public' AND table_name='ad_campaigns'
                  AND column_name='reviewNote') THEN
      ALTER TABLE public.ad_campaigns ALTER COLUMN "reviewNote" TYPE text;
    END IF;
    ALTER TABLE public.ad_campaigns ENABLE ROW LEVEL SECURITY;
  END IF;

  -- Report numbers unique. Duplicates (minted by the old count+101
  -- race) are reported by NOTICE and left for the owner; the app
  -- now mints under an advisory lock from MAX(no).
  IF to_regclass('public.user_reports') IS NOT NULL THEN
    IF EXISTS (
      SELECT 1 FROM public.user_reports
       WHERE no IS NOT NULL
       GROUP BY no HAVING count(*) > 1
    ) THEN
      RAISE NOTICE 'classifieds-admin-adv5: duplicate user_reports.no exist; unique index NOT created — owner must resolve duplicates first';
    ELSE
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_reports_no"
        ON public.user_reports (no);
    END IF;
    ALTER TABLE public.user_reports ENABLE ROW LEVEL SECURITY;
  END IF;

  -- Delivery-fee place names: normalize stored spacing, then a
  -- unique index on the normalized name when no duplicates remain
  -- (NOTICE + skip otherwise; never merges price rows silently).
  IF to_regclass('public.delivery_fees') IS NOT NULL THEN
    UPDATE public.delivery_fees
       SET "placeName" = regexp_replace(btrim("placeName"), '\s+', ' ', 'g')
     WHERE "placeName" IS NOT NULL
       AND "placeName" <> regexp_replace(btrim("placeName"), '\s+', ' ', 'g');
    IF EXISTS (
      SELECT 1 FROM public.delivery_fees
       WHERE "placeName" IS NOT NULL
       GROUP BY "placeName" HAVING count(*) > 1
    ) THEN
      RAISE NOTICE 'classifieds-admin-adv5: duplicate delivery_fees.placeName exist; unique index NOT created — owner must resolve duplicates first';
    END IF;
    -- (placeName already carries the entity's unique index; the
    -- normalization above is what makes it bite on spacing twins.)
    ALTER TABLE public.delivery_fees ENABLE ROW LEVEL SECURITY;
  END IF;
END $$;
