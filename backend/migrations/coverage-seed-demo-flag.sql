-- Coverage-seed P0/P1 (2026-12-21): explicit demo marker.
-- Demo cleanup may only delete rows with isDemo=true (plus owner
-- constraint), never by name/phone alone. Existing rows default
-- false (= real data): legacy demo rows are NOT backfilled by name,
-- because a real vendor/customer may share that name/phone; they
-- stay until the owner removes them through normal paths or a
-- fresh demo seed (which flags everything it creates) replaces
-- flagged rows. No new table: RLS already enabled on these tables
-- by their creating migrations / the deny-all sweep.
ALTER TABLE users ADD COLUMN IF NOT EXISTS "isDemo" boolean NOT NULL DEFAULT false;
ALTER TABLE vendors ADD COLUMN IF NOT EXISTS "isDemo" boolean NOT NULL DEFAULT false;
ALTER TABLE products ADD COLUMN IF NOT EXISTS "isDemo" boolean NOT NULL DEFAULT false;
ALTER TABLE bookable_resources ADD COLUMN IF NOT EXISTS "isDemo" boolean NOT NULL DEFAULT false;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS "isDemo" boolean NOT NULL DEFAULT false;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS "isDemo" boolean NOT NULL DEFAULT false;
ALTER TABLE news_items ADD COLUMN IF NOT EXISTS "isDemo" boolean NOT NULL DEFAULT false;
ALTER TABLE ad_campaigns ADD COLUMN IF NOT EXISTS "isDemo" boolean NOT NULL DEFAULT false;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS "isDemo" boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS idx_vendors_is_demo ON vendors ("isDemo") WHERE "isDemo";
CREATE INDEX IF NOT EXISTS idx_users_is_demo ON users ("isDemo") WHERE "isDemo";
