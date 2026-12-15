-- Timed option toggles (Ahmed 2026-12-15): enable / disable /
-- enable-for-a-duration / disable-for-a-duration with auto-revert,
-- hierarchy global > vendor > employee/user (veto semantics), and
-- vendor options over his own employees scoped to his activity.
-- Engine: backend/src/option-toggles.ts; enforcement: rbac.ts.
-- Column names are quoted camelCase exactly as TypeORM synchronize
-- creates them from entities.ts, so migration and synchronize
-- converge on one schema. RLS enabled in THIS creating migration
-- (AGENTS.md rule), no policies, no FORCE; the chain-end deny-all
-- sweep and boot discovery (rls.ts) apply the same posture.
-- Empty-DB safe, idempotent, deletes nothing.
CREATE TABLE IF NOT EXISTS public.option_toggles (
  "id" uuid NOT NULL DEFAULT gen_random_uuid(),
  "optionKey" varchar(128) NOT NULL,
  "scope" varchar(16) NOT NULL,
  "scopeId" varchar(128) NOT NULL DEFAULT '',
  "vendorId" uuid,
  "userId" uuid,
  "enabled" boolean NOT NULL,
  "revertTo" boolean,
  "expiresAt" timestamptz,
  "updatedBy" uuid,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "PK_option_toggles" PRIMARY KEY ("id"),
  CONSTRAINT "CHK_option_toggles_scope"
    CHECK ("scope" IN ('global', 'vendor', 'user', 'employee'))
);
-- One row per (option, scope, target): scopeId is NOT NULL (''
-- for global) precisely so this unique index cannot be bypassed
-- by NULL-distinct semantics.
CREATE UNIQUE INDEX IF NOT EXISTS "IDX_option_toggles_key_scope"
  ON public.option_toggles ("optionKey", "scope", "scopeId");
CREATE INDEX IF NOT EXISTS "IDX_option_toggles_vendor"
  ON public.option_toggles ("vendorId");
CREATE INDEX IF NOT EXISTS "IDX_option_toggles_user"
  ON public.option_toggles ("userId");
ALTER TABLE public.option_toggles ENABLE ROW LEVEL SECURITY;
