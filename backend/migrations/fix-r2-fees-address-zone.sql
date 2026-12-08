-- ============================================================================
-- Fix round 2 (D6) — address stores its chosen delivery zone/place:
-- addresses.zoneId + addresses.placeName
-- ============================================================================
-- The customer picks a delivery zone/place in the address form (built
-- from the LIVE fee table), and the choice is now persisted on the
-- address itself instead of being re-derived from the free-text
-- district on every read (which fell back to z-city and mis-priced
-- the address). Railway boots with TypeORM `synchronize`
-- (DB_SYNCHRONIZE unset), which adds the columns itself; this file
-- is the backstop for a DB_SYNCHRONIZE=false deploy (VPS path) and
-- for any environment where synchronize is off.
--
-- Safe to run repeatedly: IF NOT EXISTS. Existing rows get NULL,
-- which is exactly what the readers treat as "derive from the area
-- text as before" (legacy keyword lookup, then z-city).
--
--   psql "$DATABASE_URL" -f backend/migrations/fix-r2-fees-address-zone.sql
--
-- EMPTY-DB SAFE (finish-32): guarded on the addresses table existing,
-- so the file exits 0 on a database with no schema yet.
SELECT to_regclass('public.addresses') IS NOT NULL AS has_addresses \gset
\if :has_addresses
ALTER TABLE addresses ADD COLUMN IF NOT EXISTS "zoneId" varchar;
ALTER TABLE addresses ADD COLUMN IF NOT EXISTS "placeName" varchar;
\endif
