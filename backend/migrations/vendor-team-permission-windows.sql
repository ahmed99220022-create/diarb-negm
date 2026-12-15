-- ============================================================================
-- Vendor employee options with duration (Ahmed 2026-12-15, local only).
--
-- Why: every vendor has options over HIS OWN employees, scoped to his
-- own activity/work, and every option is his to enable, disable,
-- enable for a duration or disable for a duration. The timed half is
-- stored as permissionWindows jsonb on the team row (and on the
-- invitation, copied to the team row only on accept — a pending
-- invitation grants nothing): [{id, code|null, effect allow|deny,
-- startsAt, endsAt, createdBy, createdAt}]. code=null is the whole
-- membership. Semantics are read-time in src/rbac.ts
-- (effectiveTeamPermissions / teamRowEffectiveActive / teamRowGrants),
-- deny wins, malformed stored windows never grant, and the legacy
-- '[]' default is exactly the old behaviour.
--
-- Additive only: one jsonb NOT NULL DEFAULT '[]' column on each of
-- vendor_team_members and vendor_team_invitations (entities declare
-- the same explicit jsonb column). No new table, nothing dropped,
-- existing rows keep their exact permissions/status and gain '[]'.
-- A pre-existing drifted column is converged: NULL / non-array values
-- (which could never grant under the read-time helpers) become '[]'.
--
-- RLS: both tables hold who may act for a business (money/reports
-- grants included), so this file re-asserts ENABLE ROW LEVEL
-- SECURITY on both (no policies, no FORCE — the standing posture;
-- the deny-all sweep after this file and boot src/rls.ts enforce
-- REVOKE + deny policy). Runs before rls-deny-all-tables.sql /
-- rls-default-privileges.sql so the tail order is unchanged.
--
-- Empty-DB safe (guarded on table existence), idempotent.
-- ============================================================================
DO $$
BEGIN
  IF to_regclass('public.vendor_team_members') IS NOT NULL THEN
    ALTER TABLE public.vendor_team_members
      ADD COLUMN IF NOT EXISTS "permissionWindows" jsonb NOT NULL DEFAULT '[]'::jsonb;
    UPDATE public.vendor_team_members
       SET "permissionWindows" = '[]'::jsonb
     WHERE "permissionWindows" IS NULL
        OR jsonb_typeof("permissionWindows") <> 'array';
    ALTER TABLE public.vendor_team_members
      ALTER COLUMN "permissionWindows" SET DEFAULT '[]'::jsonb,
      ALTER COLUMN "permissionWindows" SET NOT NULL;
    ALTER TABLE public.vendor_team_members ENABLE ROW LEVEL SECURITY;
  END IF;
  IF to_regclass('public.vendor_team_invitations') IS NOT NULL THEN
    ALTER TABLE public.vendor_team_invitations
      ADD COLUMN IF NOT EXISTS "permissionWindows" jsonb NOT NULL DEFAULT '[]'::jsonb;
    UPDATE public.vendor_team_invitations
       SET "permissionWindows" = '[]'::jsonb
     WHERE "permissionWindows" IS NULL
        OR jsonb_typeof("permissionWindows") <> 'array';
    ALTER TABLE public.vendor_team_invitations
      ALTER COLUMN "permissionWindows" SET DEFAULT '[]'::jsonb,
      ALTER COLUMN "permissionWindows" SET NOT NULL;
    ALTER TABLE public.vendor_team_invitations ENABLE ROW LEVEL SECURITY;
  END IF;
END $$;
