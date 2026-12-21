-- Audit hash chain (Hassan P1, 2026-12-19): tamper-evident
-- seq/prevHash/entryHash + forced server timestamp on audit_log.
-- Mirror of src/audit-hash-chain.ts (boot-enforced); idempotent.
-- Legacy rows keep seq NULL (pre-chain, reported separately).
-- Head/sequence initialize atomically from max(seq) and fail
-- explicitly on an inconsistent chain; service_role is revoked
-- and the head guard rejects forged advances and TRUNCATE.
-- Adversarial audit 2 (2026-12-21): insert-only verification
-- anchor table + verify-state rewind guard (truncation evidence
-- independent of the head row).
ALTER TABLE public.audit_log ADD COLUMN IF NOT EXISTS "seq" bigint;
ALTER TABLE public.audit_log ADD COLUMN IF NOT EXISTS "prevHash" varchar(64);
ALTER TABLE public.audit_log ADD COLUMN IF NOT EXISTS "entryHash" varchar(64);
ALTER TABLE public.audit_log ADD COLUMN IF NOT EXISTS "environment" varchar(64);
ALTER TABLE public.audit_log ADD COLUMN IF NOT EXISTS "buildSha" varchar(64);
ALTER TABLE public.audit_log ADD COLUMN IF NOT EXISTS "actorName" varchar(255);
ALTER TABLE public.audit_log ADD COLUMN IF NOT EXISTS "actorRole" varchar(255);
ALTER TABLE public.audit_log ADD COLUMN IF NOT EXISTS "resourceName" varchar(255);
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
-- Runtime verification state (audit 2026-12-21): the verifier
-- (boot + periodic) records its verdict/anchor here so a broken
-- chain is explicit state, not a log line nobody reads. Metadata
-- only — the guard below still forbids moving last_hash/last_seq
-- except by monotonic advance to a real chained row.
ALTER TABLE public.audit_chain_head
  ADD COLUMN IF NOT EXISTS verify_status text;
ALTER TABLE public.audit_chain_head
  ADD COLUMN IF NOT EXISTS verify_checked_at timestamptz;
ALTER TABLE public.audit_chain_head
  ADD COLUMN IF NOT EXISTS verify_broken_at_seq bigint;
ALTER TABLE public.audit_chain_head
  ADD COLUMN IF NOT EXISTS verify_legacy_rows bigint;
ALTER TABLE public.audit_chain_head
  ADD COLUMN IF NOT EXISTS verify_last_seq bigint;
ALTER TABLE public.audit_chain_head
  ADD COLUMN IF NOT EXISTS verify_last_hash varchar(64);
ALTER TABLE public.audit_chain_head
  ADD COLUMN IF NOT EXISTS verify_full_at timestamptz;

-- Verification anchor (adversarial audit 2, 2026-12-21): the head
-- row alone was the only truncation evidence, and the verifier
-- trusted its own head snapshot — rewinding head + tail together
-- (or the verify_* fields on the same row) made a shortened chain
-- verify clean. Every successful verification now appends an
-- insert-only anchor row here; verification refuses a head/tail
-- behind the newest anchor or a row at the anchor seq whose hash
-- differs. Anchors are also inside every backup (table is backed
-- up, preserved on restore), so an offsite copy carries external
-- evidence of how long the chain once was.
CREATE TABLE IF NOT EXISTS public.audit_chain_anchor (
  seq bigint PRIMARY KEY,
  last_hash varchar(64) NOT NULL,
  verified_at timestamptz NOT NULL DEFAULT now(),
  mode text NOT NULL DEFAULT 'full'
);
ALTER TABLE public.audit_chain_anchor ENABLE ROW LEVEL SECURITY;
CREATE OR REPLACE FUNCTION public.audit_chain_anchor_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $fn$
DECLARE
  v_max_seq bigint;
  v_row_hash text;
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION 'audit_chain_anchor is append-only: TRUNCATE forbidden';
  END IF;
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    RAISE EXCEPTION 'audit_chain_anchor is append-only: % forbidden', TG_OP;
  END IF;
  SELECT max(seq) INTO v_max_seq FROM public.audit_chain_anchor;
  IF v_max_seq IS NOT NULL AND NEW.seq < v_max_seq THEN
    RAISE EXCEPTION 'audit_chain_anchor: anchor rewind forbidden';
  END IF;
  IF NEW.seq = 0 THEN
    IF NEW.last_hash <> repeat('0', 64) THEN
      RAISE EXCEPTION 'audit_chain_anchor: genesis anchor must carry the genesis hash';
    END IF;
    RETURN NEW;
  END IF;
  SELECT "entryHash" INTO v_row_hash
    FROM public.audit_log WHERE "seq" = NEW.seq;
  IF NOT FOUND OR v_row_hash IS DISTINCT FROM NEW.last_hash THEN
    RAISE EXCEPTION
      'audit_chain_anchor: anchor must match the real audit row at its seq';
  END IF;
  RETURN NEW;
