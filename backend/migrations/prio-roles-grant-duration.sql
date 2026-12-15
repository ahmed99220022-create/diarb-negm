-- مدة منح الصلاحيات (أولوية أحمد 2026-12-15 — فريق الأدوار والصلاحيات)
-- أعمدة تاريخ انتهاء اختيارية (NULL = دائم، سلوك كل الصفوف القديمة):
--   users.customRoleExpiresAt        انتهاء إسناد الدور المخصص
--   users.statusExpiresAt            انتهاء إيقاف الحساب (suspended بس)
--   vendor_team_members.expiresAt    انتهاء عضوية/صلاحيات فريق نشاط
--   vendor_team_invitations.expiresAt مدة المنح المعروضة مع الدعوة
--   users.canReviewExpiresAt/canAdsExpiresAt انتهاء إيقاف التقييم/الإعلانات
-- لا جداول جديدة (فلا RLS جديد — الجداول القائمة مفعّلة أصلًا).
-- يجب تشغيلها قبل إقلاع الكود الجديد على DB_SYNCHRONIZE=false:
-- حارس الدخول (common.ts loadGuardAuthRows) يقرأ users."statusExpiresAt"
-- في استعلامه الموحّد. آمنة على قاعدة فارغة ومتكررة التشغيل.
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f prio-roles-grant-duration.sql
DO $$
BEGIN
  IF to_regclass('public.users') IS NOT NULL THEN
    ALTER TABLE users ADD COLUMN IF NOT EXISTS "customRoleExpiresAt" timestamptz;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS "statusExpiresAt" timestamptz;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS "canReviewExpiresAt" timestamptz;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS "canAdsExpiresAt" timestamptz;
  END IF;
  IF to_regclass('public.vendor_team_members') IS NOT NULL THEN
    ALTER TABLE vendor_team_members ADD COLUMN IF NOT EXISTS "expiresAt" timestamptz;
  END IF;
  IF to_regclass('public.vendor_team_invitations') IS NOT NULL THEN
    ALTER TABLE vendor_team_invitations ADD COLUMN IF NOT EXISTS "expiresAt" timestamptz;
  END IF;
END $$;
