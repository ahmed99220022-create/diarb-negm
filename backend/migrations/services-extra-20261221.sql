-- Services-extra (2026-12-21) P2-3: idempotency keys for service
-- requests + quotes. Columns + partial unique indexes only; no new
-- table, so no RLS statement is needed (both tables already have RLS
-- enabled by the deny-all sweep that runs after this file).
ALTER TABLE IF EXISTS service_requests
  ADD COLUMN IF NOT EXISTS "idempotencyKey" varchar;
ALTER TABLE IF EXISTS service_request_quotes
  ADD COLUMN IF NOT EXISTS "idempotencyKey" varchar;
CREATE UNIQUE INDEX IF NOT EXISTS "UQ_service_requests_user_idempotency"
  ON service_requests ("userId", "idempotencyKey")
  WHERE "idempotencyKey" IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "UQ_service_request_quotes_vendor_idempotency"
  ON service_request_quotes ("vendorId", "idempotencyKey")
  WHERE "idempotencyKey" IS NOT NULL;
