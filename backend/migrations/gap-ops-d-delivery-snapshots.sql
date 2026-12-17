-- ============================================================================
-- Gap-ops D (2026-12-17): accept-time snapshots on deliveries.
-- Company billing read the courier's CURRENT affiliation, so a courier
-- switching companies (or being deleted) rewrote past commissions.
-- The job now carries companyId/companyName/courierName as they were
-- when the courier accepted it; billing reads the snapshot, and
-- delivered history keeps the courier's name after his record is
-- deleted. Additive nullable columns on an existing table (RLS
-- already on, re-asserted below), empty-DB safe, idempotent,
-- deletes nothing. Legacy rows stay NULL: billing falls back to the
-- courier's current affiliation for those, and deleteCourier
-- backfills the snapshot before unlinking.
-- ============================================================================
DO $$
BEGIN
  IF to_regclass('public.deliveries') IS NOT NULL THEN
    ALTER TABLE public.deliveries
      ADD COLUMN IF NOT EXISTS "companyIdSnapshot" uuid,
      ADD COLUMN IF NOT EXISTS "companyNameSnapshot" varchar,
      ADD COLUMN IF NOT EXISTS "courierNameSnapshot" varchar;
    ALTER TABLE public.deliveries ENABLE ROW LEVEL SECURITY;
  END IF;
END $$;