END;
$fn$;
DROP TRIGGER IF EXISTS trg_audit_chain_anchor_guard
  ON public.audit_chain_anchor;
CREATE TRIGGER trg_audit_chain_anchor_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.audit_chain_anchor
  FOR EACH ROW EXECUTE FUNCTION public.audit_chain_anchor_guard();
DROP TRIGGER IF EXISTS trg_audit_chain_anchor_no_truncate
  ON public.audit_chain_anchor;
CREATE TRIGGER trg_audit_chain_anchor_no_truncate
  BEFORE TRUNCATE ON public.audit_chain_anchor
  FOR EACH STATEMENT EXECUTE FUNCTION public.audit_chain_anchor_guard();

-- Genesis/head protection (Hassan closure): the head row is the
-- chain anchor. Deleting/truncating it would re-seed genesis on
-- next insert; rewinding or forging it would fork the chain.
-- Guard: no DELETE, no TRUNCATE, no second row, INSERT only as
-- the exact tail anchor (genesis when no chained rows), UPDATE
-- only monotonic advance to a REAL audit row whose prevHash is
-- the old head. The AFTER INSERT trigger is the only legitimate
-- updater, and it runs after the row exists, so the guard can
-- verify the advance against the row itself -- a forged head
-- update (e.g. by service_role) has no such row and is rejected
-- even before the REVOKEs below are considered.
CREATE OR REPLACE FUNCTION public.audit_chain_head_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $fn$
DECLARE
  v_max_seq bigint;
  v_tail_hash text;
  v_row_prev text;
  v_row_hash text;
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION 'audit_chain_head is append-only: TRUNCATE forbidden';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'audit_chain_head is append-only: DELETE forbidden';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.id <> 1 THEN
      RAISE EXCEPTION 'audit_chain_head: only genesis row id=1';
    END IF;
    SELECT max("seq") INTO v_max_seq
      FROM public.audit_log WHERE "seq" IS NOT NULL;
    IF v_max_seq IS NOT NULL THEN
      SELECT "entryHash" INTO v_tail_hash
        FROM public.audit_log WHERE "seq" = v_max_seq;
    END IF;
    IF NEW.last_seq <> COALESCE(v_max_seq, 0)
       OR NEW.last_hash <> COALESCE(v_tail_hash, repeat('0', 64)) THEN
      RAISE EXCEPTION
        'audit_chain_head: insert must anchor the exact chain tail';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.id <> OLD.id THEN
    RAISE EXCEPTION 'audit_chain_head: only monotonic advance allowed';
  END IF;
  -- Verification state may never rewind either: lowering
  -- verify_last_seq (or swapping its hash) would erase the
  -- truncation evidence the verifier recorded.
  IF COALESCE(NEW.verify_last_seq, 0) < COALESCE(OLD.verify_last_seq, 0)
     OR (COALESCE(NEW.verify_last_seq, 0) = COALESCE(OLD.verify_last_seq, 0)
         AND NEW.verify_last_hash IS DISTINCT FROM OLD.verify_last_hash
         AND OLD.verify_last_hash IS NOT NULL) THEN
    RAISE EXCEPTION 'audit_chain_head: verification anchor rewind forbidden';
  END IF;
  IF NEW.last_seq = OLD.last_seq AND NEW.last_hash = OLD.last_hash THEN
    -- Verification-metadata-only update (verify_* columns); the
    -- anchor itself does not move.
    RETURN NEW;
  END IF;
  IF NEW.last_seq <= OLD.last_seq THEN
    RAISE EXCEPTION 'audit_chain_head: only monotonic advance allowed';
  END IF;
  SELECT "prevHash", "entryHash" INTO v_row_prev, v_row_hash
    FROM public.audit_log WHERE "seq" = NEW.last_seq;
  IF NOT FOUND
     OR v_row_hash IS DISTINCT FROM NEW.last_hash
     OR v_row_prev IS DISTINCT FROM OLD.last_hash THEN
    RAISE EXCEPTION
      'audit_chain_head: forged advance rejected (no chained row links old head to new head)';
  END IF;
  RETURN NEW;
