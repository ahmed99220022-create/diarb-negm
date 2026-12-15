-- ============================================================================
-- مدد صلاحيات موظف النشاط المؤقتة (أحمد 2026-12-15)
-- ============================================================================
-- صاحب النشاط يفعّل/يعطّل صلاحية موظفه (أو عضويته كلها) لمدة محددة
-- فوق الوضع الدائم. النوافذ jsonb على صف الفريق، ومعروضة مع الدعوة
-- فتنتقل لصف الفريق لحظة القبول. الحسم عند القراءة في
-- team-permission-windows.ts — انتهاء النافذة يرجّع الوضع الدائم
-- بلا مهمة مجدولة.
--
-- أعمدة فقط على جدولين قائمين (RLS مفعّلة عليهما أصلًا) — لا جدول
-- جديد. آمن للتكرار، وآمن على قاعدة فارغة (حارس وجود الجدول).
-- الصفوف القائمة تأخذ [] = لا مدد = السلوك الحالي حرفيًا.
--
--   psql "$DATABASE_URL" -f backend/migrations/vendor-team-permission-windows.sql
SELECT to_regclass('public.vendor_team_members') IS NOT NULL AS has_team \gset
\if :has_team
ALTER TABLE vendor_team_members
  ADD COLUMN IF NOT EXISTS "permissionWindows" jsonb NOT NULL DEFAULT '[]'::jsonb;
UPDATE vendor_team_members SET "permissionWindows" = '[]'::jsonb
  WHERE "permissionWindows" IS NULL;
\endif
SELECT to_regclass('public.vendor_team_invitations') IS NOT NULL AS has_inv \gset
\if :has_inv
ALTER TABLE vendor_team_invitations
  ADD COLUMN IF NOT EXISTS "permissionWindows" jsonb NOT NULL DEFAULT '[]'::jsonb;
UPDATE vendor_team_invitations SET "permissionWindows" = '[]'::jsonb
  WHERE "permissionWindows" IS NULL;
\endif
