-- R3-D120 — تسوية واحدة لكل تاجر + فترة (settlements).
--
-- الحماية الأساسية في الكود: قفل استشاري (pg_advisory_xact_lock)
-- بمفتاح التاجر+الفترة داخل معاملة الإنشاء في SettlementsService،
-- فالتزامن يتسلسل حتى بلا هذا الفهرس. هذا الملف يضيف الفهرس
-- الفريد كحزام إضافي على مستوى القاعدة — لكن بشرط صريح:
--
--   * إن لم توجد تكرارات قديمة (نفس vendorId+period أكثر من مرة)
--     يُنشأ الفهرس الفريد.
--   * إن وُجدت تكرارات: لا يُحذف أي صف صامتًا ولا يفشل الملف —
--     يُطبع تحذير بعدد المجموعات المكررة ويُتخطى إنشاء الفهرس،
--     لأن أيّ الصفوف هو «التسوية الصحيحة» (خصوصًا إن كان أحدها
--     مدفوعًا) قرار مالك/محاسب لا قرار هجرة. بعد تنظيف يدوي
--     موثق أعد تشغيل هذا الملف فيُنشأ الفهرس.
--
-- لهذا السبب الفهرس غير معرّف في كيان TypeORM: synchronize عند
-- الإقلاع كان سيحاول بناءه فوق تكرارات محتملة فيفشل إقلاع
-- الخلفية كلها. الكود يترجم 23505 إلى 409 عربي إن وُجد الفهرس.
--
-- لا جدول جديد هنا (settlements موجود وRLS مفعّل عليه أصلًا من
-- إقلاع الخلفية rls.ts)؛ سطر RLS أدناه تأكيد idempotent فقط.
-- آمن للتشغيل المتكرر، وآمن على قاعدة بلا جدول settlements بعد.
--
--   psql "$DATABASE_URL" -f backend/migrations/r3fix-settlement-unique.sql
SELECT to_regclass('public.settlements') IS NOT NULL AS has_settlements \gset
\if :has_settlements
DO $$
DECLARE
  dup_groups integer;
BEGIN
  SELECT count(*) INTO dup_groups FROM (
    SELECT 1 FROM settlements
    GROUP BY "vendorId", period
    HAVING count(*) > 1
  ) d;
  IF dup_groups > 0 THEN
    RAISE WARNING 'r3fix-settlement-unique: % duplicate vendor+period settlement group(s) exist — unique index NOT created and NO rows deleted. Resolve duplicates manually (paid rows are payout history), then re-run this file.', dup_groups;
  ELSE
    CREATE UNIQUE INDEX IF NOT EXISTS "UQ_settlements_vendor_period"
      ON settlements ("vendorId", period);
  END IF;
END $$;
ALTER TABLE settlements ENABLE ROW LEVEL SECURITY;
\endif
