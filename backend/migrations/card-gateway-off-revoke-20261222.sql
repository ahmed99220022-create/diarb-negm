-- ============================================================================
-- stage6 DB NOT-RUN closure (2026-12-22): early REVOKE for card_gateway_checkout_sessions, card_gateway_webhook_events.
-- Created by card-gateway-off.sql with RLS enabled in that file but WITHOUT a
-- REVOKE; the creating file is applied/checksum-immutable, so it is
-- NOT edited here (editing it would fail run-all closed on any DB
-- that recorded its checksum -- same pattern as
-- ai-product-image-variants-revoke-20261222.sql, 57A). Previously
-- the REVOKE arrived only at the chain-end deny-all sweep (and the
-- boot sweep in src/rls.ts); RLS-with-no-policy already denied
-- non-owners from creation, so this closes the grant-state window
-- inside one chain run, not a proven exposure. This file sits
-- IMMEDIATELY after card-gateway-off.sql in the chain and revokes PUBLIC +
-- anon/authenticated (when those roles exist), re-asserting RLS.
-- The deny-all sweep + boot sweep keep their own REVOKEs as
-- re-assertion. No new table; idempotent; empty/partial-DB safe
-- (absent table = WARNING, exit 0, like the rest of the chain);
-- deletes nothing.
-- ============================================================================
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['card_gateway_checkout_sessions', 'card_gateway_webhook_events'] LOOP
    IF to_regclass('public.' || t) IS NULL THEN
      RAISE WARNING 'card-gateway-off-revoke-20261222.sql: public.% absent (empty/partial DB) -- REVOKE NOT applied', t;
      CONTINUE;
    END IF;
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC', t);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
      EXECUTE format('REVOKE ALL ON public.%I FROM anon', t);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
      EXECUTE format('REVOKE ALL ON public.%I FROM authenticated', t);
    END IF;
  END LOOP;
END $$;
