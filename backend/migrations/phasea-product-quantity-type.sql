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

ALTER TABLE IF EXISTS products
  ADD COLUMN IF NOT EXISTS "quantityType" varchar NOT NULL DEFAULT 'limited';

ALTER TABLE IF EXISTS order_items
  ADD COLUMN IF NOT EXISTS "quantityType" varchar NOT NULL DEFAULT 'limited';

-- وصف المنتج: العمود varchar بلا حد أصلًا، وحده التطبيقي 2000
-- (DTO/خدمة/Excel) — لا ALTER له: تصغيره لـ varchar(2000) يعيد
-- كتابة الجدول ويفشل على بيانات حية.

DO $$
BEGIN
  IF to_regclass('public.products') IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'products_quantity_type_check'
  ) THEN
    ALTER TABLE products
      ADD CONSTRAINT products_quantity_type_check
      CHECK ("quantityType" IN ('limited', 'open'));
  END IF;
  IF to_regclass('public.order_items') IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'order_items_quantity_type_check'
  ) THEN
    ALTER TABLE order_items
      ADD CONSTRAINT order_items_quantity_type_check
      CHECK ("quantityType" IN ('limited', 'open'));
  END IF;
END $$;
