-- ============================================================================
-- تقسيم قسم السيارات لـ 4 أنواع (أحمد 2026-12-09):
-- مستعملة للبيع / جديدة للبيع / تأجير / ورش صيانة.
--
-- 1. عمود vendors."carsKind" (varchar، nullable): نوع نشاط السيارات
--    ('used' | 'new' | 'rental' | 'workshop'). null = قديم/غير محدد
--    = يُعامل معاملة المستعملة (تواصل بس، بلا دفع) — آمن للصفوف
--    القديمة. التأجير بس هو اللي مدفوع (حجز بسياسة دفع التاجر).
--    Backfill: بذرة السيارات المعروفة (معرض النور = مستعملة، مركز
--    الأمان = ورشة) + أي تاجر سيارات تاني بلا نوع = 'used'.
-- 2. عمودا لقطة عمولة الحجز bookings."commissionRateSnapshot"
--    (numeric 5,2، nullable) و bookings."commissionAccruesSnapshot"
--    (boolean، nullable): نفس قرار منتج 3 بتاع الطلبات — حجز أُنشئ
--    قبل تغيير النموذج/النسبة يفضل على لقطته (لا رجعية). null =
--    قبل الميزة = يُحسب بالشروط الحالية.
--
-- آمن لإعادة التشغيل (idempotent): كل عبارة IF NOT EXISTS.
-- لا جداول جديدة — فلا RLS جديد مطلوب هنا.
-- ============================================================================

ALTER TABLE vendors
  ADD COLUMN IF NOT EXISTS "carsKind" varchar;

ALTER TABLE bookings
  ADD COLUMN IF NOT EXISTS "commissionRateSnapshot" numeric(5,2),
  ADD COLUMN IF NOT EXISTS "commissionAccruesSnapshot" boolean;

-- Backfill: نشاطا السيارات البذريان المعروفان بالاسم؛ أي تاجر سيارات
-- تاني بلا نوع = 'used' (تواصل بس — الآمن للقديم).
UPDATE vendors v
SET "carsKind" = CASE
  WHEN v."nameAr" = 'مركز الأمان لصيانة السيارات' THEN 'workshop'
  ELSE 'used'
END
FROM categories c
WHERE v."categoryId" = c.id
  AND c.slug = 'cars'
  AND v."carsKind" IS NULL;
