-- Backstop for DB_SYNCHRONIZE=false deploys (house style: the
-- column is added by synchronize; this file is the backstop, like
-- r61-order-delivery-phone.sql).
--
-- Ahmed 2026-12-09 — «الإلغاء بيلغي الطلب كامل ويتكتب جنبه مين اللي
-- لغاه والسبب ايه»: مين اللي لغى الطلب (user id) — يُعرض جنب الطلب
-- مع cancelReason. لا جدول جديد هنا — عمود على orders فقط، فلا حاجة
-- لـ RLS.
SELECT to_regclass('public.orders') IS NOT NULL AS has_orders \gset
\if :has_orders
ALTER TABLE orders ADD COLUMN IF NOT EXISTS "cancelledBy" uuid;
\endif
