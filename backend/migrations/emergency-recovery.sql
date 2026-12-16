-- Emergency recovery (Ahmed 2026-12-16): customer-consent options on
-- the booking (substitute/earliest/extra/waitlist/full refund) and
-- voluntary extra slots on the resource. Additive columns only, no
-- new table, deletes nothing, empty-DB safe, idempotent. RLS
-- re-asserted on every touched table in this file (standing rule).
DO $$
BEGIN
  IF to_regclass('public.bookings') IS NOT NULL THEN
    ALTER TABLE public.bookings
      ADD COLUMN IF NOT EXISTS "emergencyRecovery" jsonb;
    ALTER TABLE public.bookings ENABLE ROW LEVEL SECURITY;
  END IF;
  IF to_regclass('public.bookable_resources') IS NOT NULL THEN
    ALTER TABLE public.bookable_resources
      ADD COLUMN IF NOT EXISTS "emergencyExtraSlots" jsonb NOT NULL DEFAULT '[]'::jsonb;
    UPDATE public.bookable_resources
       SET "emergencyExtraSlots" = '[]'::jsonb
     WHERE "emergencyExtraSlots" IS NULL
        OR jsonb_typeof("emergencyExtraSlots") <> 'array';
    ALTER TABLE public.bookable_resources
      ALTER COLUMN "emergencyExtraSlots" SET DEFAULT '[]'::jsonb,
      ALTER COLUMN "emergencyExtraSlots" SET NOT NULL;
    ALTER TABLE public.bookable_resources ENABLE ROW LEVEL SECURITY;
  END IF;
END $$;
