-- Audit hash chain (Hassan P1, 2026-12-19): tamper-evident
-- seq/prevHash/entryHash + forced server timestamp on audit_log.
-- Mirror of src/audit-hash-chain.ts (boot-enforced); idempotent.
-- Legacy rows keep seq NULL (pre-chain, reported separately).
ALTER TABLE public.audit_log ADD COLUMN IF NOT EXISTS "seq" bigint;
ALTER TABLE public.audit_log ADD COLUMN IF NOT EXISTS "prevHash" varchar(64);
ALTER TABLE public.audit_log ADD COLUMN IF NOT EXISTS "entryHash" varchar(64);
ALTER TABLE public.audit_log ADD COLUMN IF NOT EXISTS "environment" varchar(64);
ALTER TABLE public.audit_log ADD COLUMN IF NOT EXISTS "buildSha" varchar(64);
CREATE SEQUENCE IF NOT EXISTS public.audit_log_seq;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'CK_dbh_audit_log_seq') THEN
    ALTER TABLE public.audit_log
      ADD CONSTRAINT "CK_dbh_audit_log_seq" CHECK ("seq" > 0) NOT VALID;
  END IF;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS uq_audit_log_seq
  ON public.audit_log ("seq") WHERE "seq" IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_audit_log_entry_hash
  ON public.audit_log ("entryHash") WHERE "entryHash" IS NOT NULL;
-- Chain head: one row, locked FOR UPDATE by the insert trigger.
-- A plain SELECT of the last row is NOT enough under concurrency:
-- the statement snapshot predates the lock wait, so a queued insert
-- would not see the row committed while it waited and would fork
-- the chain. SELECT ... FOR UPDATE re-reads the latest committed
-- head version after waiting.
CREATE TABLE IF NOT EXISTS public.audit_chain_head (
  id integer PRIMARY KEY,
  last_hash varchar(64) NOT NULL,
  last_seq bigint NOT NULL DEFAULT 0
);
ALTER TABLE public.audit_chain_head ENABLE ROW LEVEL SECURITY;
INSERT INTO public.audit_chain_head (id, last_hash, last_seq)
VALUES (1, repeat('0', 64), 0)
ON CONFLICT (id) DO NOTHING;
CREATE OR REPLACE FUNCTION public.audit_log_hash_chain()
RETURNS trigger
LANGUAGE plpgsql
AS $fn$
DECLARE
  v_prev text;
BEGIN
  -- Serialize chain appends: concurrent inserts queue here instead of
  -- forking the chain on the same prevHash.
  INSERT INTO public.audit_chain_head (id, last_hash, last_seq)
  VALUES (1, repeat('0', 64), 0)
  ON CONFLICT (id) DO NOTHING;
  SELECT last_hash INTO v_prev
    FROM public.audit_chain_head
   WHERE id = 1
   FOR UPDATE;
  NEW."createdAt" := clock_timestamp();
  NEW."seq" := nextval('public.audit_log_seq');
  NEW."prevHash" := COALESCE(v_prev, repeat('0', 64));
  IF NEW."environment" IS NULL THEN
    NEW."environment" := NULLIF(current_setting('app.environment', true), '');
  END IF;
  IF NEW."buildSha" IS NULL THEN
    NEW."buildSha" := NULLIF(current_setting('app.build_sha', true), '');
  END IF;
  NEW."entryHash" := encode(sha256(convert_to(
    NEW."prevHash" || '|' || NEW."seq"::text || '|' ||
    COALESCE(NEW.id::text, '') || '|' ||
    COALESCE(NEW."actorId"::text, '') || '|' ||
    COALESCE(NEW.action, '') || '|' ||
    COALESCE(NEW."resourceType", '') || '|' ||
    COALESCE(NEW."resourceId", '') || '|' ||
    COALESCE(NEW.details::text, '{}') || '|' ||
    to_char(NEW."createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US'),
    'UTF8')), 'hex');
  UPDATE public.audit_chain_head
     SET last_hash = NEW."entryHash", last_seq = NEW."seq"
   WHERE id = 1;
  RETURN NEW;
END;
$fn$;
DROP TRIGGER IF EXISTS trg_audit_log_hash_chain ON public.audit_log;
CREATE TRIGGER trg_audit_log_hash_chain
  BEFORE INSERT ON public.audit_log
  FOR EACH ROW EXECUTE FUNCTION public.audit_log_hash_chain();
