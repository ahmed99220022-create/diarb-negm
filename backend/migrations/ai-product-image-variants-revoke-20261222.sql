-- ============================================================================
-- db8-residual P2-1 (2026-12-22): early REVOKE for
-- ai_product_image_variants. The table is created by
-- ai-product-image-variants.sql (chain 57, already applied /
-- checksum-immutable, so it is NOT edited here) with RLS enabled
-- in that file but WITHOUT a REVOKE; the REVOKE only arrived
-- later in catalog-extra-ai-image-states.sql (58V) and again in
-- the chain-end sweep (59). RLS-with-no-policy already denied
-- non-owners from creation, so this was a documentation/claim
-- inaccuracy ("REVOKE in the creating file"), not an exposure --
-- but the grant state should not depend on a file ~25 positions
-- later. This file sits IMMEDIATELY after 57 in the chain
-- (57A) and revokes PUBLIC + anon/authenticated (when those
-- roles exist) right after creation, re-asserting RLS.
-- catalog-extra (58V) and the sweep (59) keep their own REVOKEs
-- as re-assertion. No new table; idempotent; empty/partial-DB
-- safe (absent table = WARNING, exit 0, like the rest of the
-- chain); deletes nothing.
-- ============================================================================
DO $$
BEGIN
  IF to_regclass('public.ai_product_image_variants') IS NULL THEN
    RAISE WARNING 'ai-product-image-variants-revoke: public.ai_product_image_variants absent (empty/partial DB) -- REVOKE NOT applied';
    RETURN;
  END IF;
  ALTER TABLE public.ai_product_image_variants ENABLE ROW LEVEL SECURITY;
  REVOKE ALL ON public.ai_product_image_variants FROM PUBLIC;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON public.ai_product_image_variants FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON public.ai_product_image_variants FROM authenticated';
  END IF;
END $$;
