-- Auth-extra P1-1 (2026-12-21): phone-number claims with an
-- objection period. An email-verified holder whose phone was never
-- verified (no SMS provider connected) must not be detached by a
-- later claimant who only verified his own email. A claim row is
-- opened, the holder is notified, and the number moves only after
-- the objection deadline passes without the holder objecting.
-- RLS enabled in this same migration (AGENTS.md rule), no policies:
-- only the backend's own DB role touches this table.
CREATE TABLE IF NOT EXISTS public.phone_claims (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  phone varchar NOT NULL,
  "claimantId" uuid NOT NULL,
  "holderId" uuid NOT NULL,
  status varchar NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'objected', 'approved', 'cancelled')),
  "proofType" varchar NOT NULL DEFAULT 'email_verified',
  "objectionDeadline" timestamptz NOT NULL,
  "resolvedAt" timestamptz,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.phone_claims ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.phone_claims FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON public.phone_claims FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON public.phone_claims FROM authenticated';
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS "IDX_phone_claims_phone_status"
  ON public.phone_claims (phone, status);
CREATE INDEX IF NOT EXISTS "IDX_phone_claims_claimant"
  ON public.phone_claims ("claimantId", status);
CREATE INDEX IF NOT EXISTS "IDX_phone_claims_holder"
  ON public.phone_claims ("holderId", status);
-- One live (pending) claim per number at a time: concurrent claims
-- for the same number collapse to one objection window.
CREATE UNIQUE INDEX IF NOT EXISTS "UQ_phone_claims_pending_phone"
  ON public.phone_claims (phone) WHERE status = 'pending';
