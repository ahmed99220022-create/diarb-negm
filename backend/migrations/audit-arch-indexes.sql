-- Audit-arch (2026-12-12): indexes for hot lookup paths that had no
-- index at all (seq scan per read as tables grow): OTP verify lookups,
-- order history, courier pool, notifications inbox, audit-by-actor/
-- resource, tickets/tasks queues, settlements vendor+period lookup.
-- The same indexes are declared with explicit names in
-- src/entities.ts, so a synchronize boot and this file converge on
-- the same objects. No new tables (RLS posture unchanged; rls.ts
-- re-asserts it at every boot). settlements index is NON-unique on
-- purpose — the unique backstop stays in r3fix-settlement-unique.sql
-- so synchronize can never fail boot over pre-existing duplicates.
-- Run on live BEFORE deploying the code, with CONCURRENTLY, so a
-- synchronize boot never builds them under a write lock:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f backend/migrations/audit-arch-indexes.sql
-- Idempotent and empty-DB safe (each table guarded on existence).
-- Never run inside a transaction block (CONCURRENTLY forbids it).

SELECT to_regclass('public.otp_codes') IS NOT NULL AS arch_has_otp \gset
\if :arch_has_otp
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_arch_otp_phone_purpose_created" ON "otp_codes" ("phone", "purpose", "createdAt");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_arch_otp_email_purpose_created" ON "otp_codes" ("email", "purpose", "createdAt");
\endif

SELECT to_regclass('public.products') IS NOT NULL AS arch_has_products \gset
\if :arch_has_products
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_arch_products_category_available" ON "products" ("categoryId", "isAvailable");
\endif

SELECT to_regclass('public.order_status_history') IS NOT NULL AS arch_has_history \gset
\if :arch_has_history
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_arch_order_history_order_created" ON "order_status_history" ("orderId", "createdAt");
\endif

SELECT to_regclass('public.deliveries') IS NOT NULL AS arch_has_deliveries \gset
\if :arch_has_deliveries
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_arch_deliveries_status_created" ON "deliveries" ("status", "createdAt");
\endif

SELECT to_regclass('public.couriers') IS NOT NULL AS arch_has_couriers \gset
\if :arch_has_couriers
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_arch_couriers_company" ON "couriers" ("companyId");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_arch_couriers_status_availability" ON "couriers" ("status", "availability");
\endif

SELECT to_regclass('public.subscriptions') IS NOT NULL AS arch_has_subs \gset
\if :arch_has_subs
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_arch_subscriptions_status_ends" ON "subscriptions" ("status", "endsAt");
\endif

SELECT to_regclass('public.notifications') IS NOT NULL AS arch_has_notifs \gset
\if :arch_has_notifs
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_arch_notifications_user_read_created" ON "notifications" ("userId", "isRead", "createdAt");
\endif

SELECT to_regclass('public.audit_log') IS NOT NULL AS arch_has_audit \gset
\if :arch_has_audit
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_arch_audit_actor_created" ON "audit_log" ("actorId", "createdAt");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_arch_audit_resource" ON "audit_log" ("resourceType", "resourceId");
\endif

SELECT to_regclass('public.reviews') IS NOT NULL AS arch_has_reviews \gset
\if :arch_has_reviews
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_arch_reviews_courier" ON "reviews" ("courierId");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_arch_reviews_order" ON "reviews" ("orderId");
\endif

SELECT to_regclass('public.verification_documents') IS NOT NULL AS arch_has_vdocs \gset
\if :arch_has_vdocs
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_arch_verif_docs_vendor" ON "verification_documents" ("vendorId");
\endif

SELECT to_regclass('public.vendor_violations') IS NOT NULL AS arch_has_violations \gset
\if :arch_has_violations
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_arch_vendor_violations_vendor_created" ON "vendor_violations" ("vendorId", "createdAt");
\endif

SELECT to_regclass('public.support_tickets') IS NOT NULL AS arch_has_tickets \gset
\if :arch_has_tickets
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_arch_tickets_status_created" ON "support_tickets" ("status", "createdAt");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_arch_tickets_assignee_status" ON "support_tickets" ("assigneeId", "status");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_arch_tickets_order" ON "support_tickets" ("orderId");
\endif

SELECT to_regclass('public.company_tasks') IS NOT NULL AS arch_has_tasks \gset
\if :arch_has_tasks
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_arch_company_tasks_assignee_status" ON "company_tasks" ("assigneeId", "status");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_arch_company_tasks_status_due" ON "company_tasks" ("status", "dueDate");
\endif

SELECT to_regclass('public.employees') IS NOT NULL AS arch_has_employees \gset
\if :arch_has_employees
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_arch_employees_department" ON "employees" ("departmentId");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_arch_employees_manager" ON "employees" ("managerId");
\endif

SELECT to_regclass('public.seeker_profiles') IS NOT NULL AS arch_has_seekers \gset
\if :arch_has_seekers
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_arch_seeker_user" ON "seeker_profiles" ("userId");
\endif

SELECT to_regclass('public.settlements') IS NOT NULL AS arch_has_settlements \gset
\if :arch_has_settlements
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_arch_settlements_vendor_period" ON "settlements" ("vendorId", "period");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_arch_settlements_created" ON "settlements" ("createdAt");
\endif
