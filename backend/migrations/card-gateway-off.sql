-- بوابة دفع بالبطاقة: أساس مقفل ومخفي (أحمد 2026-12-16).
-- لا تظهر الطريقة ولا تعمل إلا بعد تفعيل المالك نفسه وبعد تجهيز
-- بوابة حقيقية في البيئة. الدفع hosted عند البوابة فقط، ولا بيانات
-- بطاقة تُخزن هنا أبدًا. جدولان جديدان => RLS في نفس الهجرة.
CREATE TABLE IF NOT EXISTS public.card_gateway_checkout_sessions (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  "userId" uuid NOT NULL,
  purpose varchar(32) NOT NULL,
  "referenceId" varchar(128) NOT NULL,
  "amountMinor" int NOT NULL,
  currency varchar(3) NOT NULL DEFAULT 'EGP',
  status varchar(16) NOT NULL DEFAULT 'created',
  provider varchar(64) NOT NULL,
  "providerSessionId" varchar(191) UNIQUE,
  "hostedCheckoutUrl" text,
  "idempotencyKey" varchar(191) NOT NULL,
  "requestHash" varchar(64) NOT NULL,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  "expiresAt" timestamptz,
  "paidAt" timestamptz,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "CHK_card_gateway_session_status"
    CHECK (status IN ('created','pending','paid','failed','expired','cancelled')),
  CONSTRAINT "CHK_card_gateway_session_amount" CHECK ("amountMinor" > 0),
  CONSTRAINT "UQ_card_gateway_session_idempotency"
    UNIQUE ("userId", "idempotencyKey")
);
ALTER TABLE public.card_gateway_checkout_sessions ENABLE ROW LEVEL SECURITY;
CREATE INDEX IF NOT EXISTS "IDX_card_gateway_session_user"
  ON public.card_gateway_checkout_sessions ("userId", "createdAt");
CREATE INDEX IF NOT EXISTS "IDX_card_gateway_session_reference"
  ON public.card_gateway_checkout_sessions (purpose, "referenceId");

CREATE TABLE IF NOT EXISTS public.card_gateway_webhook_events (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  provider varchar(64) NOT NULL,
  "providerEventId" varchar(191) NOT NULL,
  "eventType" varchar(64) NOT NULL,
  "checkoutSessionId" uuid,
  "payloadHash" varchar(64) NOT NULL,
  status varchar(16) NOT NULL,
  reason varchar(128),
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "CHK_card_gateway_webhook_status"
    CHECK (status IN ('processed','ignored')),
  CONSTRAINT "UQ_card_gateway_webhook_event"
    UNIQUE (provider, "providerEventId")
);
ALTER TABLE public.card_gateway_webhook_events ENABLE ROW LEVEL SECURITY;
CREATE INDEX IF NOT EXISTS "IDX_card_gateway_webhook_session"
  ON public.card_gateway_webhook_events ("checkoutSessionId");
