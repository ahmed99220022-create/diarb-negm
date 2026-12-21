-- ============================================================================
-- Catalog-extra (2026-12-21) P1-4/P1-5/P2-14: AI product-image quota
-- reservation + decision CAS + retention.
-- A generation now RESERVES its daily-quota slot as a state='generating'
-- row before any provider call (parallel requests and failures count),
-- then transitions generating -> preview/failed, and preview ->
-- approved/rejected by conditional UPDATE. imageData is cleared on
-- decision (no forever base64 beside publishedUrl / after rejection);
-- this file also clears already-decided rows once. Indexes on
-- (vendorId, state) and (vendorId, dayKey) already exist from
-- ai-product-image-variants.sql — re-asserted idempotently here.
-- No new table (RLS already enabled on ai_product_image_variants in
-- its own migration; re-asserted below). Additive, idempotent,
-- empty-DB safe.
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.ai_product_image_variants (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  "vendorId" uuid NOT NULL,
  "productId" uuid,
  "requestedBy" uuid NOT NULL,
  state varchar(16) NOT NULL DEFAULT 'preview',
  provider varchar(32) NOT NULL,
  prompt text NOT NULL,
  "imageData" text NOT NULL,
  "publishedUrl" varchar,
  "dayKey" varchar(10) NOT NULL,
  "decidedBy" uuid,
  "decidedAt" timestamptz,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.ai_product_image_variants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_product_image_variants
  DROP CONSTRAINT IF EXISTS "CHK_ai_image_variant_state";
ALTER TABLE public.ai_product_image_variants
  ADD CONSTRAINT "CHK_ai_image_variant_state"
  CHECK (state IN ('generating', 'preview', 'approved', 'rejected', 'failed'));
CREATE INDEX IF NOT EXISTS "IDX_ai_image_variants_vendor_state"
  ON public.ai_product_image_variants ("vendorId", state);
CREATE INDEX IF NOT EXISTS "IDX_ai_image_variants_vendor_day"
  ON public.ai_product_image_variants ("vendorId", "dayKey");
-- Retention: decided rows keep no base64 preview.
UPDATE public.ai_product_image_variants
   SET "imageData" = ''
 WHERE state IN ('approved', 'rejected', 'failed')
   AND "imageData" <> '';
