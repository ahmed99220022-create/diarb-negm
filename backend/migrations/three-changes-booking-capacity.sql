-- ============================================================================
-- 3 تعديلات أحمد (2026-12-09) — سعة الحجوزات + منع الحجز المزدوج
-- للملاعب فقط
--
-- 1. عمودان جديدان على bookable_resources: maxBookingsPerHalfHour /
--    maxBookingsPerHour (int، nullable — null = الافتراضي 1). التاجر
--    يحدد سعة مكانه (مثال: بلايستيشن 4 حجوزات في الساعة)؛ الملاعب
--    دايمًا 1 فعليًا بسبب منع الحجز المزدوج.
-- 2. عمود bookings."resourceType" (varchar، nullable — لقطة من نوع
--    المورد وقت الإنشاء؛ null لحجوزات الخدمة بلا مورد) + backfill من
--    نوع المورد الحالي.
-- 3. القيد الفريد الجزئي على (resourceId, date, startTime) يصبح
--    للملاعب بس: WHERE status IN (...) AND "resourceType" = 'field'.
--    باقي الأنواع سعتها من فحص السعة في createBooking.
--
-- اسم القيد IDX_bookings_field_double_booking هو اسم الـ entity
-- في entities.ts (و fresh-schema-convergence.sql) — اسم واحد فقط،
-- فلا ينشئ synchronize قيدًا مكررًا. الـ DO block أدناه يحذف أي
-- قيد قديم بنفس الأعمدة مهما كان اسمه (بما فيه الاسم المولَّد
-- IDX_4735c8dbeb58f57f2331a2011e من تشغيلات أقدم لهذا الملف)،
-- عشان القاعدة اللي اتعملت قبل التعديل تتنظف.
--
-- آمن لإعادة التشغيل (idempotent): كل عبارة IF NOT EXISTS / IF EXISTS.
-- لا جداول جديدة — فلا RLS جديد مطلوب هنا.
-- ============================================================================

-- EMPTY-DB SAFE (R3 merge sync): guarded on bookable_resources, bookings existing.
SELECT to_regclass('public.bookable_resources') IS NOT NULL AND to_regclass('public.bookings') IS NOT NULL AS has_booking_capacity_tables \gset
\if :has_booking_capacity_tables
ALTER TABLE bookable_resources
  ADD COLUMN IF NOT EXISTS "maxBookingsPerHalfHour" integer,
  ADD COLUMN IF NOT EXISTS "maxBookingsPerHour" integer;

ALTER TABLE bookings
  ADD COLUMN IF NOT EXISTS "resourceType" varchar;

-- Backfill: نوع المورد وقت الإنشاء من المورد الحالي (الحجوزات اللي
-- لسه مربوطة بمورد). حجوزات الخدمة (resourceId null) تفضل null.
UPDATE bookings b
SET "resourceType" = r.type
FROM bookable_resources r
-- DB hardening: resourceId is varchar in entities.ts, id is uuid —
-- cast both sides (varchar = uuid has no operator; this file failed
-- on a synchronize-created schema before the cast). lower/btrim:
-- a varchar copy of a uuid may carry upper-case hex or padding,
-- while uuid::text is always lower-case — a plain text compare
-- silently misses those rows and leaves resourceType null, which
-- would exempt a field booking from the double-booking index.
WHERE lower(btrim(b."resourceId"::text)) = lower(btrim(r.id::text))
  AND b."resourceType" IS NULL;

-- احذف القيد القديم العام (نفس الأعمدة، بلا شرط resourceType) مهما
-- كان اسمه — الاسم المولَّد من TypeORM أو أي اسم يدوي.
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT indexname FROM pg_indexes
    WHERE schemaname = 'public' AND tablename = 'bookings'
      AND indexdef LIKE '%"resourceId"%'
      AND indexdef LIKE '%"startTime"%'
      AND (indexdef NOT LIKE '%"resourceType"%'
           -- stale auto name from an earlier run of this file: the
           -- entity/fresh-convergence name below is the one name;
           -- keeping both leaves a duplicate unique index (drift).
           OR indexname = 'IDX_4735c8dbeb58f57f2331a2011e')
  LOOP
    EXECUTE 'DROP INDEX IF EXISTS "' || r.indexname || '"';
  END LOOP;
END $$;

-- القيد الجديد: منع الحجز المزدوج للملاعب بس. الاسم هو اسم
-- الـ entity في entities.ts و fresh-schema-convergence.sql
-- (IDX_bookings_field_double_booking) — اسم واحد فقط.
CREATE UNIQUE INDEX IF NOT EXISTS "IDX_bookings_field_double_booking"
  ON bookings ("resourceId", "date", "startTime")
  WHERE "status" IN ('confirmed', 'awaiting_payment_confirmation')
    AND "resourceType" = 'field';
\endif
