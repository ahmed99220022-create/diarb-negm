-- sections7 proof (2026-12-21): ADV7 P2-S1/P2-N6 write status
-- 'expired' on service_requests and viewing_requests, but the
-- coverage-db CHECK constraints predate that value, so the lazy
-- expiry UPDATE failed closed (silently caught in create) and
-- stale rows never flipped. Replace both constraints with the
-- full status union incl. 'expired'. coverage-db-convergent.sql
-- carries the same lists for fresh/synchronize-dropped schemas.
-- No new table; RLS unchanged (existing tables). Idempotent:
-- drops and re-adds the named constraints; empty-DB safe.
DO $$
BEGIN
  IF to_regclass('public.service_requests') IS NOT NULL THEN
    ALTER TABLE public.service_requests
      DROP CONSTRAINT IF EXISTS "CK_cov_service_requests_status";
    ALTER TABLE public.service_requests
      ADD CONSTRAINT "CK_cov_service_requests_status"
      CHECK ("status" IS NULL OR "status" IN
        ('open','accepted','assigned','confirmed','done','cancelled','expired'))
      NOT VALID;
  END IF;
  IF to_regclass('public.viewing_requests') IS NOT NULL THEN
    ALTER TABLE public.viewing_requests
      DROP CONSTRAINT IF EXISTS "CK_cov_viewing_requests_status";
    ALTER TABLE public.viewing_requests
      ADD CONSTRAINT "CK_cov_viewing_requests_status"
      CHECK ("status" IS NULL OR "status" IN
        ('pending','confirmed','cancelled','rejected','expired'))
      NOT VALID;
  END IF;
  IF to_regclass('public.service_requests') IS NOT NULL THEN
    ALTER TABLE public.service_requests ENABLE ROW LEVEL SECURITY;
  END IF;
  IF to_regclass('public.viewing_requests') IS NOT NULL THEN
    ALTER TABLE public.viewing_requests ENABLE ROW LEVEL SECURITY;
  END IF;
END $$;
