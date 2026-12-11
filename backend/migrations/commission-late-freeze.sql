-- تأخر عمولة التاجر + زر «تجميد النشاط» (أحمد 2026-12-11).
-- Backstop for DB_SYNCHRONIZE=false deploys (house style: الأعمدة
-- ينشئها synchronize، والملف ده شبكة أمان للتشغيل الحي).
-- لا جدول جديد هنا — أعمدة على vendors وcommission_statements بس،
-- فقاعدة RLS للجداول الجديدة (~/AGENTS.md) لا تنطبق؛ ومع ذلك نفعّل
-- RLS على الجدولين صراحةً (idempotent، نفس وضع باقي الجداول: بلا
-- policies وبلا FORCE — الباك إند يتصل كمالك الجدول فيتجاوزها).
-- EMPTY-DB SAFE: محروس بوجود الجدولين.
SELECT to_regclass('public.vendors') IS NOT NULL AS has_vendors \gset
\if :has_vendors
ALTER TABLE vendors ADD COLUMN IF NOT EXISTS "activityFrozen" boolean NOT NULL DEFAULT false;
ALTER TABLE vendors ADD COLUMN IF NOT EXISTS "frozenAt" timestamptz;
ALTER TABLE vendors ADD COLUMN IF NOT EXISTS "frozenById" varchar;
ALTER TABLE vendors ADD COLUMN IF NOT EXISTS "freezeReason" varchar;
ALTER TABLE vendors ENABLE ROW LEVEL SECURITY;
\endif
SELECT to_regclass('public.commission_statements') IS NOT NULL AS has_commission_statements \gset
\if :has_commission_statements
ALTER TABLE commission_statements ADD COLUMN IF NOT EXISTS "extendedUntil" varchar(10);
ALTER TABLE commission_statements ADD COLUMN IF NOT EXISTS "extendedById" varchar;
ALTER TABLE commission_statements ENABLE ROW LEVEL SECURITY;
\endif
