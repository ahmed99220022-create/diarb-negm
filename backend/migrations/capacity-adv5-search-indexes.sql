-- Capacity-adv5 P1-4 (2026-12-21): folded trigram expression
-- indexes that match the product/vendor search expressions VERBATIM.
-- capacity-extra-indexes.sql indexed raw product columns, but
-- comparePrices/searchDrugs query
--   translate(p."nameAr", 'إأآٱةىؤئ', 'ااااهيوي') ILIKE ...
-- (COALESCE wrapper removed in the same change), so the planner
-- could not use the raw indexes and every public search was a
-- sequential scan. vendors."descriptionAr" had no index at all and
-- is now queried folded like nameAr. No new table (no RLS statement
-- needed; existing tables keep theirs, deny-all sweep follows).
-- CREATE INDEX CONCURRENTLY (runner detects it and skips the
-- wrapping transaction), IF NOT EXISTS everywhere, idempotent.
-- The older raw product indexes stay: other raw ILIKE paths may
-- still use them; dropping them is a separate reviewed decision.
-- Rollback: DROP INDEX CONCURRENTLY IF EXISTS <name>; per index.
-- Partial-schema safe (verify-chain fixture, 2026-12-21): every
-- index below is guarded on its table + ALL its columns existing
-- (psql \gset/\if, same pattern as fk-support-indexes.sql) — a
-- minimal pre-existing table skips the index instead of failing
-- the chain; production-shaped schemas create every index.

CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- Product search (comparePrices + searchDrugs): all five columns
-- are queried folded, so all five indexes are folded expressions.
SELECT (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='products' AND column_name IN ('nameAr')) = 1 AS cap5_1 \gset
\if :cap5_1
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap5_products_namear_fold_trgm
  ON products USING gin ((translate("nameAr", 'إأآٱةىؤئ', 'ااااهيوي')) gin_trgm_ops);
\endif
SELECT (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='products' AND column_name IN ('nameEn')) = 1 AS cap5_2 \gset
\if :cap5_2
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap5_products_nameen_fold_trgm
  ON products USING gin ((translate("nameEn", 'إأآٱةىؤئ', 'ااااهيوي')) gin_trgm_ops);
\endif
SELECT (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='products' AND column_name IN ('description')) = 1 AS cap5_3 \gset
\if :cap5_3
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap5_products_desc_fold_trgm
  ON products USING gin ((translate(description, 'إأآٱةىؤئ', 'ااااهيوي')) gin_trgm_ops);
\endif
SELECT (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='products' AND column_name IN ('descriptionEn')) = 1 AS cap5_4 \gset
\if :cap5_4
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap5_products_descen_fold_trgm
  ON products USING gin ((translate("descriptionEn", 'إأآٱةىؤئ', 'ااااهيوي')) gin_trgm_ops);
\endif
SELECT (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='products' AND column_name IN ('descriptionAr')) = 1 AS cap5_5 \gset
\if :cap5_5
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap5_products_descar_fold_trgm
  ON products USING gin ((translate("descriptionAr", 'إأآٱةىؤئ', 'ااااهيوي')) gin_trgm_ops);
\endif

-- Vendor search: nameAr folded + nameEn/description/descriptionEn
-- raw already indexed by capacity-extra-indexes.sql; descriptionAr
-- was unindexed and is now queried folded.
SELECT (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='vendors' AND column_name IN ('descriptionAr')) = 1 AS cap5_6 \gset
\if :cap5_6
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap5_vendors_descar_fold_trgm
  ON vendors USING gin ((translate("descriptionAr", 'إأآٱةىؤئ', 'ااااهيوي')) gin_trgm_ops);
\endif
