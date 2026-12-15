-- دفتر نقاط الولاء: أساس فقط، مخفي ومقفل (ADM-030). RLS في نفس الهجرة.
CREATE TABLE IF NOT EXISTS points_ledger_entries (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  "userId" varchar NOT NULL,
  kind varchar NOT NULL CHECK (kind IN ('earn','redeem','reverse','expire','adjust')),
  points int NOT NULL CHECK (points <> 0),
  "sourceType" varchar, "sourceId" varchar,
  "idempotencyKey" varchar NOT NULL UNIQUE,
  note varchar,
  "createdAt" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "IDX_points_ledger_user" ON points_ledger_entries ("userId", "createdAt");
ALTER TABLE points_ledger_entries ENABLE ROW LEVEL SECURITY;
