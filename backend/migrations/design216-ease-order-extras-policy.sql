-- Design216 ease (a)+(c): server-priced order extras + vendor
-- full/partial policy snapshot on product orders. Backstop for a
-- DB_SYNCHRONIZE=false deploy; synchronize adds the same columns.
-- Existing tables only (RLS already enabled on them) — no new table.
ALTER TABLE order_items ADD COLUMN IF NOT EXISTS extras jsonb;
ALTER TABLE order_items ADD COLUMN IF NOT EXISTS "extrasTotal" numeric(10,2) NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS "paymentModeSnapshot" varchar;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS "amountDueNow" numeric(10,2) NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS "balanceDue" numeric(10,2) NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS "balanceMethod" varchar;