END;
$fn$;
DROP TRIGGER IF EXISTS trg_audit_chain_head_guard ON public.audit_chain_head;
CREATE TRIGGER trg_audit_chain_head_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.audit_chain_head
  FOR EACH ROW EXECUTE FUNCTION public.audit_chain_head_guard();
DROP TRIGGER IF EXISTS trg_audit_chain_head_no_truncate
  ON public.audit_chain_head;
CREATE TRIGGER trg_audit_chain_head_no_truncate
  BEFORE TRUNCATE ON public.audit_chain_head
  FOR EACH STATEMENT EXECUTE FUNCTION public.audit_chain_head_guard();

-- Atomic head/sequence initialization from max(seq) (Hassan):
-- never blindly seed genesis. If chained rows already exist
-- (migration onto a live log, head table lost/restored without
-- its anchor), the head is anchored to the exact tail row and
-- the sequence is advanced past max(seq) -- under locks that
-- exclude concurrent audit inserts, so init cannot race a writer
-- into a fork. Any inconsistency (broken prevHash link, partial
-- hash fields, head not matching the tail, extra head rows)
-- raises explicitly and fails closed instead of reseeding.
-- Partial-chain predicate index: makes the boot EXISTS check below
-- O(bad rows), not O(log size) (adv3 P2-3).
CREATE INDEX IF NOT EXISTS idx_audit_log_partial_chain
  ON public.audit_log ((1))
  WHERE ("seq" IS NULL
         AND ("prevHash" IS NOT NULL OR "entryHash" IS NOT NULL))
     OR ("seq" IS NOT NULL
         AND ("seq" <= 0
              OR "prevHash" IS NULL
              OR "entryHash" IS NULL
              OR "prevHash" !~ '^[0-9a-f]{64}$'
              OR "entryHash" !~ '^[0-9a-f]{64}$'));
DO $$
DECLARE
  v_max_seq bigint;
  v_tail_hash text;
  v_head_count bigint;
  v_head_hash text;
  v_head_seq bigint;
  v_bad bigint;
  v_seq_last bigint;
  v_seq_called boolean;
  v_next_seq bigint;
  v_head_ok boolean := false;
