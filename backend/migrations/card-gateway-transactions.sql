-- ربط بوابة البطاقة بكل المعاملات + استرداد + chargeback + مطابقة.
-- تظل الطريقة OFF ومخفية حتى يفعّلها المالك بعد بوابة حقيقية.
-- جدولان جديدان => RLS في نفس الهجرة. بلا أي بيانات بطاقة.
ALTER TABLE IF EXISTS public.card_gateway_checkout_sessions
  ADD COLUMN IF NOT EXISTS "refundedMinor" int NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "disputedMinor" int NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "settlementStatus" varchar(16) NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS "settledAt" timestamptz;
DO $$
BEGIN
  IF to_regclass('public.card_gateway_checkout_sessions') IS NOT NULL THEN
    ALTER TABLE public.card_gateway_checkout_sessions
      DROP CONSTRAINT IF EXISTS "CHK_card_gateway_session_status";
    ALTER TABLE public.card_gateway_checkout_sessions
      ADD CONSTRAINT "CHK_card_gateway_session_status"
      CHECK (status IN ('created','pending','paid','failed','expired','cancelled','partially_refunded','refunded','disputed'));
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.card_gateway_refunds (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  "checkoutSessionId" uuid NOT NULL,
  "requestedBy" uuid NOT NULL,
  "amountMinor" int NOT NULL,
  currency varchar(3) NOT NULL DEFAULT 'EGP',
  status varchar(16) NOT NULL DEFAULT 'requested',
  provider varchar(64) NOT NULL,
  "providerRefundId" varchar(191) UNIQUE,
  "idempotencyKey" varchar(191) NOT NULL,
  reason varchar(255),
  "succeededAt" timestamptz,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "CHK_card_gateway_refund_status" CHECK (status IN ('requested','pending','succeeded','failed')),
  CONSTRAINT "CHK_card_gateway_refund_amount" CHECK ("amountMinor" > 0),
  CONSTRAINT "UQ_card_gateway_refund_idempotency" UNIQUE ("checkoutSessionId", "idempotencyKey")
);
ALTER TABLE public.card_gateway_refunds ENABLE ROW LEVEL SECURITY;
CREATE INDEX IF NOT EXISTS "IDX_card_gateway_refund_session"
  ON public.card_gateway_refunds ("checkoutSessionId");

CREATE TABLE IF NOT EXISTS public.card_gateway_disputes (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  "checkoutSessionId" uuid NOT NULL,
  provider varchar(64) NOT NULL,
  "providerDisputeId" varchar(191) NOT NULL,
  "amountMinor" int NOT NULL,
  currency varchar(3) NOT NULL DEFAULT 'EGP',
  status varchar(16) NOT NULL DEFAULT 'open',
  reason varchar(128),
  "evidenceDueAt" timestamptz,
  "decidedAt" timestamptz,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "CHK_card_gateway_dispute_status" CHECK (status IN ('open','won','lost','closed')),
  CONSTRAINT "UQ_card_gateway_dispute_provider" UNIQUE (provider, "providerDisputeId")
);
ALTER TABLE public.card_gateway_disputes ENABLE ROW LEVEL SECURITY;
CREATE INDEX IF NOT EXISTS "IDX_card_gateway_dispute_session"
  ON public.card_gateway_disputes ("checkoutSessionId");
