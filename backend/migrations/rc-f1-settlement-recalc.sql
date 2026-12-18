-- RC-F1 (2026-12-18) — server-recomputed settlements.
--
-- settlements gains nullable periodStart/periodEnd (Cairo days),
-- commissionAmt (commission owed deducted), fingerprint (SHA-256 of
-- the canonical signed source lines, re-verified at mark-paid) and
-- calcVersion. All nullable, NO backfill: legacy rows from the
-- client-snapshot era stay valid as-is (a legacy review row without
-- dates blocks new creation in code until paid/deleted).
-- settlement_lines holds the signed provenance lines
-- (Σ amount = net). RLS enabled in this same file (AGENTS.md rule).
-- Idempotent (IF NOT EXISTS everywhere) and safe on a database
-- where settlements does not exist yet (empty-DB chain run).
CREATE TABLE IF NOT EXISTS settlement_lines (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  "settlementId" uuid NOT NULL,
  kind varchar(32) NOT NULL,
  "sourceType" varchar(32),
  "sourceId" varchar,
  amount numeric(12,2) NOT NULL,
  "createdAt" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "IDX_settlement_lines_settlement"
  ON settlement_lines ("settlementId");
ALTER TABLE settlement_lines ENABLE ROW LEVEL SECURITY;

SELECT to_regclass('public.settlements') IS NOT NULL AS has_settlements \gset
\if :has_settlements
ALTER TABLE settlements ADD COLUMN IF NOT EXISTS "periodStart" date;
ALTER TABLE settlements ADD COLUMN IF NOT EXISTS "periodEnd" date;
ALTER TABLE settlements ADD COLUMN IF NOT EXISTS "commissionAmt" numeric(12,2);
ALTER TABLE settlements ADD COLUMN IF NOT EXISTS fingerprint varchar(64);
ALTER TABLE settlements ADD COLUMN IF NOT EXISTS "calcVersion" int;
ALTER TABLE settlements ENABLE ROW LEVEL SECURITY;
\endif
