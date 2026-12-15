-- ============================================================================
-- AI product-image pending variants (Ahmed 2026-12-15, local only).
-- Generated product images are NEVER published without the activity
-- owner's explicit approval: a generation lands here as state='preview'
-- (data-URL for the owner/team preview only), approval uploads it to
-- photo storage and writes the public URL onto the product, rejection
-- keeps it unpublished forever. The capability itself stays OFF by
-- default (AI_PRODUCT_IMAGE_ENABLED + provider + key, all required);
-- this table only persists pending variants + the durable daily quota
-- count (dayKey = Cairo day). New table => RLS enabled in THIS file
-- (AGENTS.md rule; no policies, no FORCE — deny-all sweep follows).
-- Additive, idempotent, empty-DB safe, deletes nothing.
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
  "updatedAt" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "CHK_ai_image_variant_state"
    CHECK (state IN ('preview', 'approved', 'rejected'))
);
ALTER TABLE public.ai_product_image_variants ENABLE ROW LEVEL SECURITY;
CREATE INDEX IF NOT EXISTS "IDX_ai_image_variants_vendor_state"
  ON public.ai_product_image_variants ("vendorId", state);
CREATE INDEX IF NOT EXISTS "IDX_ai_image_variants_vendor_day"
  ON public.ai_product_image_variants ("vendorId", "dayKey");
