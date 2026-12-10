-- ============================================================================
-- F32 DISCOVERY (restored 2026-12-10) — favorites + stock_watchers RLS
-- ============================================================================
-- New tables from the restored discovery slice: `favorites` (pin/star
-- vendor|product) and `stock_watchers` («نبّهني عند التوفر»), plus
-- products."lastStockoutAt". TypeORM synchronize creates the tables /
-- column on boot, and src/rls.ts enforces ENABLE ROW LEVEL SECURITY on
-- every entity table at boot (no policies, no FORCE — backend connects
-- as table owner and bypasses RLS; the public REST API cannot read or
-- write them). This file is the explicit backstop for a
-- DB_SYNCHRONIZE=false deploy and satisfies the house rule that every
-- new table enables RLS in its own migration.
--
-- Safe to run repeatedly; guarded so it exits 0 before synchronize has
-- created the tables.
SELECT to_regclass('public.favorites') IS NOT NULL AS has_favorites \gset
\if :has_favorites
ALTER TABLE "favorites" ENABLE ROW LEVEL SECURITY;
\endif
SELECT to_regclass('public.stock_watchers') IS NOT NULL AS has_stock_watchers \gset
\if :has_stock_watchers
ALTER TABLE "stock_watchers" ENABLE ROW LEVEL SECURITY;
\endif
SELECT to_regclass('public.products') IS NOT NULL AS has_products \gset
\if :has_products
ALTER TABLE products ADD COLUMN IF NOT EXISTS "lastStockoutAt" timestamptz;
\endif
