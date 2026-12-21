-- Team-extra adversarial fixes (2026-12-21, P1-1/P1-2/P1-3/P2-4):
-- one-time data cleanup aligning stored rows with the new code
-- semantics. No new table; RLS re-asserted on touched tables.
-- Idempotent, empty-DB safe (guarded on table existence).
--
-- 1) Emergency delegation is now the grant itself (read-time,
--    <=72h); old grants PLANTED vendor_team.manage + the three
--    scheduling codes in permissions and narrowed resourceScopes.
--    Strip those planted codes/scopes from every row carrying a
--    delegation record: an ACTIVE delegation re-derives them at
--    read time for its named resources, an ended one grants
--    nothing. A standing grant the owner still wants is re-granted
--    explicitly (which clears the dead record).
-- 2) Employee-scope option toggles with no team row are orphans
--    from removed members — delete (they silently re-granted on
--    re-invite). Vendor-scope ENABLED sensitive toggles delete:
--    sensitive enables are per-employee only now.
-- 3) Pending team invitations older than the 14-day accept window
--    are cancelled.
-- 4) Unique index on lower(email) for non-null emails, created
--    only when no duplicates exist; duplicates are reported by
--    NOTICE and left for the owner (never silently merged), while
--    the application now refuses to mint new duplicates.
DO $$
BEGIN
  IF to_regclass('public.vendor_team_members') IS NOT NULL THEN
    UPDATE public.vendor_team_members
       SET permissions = COALESCE(
             (SELECT jsonb_agg(p) FROM jsonb_array_elements_text(
                COALESCE(permissions, '[]'::jsonb)) AS p
               WHERE p NOT IN ('vendor_team.manage', 'bookings.view',
                               'bookings.reschedule', 'bookings.cancel')),
             '[]'::jsonb),
           "resourceScopes" = COALESCE("resourceScopes", '{}'::jsonb)
             - 'bookings.view' - 'bookings.reschedule' - 'bookings.cancel'
     WHERE "emergencyDelegation" IS NOT NULL;
    ALTER TABLE public.vendor_team_members ENABLE ROW LEVEL SECURITY;
  END IF;

  IF to_regclass('public.option_toggles') IS NOT NULL THEN
    IF to_regclass('public.vendor_team_members') IS NOT NULL THEN
      DELETE FROM public.option_toggles t
       WHERE t.scope = 'employee'
         AND NOT EXISTS (
           SELECT 1 FROM public.vendor_team_members m
            -- vendor_team_members ids are varchar, option_toggles
            -- ids are uuid: compare as text (coverage-DB chain
            -- verification 2026-12-21: bare = raised 42883 and
            -- stopped run-all at this file).
            WHERE m."vendorId" = t."vendorId"::text
              AND m."userId" = t."userId"::text);
    END IF;
    DELETE FROM public.option_toggles
     WHERE scope = 'vendor' AND enabled = true
       AND "optionKey" IN (
         'orders.cancel', 'products.delete', 'bookings.cancel',
         'resources.create', 'payments.view', 'orders.confirm_payment',
         'bookings.confirm_payment', 'refunds.view', 'refunds.create',
         'refunds.cash_proof', 'subscriptions.view', 'wallet.view',
         'hall-pricing.manage', 'vendor_team.manage', 'coupons.manage',
         'orders.delete', 'bookings.delete', 'deliveries.delete',
         'service_requests.delete', 'reviews.delete', 'ads.manage',
         'ads.delete', 'refunds.execute', 'viewing.delete');
    ALTER TABLE public.option_toggles ENABLE ROW LEVEL SECURITY;
  END IF;

  IF to_regclass('public.vendor_team_invitations') IS NOT NULL THEN
    UPDATE public.vendor_team_invitations
       SET status = 'cancelled', "respondedAt" = now()
     WHERE status = 'pending'
       AND "createdAt" < now() - interval '14 days';
    ALTER TABLE public.vendor_team_invitations ENABLE ROW LEVEL SECURITY;
  END IF;

  IF to_regclass('public.users') IS NOT NULL
     AND EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'users'
                    AND column_name = 'email') THEN
    IF EXISTS (
      SELECT 1 FROM public.users
       WHERE email IS NOT NULL AND btrim(email) <> ''
       GROUP BY lower(btrim(email)) HAVING count(*) > 1
    ) THEN
      RAISE NOTICE 'team-extra: duplicate user emails exist; unique email index NOT created — owner must resolve duplicates first';
    ELSE
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_users_email_lower"
        ON public.users (lower(btrim(email)))
        WHERE email IS NOT NULL AND btrim(email) <> '';
    END IF;
    ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
  END IF;
END $$;
