-- ultimate-db — ملف مندوب واحد لكل مستخدم (couriers."userId").
--
-- الحماية الأساسية في الكود: قفل استشاري (pg_advisory_xact_lock)
-- بمفتاح courier:<userId> داخل معاملة upsertCourierRequest وقبول
-- دعوة الفريق في PeopleService، فالتزامن يتسلسل حتى بلا هذا الفهرس
-- (كان 40 طلب تسجيل متزامن ينشئون صفّين لنفس المستخدم — مُثبت
-- محليًا 2026-12-12). هذا الملف يضيف الفهرس الفريد كحزام إضافي
-- على مستوى القاعدة — لكن بشرط صريح، بنفس نمط
-- r3fix-settlement-unique.sql:
--
--   * إن لم توجد تكرارات قديمة (نفس "userId" أكثر من مرة) يُنشأ
--     الفهرس الفريد.
--   * إن وُجدت تكرارات: لا يُحذف أي صف صامتًا ولا يفشل الملف —
--     يُطبع تحذير بعدد المجموعات المكررة ويُتخطى إنشاء الفهرس،
--     لأن أيّ الصفوف هو «ملف المندوب الصحيح» (خصوصًا إن كان
--     أحدهما معتمدًا وله توصيلات/ذمة) قرار مالك لا قرار هجرة.
--     بعد تنظيف يدوي موثق أعد تشغيل هذا الملف فيُنشأ الفهرس.
--
-- لهذا السبب الفهرس غير معرّف في كيان TypeORM: synchronize عند
-- الإقلاع كان سيحاول بناءه فوق تكرارات محتملة فيفشل إقلاع
-- الخلفية كلها. الكود يترجم 23505 إلى نفس الـ400 العربي إن وُجد.
--
-- لا جدول جديد هنا (couriers موجود وRLS مفعّل عليه أصلًا من
-- إقلاع الخلفية rls.ts)؛ سطر RLS أدناه تأكيد idempotent فقط.
-- آمن للتشغيل المتكرر، وآمن على قاعدة بلا جدول couriers بعد.
--
--   psql "$DATABASE_URL" -f backend/migrations/ultimate-db-courier-unique.sql
SELECT to_regclass('public.couriers') IS NOT NULL AS has_couriers \gset
\if :has_couriers
DO $$
DECLARE
  dup_groups integer;
BEGIN
  SELECT count(*) INTO dup_groups FROM (
    SELECT 1 FROM couriers
    GROUP BY "userId"
    HAVING count(*) > 1
  ) d;
  IF dup_groups > 0 THEN
    RAISE WARNING 'ultimate-db-courier-unique: % duplicate userId courier group(s) exist — unique index NOT created and NO rows deleted. Resolve duplicates manually (approved rows may carry deliveries/balances), then re-run this file.', dup_groups;
  ELSE
    CREATE UNIQUE INDEX IF NOT EXISTS "UQ_couriers_user_id"
      ON couriers ("userId");
  END IF;
END $$;
ALTER TABLE couriers ENABLE ROW LEVEL SECURITY;
\endif