BEGIN
  PERFORM pg_advisory_xact_lock(
    hashtext('public.audit_chain_head.init'));
  LOCK TABLE public.audit_log IN SHARE ROW EXCLUSIVE MODE;
  LOCK TABLE public.audit_chain_head IN EXCLUSIVE MODE;
  SELECT max("seq") INTO v_max_seq
    FROM public.audit_log WHERE "seq" IS NOT NULL;
  IF v_max_seq IS NOT NULL THEN
    SELECT "entryHash" INTO v_tail_hash
      FROM public.audit_log WHERE "seq" = v_max_seq;
  END IF;
  SELECT count(*) INTO v_head_count FROM public.audit_chain_head;
  IF v_head_count > 1 THEN
    RAISE EXCEPTION
      'audit chain inconsistent: % head rows; refusing to initialize head',
      v_head_count;
  END IF;
  SELECT last_hash, last_seq INTO v_head_hash, v_head_seq
    FROM public.audit_chain_head WHERE id = 1;
  v_head_ok := FOUND
    AND v_head_seq = COALESCE(v_max_seq, 0)
    AND v_head_hash = COALESCE(v_tail_hash, repeat('0', 64));
  -- Partial/invalid chain fields: indexed EXISTS, stops at first.
  SELECT count(*) INTO v_bad FROM (
    SELECT 1 FROM public.audit_log
     WHERE ("seq" IS NULL
            AND ("prevHash" IS NOT NULL OR "entryHash" IS NOT NULL))
        OR ("seq" IS NOT NULL
            AND ("seq" <= 0
                 OR "prevHash" IS NULL
                 OR "entryHash" IS NULL
                 OR "prevHash" !~ '^[0-9a-f]{64}$'
                 OR "entryHash" !~ '^[0-9a-f]{64}$'))
     LIMIT 1
  ) bad;
  IF v_bad > 0 THEN
    RAISE EXCEPTION
      'audit chain inconsistent: row(s) with partial/invalid chain fields; refusing to initialize head';
  END IF;
  -- Adv3 P2-3 fast path: head present and exactly anchoring the
  -- tail (the normal every-boot case) skips the full lag() scan
  -- under the writer-excluding lock — that scan grew with the log
  -- until it could exceed the statement timeout / healthcheck and
  -- crash-loop the deploy before listen. Full link verification
  -- still runs async after listen + every 6h (verifyAuditChain,
  -- anchor-checked); the full lag scan below still runs whenever
  -- the head is missing/mismatched (init/recovery path).
  IF NOT v_head_ok THEN
    WITH chained AS (
      SELECT "seq", "prevHash",
             lag("entryHash") OVER (ORDER BY "seq") AS prev_entry
        FROM public.audit_log
       WHERE "seq" IS NOT NULL
    )
    SELECT count(*) INTO v_bad
      FROM chained
     WHERE "prevHash" IS DISTINCT FROM
           COALESCE(prev_entry, repeat('0', 64));
    IF v_bad > 0 THEN
      RAISE EXCEPTION
        'audit chain inconsistent: % broken prevHash link(s); refusing to initialize head',
        v_bad;
    END IF;
  END IF;
  IF v_head_count = 1 AND NOT v_head_ok THEN
    -- Head row exists but is not id=1 anchoring the tail.
    IF v_head_seq IS NULL THEN
      RAISE EXCEPTION
        'audit chain inconsistent: head row id is not 1; refusing to initialize head';
    END IF;
    RAISE EXCEPTION
      'audit chain inconsistent: head (seq=%) does not match tail (max seq=%); refusing to reseed or rewind',
      v_head_seq, COALESCE(v_max_seq, 0);
  END IF;
  IF v_head_count = 0 THEN
    INSERT INTO public.audit_chain_head (id, last_hash, last_seq)
    VALUES (1, COALESCE(v_tail_hash, repeat('0', 64)),
            COALESCE(v_max_seq, 0));
  END IF;
  -- Sequence: advance past max(seq) when behind (head recovered
  -- from tail, sequence lost/rewound); never rewind it -- gaps
  -- from rolled-back inserts are harmless, reuse is a fork.
  SELECT last_value, is_called INTO v_seq_last, v_seq_called
    FROM public.audit_log_seq;
  v_next_seq := CASE WHEN v_seq_called THEN v_seq_last + 1
                     ELSE v_seq_last END;
  IF v_max_seq IS NOT NULL AND v_next_seq <= v_max_seq THEN
    PERFORM setval('public.audit_log_seq', v_max_seq, true);
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.audit_log_hash_chain()
RETURNS trigger
LANGUAGE plpgsql
AS $fn$
DECLARE
  v_prev text;
  v_head_seq bigint;
  v_pending_tail text;
  v_updated integer;
