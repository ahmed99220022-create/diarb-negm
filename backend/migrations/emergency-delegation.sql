-- ============================================================================
-- Emergency delegation (R6, 2026-12-17): the activity owner may delegate
-- emergency scheduling management for NAMED bookable resources to one
-- team member for at most 72 hours. The record lives as jsonb on the
-- delegate's vendor_team_members row: {id, grantedBy, grantedAt,
-- expiresAt, resourceIds[], revokedAt, revokedBy}. Semantics are
-- read-time in src/emergency-delegation.ts (72h cap enforced there even
-- for a stored record claiming longer; revoke/expiry re-read on every
-- request). NULL = no delegation = exact legacy behaviour.
--
-- Additive only: one nullable jsonb column on an existing table. No new
-- table, nothing dropped, existing rows untouched. RLS re-asserted on
-- vendor_team_members in this same file (no policies, no FORCE — the
-- standing posture; the deny-all sweep after this file and boot
-- src/rls.ts enforce REVOKE + deny policy). Empty-DB safe (guarded on
-- table existence), idempotent.
-- ============================================================================
DO $$
BEGIN
  IF to_regclass('public.vendor_team_members') IS NOT NULL THEN
    ALTER TABLE public.vendor_team_members
      ADD COLUMN IF NOT EXISTS "emergencyDelegation" jsonb;
    ALTER TABLE public.vendor_team_members ENABLE ROW LEVEL SECURITY;
  END IF;
END $$;
