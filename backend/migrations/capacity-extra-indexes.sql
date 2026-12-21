-- Capacity extra (2026-12-21) P2-1 + P1-2: trigram search indexes
-- (previously manual/scale-search-trigram.sql, never activated) and
-- notification orphan-ref expression indexes. In the run-all chain
-- now: CREATE INDEX CONCURRENTLY (runner detects it and skips the
-- wrapping transaction), IF NOT EXISTS everywhere, no new table
-- (no RLS statement needed). Expression indexes match the exact
-- translate() folds the queries use so the planner can use them:
-- catalog fold 'إأآٱةىؤئ'->'ااااهيوي', admin fold 'أإآةى'->'ااهي'.
-- Rollback: DROP INDEX CONCURRENTLY IF EXISTS <name>; per index.

CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- Audit search columns (also added by audit-hash-chain.sql, which
-- runs convergent AFTER this file; add-if-missing so the indexes
-- below never fail on a fresh chain).
ALTER TABLE public.audit_log ADD COLUMN IF NOT EXISTS "actorName" varchar(255);
ALTER TABLE public.audit_log ADD COLUMN IF NOT EXISTS "resourceName" varchar(255);

-- Vendor search (catalog.module.ts): folded nameAr, nameEn,
-- description/descriptionEn, phone substring.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_vendors_namear_trgm
  ON vendors USING gin ((translate("nameAr", 'إأآٱةىؤئ', 'ااااهيوي')) gin_trgm_ops);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_vendors_nameen_trgm
  ON vendors USING gin (("nameEn") gin_trgm_ops);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_vendors_desc_trgm
  ON vendors USING gin (description gin_trgm_ops);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_vendors_descen_trgm
  ON vendors USING gin (("descriptionEn") gin_trgm_ops);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_vendors_phone_trgm
  ON vendors USING gin (phone gin_trgm_ops);

-- Owner/user search: catalog fold + admin fold on fullName,
-- admin fold on email/phone.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_users_fullname_trgm
  ON users USING gin ((translate("fullName", 'إأآٱةىؤئ', 'ااااهيوي')) gin_trgm_ops);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_users_fullname_admin_trgm
  ON users USING gin ((translate("fullName", 'أإآةى', 'ااهي')) gin_trgm_ops);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_users_email_admin_trgm
  ON users USING gin ((translate(email, 'أإآةى', 'ااهي')) gin_trgm_ops);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_users_phone_admin_trgm
  ON users USING gin ((translate(phone, 'أإآةى', 'ااهي')) gin_trgm_ops);

-- Product search: nameAr/nameEn/description/descriptionEn ILIKE.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_products_namear_trgm
  ON products USING gin ("nameAr" gin_trgm_ops);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_products_nameen_trgm
  ON products USING gin (("nameEn") gin_trgm_ops);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_products_desc_trgm
  ON products USING gin (description gin_trgm_ops);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_products_descen_trgm
  ON products USING gin (("descriptionEn") gin_trgm_ops);

-- Jobs search: title/companyName/description/location ILike.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_jobs_title_trgm
  ON jobs USING gin (title gin_trgm_ops);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_jobs_company_trgm
  ON jobs USING gin ("companyName" gin_trgm_ops);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_jobs_desc_trgm
  ON jobs USING gin (description gin_trgm_ops);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_jobs_location_trgm
  ON jobs USING gin (location gin_trgm_ops);

-- Notification inbox search (admin fold) + orphan-cleanup refs.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_notifications_title_trgm
  ON notifications USING gin ((translate("titleAr", 'أإآةى', 'ااهي')) gin_trgm_ops);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_notifications_body_trgm
  ON notifications USING gin ((translate("bodyAr", 'أإآةى', 'ااهي')) gin_trgm_ops);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_notifications_vendor_ref
  ON notifications ((data->>'vendorId')) WHERE data->>'vendorId' IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_notifications_ticket_ref
  ON notifications ((data->>'ticketId')) WHERE data->>'ticketId' IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_notifications_order_ref
  ON notifications ((data->>'orderId')) WHERE data->>'orderId' IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_notifications_booking_ref
  ON notifications ((data->>'bookingId')) WHERE data->>'bookingId' IS NOT NULL;

-- Audit search (admin fold): action/actorName/resourceName.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_audit_action_trgm
  ON audit_log USING gin ((translate(action, 'أإآةى', 'ااهي')) gin_trgm_ops);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_audit_actor_trgm
  ON audit_log USING gin ((translate("actorName", 'أإآةى', 'ااهي')) gin_trgm_ops);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_audit_resource_trgm
  ON audit_log USING gin ((translate("resourceName", 'أإآةى', 'ااهي')) gin_trgm_ops);
