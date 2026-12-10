-- «ادفع الاشتراك الأول قبل النشر» (أحمد 2026-12-09): سماح صريح من
-- المالك بنشر أول منتج/إعلان/مورد قبل دفع أول اشتراك. بلا سماح، التاجر
-- الجديد المعتمَد بنموذج إيراد فيه اشتراك بمبلغ > 0 لا ينشر شيئًا حتى
-- يُؤكَّد دفع أول اشتراك (الدفتر هو الحكم — هذا الحقل سماح فقط).
-- عمود فقط، بلا جدول جديد → بلا سؤال RLS جديد.
-- EMPTY-DB SAFE (R3 merge sync): guarded on vendors existing.
SELECT to_regclass('public.vendors') IS NOT NULL AS has_vendors \gset
\if :has_vendors
ALTER TABLE vendors
  ADD COLUMN IF NOT EXISTS "firstListingAllowed" boolean NOT NULL DEFAULT false;
\endif
