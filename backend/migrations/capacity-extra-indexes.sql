-- Capacity extra (2026-12-21) P2-1 + P1-2: trigram search indexes
-- (previously manual/scale-search-trigram.sql, never activated) and
-- notification orphan-ref expression indexes. In the run-all chain
-- now: CREATE INDEX CONCURRENTLY (runner detects it and skips the
-- wrapping transaction), IF NOT EXISTS everywhere, no new table
-- (no RLS statement needed). Expression indexes match the exact
-- translate() folds the queries use so the planner can use them:
-- catalog fold 'إأآٱةىؤئ'->'ااااهيوي', admin fold 'أإآةى'->'ااهي'.
-- Rollback: DROP INDEX CONCURRENTLY IF EXISTS <name>; per index.
-- Partial-schema safe (verify-chain fixture, 2026-12-21): every
-- index below is guarded on its table + ALL its columns existing
-- (psql \gset/\if, same pattern as fk-support-indexes.sql) — a
-- minimal pre-existing table skips the index instead of failing
-- the chain; production-shaped schemas create every index.

-- Adv5-backup P2-7: pg_trgm extension + audit_log search columns
-- live in capacity-extra-prep.sql (transactional, recorded
-- before this file). This file is ONLY idempotent
-- CREATE INDEX CONCURRENTLY statements, so a failure here
-- leaves nothing half-applied but indexes, and re-running
-- converges.

-- Vendor search (catalog.module.ts): folded nameAr, nameEn,
-- description/descriptionEn, phone substring.
SELECT (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='vendors' AND column_name IN ('nameAr')) = 1 AS capx_1 \gset
\if :capx_1
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_vendors_namear_trgm
  ON vendors USING gin ((translate("nameAr", 'إأآٱةىؤئ', 'ااااهيوي')) gin_trgm_ops);
\endif
SELECT (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='vendors' AND column_name IN ('nameEn')) = 1 AS capx_2 \gset
\if :capx_2
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_vendors_nameen_trgm
  ON vendors USING gin (("nameEn") gin_trgm_ops);
\endif
SELECT (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='vendors' AND column_name IN ('description')) = 1 AS capx_3 \gset
\if :capx_3
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_vendors_desc_trgm
  ON vendors USING gin (description gin_trgm_ops);
\endif
SELECT (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='vendors' AND column_name IN ('descriptionEn')) = 1 AS capx_4 \gset
\if :capx_4
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_vendors_descen_trgm
  ON vendors USING gin (("descriptionEn") gin_trgm_ops);
\endif
SELECT (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='vendors' AND column_name IN ('phone')) = 1 AS capx_5 \gset
\if :capx_5
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_vendors_phone_trgm
  ON vendors USING gin (phone gin_trgm_ops);
\endif

-- Owner/user search: catalog fold + admin fold on fullName,
-- admin fold on email/phone.
SELECT (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='users' AND column_name IN ('fullName')) = 1 AS capx_6 \gset
\if :capx_6
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_users_fullname_trgm
  ON users USING gin ((translate("fullName", 'إأآٱةىؤئ', 'ااااهيوي')) gin_trgm_ops);
\endif
SELECT (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='users' AND column_name IN ('fullName')) = 1 AS capx_7 \gset
\if :capx_7
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_users_fullname_admin_trgm
  ON users USING gin ((translate("fullName", 'أإآةى', 'ااهي')) gin_trgm_ops);
\endif
SELECT (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='users' AND column_name IN ('email')) = 1 AS capx_8 \gset
\if :capx_8
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_users_email_admin_trgm
  ON users USING gin ((translate(email, 'أإآةى', 'ااهي')) gin_trgm_ops);
\endif
SELECT (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='users' AND column_name IN ('phone')) = 1 AS capx_9 \gset
\if :capx_9
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_users_phone_admin_trgm
  ON users USING gin ((translate(phone, 'أإآةى', 'ااهي')) gin_trgm_ops);
\endif

-- Product search: nameAr/nameEn/description/descriptionEn ILIKE.
SELECT (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='products' AND column_name IN ('nameAr')) = 1 AS capx_10 \gset
\if :capx_10
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_products_namear_trgm
  ON products USING gin ("nameAr" gin_trgm_ops);
\endif
SELECT (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='products' AND column_name IN ('nameEn')) = 1 AS capx_11 \gset
\if :capx_11
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_products_nameen_trgm
  ON products USING gin (("nameEn") gin_trgm_ops);
\endif
SELECT (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='products' AND column_name IN ('description')) = 1 AS capx_12 \gset
\if :capx_12
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_products_desc_trgm
  ON products USING gin (description gin_trgm_ops);
\endif
SELECT (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='products' AND column_name IN ('descriptionEn')) = 1 AS capx_13 \gset
\if :capx_13
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_products_descen_trgm
  ON products USING gin (("descriptionEn") gin_trgm_ops);
\endif

-- Jobs search: title/companyName/description/location ILike.
SELECT (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='jobs' AND column_name IN ('title')) = 1 AS capx_14 \gset
\if :capx_14
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_jobs_title_trgm
  ON jobs USING gin (title gin_trgm_ops);
\endif
SELECT (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='jobs' AND column_name IN ('companyName')) = 1 AS capx_15 \gset
\if :capx_15
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_jobs_company_trgm
  ON jobs USING gin ("companyName" gin_trgm_ops);
