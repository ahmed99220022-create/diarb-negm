-- Durable action-registry idempotency (Hassan P0, 2026-12-20).
-- One row per (actor, action, client idempotency key): the claim
-- INSERT ... ON CONFLICT DO NOTHING is the cross-replica arbiter, the
-- input fingerprint binds the key to one exact input, and a completed
-- row replays its (already redacted) result until expiry. In-progress
-- rows carry a lease (updated_at) so a crashed replica's claim can be
-- taken over by CAS, never silently double-executed.
-- RLS enabled in this same migration (AGENTS.md rule), no policies:
-- only the backend's own DB role touches this table.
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
