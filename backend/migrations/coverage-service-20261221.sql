-- Coverage-service fix (2026-12-21): service-requests/jobs/workflow/
-- global/ops/scale adversarial coverage (0 P0 / 13 P1 / 16 P2).
-- Partial-schema safe (verify-chain fixture, 2026-12-21): each
-- statement touching a pre-existing table is guarded on that
-- table + ALL its columns existing (psql \gset/\if, same pattern
-- as fk-support-indexes.sql) — a minimal table skips instead of
-- failing the chain; production-shaped schemas run everything.
-- P1-3: one booking can back at most ONE service request (partial
-- unique index; pre-existing duplicates, if any, keep the OLDEST
-- link and clear the rest so index creation cannot fail on data).
SELECT (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='service_requests' AND column_name IN ('id', 'bookingId', 'createdAt')) = 3 AS covsvc_1 \gset
\if :covsvc_1
UPDATE service_requests sr SET "bookingId" = NULL
 WHERE sr."bookingId" IS NOT NULL
   AND EXISTS (SELECT 1 FROM service_requests older
                WHERE older."bookingId" = sr."bookingId"
                  AND (older."createdAt" < sr."createdAt"
                       OR (older."createdAt" = sr."createdAt" AND older.id < sr.id)));
CREATE UNIQUE INDEX IF NOT EXISTS "UQ_service_requests_booking"
  ON service_requests ("bookingId") WHERE "bookingId" IS NOT NULL;
\endif
-- P2-5: job-application idempotency key + partial unique index.
SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='job_applications' AND column_name='userId') AS covsvc_2 \gset
\if :covsvc_2
ALTER TABLE IF EXISTS job_applications
  ADD COLUMN IF NOT EXISTS "idempotencyKey" varchar;
CREATE UNIQUE INDEX IF NOT EXISTS "UQ_job_applications_user_idempotency"
  ON job_applications ("userId", "idempotencyKey")
  WHERE "idempotencyKey" IS NOT NULL;
\endif
-- P1-8: recruiter attribution history (new table => RLS in-file).
CREATE TABLE IF NOT EXISTS vendor_recruiter_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "vendorId" uuid NOT NULL,
  "employeeId" uuid,
  "effectiveFrom" timestamptz NOT NULL DEFAULT now(),
  "effectiveTo" timestamptz,
  "createdById" uuid,
  "createdAt" timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE vendor_recruiter_history ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.vendor_recruiter_history FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON public.vendor_recruiter_history FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON public.vendor_recruiter_history FROM authenticated';
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS "IDX_vendor_recruiter_history_vendor_from"
  ON vendor_recruiter_history ("vendorId", "effectiveFrom");
CREATE INDEX IF NOT EXISTS "IDX_vendor_recruiter_history_employee"
  ON vendor_recruiter_history ("employeeId");
-- Backfill: current recruiter is effective from the vendor's
-- creation (best available truth; past reassignments before this
-- migration were never recorded and cannot be reconstructed).
SELECT (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='vendors' AND column_name IN ('id', 'recruitedByEmployeeId', 'createdAt')) = 3 AS covsvc_3 \gset
\if :covsvc_3
INSERT INTO vendor_recruiter_history ("vendorId", "employeeId", "effectiveFrom")
SELECT v.id, v."recruitedByEmployeeId"::uuid, v."createdAt"
  FROM vendors v
 WHERE v."recruitedByEmployeeId" IS NOT NULL
   AND v."recruitedByEmployeeId" ~ '^[0-9a-fA-F-]{36}$'
   AND NOT EXISTS (SELECT 1 FROM vendor_recruiter_history h
                    WHERE h."vendorId"::text = v.id::text AND h."effectiveTo" IS NULL);
\endif
-- P1-13: scheduler leader fencing tokens (new table => RLS in-file).
CREATE TABLE IF NOT EXISTS scheduler_fencing_tokens (
  name varchar PRIMARY KEY,
  token bigint NOT NULL DEFAULT 0,
  "updatedAt" timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE scheduler_fencing_tokens ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.scheduler_fencing_tokens FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON public.scheduler_fencing_tokens FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON public.scheduler_fencing_tokens FROM authenticated';
  END IF;
END $$;
