-- ============================================================================
-- مرحلة أ-2 (أحمد 2026-12-10) — نوع كمية المنتج: محدودة / مفتوحة
--
-- products."quantityType": 'limited' (مخزون حقيقي ينقص مع الطلب ويقف
-- عند الصفر — صيدلية) أو 'open' (بلا حد، stock لا ينقص ولا يحجب —
-- مطعم). الافتراضي 'limited' لكل الصفوف القديمة: كل منتج موجود كان
-- يخضع لفحص المخزون، فالسلوك يفضل حرفيًا لحد ما التاجر يحوّل بنفسه.
--
-- order_items."quantityType": لقطة النوع وقت إنشاء البند — الإلغاء/
-- الاسترداد يرجّع المخزون فقط للبنود اللي حجزت من مخزون محدود فعلًا.
-- الافتراضي 'limited' لأن كل الطلبات القديمة حجزت من المخزون.
--
-- وصف المنتج موجود أصلًا (products.description) — لا عمود جديد له.
-- لا جداول جديدة — فلا RLS جديد مطلوب (الجدولان عليهما RLS من قبل).
-- آمن لإعادة التشغيل (idempotent).
-- ============================================================================

ALTER TABLE products
  ADD COLUMN IF NOT EXISTS "quantityType" varchar NOT NULL DEFAULT 'limited';

ALTER TABLE order_items
  ADD COLUMN IF NOT EXISTS "quantityType" varchar NOT NULL DEFAULT 'limited';

-- توسيع وصف المنتج لحد العقد الموحد 2000 (كان varchar(255) الافتراضي
-- بينما DTO يقبل 2000 — وصف 256..2000 كان يفشل بخطأ DB). إعادة
-- التشغيل آمنة (نفس النوع). عند الإقلاع يطبّقه synchronize من
-- تعريف الكيان أصلًا؛ هذا الملف توثيق/احتياط يدوي فقط.
ALTER TABLE products
  ALTER COLUMN description TYPE varchar(2000);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'products_quantity_type_check'
  ) THEN
    ALTER TABLE products
      ADD CONSTRAINT products_quantity_type_check
      CHECK ("quantityType" IN ('limited', 'open'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'order_items_quantity_type_check'
  ) THEN
    ALTER TABLE order_items
      ADD CONSTRAINT order_items_quantity_type_check
      CHECK ("quantityType" IN ('limited', 'open'));
  END IF;
END $$;
