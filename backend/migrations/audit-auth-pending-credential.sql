-- ============================================================================
-- Team L (auth deep audit) — pending credential on otp_codes
-- ============================================================================
-- Pre-hijack fix: credentials supplied on a RE-registration of a
-- still-unverified account ride the activation-code row as pending
-- values and bind only when the code is verified together with that
-- same password (auth.module.ts verifyEmail/verifyPhoneOtp). Additive
-- nullable columns only; existing rows get NULL (= no pending, the
-- pre-fix behaviour for codes already in flight).
--
-- otp_codes already has RLS enabled (boot src/rls.ts + earlier
-- migrations); no new table is created here.
--
-- EMPTY-DB SAFE: guarded on the otp_codes table existing.
SELECT to_regclass('public.otp_codes') IS NOT NULL AS has_otp_codes \gset
\if :has_otp_codes
ALTER TABLE otp_codes ADD COLUMN IF NOT EXISTS "pendingPasswordHash" varchar;
ALTER TABLE otp_codes ADD COLUMN IF NOT EXISTS "pendingFullName" varchar;
ALTER TABLE otp_codes ADD COLUMN IF NOT EXISTS "pendingPhone" varchar;
ALTER TABLE otp_codes ADD COLUMN IF NOT EXISTS "pendingGender" varchar;
ALTER TABLE otp_codes ENABLE ROW LEVEL SECURITY;
\endif
