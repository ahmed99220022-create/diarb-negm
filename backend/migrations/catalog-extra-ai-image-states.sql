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
-- ai-product-image-variants.sql.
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
  "imageData" text,
  "publishedUrl" varchar,
  "dayKey" varchar(10) NOT NULL,
  "decidedBy" uuid,
  "decidedAt" timestamptz,
  "expiresAt" timestamptz,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.ai_product_image_variants ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.ai_product_image_variants FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON public.ai_product_image_variants FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON public.ai_product_image_variants FROM authenticated';
  END IF;
END $$;
ALTER TABLE public.ai_product_image_variants
  DROP CONSTRAINT IF EXISTS "CHK_ai_image_variant_state";
ALTER TABLE public.ai_product_image_variants
  ADD CONSTRAINT "CHK_ai_image_variant_state"
  CHECK (state IN ('generating', 'preview', 'approved', 'rejected', 'failed', 'expired'));
-- Indexes IDX_ai_image_variants_vendor_state/_vendor_day are
-- owned by ai-product-image-variants.sql (earlier in the chain);
-- not re-created here: verify-chain forbids duplicate index
-- names across chain files (coverage-DB verification).
-- Final-state parity (coverage P2-7): this file's CREATE/CHECK
-- match the state assistant-extra-20261221.sql (later in the
-- chain) converges to — 'expired' allowed, imageData nullable,
-- expiresAt present — so re-running THIS file alone after
-- assistant-extra cannot regress the constraint and break
-- 'expired' rows. ADD COLUMN covers a table created by the
-- older ai-product-image-variants.sql shape.
ALTER TABLE public.ai_product_image_variants
  ADD COLUMN IF NOT EXISTS "expiresAt" timestamptz;
ALTER TABLE public.ai_product_image_variants
  ALTER COLUMN "imageData" DROP NOT NULL;
-- Retention: decided rows keep no base64 preview.
UPDATE public.ai_product_image_variants
   SET "imageData" = ''
 WHERE state IN ('approved', 'rejected', 'failed')
   AND "imageData" IS NOT NULL AND "imageData" <> '';
