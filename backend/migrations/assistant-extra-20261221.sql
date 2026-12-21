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
-- adv8 P2-8: guard on the column too (partial table w/o imageData).
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = 'public'
               AND table_name = 'ai_product_image_variants'
               AND column_name = 'imageData') THEN
    ALTER TABLE public.ai_product_image_variants
      ALTER COLUMN "imageData" DROP NOT NULL;
  END IF;
END $$;
-- adv8 P2-8/P2-4: CHK_ai_image_variant_state is owned by
-- catalog-extra-ai-image-states.sql (earlier in the chain, same
-- definition incl. 'expired'); re-adding it here duplicated the
-- name across chain files and failed on a partial DB whose
-- table lacks the state column. Guard on table AND column;
-- warn (never fail) when either is absent.
DO $$ BEGIN
  IF to_regclass('public.ai_product_image_variants') IS NULL THEN
    RAISE WARNING 'assistant-extra: ai_product_image_variants absent -- state CHECK not verified';
  ELSIF NOT EXISTS (SELECT 1 FROM information_schema.columns
                    WHERE table_schema = 'public'
                      AND table_name = 'ai_product_image_variants'
                      AND column_name = 'state') THEN
    RAISE WARNING 'assistant-extra: ai_product_image_variants.state absent (partial DB) -- state CHECK skipped';
  ELSIF NOT EXISTS (SELECT 1 FROM pg_constraint
                    WHERE conname = 'CHK_ai_image_variant_state') THEN
    RAISE WARNING 'assistant-extra: CHK_ai_image_variant_state missing -- catalog-extra should have added it; investigate before publish';
  END IF;
END $$;
ALTER TABLE IF EXISTS public.ai_product_image_variants ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = 'public'
               AND table_name = 'ai_product_image_variants'
               AND column_name = 'dayKey') THEN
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
