-- Clinic emergency scheduling (Ahmed 2026-12-16, local only until
-- ChatGPT agreement/proof): one doctor/resource emergency absence
-- without closing the whole activity, resource assigned to its
-- employee account, and per-permission resource scopes for a
-- secretary/employee. Additive columns only, no new table, deletes
-- nothing, empty-DB safe, idempotent. RLS re-asserted on every
-- touched table in this file (standing rule).
DO $$
BEGIN
  IF to_regclass('public.bookable_resources') IS NOT NULL THEN
    ALTER TABLE public.bookable_resources
      ADD COLUMN IF NOT EXISTS "assignedUserId" varchar,
      ADD COLUMN IF NOT EXISTS "absenceWindows" jsonb NOT NULL DEFAULT '[]'::jsonb;
    UPDATE public.bookable_resources
       SET "absenceWindows" = '[]'::jsonb
     WHERE "absenceWindows" IS NULL
        OR jsonb_typeof("absenceWindows") <> 'array';
    ALTER TABLE public.bookable_resources
      ALTER COLUMN "absenceWindows" SET DEFAULT '[]'::jsonb,
      ALTER COLUMN "absenceWindows" SET NOT NULL;
    ALTER TABLE public.bookable_resources ENABLE ROW LEVEL SECURITY;
  END IF;
  IF to_regclass('public.vendor_team_members') IS NOT NULL THEN
    ALTER TABLE public.vendor_team_members
      ADD COLUMN IF NOT EXISTS "resourceScopes" jsonb NOT NULL DEFAULT '{}'::jsonb;
    UPDATE public.vendor_team_members
       SET "resourceScopes" = '{}'::jsonb
     WHERE "resourceScopes" IS NULL
        OR jsonb_typeof("resourceScopes") <> 'object';
    ALTER TABLE public.vendor_team_members
      ALTER COLUMN "resourceScopes" SET DEFAULT '{}'::jsonb,
      ALTER COLUMN "resourceScopes" SET NOT NULL;
    ALTER TABLE public.vendor_team_members ENABLE ROW LEVEL SECURITY;
  END IF;
  IF to_regclass('public.vendor_team_invitations') IS NOT NULL THEN
    ALTER TABLE public.vendor_team_invitations
      ADD COLUMN IF NOT EXISTS "resourceScopes" jsonb NOT NULL DEFAULT '{}'::jsonb;
    UPDATE public.vendor_team_invitations
       SET "resourceScopes" = '{}'::jsonb
     WHERE "resourceScopes" IS NULL
        OR jsonb_typeof("resourceScopes") <> 'object';
    ALTER TABLE public.vendor_team_invitations
      ALTER COLUMN "resourceScopes" SET DEFAULT '{}'::jsonb,
      ALTER COLUMN "resourceScopes" SET NOT NULL;
    ALTER TABLE public.vendor_team_invitations ENABLE ROW LEVEL SECURITY;
  END IF;
END $$;
