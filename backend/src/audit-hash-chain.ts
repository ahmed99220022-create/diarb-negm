// Audit log hash chain (Hassan P1, 2026-12-19): append-only triggers
// (audit-append-only.ts) stop UPDATE/DELETE/TRUNCATE, but a forged
// INSERT with an old createdAt was still accepted and silent edits by
// a privileged credential left no evidence. This adds tamper-evidence
// at the DATABASE level so EVERY writer is covered, including raw SQL:
//
// - BEFORE INSERT trigger serializes chain appends on a locked
//   chain-head row, assigns a monotonic seq, forces createdAt to
//   clock_timestamp() (caller-supplied dates are discarded), links
//   prevHash to the previous entryHash, and computes entryHash =
//   sha256 over the row's identity fields + prevHash. An AFTER
//   INSERT trigger advances the head, so the head guard can verify
//   every advance against the real row it anchors: forged head
//   updates and head TRUNCATE/DELETE are rejected, and
//   service_role (RLS-bypassing, default-privilege grantee) is
//   revoked on the log, the head, and the sequence.
// - Head/sequence initialization is atomic from max(seq) under
//   writer-excluding locks and fails explicitly on an inconsistent
//   chain (broken link, head != tail) instead of reseeding
//   genesis over a live chain.
// - Any later edit/delete/reorder of chained rows breaks verification
//   (verifyAuditChain recomputes every link).
// - Legacy rows written before this chain have seq NULL; they are
//   reported separately by the verifier, never silently trusted as
//   chained. Backfilling them would require disabling the append-only
//   trigger, which is exactly the silent-edit path we must not open.
// - environment/buildSha columns record where/what build wrote the
//   row; writers may set them explicitly, otherwise the trigger fills
//   them from the app.environment / app.build_sha session settings.
//
// Boot-enforced like RLS/append-only (main.ts, fail-closed in
// production-like envs). Migration mirror:
// migrations/audit-hash-chain.sql. Idempotent.
import type { DataSource } from 'typeorm';

export const AUDIT_GENESIS_HASH = '0'.repeat(64);

export const AUDIT_HASH_CHAIN_SQL = `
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
  IF NEW.id <> OLD.id OR NEW.last_seq <= OLD.last_seq THEN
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
BEGIN
  PERFORM pg_advisory_xact_lock(
    hashtext('public.audit_chain_head.init'));
  LOCK TABLE public.audit_log IN SHARE ROW EXCLUSIVE MODE;
  LOCK TABLE public.audit_chain_head IN EXCLUSIVE MODE;
  SELECT count(*) INTO v_bad
    FROM public.audit_log
   WHERE ("seq" IS NULL
          AND ("prevHash" IS NOT NULL OR "entryHash" IS NOT NULL))
      OR ("seq" IS NOT NULL
          AND ("seq" <= 0
               OR "prevHash" IS NULL
               OR "entryHash" IS NULL
               OR "prevHash" !~ '^[0-9a-f]{64}$'
               OR "entryHash" !~ '^[0-9a-f]{64}$'));
  IF v_bad > 0 THEN
    RAISE EXCEPTION
      'audit chain inconsistent: % row(s) with partial/invalid chain fields; refusing to initialize head',
      v_bad;
  END IF;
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
  IF FOUND THEN
    IF v_head_seq <> COALESCE(v_max_seq, 0)
       OR v_head_hash <> COALESCE(v_tail_hash, repeat('0', 64)) THEN
      RAISE EXCEPTION
        'audit chain inconsistent: head (seq=%) does not match tail (max seq=%); refusing to reseed or rewind',
        v_head_seq, COALESCE(v_max_seq, 0);
    END IF;
  ELSE
    IF v_head_count = 1 THEN
      RAISE EXCEPTION
        'audit chain inconsistent: head row id is not 1; refusing to initialize head';
    END IF;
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
REVOKE ALL ON SEQUENCE public.audit_log_seq FROM PUBLIC;
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON TABLE public.audit_log FROM %I', r);
      EXECUTE format('REVOKE ALL ON TABLE public.audit_chain_head FROM %I', r);
      EXECUTE format('REVOKE ALL ON SEQUENCE public.audit_log_seq FROM %I', r);
    END IF;
  END LOOP;
END $$;
`;

export interface AuditHashChainResult {
  enforced: boolean;
  triggers: string[];
}

/** Install + verify the hash-chain trigger. Throws when missing —
 *  caller fails closed in production-like envs, same as append-only. */
export async function enforceAuditHashChain(
  ds: DataSource,
): Promise<AuditHashChainResult> {
  await ds.query(AUDIT_HASH_CHAIN_SQL);
  const expected = [
    'trg_audit_log_hash_chain',
    'trg_audit_log_hash_chain_advance',
    'trg_audit_chain_head_guard',
    'trg_audit_chain_head_no_truncate',
  ];
  const rows = await ds.query<Array<{ tgname: string }>>(
    `SELECT tgname FROM pg_trigger
      WHERE tgrelid IN ('public.audit_log'::regclass,
                        'public.audit_chain_head'::regclass)
        AND NOT tgisinternal
        AND tgname = ANY($1)
      ORDER BY tgname`,
    [expected],
  );
  const found = rows.map((r) => r.tgname);
  const missing = expected.filter((t) => !found.includes(t));
  if (missing.length !== 0) {
    throw new Error(
      `audit hash-chain triggers missing after enforce: ${missing.join(',')}`,
    );
  }
  return { enforced: true, triggers: found };
}