BEGIN
  IF TG_WHEN = 'AFTER' THEN
    -- Advance the anchor only once the row exists, so the head
    -- guard can verify this advance against the row itself.
    UPDATE public.audit_chain_head
       SET last_hash = NEW."entryHash", last_seq = NEW."seq"
     WHERE id = 1;
    GET DIAGNOSTICS v_updated = ROW_COUNT;
    IF v_updated <> 1 THEN
      RAISE EXCEPTION
        'audit_chain_head missing: refusing to append to an unanchored chain';
    END IF;
    RETURN NULL;
  END IF;
  -- Serialize chain appends: concurrent inserts queue here instead
  -- of forking the chain on the same prevHash. A missing head is
  -- NEVER reseeded to genesis here (that would fork a live chain
  -- after a head delete/truncate); initialization from max(seq)
  -- is the enforce/migration path above, and it fails explicitly
  -- on an inconsistent chain.
  SELECT last_hash, last_seq INTO v_prev, v_head_seq
    FROM public.audit_chain_head
   WHERE id = 1
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION
      'audit_chain_head missing: refusing to reseed genesis over a live chain';
  END IF;
  -- AFTER ROW triggers queue until end of statement, so within a
  -- multi-row INSERT the head still points at the pre-statement
  -- tail while later rows are chained. Link those rows to the
  -- pending tail (newest row past the head, inserted earlier in
  -- this statement/transaction under the head lock we hold)
  -- instead of forking them onto the same prevHash. The queued
  -- AFTER advances then replay in row order and the head guard
  -- verifies each step against its row.
  SELECT "entryHash" INTO v_pending_tail
    FROM public.audit_log
   WHERE "seq" > v_head_seq
   ORDER BY "seq" DESC
   LIMIT 1;
  IF FOUND THEN
    v_prev := v_pending_tail;
  END IF;
  NEW."createdAt" := clock_timestamp();
  NEW."seq" := nextval('public.audit_log_seq');
  NEW."prevHash" := v_prev;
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
    COALESCE(NEW."actorName", '') || '|' ||
    COALESCE(NEW."actorRole", '') || '|' ||
    COALESCE(NEW.action, '') || '|' ||
    COALESCE(NEW."resourceType", '') || '|' ||
    COALESCE(NEW."resourceId", '') || '|' ||
    COALESCE(NEW."resourceName", '') || '|' ||
    COALESCE(NEW."environment", '') || '|' ||
    COALESCE(NEW."buildSha", '') || '|' ||
    COALESCE(NEW.details::text, '{}') || '|' ||
    to_char(NEW."createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US'),
    'UTF8')), 'hex');
  RETURN NEW;
END;
$fn$;
DROP TRIGGER IF EXISTS trg_audit_log_hash_chain ON public.audit_log;
CREATE TRIGGER trg_audit_log_hash_chain
  BEFORE INSERT ON public.audit_log
  FOR EACH ROW EXECUTE FUNCTION public.audit_log_hash_chain();
DROP TRIGGER IF EXISTS trg_audit_log_hash_chain_advance
  ON public.audit_log;
CREATE TRIGGER trg_audit_log_hash_chain_advance
  AFTER INSERT ON public.audit_log
  FOR EACH ROW EXECUTE FUNCTION public.audit_log_hash_chain();
-- DB permissions: no public/API-role access to the log, its head,
-- or its sequence. service_role included (Hassan): it bypasses
-- RLS and Supabase default privileges grant it ALL on new tables,
-- which previously let it forge-advance or TRUNCATE the head.
-- The backend connects as the owner role, never service_role,
-- for audit writes. Guarded: these roles exist only on
-- Supabase-shaped DBs.
REVOKE ALL ON TABLE public.audit_log FROM PUBLIC;
REVOKE ALL ON TABLE public.audit_chain_head FROM PUBLIC;
REVOKE ALL ON TABLE public.audit_chain_anchor FROM PUBLIC;
REVOKE ALL ON SEQUENCE public.audit_log_seq FROM PUBLIC;
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON TABLE public.audit_log FROM %I', r);
      EXECUTE format('REVOKE ALL ON TABLE public.audit_chain_head FROM %I', r);
      EXECUTE format('REVOKE ALL ON TABLE public.audit_chain_anchor FROM %I', r);
      EXECUTE format('REVOKE ALL ON SEQUENCE public.audit_log_seq FROM %I', r);
    END IF;
  END LOOP;
END $$;
