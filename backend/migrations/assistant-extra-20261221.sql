-- ============================================================================
-- Assistant/chat/AI-image adversarial fixes (2026-12-21, local only).
-- No new table (RLS already enabled on every table touched; the
-- deny-all sweep after this file in the chain re-asserts it):
--   * products."imageAiGenerated" — AI label survives publishing.
--   * ai_product_image_variants: reservation states
--     (generating/failed/expired), nullable imageData (dead previews
--     keep no image), expiresAt for pending previews.
--   * deliveries."courierAssignedAt" — order chat hides pre-assignment
--     history from a replacement courier.
--   * order_messages index for paged reads + rate windows.
-- Additive, idempotent, empty-DB safe (every statement guarded
-- on table existence, coverage P2-4), deletes nothing.
-- ============================================================================
ALTER TABLE IF EXISTS public.products
  ADD COLUMN IF NOT EXISTS "imageAiGenerated" boolean NOT NULL DEFAULT false;

ALTER TABLE IF EXISTS public.ai_product_image_variants
  ADD COLUMN IF NOT EXISTS "expiresAt" timestamptz;
ALTER TABLE IF EXISTS public.ai_product_image_variants
  ALTER COLUMN "imageData" DROP NOT NULL;
ALTER TABLE IF EXISTS public.ai_product_image_variants
  DROP CONSTRAINT IF EXISTS "CHK_ai_image_variant_state";
ALTER TABLE IF EXISTS public.ai_product_image_variants
  ADD CONSTRAINT "CHK_ai_image_variant_state"
  CHECK (state IN ('generating', 'preview', 'approved', 'rejected', 'failed', 'expired'));
ALTER TABLE IF EXISTS public.ai_product_image_variants ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  IF to_regclass('public.ai_product_image_variants') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS "IDX_ai_image_variants_day"
      ON public.ai_product_image_variants ("dayKey");
  END IF;
END $$;

ALTER TABLE IF EXISTS public.deliveries
  ADD COLUMN IF NOT EXISTS "courierAssignedAt" timestamptz;

DO $$ BEGIN
  IF to_regclass('public.order_messages') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS "IDX_order_messages_order_created"
      ON public.order_messages ("orderId", "createdAt");
    CREATE INDEX IF NOT EXISTS "IDX_order_messages_sender_created"
      ON public.order_messages ("senderId", "createdAt");
  END IF;
END $$;
