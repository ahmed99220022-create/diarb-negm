-- Delivery/geo ADV5 fixes (2026-12-21): address destination pin
-- (GEO P1-4) + indexes for the SQL-filtered delivery lists
-- (DELIVERY P1-6). No new table; RLS re-asserted on touched
-- tables. Idempotent, empty-DB safe, partial-schema safe:
-- each index is guarded on its table + columns existing
-- (psql \gset/\if, verify-chain fixture 2026-12-21).
DO $$
BEGIN
  IF to_regclass('public.addresses') IS NOT NULL THEN
    ALTER TABLE public.addresses
      ADD COLUMN IF NOT EXISTS lat numeric(10,7),
      ADD COLUMN IF NOT EXISTS lng numeric(10,7);
    ALTER TABLE public.addresses ENABLE ROW LEVEL SECURITY;
  END IF;
  IF to_regclass('public.deliveries') IS NOT NULL THEN
    ALTER TABLE public.deliveries ENABLE ROW LEVEL SECURITY;
  END IF;
  IF to_regclass('public.couriers') IS NOT NULL THEN
    ALTER TABLE public.couriers ENABLE ROW LEVEL SECURITY;
  END IF;
END $$;

-- Group-membership lookups (vendor/owner/customer delivery lists
-- match orderId OR groupOrderIds containment in SQL now).
SELECT (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='deliveries' AND column_name IN ('groupOrderIds')) = 1 AS dgeo_1 \gset
\if :dgeo_1
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_adv5_deliveries_group_gin
  ON deliveries USING gin ("groupOrderIds" jsonb_path_ops);
\endif
-- Available-couriers candidate window: approved, freshest first.
SELECT (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='couriers' AND column_name IN ('status', 'lastLocationAt', 'createdAt')) = 3 AS dgeo_2 \gset
\if :dgeo_2
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_adv5_couriers_approved_loc
  ON couriers (status, "lastLocationAt" DESC NULLS LAST, "createdAt" DESC);
\endif
