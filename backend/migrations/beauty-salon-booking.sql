-- صالونات/مواعيد (2026-12-21): مدة خدمة/عربون لكل خدمة، مدة حجز
-- فعلية + ختم تذكير، وقائمة انتظار عامة. الجدول الجديد يفعّل RLS
-- في هجرته نفسها (قاعدة AGENTS.md) بلا سياسات (deny-all).
ALTER TABLE IF EXISTS products ADD COLUMN IF NOT EXISTS "serviceDurationMinutes" int;
ALTER TABLE IF EXISTS products ADD COLUMN IF NOT EXISTS "depositAmount" decimal(10,2);
ALTER TABLE IF EXISTS bookings ADD COLUMN IF NOT EXISTS "durationMinutes" int;
ALTER TABLE IF EXISTS bookings ADD COLUMN IF NOT EXISTS "reminderSentAt" timestamptz;
CREATE TABLE IF NOT EXISTS booking_waitlist (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "userId" varchar NOT NULL,
  "vendorId" varchar NOT NULL,
  "resourceId" varchar,
  "productId" varchar,
  date date NOT NULL,
  "startTime" varchar NOT NULL,
  "durationMinutes" int NOT NULL DEFAULT 60,
  status varchar NOT NULL DEFAULT 'waiting',
  "notifiedAt" timestamptz,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "IDX_booking_waitlist_vendor_date_status"
  ON booking_waitlist ("vendorId", date, status);
CREATE INDEX IF NOT EXISTS "IDX_booking_waitlist_user_status"
  ON booking_waitlist ("userId", status);
ALTER TABLE booking_waitlist ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.booking_waitlist FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON public.booking_waitlist FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON public.booking_waitlist FROM authenticated';
  END IF;
END $$;
