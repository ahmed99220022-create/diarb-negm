-- Backstop for DB_SYNCHRONIZE=false deploys (house style: the
-- columns are added by synchronize; this file is the backstop, like
-- r61-order-delivery-phone.sql).
--
-- الطلبات المتأخرة بدون دفع (Ahmed 2026-12-09): آخر تذكير دوري لكل
-- طلب + عدّاد التذكيرات — الفحص كل 6 ساعات يذكّر فقط إن مرّت 6
-- ساعات على آخر تذكير.
--
-- لا جدول جديد هنا — عمودان على orders فقط، فلا حاجة لـ RLS
-- (قاعدة ~/AGENTS.md تخص الجداول الجديدة).
SELECT to_regclass('public.orders') IS NOT NULL AS has_orders \gset
\if :has_orders
ALTER TABLE orders ADD COLUMN IF NOT EXISTS "staleRemindedAt" timestamptz;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS "staleReminderCount" integer NOT NULL DEFAULT 0;
\endif
