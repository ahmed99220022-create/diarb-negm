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

CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- Product search (comparePrices + searchDrugs): all five columns
-- are queried folded, so all five indexes are folded expressions.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap5_products_namear_fold_trgm
  ON products USING gin ((translate("nameAr", 'إأآٱةىؤئ', 'ااااهيوي')) gin_trgm_ops);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap5_products_nameen_fold_trgm
  ON products USING gin ((translate("nameEn", 'إأآٱةىؤئ', 'ااااهيوي')) gin_trgm_ops);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap5_products_desc_fold_trgm
  ON products USING gin ((translate(description, 'إأآٱةىؤئ', 'ااااهيوي')) gin_trgm_ops);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap5_products_descen_fold_trgm
  ON products USING gin ((translate("descriptionEn", 'إأآٱةىؤئ', 'ااااهيوي')) gin_trgm_ops);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap5_products_descar_fold_trgm
  ON products USING gin ((translate("descriptionAr", 'إأآٱةىؤئ', 'ااااهيوي')) gin_trgm_ops);

-- Vendor search: nameAr folded + nameEn/description/descriptionEn
-- raw already indexed by capacity-extra-indexes.sql; descriptionAr
-- was unindexed and is now queried folded.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cap5_vendors_descar_fold_trgm
  ON vendors USING gin ((translate("descriptionAr", 'إأآٱةىؤئ', 'ااااهيوي')) gin_trgm_ops);