export interface AuditChainVerification {
  /** Fully verified: chain intact AND every row covered by it.
   *  Legacy rows (seq IS NULL, pre-chain) are NOT covered, so
   *  ok=false whenever legacyRows > 0 even if the chain itself is
   *  intact — read chainOk/coverage to tell the two apart. */
  ok: boolean;
  /** Hash-chain integrity of the chained rows alone. */
  chainOk: boolean;
  /** 'complete' when legacyRows=0, else 'incomplete-legacy'. */
  coverage: 'complete' | 'incomplete-legacy';
  status: 'verified' | 'incomplete-legacy' | 'broken';
  chainedRows: number;
  legacyRows: number;
  /** seq of the first broken link, when chainOk=false. */
  brokenAtSeq: number | null;
  reason: string | null;
}

function chainResult(
  chainOk: boolean,
  chainedRows: number,
  legacyRows: number,
  brokenAtSeq: number | null,
  reason: string | null,
): AuditChainVerification {
  const coverage = legacyRows > 0 ? 'incomplete-legacy' : 'complete';
  return {
    ok: chainOk && coverage === 'complete',
    chainOk,
    coverage,
    status: !chainOk
      ? 'broken'
      : coverage === 'complete'
        ? 'verified'
        : 'incomplete-legacy',
    chainedRows,
    legacyRows,
    brokenAtSeq,
    reason:
      reason ??
      (coverage === 'incomplete-legacy'
        ? `${legacyRows} legacy row(s) without seq are not covered by the hash chain`
        : null),
  };
}

/** Recompute the whole chain in seq order. Detects edited fields,
 *  deleted/reordered chained rows, and forged prevHash links. */
export async function verifyAuditChain(
  ds: DataSource,
): Promise<AuditChainVerification> {
  const legacy = await ds.query<Array<{ n: string }>>(
    `SELECT count(*)::text AS n FROM public.audit_log WHERE "seq" IS NULL`,
  );
  const legacyRows = Number(legacy[0]?.n ?? 0);
  const rows = await ds.query<
    Array<{
      seq_text: string;
      prevHash: string;
      entryHash: string;
      recomputed: string;
    }>
  >(
    `SELECT "seq"::text AS seq_text, "prevHash", "entryHash",
       encode(sha256(convert_to(
         "prevHash" || '|' || "seq"::text || '|' ||
         COALESCE(id::text, '') || '|' ||
         COALESCE("actorId"::text, '') || '|' ||
         COALESCE("actorName", '') || '|' ||
         COALESCE("actorRole", '') || '|' ||
         COALESCE(action, '') || '|' ||
         COALESCE("resourceType", '') || '|' ||
         COALESCE("resourceId", '') || '|' ||
         COALESCE("resourceName", '') || '|' ||
         COALESCE("environment", '') || '|' ||
         COALESCE("buildSha", '') || '|' ||
         COALESCE(details::text, '{}') || '|' ||
         to_char("createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US'),
         'UTF8')), 'hex') AS recomputed
       FROM public.audit_log
      WHERE "seq" IS NOT NULL
      ORDER BY "seq" ASC`,
  );
  let prev = AUDIT_GENESIS_HASH;
  for (const row of rows) {
    const seq = Number(row.seq_text);
    if (row.prevHash !== prev) {
      return chainResult(
        false,
        rows.length,
        legacyRows,
        seq,
        'prevHash does not link to previous entryHash',
      );
    }
    if (row.entryHash !== row.recomputed) {
      return chainResult(
        false,
        rows.length,
        legacyRows,
        seq,
        'entryHash mismatch: row content was altered',
      );
    }
    prev = row.entryHash;
  }
  // Head-vs-tail: deleting the newest rows (or rewinding/resetting
  // the head) leaves an internally-consistent shorter chain; only
  // comparing the anchor head catches that truncation.
  const head = await ds.query<Array<{ last_hash: string; last_seq: string }>>(
    `SELECT last_hash, last_seq::text AS last_seq
       FROM public.audit_chain_head WHERE id = 1`,
  );
  const lastSeq = rows.length ? Number(rows[rows.length - 1].seq_text) : 0;
  if (
    head.length !== 1 ||
    head[0].last_hash !== prev ||
    Number(head[0].last_seq) !== lastSeq
  ) {
    return chainResult(
      false,
      rows.length,
      legacyRows,
      lastSeq || null,
      'chain head does not match tail: truncation or head tamper',
    );
  }
  return chainResult(true, rows.length, legacyRows, null, null);
}
