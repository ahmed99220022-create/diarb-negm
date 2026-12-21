-- Coverage-service fix (2026-12-21): service-requests/jobs/workflow/
-- global/ops/scale adversarial coverage (0 P0 / 13 P1 / 16 P2).
-- P1-3: one booking can back at most ONE service request (partial
-- unique index; pre-existing duplicates, if any, keep the OLDEST
-- link and clear the rest so index creation cannot fail on data).
UPDATE service_requests sr SET "bookingId" = NULL
 WHERE sr."bookingId" IS NOT NULL
   AND EXISTS (SELECT 1 FROM service_requests older
                WHERE older."bookingId" = sr."bookingId"
                  AND (older."createdAt" < sr."createdAt"
                       OR (older."createdAt" = sr."createdAt" AND older.id < sr.id)));
CREATE UNIQUE INDEX IF NOT EXISTS "UQ_service_requests_booking"
  ON service_requests ("bookingId") WHERE "bookingId" IS NOT NULL;
-- P2-5: job-application idempotency key + partial unique index.
ALTER TABLE IF EXISTS job_applications
  ADD COLUMN IF NOT EXISTS "idempotencyKey" varchar;
CREATE UNIQUE INDEX IF NOT EXISTS "UQ_job_applications_user_idempotency"
  ON job_applications ("userId", "idempotencyKey")
  WHERE "idempotencyKey" IS NOT NULL;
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
CREATE INDEX IF NOT EXISTS "IDX_vendor_recruiter_history_vendor_from"
  ON vendor_recruiter_history ("vendorId", "effectiveFrom");
CREATE INDEX IF NOT EXISTS "IDX_vendor_recruiter_history_employee"
  ON vendor_recruiter_history ("employeeId");
-- Backfill: current recruiter is effective from the vendor's
-- creation (best available truth; past reassignments before this
-- migration were never recorded and cannot be reconstructed).
INSERT INTO vendor_recruiter_history ("vendorId", "employeeId", "effectiveFrom")
SELECT v.id, v."recruitedByEmployeeId"::uuid, v."createdAt"
  FROM vendors v
 WHERE v."recruitedByEmployeeId" IS NOT NULL
   AND v."recruitedByEmployeeId" ~ '^[0-9a-fA-F-]{36}$'
   AND NOT EXISTS (SELECT 1 FROM vendor_recruiter_history h
                    WHERE h."vendorId"::text = v.id::text AND h."effectiveTo" IS NULL);
-- P1-13: scheduler leader fencing tokens (new table => RLS in-file).
CREATE TABLE IF NOT EXISTS scheduler_fencing_tokens (
  name varchar PRIMARY KEY,
  token bigint NOT NULL DEFAULT 0,
  "updatedAt" timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE scheduler_fencing_tokens ENABLE ROW LEVEL SECURITY;