\endif
SELECT (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='jobs' AND column_name IN ('description')) = 1 AS capx_16 \gset
\if :capx_16
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_jobs_desc_trgm
  ON jobs USING gin (description gin_trgm_ops);
\endif
SELECT (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='jobs' AND column_name IN ('location')) = 1 AS capx_17 \gset
\if :capx_17
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_jobs_location_trgm
  ON jobs USING gin (location gin_trgm_ops);
\endif

-- Notification inbox search (admin fold) + orphan-cleanup refs.
SELECT (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='notifications' AND column_name IN ('titleAr')) = 1 AS capx_18 \gset
\if :capx_18
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_notifications_title_trgm
  ON notifications USING gin ((translate("titleAr", 'أإآةى', 'ااهي')) gin_trgm_ops);
\endif
SELECT (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='notifications' AND column_name IN ('bodyAr')) = 1 AS capx_19 \gset
\if :capx_19
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_notifications_body_trgm
  ON notifications USING gin ((translate("bodyAr", 'أإآةى', 'ااهي')) gin_trgm_ops);
\endif
SELECT (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='notifications' AND column_name IN ('data')) = 1 AS capx_20 \gset
\if :capx_20
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_notifications_vendor_ref
  ON notifications ((data->>'vendorId')) WHERE data->>'vendorId' IS NOT NULL;
\endif
SELECT (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='notifications' AND column_name IN ('data')) = 1 AS capx_21 \gset
\if :capx_21
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_notifications_ticket_ref
  ON notifications ((data->>'ticketId')) WHERE data->>'ticketId' IS NOT NULL;
\endif
SELECT (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='notifications' AND column_name IN ('data')) = 1 AS capx_22 \gset
\if :capx_22
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_notifications_order_ref
  ON notifications ((data->>'orderId')) WHERE data->>'orderId' IS NOT NULL;
\endif
SELECT (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='notifications' AND column_name IN ('data')) = 1 AS capx_23 \gset
\if :capx_23
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_notifications_booking_ref
  ON notifications ((data->>'bookingId')) WHERE data->>'bookingId' IS NOT NULL;
\endif

-- Audit search (admin fold): action/actorName/resourceName.
SELECT (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='audit_log' AND column_name IN ('action')) = 1 AS capx_24 \gset
\if :capx_24
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_audit_action_trgm
  ON audit_log USING gin ((translate(action, 'أإآةى', 'ااهي')) gin_trgm_ops);
\endif
SELECT (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='audit_log' AND column_name IN ('actorName')) = 1 AS capx_25 \gset
\if :capx_25
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_audit_actor_trgm
  ON audit_log USING gin ((translate("actorName", 'أإآةى', 'ااهي')) gin_trgm_ops);
\endif
SELECT (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='audit_log' AND column_name IN ('resourceName')) = 1 AS capx_26 \gset
\if :capx_26
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_audit_resource_trgm
  ON audit_log USING gin ((translate("resourceName", 'أإآةى', 'ااهي')) gin_trgm_ops);
\endif

-- Coverage P2-5 (2026-12-21): relationship columns on hot paths
-- with no index starting on them (orphan cleanup, category tree,
-- zone/address lookups, doctor assignment, fee-matrix reverse
-- lookup, favorite target). favorites.targetId gets its own
-- leading-column index: the existing (targetType, targetId) and
-- (userId, targetType, targetId) indexes cannot serve a
-- targetId-only lookup. CONCURRENTLY + IF NOT EXISTS like the
-- rest of this file; tables/columns all exist by this chain
-- position (fresh-schema baseline + clinic-emergency).
SELECT (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='categories' AND column_name IN ('parentId')) = 1 AS capx_27 \gset
\if :capx_27
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_categories_parent
  ON categories ("parentId");
\endif
SELECT (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='addresses' AND column_name IN ('zoneId')) = 1 AS capx_28 \gset
\if :capx_28
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_addresses_zone
  ON addresses ("zoneId");
\endif
SELECT (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='orders' AND column_name IN ('addressId')) = 1 AS capx_29 \gset
\if :capx_29
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_orders_address
  ON orders ("addressId");
\endif
SELECT (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='orders' AND column_name IN ('deliveryGroupId')) = 1 AS capx_30 \gset
\if :capx_30
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_orders_delivery_group
  ON orders ("deliveryGroupId");
\endif
SELECT (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='bookable_resources' AND column_name IN ('categoryId')) = 1 AS capx_31 \gset
\if :capx_31
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_resources_category
  ON bookable_resources ("categoryId");
\endif
SELECT (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='bookable_resources' AND column_name IN ('assignedUserId')) = 1 AS capx_32 \gset
\if :capx_32
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_resources_assigned
  ON bookable_resources ("assignedUserId");
\endif
SELECT (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='delivery_fee_matrix' AND column_name IN ('destinationZoneId')) = 1 AS capx_33 \gset
\if :capx_33
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_fee_matrix_destination
  ON delivery_fee_matrix ("destinationZoneId");
\endif
SELECT (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='favorites' AND column_name IN ('targetId')) = 1 AS capx_34 \gset
\if :capx_34
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap_favorites_target
  ON favorites ("targetId");
\endif
