-- فكرة 2 (أحمد 2026-12-10) — شركات التوصيل والمناديب:
-- الشركة تسجّل كعميل وتطلب تكون تاجر (قسم النقل والتوصيل) وتضيف
-- مناديبها بنفسها؛ الحر له كشفه المنفصل وذمته المنفصلة.
-- أعمدة جديدة على جدولين قائمين (RLS مفعّلة عليهم أصلًا
-- من r3-new-tables-rls.sql، فمفيش ENABLE جديد مطلوب هنا).
-- synchronize بيضيفها لوحده؛ الملف ده backstop لنشر DB_SYNCHRONIZE=false.
ALTER TABLE IF EXISTS delivery_companies
  ADD COLUMN IF NOT EXISTS "vendorId" uuid,
  ADD COLUMN IF NOT EXISTS "ownerUserId" uuid;
SELECT to_regclass('public.delivery_companies') IS NOT NULL AS idea2_has_companies \gset
\if :idea2_has_companies
CREATE UNIQUE INDEX IF NOT EXISTS "IDX_delivery_companies_vendorId"
  ON delivery_companies ("vendorId");
\endif
ALTER TABLE IF EXISTS couriers
  ADD COLUMN IF NOT EXISTS "affiliationSource" varchar;

-- دعوات فريق النشاط (توضيحات أحمد 2026-12-10): جدول جديد، فـRLS
-- تتفعّل عليه في نفس الهجرة (قاعدة 2026-12-09) — وenforceRlsOnAllTables
-- على الإقلاع backstop تاني.
CREATE TABLE IF NOT EXISTS vendor_team_invitations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "vendorId" varchar NOT NULL,
  "inviteeUserId" varchar NOT NULL,
  "invitedBy" varchar NOT NULL,
  role varchar NOT NULL DEFAULT 'staff',
  permissions jsonb NOT NULL DEFAULT '[]',
  status varchar NOT NULL DEFAULT 'pending',
  "respondedAt" timestamptz,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "IDX_vendor_team_invitations_vendor_invitee_status"
  ON vendor_team_invitations ("vendorId", "inviteeUserId", status);
CREATE INDEX IF NOT EXISTS "IDX_vendor_team_invitations_invitee_status"
  ON vendor_team_invitations ("inviteeUserId", status);
ALTER TABLE vendor_team_invitations ENABLE ROW LEVEL SECURITY;
