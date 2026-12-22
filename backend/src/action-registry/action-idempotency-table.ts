// Boot ensure for action_idempotency_records (cluster-B layer2,
// 2026-12-22). The table is migration-only
// (backend/migrations/action-idempotency.sql) with no TypeORM
// entity, and NOTHING runs the migration chain in the deploy path
// (same root cause as the RLS boot enforcement in main.ts). On any
// database where that migration never ran — every fresh
// synchronize DB included — the executor's durable idempotency
// claim INSERT failed and owner execute returned 500 «فحص مفتاح
// التكرار فشل» (dangerous-routes owner positive control). The
// backend now creates the table itself at boot, idempotently,
// with RLS enabled in the same step (AGENTS.md rule: every new
// table enables RLS in its own migration — this DDL mirrors the
// migration file exactly). Existing rows are never touched.
import type { DataSource } from 'typeorm';

export const ACTION_IDEMPOTENCY_TABLE_DDL = `
CREATE TABLE IF NOT EXISTS public.action_idempotency_records (
  actor_id text NOT NULL,
  action_id text NOT NULL,
  idempotency_key text NOT NULL,
  fingerprint char(64) NOT NULL,
  status text NOT NULL CHECK (status IN ('in_progress', 'completed')),
  result jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '10 minutes',
  PRIMARY KEY (actor_id, action_id, idempotency_key)
);
ALTER TABLE public.action_idempotency_records ENABLE ROW LEVEL SECURITY;
CREATE INDEX IF NOT EXISTS idx_action_idempotency_expires
  ON public.action_idempotency_records (expires_at);
`;

export async function ensureActionIdempotencyTable(
  ds: DataSource,
): Promise<{ ensured: true }> {
  await ds.query(ACTION_IDEMPOTENCY_TABLE_DDL);
  return { ensured: true };
}
