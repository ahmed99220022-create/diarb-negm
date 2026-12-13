-- ============================================================================
-- Continuous sessions (2026-12-13): device/session registry + rotating
-- refresh tokens (hash-only). Access JWT drops to 10 minutes and carries
-- sid; the guard checks auth_sessions on every request, so revocation is
-- immediate. Run BEFORE deploying the code (synchronize-off workflow);
-- idempotent + empty-DB safe. RLS enabled in this same migration per
-- AGENTS.md (no policies: backend service role only, like every table).
-- ============================================================================
SELECT to_regclass('public.users') IS NOT NULL AS has_users \gset
\if :has_users
CREATE TABLE IF NOT EXISTS auth_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "userId" uuid NOT NULL,
  "familyId" uuid NOT NULL,
  client varchar NOT NULL DEFAULT 'web',
  "deviceLabel" varchar,
  "fingerprintHash" varchar,
  "ipHash" varchar,
  "authTimeAt" timestamptz,
  "stepUpRequired" boolean NOT NULL DEFAULT false,
  "riskReason" varchar,
  "expiresAt" timestamptz NOT NULL,
  "lastUsedAt" timestamptz,
  "revokedAt" timestamptz,
  "revokeReason" varchar,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "IDX_auth_sessions_user" ON auth_sessions ("userId", "revokedAt");
CREATE INDEX IF NOT EXISTS "IDX_auth_sessions_family" ON auth_sessions ("familyId");
ALTER TABLE auth_sessions ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS auth_refresh_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "sessionId" uuid NOT NULL,
  "familyId" uuid NOT NULL,
  "userId" uuid NOT NULL,
  "tokenHash" varchar(64) NOT NULL,
  generation integer NOT NULL DEFAULT 0,
  "expiresAt" timestamptz NOT NULL,
  "usedAt" timestamptz,
  "replacedById" uuid,
  "createdAt" timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "IDX_auth_refresh_hash" ON auth_refresh_tokens ("tokenHash");
CREATE INDEX IF NOT EXISTS "IDX_auth_refresh_session" ON auth_refresh_tokens ("sessionId", generation);
CREATE INDEX IF NOT EXISTS "IDX_auth_refresh_user" ON auth_refresh_tokens ("userId");
ALTER TABLE auth_refresh_tokens ENABLE ROW LEVEL SECURITY;
\endif
