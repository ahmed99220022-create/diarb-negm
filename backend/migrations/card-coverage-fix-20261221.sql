-- Coverage-card P2-12 (2026-12-21): card-gateway provider ids
-- unique PER PROVIDER (not globally), and foreign keys so
-- sessions/refunds/disputes/events cannot orphan. No new table
-- (existing tables keep RLS; re-asserted below). Card gateway
-- stays OFF/hidden — this migration activates nothing.
-- FKs are NOT VALID: they enforce every NEW row immediately;
-- VALIDATE CONSTRAINT is a separate owner step after any legacy
-- orphans are reviewed (never silently deleted here).

DO $$
DECLARE
  c record;
BEGIN
  -- Drop single-column global uniques on providerSessionId /
  -- providerRefundId (auto-named), keep composite replacements.
  FOR c IN
    SELECT con.conname, rel.relname
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_namespace ns ON ns.oid = rel.relnamespace
    WHERE ns.nspname = 'public'
      AND con.contype = 'u'
      AND rel.relname IN ('card_gateway_checkout_sessions', 'card_gateway_refunds')
      AND array_length(con.conkey, 1) = 1
      AND EXISTS (
        SELECT 1 FROM pg_attribute att
        WHERE att.attrelid = rel.oid
          AND att.attnum = con.conkey[1]
          AND att.attname IN ('providerSessionId', 'providerRefundId')
      )
  LOOP
    EXECUTE format('ALTER TABLE public.%I DROP CONSTRAINT %I', c.relname, c.conname);
  END LOOP;
END $$;

DO $$
BEGIN
  IF to_regclass('public.card_gateway_checkout_sessions') IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'UQ_card_gateway_session_provider_session') THEN
    ALTER TABLE public.card_gateway_checkout_sessions
      ADD CONSTRAINT "UQ_card_gateway_session_provider_session"
      UNIQUE (provider, "providerSessionId");
  END IF;
  IF to_regclass('public.card_gateway_refunds') IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'UQ_card_gateway_refund_provider_refund') THEN
    ALTER TABLE public.card_gateway_refunds
      ADD CONSTRAINT "UQ_card_gateway_refund_provider_refund"
      UNIQUE (provider, "providerRefundId");
  END IF;
END $$;

DO $$
BEGIN
  IF to_regclass('public.card_gateway_checkout_sessions') IS NOT NULL
     AND to_regclass('public.users') IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'FK_card_gateway_session_user') THEN
    ALTER TABLE public.card_gateway_checkout_sessions
      ADD CONSTRAINT "FK_card_gateway_session_user"
      FOREIGN KEY ("userId") REFERENCES public.users(id) NOT VALID;
  END IF;
  IF to_regclass('public.card_gateway_refunds') IS NOT NULL
     AND to_regclass('public.card_gateway_checkout_sessions') IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'FK_card_gateway_refund_session') THEN
    ALTER TABLE public.card_gateway_refunds
      ADD CONSTRAINT "FK_card_gateway_refund_session"
      FOREIGN KEY ("checkoutSessionId")
      REFERENCES public.card_gateway_checkout_sessions(id) NOT VALID;
  END IF;
  IF to_regclass('public.card_gateway_refunds') IS NOT NULL
     AND to_regclass('public.users') IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'FK_card_gateway_refund_requester') THEN
    ALTER TABLE public.card_gateway_refunds
      ADD CONSTRAINT "FK_card_gateway_refund_requester"
      FOREIGN KEY ("requestedBy") REFERENCES public.users(id) NOT VALID;
  END IF;
  IF to_regclass('public.card_gateway_disputes') IS NOT NULL
     AND to_regclass('public.card_gateway_checkout_sessions') IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'FK_card_gateway_dispute_session') THEN
    ALTER TABLE public.card_gateway_disputes
      ADD CONSTRAINT "FK_card_gateway_dispute_session"
      FOREIGN KEY ("checkoutSessionId")
      REFERENCES public.card_gateway_checkout_sessions(id) NOT VALID;
  END IF;
  IF to_regclass('public.card_gateway_webhook_events') IS NOT NULL
     AND to_regclass('public.card_gateway_checkout_sessions') IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'FK_card_gateway_event_session') THEN
    ALTER TABLE public.card_gateway_webhook_events
      ADD CONSTRAINT "FK_card_gateway_event_session"
      FOREIGN KEY ("checkoutSessionId")
      REFERENCES public.card_gateway_checkout_sessions(id) NOT VALID;
  END IF;
END $$;

ALTER TABLE IF EXISTS public.card_gateway_checkout_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.card_gateway_refunds ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.card_gateway_disputes ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.card_gateway_webhook_events ENABLE ROW LEVEL SECURITY;
