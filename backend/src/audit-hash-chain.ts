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
import type { FencingContext } from './reliability';
import { returningRows } from './returning-rows';
import { withEnsureAdvisoryLock } from './ensure-lock';

export const AUDIT_GENESIS_HASH = '0'.repeat(64);

export const AUDIT_HASH_CHAIN_SQL = `
ALTER TABLE public.audit_log ADD COLUMN IF NOT EXISTS "seq" bigint;
ALTER TABLE public.audit_log ADD COLUMN IF NOT EXISTS "prevHash" varchar(64);
ALTER TABLE public.audit_log ADD COLUMN IF NOT EXISTS "entryHash" varchar(64);
ALTER TABLE public.audit_log ADD COLUMN IF NOT EXISTS "environment" varchar(64);
ALTER TABLE public.audit_log ADD COLUMN IF NOT EXISTS "buildSha" varchar(64);
ALTER TABLE public.audit_log ADD COLUMN IF NOT EXISTS "actorName" varchar;
ALTER TABLE public.audit_log ADD COLUMN IF NOT EXISTS "actorRole" varchar;
ALTER TABLE public.audit_log ADD COLUMN IF NOT EXISTS "resourceName" varchar;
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
  return withEnsureAdvisoryLock(ds, 'boot-ddl.ensure', () =>
    enforceAuditHashChainInner(ds),
  );
}

async function enforceAuditHashChainInner(
  ds: DataSource,
): Promise<AuditHashChainResult> {
  // Adv3 P2-3: bounded waits on a dedicated session — lock wait
  // 10s (fail loud, retry on restart), statement 120s (the pool
  // default 30s could kill the init-path scan on a large log and
  // crash-loop before listen; the normal fast path is O(1)).
  if (typeof ds.createQueryRunner === 'function') {
    const runner = ds.createQueryRunner();
    try {
      await runner.connect();
      // Adv4 P2-3: build the partial-chain predicate index
      // CONCURRENTLY, outside the boot transaction, BEFORE the
      // enforce SQL. The old in-transaction CREATE INDEX blocked
      // audit writers for the whole first build and a >120s
      // build crash-looped every restart before listen. Now
      // writers keep flowing during the build; an invalid index
      // left by a failed concurrent build is dropped and
      // rebuilt; the in-SQL CREATE INDEX IF NOT EXISTS below
      // then no-ops. Bounded at 10m inactivity-free statement
      // time on this dedicated session only.
      // Sweep 2026-12-22: on a migration-shaped audit_log the chain
      // columns do not exist yet (the ADD COLUMNs live in the
      // enforce SQL below), so the concurrent index build died
      // with column "seq" does not exist before ever reaching
      // them. Skip the pre-build then; the in-SQL CREATE INDEX
      // IF NOT EXISTS builds it after the columns land.
      const cols = (await runner.query(
        `SELECT count(*)::int AS n FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'audit_log'
            AND column_name IN ('seq', 'prevHash', 'entryHash')`,
      )) as Array<{ n?: unknown }>;
      const idx = (await runner.query(
        `SELECT i.indisvalid AS valid FROM pg_index i
           JOIN pg_class c ON c.oid = i.indexrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public'
            AND c.relname = 'idx_audit_log_partial_chain'`,
      )) as Array<{ valid?: unknown }>;
      if (
        Number(cols[0]?.n ?? 0) === 3 &&
        (!idx.length || idx[0].valid !== true)
      ) {
        await runner.query(`SET statement_timeout = '600s'`);
        try {
          if (idx.length) {
            await runner.query(
              'DROP INDEX CONCURRENTLY IF EXISTS public.idx_audit_log_partial_chain',
            );
          }
          await runner.query(
            `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_audit_log_partial_chain
               ON public.audit_log ((1))
               WHERE ("seq" IS NULL
                      AND ("prevHash" IS NOT NULL OR "entryHash" IS NOT NULL))
                  OR ("seq" IS NOT NULL
                      AND ("seq" <= 0
                           OR "prevHash" IS NULL
                           OR "entryHash" IS NULL
                           OR "prevHash" !~ '^[0-9a-f]{64}$'
                           OR "entryHash" !~ '^[0-9a-f]{64}$'))`,
          );
        } finally {
          await runner
            .query(`SET statement_timeout = '0'`)
            .catch(() => undefined);
        }
      }
      await runner.query('BEGIN');
      await runner.query(`SET LOCAL lock_timeout = '10s'`);
      await runner.query(`SET LOCAL statement_timeout = '120s'`);
      await runner.query(AUDIT_HASH_CHAIN_SQL);
      await runner.query('COMMIT');
    } catch (e) {
      await runner.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      await runner.release().catch(() => undefined);
    }
  } else {
    await ds.query(AUDIT_HASH_CHAIN_SQL);
  }
  const expected = [
    'trg_audit_log_hash_chain',
    'trg_audit_log_hash_chain_advance',
    'trg_audit_chain_head_guard',
    'trg_audit_chain_head_no_truncate',
    'trg_audit_chain_anchor_guard',
    'trg_audit_chain_anchor_no_truncate',
  ];
  const rows = await ds.query<Array<{ tgname: string }>>(
    `SELECT tgname FROM pg_trigger
      WHERE tgrelid IN ('public.audit_log'::regclass,
                        'public.audit_chain_head'::regclass,
                        'public.audit_chain_anchor'::regclass)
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

export interface AuditChainVerifyOptions {
  /** Incremental anchor: only rows with seq > fromSeq are
   *  recomputed, chained from fromHash. The anchor row itself is
   *  re-checked against the log (a forged/rewound anchor fails). */
  fromSeq?: number;
  fromHash?: string;
  /** Verify only up to this seq (head snapshot taken before the
   *  walk, so concurrent appends cannot false-break the verdict). */
  toSeq?: number;
  toHash?: string;
  batchSize?: number;
}

export interface AuditChainVerificationRun extends Omit<
  AuditChainVerification,
  'status'
> {
  /** 'unknown' only for a skipped run whose stored verdict is
   *  missing/stale (adv4 P2-4) — never dressed as 'verified'. */
  status: AuditChainVerification['status'] | 'unknown';
  /** 'full' recomputed from genesis; 'incremental' from the stored
   *  anchor (full re-verification runs on its own cadence). */
  mode: 'full' | 'incremental';
  checkedAt: string;
  lastSeq: number;
  lastHash: string;
  /** True when another verifier held the shared lock (adv3 P2-2):
   *  this run did not verify; status reflects the stored verdict. */
  skipped?: boolean;
}

/** Recompute the chain in seq order, in bounded batches (never the
 *  whole log in memory). Detects edited fields, deleted/reordered
 *  chained rows, and forged prevHash links. Legacy rows (seq NULL)
 *  are counted and reported as incomplete coverage — never claimed
 *  as verified. */
export async function verifyAuditChain(
  ds: DataSource,
  opts: AuditChainVerifyOptions = {},
): Promise<AuditChainVerification> {
  const legacy = await ds.query<Array<{ n: string }>>(
    `SELECT count(*)::text AS n FROM public.audit_log WHERE "seq" IS NULL`,
  );
  const legacyRows = Number(legacy[0]?.n ?? 0);
  const batchSize = Math.min(5000, Math.max(1, opts.batchSize ?? 1000));
  let prev = opts.fromHash ?? AUDIT_GENESIS_HASH;
  let afterSeq = opts.fromSeq ?? 0;
  let chainedRows = 0;
  let lastSeq = afterSeq;
  // Anchor re-check: the stored anchor must still be the real row.
  if (afterSeq > 0) {
    const anchor = await ds.query<Array<{ entryHash: string }>>(
      `SELECT "entryHash" FROM public.audit_log WHERE "seq" = $1`,
      [afterSeq],
    );
    if (!anchor.length || anchor[0].entryHash !== prev) {
      return chainResult(
        false,
        0,
        legacyRows,
        afterSeq,
        'verification anchor does not match the audit log',
      );
    }
  }
  for (;;) {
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
        WHERE "seq" IS NOT NULL AND "seq" > $1
          AND ($3::bigint IS NULL OR "seq" <= $3)
        ORDER BY "seq" ASC
        LIMIT $2`,
      [afterSeq, batchSize, opts.toSeq ?? null],
    );
    for (const row of rows) {
      const seq = Number(row.seq_text);
      chainedRows++;
      if (row.prevHash !== prev) {
        return chainResult(
          false,
          chainedRows,
          legacyRows,
          seq,
          'prevHash does not link to previous entryHash',
        );
      }
      if (row.entryHash !== row.recomputed) {
        return chainResult(
          false,
          chainedRows,
          legacyRows,
          seq,
          'entryHash mismatch: row content was altered',
        );
      }
      prev = row.entryHash;
      lastSeq = seq;
    }
    if (rows.length < batchSize) break;
    afterSeq = lastSeq;
  }
  // Head-vs-tail, re-read AFTER the walk (adversarial audit 2):
  // trusting the pre-walk snapshot (toSeq/toHash) let a rewound
  // head + truncated tail verify as a clean shorter chain. The
  // live head must still exist, must not be BEHIND the verified
  // tail, and when it equals the tail its hash must match. A head
  // AHEAD of the tail is concurrent appends (fine — the walk
  // proved the prefix); the row at the verified tail was already
  // hash-checked during the walk.
  if (
    opts.toSeq !== undefined &&
    (lastSeq !== opts.toSeq || prev !== (opts.toHash ?? ''))
  ) {
    return chainResult(
      false,
      chainedRows,
      legacyRows,
      lastSeq || null,
      'chain tail does not match the verification snapshot: truncation or head tamper',
    );
  }
  const head = await ds.query<Array<{ last_hash: string; last_seq: string }>>(
    `SELECT last_hash, last_seq::text AS last_seq
       FROM public.audit_chain_head WHERE id = 1`,
  );
  if (
    head.length !== 1 ||
    Number(head[0].last_seq) < lastSeq ||
    (Number(head[0].last_seq) === lastSeq && head[0].last_hash !== prev)
  ) {
    return chainResult(
      false,
      chainedRows,
      legacyRows,
      lastSeq || null,
      'chain head does not match tail: truncation or head tamper',
    );
  }
  // Anchor check: the newest insert-only verification anchor is
  // independent truncation evidence. A tail/head behind it, or a
  // different hash at its seq, is a rewind — even if head and tail
  // agree with each other. A missing anchor table (pre-enforce DB)
  // is reported, never silently trusted.
  const anchorTable = await ds.query<Array<{ reg: string | null }>>(
    `SELECT to_regclass('public.audit_chain_anchor')::text AS reg`,
  );
  if (!anchorTable[0]?.reg) {
    return chainResult(
      false,
      chainedRows,
      legacyRows,
      lastSeq || null,
      'audit chain anchor table missing: truncation cannot be ruled out',
    );
  }
  const anchors = await ds.query<Array<{ seq: string; last_hash: string }>>(
    `SELECT seq::text AS seq, last_hash
       FROM public.audit_chain_anchor ORDER BY seq DESC LIMIT 1`,
  );
  if (anchors.length) {
    const anchorSeq = Number(anchors[0].seq);
    if (anchorSeq > lastSeq || Number(head[0].last_seq) < anchorSeq) {
      return chainResult(
        false,
        chainedRows,
        legacyRows,
        anchorSeq,
        'chain rewound behind the last verification anchor: truncation',
      );
    }
    if (anchorSeq > 0) {
      const atAnchor = await ds.query<Array<{ entryHash: string }>>(
        `SELECT "entryHash" FROM public.audit_log WHERE "seq" = $1`,
        [anchorSeq],
      );
      if (!atAnchor.length || atAnchor[0].entryHash !== anchors[0].last_hash) {
        return chainResult(
          false,
          chainedRows,
          legacyRows,
          anchorSeq,
          'audit row at the verification anchor seq does not match the anchor hash',
        );
      }
    }
  }
  const result = chainResult(true, chainedRows, legacyRows, null, null);
  return result;
}

/** Full re-verification cadence: incremental checks run at boot and
 *  periodically; a full recompute from genesis at least weekly
 *  bounds how long a forged verification anchor could hide edits. */
export const AUDIT_CHAIN_FULL_VERIFY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** Runtime verification (boot + scheduled): incremental from the
 *  stored anchor when fresh, full otherwise; the verdict is written
 *  to audit_chain_head.verify_* (explicit state) and a broken chain
 *  notifies the owner in-app (deduped per broken seq/day) and logs
 *  loudly. Legacy rows keep status 'incomplete-legacy' — coverage
 *  is never overstated. Throws only on infrastructure failure;
 *  a broken chain is returned + recorded, not hidden. */
export async function runAuditChainVerification(
  ds: DataSource,
  now = new Date(),
  opts: { forceFull?: boolean; ctx?: FencingContext } = {},
): Promise<AuditChainVerificationRun> {
  opts.ctx?.assertCurrent();
  // Adv3 P2-2: ONE verifier at a time across boot-async, the 6h
  // scheduler task, replicas and scheduler zombies — a session
  // advisory lock; the loser skips explicitly instead of racing
  // verdict writes. Fake DS in unit tests (no runner) runs direct.
  if (typeof ds.createQueryRunner === 'function') {
    const runner = ds.createQueryRunner();
    let locked = false;
    try {
      await runner.connect();
      const rows = (await runner.query(
        'SELECT pg_try_advisory_lock(hashtext($1)) AS locked',
        ['dn-audit-chain-verify'],
      )) as Array<{ locked?: unknown }>;
      locked = rows?.[0]?.locked === true;
      if (!locked) {
        const st = await auditChainVerificationStatus(ds, now);
        // Adv4 P2-4: a skipped run over a stale/unknown stored
        // verdict must not read 'verified'.
        const trustworthy = !st.stale && st.status !== 'unknown';
        return {
          ok: trustworthy && st.status === 'verified',
          chainOk: trustworthy && st.status !== 'broken',
          coverage:
            st.status === 'incomplete-legacy'
              ? 'incomplete-legacy'
              : 'complete',
          status: !trustworthy
            ? st.status === 'broken'
              ? 'broken'
              : 'unknown'
            : st.status === 'broken' || st.status === 'incomplete-legacy'
              ? st.status
              : 'verified',
          chainedRows: 0,
          legacyRows: Number(st.legacyRows ?? 0),
          brokenAtSeq:
            typeof st.brokenAtSeq === 'number' ? st.brokenAtSeq : null,
          reason: 'another verifier holds the lock — skipped',
          mode: 'incremental',
          checkedAt: now.toISOString(),
          lastSeq: Number(st.lastVerifiedSeq ?? 0),
          lastHash: AUDIT_GENESIS_HASH,
          skipped: true,
        };
      }
      return await runAuditChainVerificationLocked(
        ds,
        now,
        opts.forceFull,
        opts.ctx,
      );
    } finally {
      if (locked) {
        // Adv4 P2-4: failed unlock -> destroy the session, never
        // return it to the pool still holding the verifier lock.
        let unlocked = false;
        try {
          const rows = (await runner.query(
            'SELECT pg_advisory_unlock(hashtext($1)) AS unlocked',
            ['dn-audit-chain-verify'],
          )) as Array<{ unlocked?: unknown }>;
          unlocked = rows?.[0]?.unlocked === true;
        } catch {
          unlocked = false;
        }
        if (!unlocked) {
          console.error(
            '[audit-chain] verifier unlock failed — terminating lock session',
          );
          await runner
            .query('SELECT pg_terminate_backend(pg_backend_pid())')
            .catch(() => undefined);
        }
      }
      await runner.release().catch(() => undefined);
    }
  }
  return runAuditChainVerificationLocked(ds, now, opts.forceFull, opts.ctx);
}

async function runAuditChainVerificationLocked(
  ds: DataSource,
  now: Date,
  forceFull = false,
  ctx?: FencingContext,
): Promise<AuditChainVerificationRun> {
  const head = await ds.query<
    Array<{
      last_hash: string;
      last_seq: string;
      verify_last_seq: string | null;
      verify_last_hash: string | null;
      verify_full_at: Date | string | null;
      verify_status: string | null;
      verify_checked_at: Date | string | null;
      verify_broken_at_seq: string | null;
    }>
  >(
    `SELECT last_hash, last_seq::text AS last_seq,
            verify_last_seq::text AS verify_last_seq, verify_last_hash,
            verify_full_at, verify_status, verify_checked_at,
            verify_broken_at_seq::text AS verify_broken_at_seq
       FROM public.audit_chain_head WHERE id = 1`,
  );
  const h = head[0];
  const fullAt = h?.verify_full_at ? new Date(h.verify_full_at).getTime() : 0;
  const anchorSeq = Number(h?.verify_last_seq ?? 0);
  // Adv4 P2-3: boot runs forceFull (async after listen) so a
  // broken MIDDLE link — invisible to the boot fast-path and to
  // incremental checks anchored past it — is caught at every
  // deploy/restart, not only at the weekly full recompute.
  const incremental =
    !forceFull &&
    !!h &&
    anchorSeq > 0 &&
    /^[0-9a-f]{64}$/.test(h.verify_last_hash ?? '') &&
    h.verify_status !== 'broken' &&
    now.getTime() - fullAt < AUDIT_CHAIN_FULL_VERIFY_MAX_AGE_MS;
  const snapshotSeq = Number(h?.last_seq ?? 0);
  const snapshotHash = h?.last_hash ?? AUDIT_GENESIS_HASH;
  const result = incremental
    ? await verifyAuditChain(ds, {
        fromSeq: anchorSeq,
        fromHash: h.verify_last_hash as string,
        toSeq: snapshotSeq,
        toHash: snapshotHash,
      })
    : await verifyAuditChain(ds, {
        toSeq: snapshotSeq,
        toHash: snapshotHash,
      });
  // Tail for the next anchor: re-read the head (rows may have been
  // appended during verification; anchor only what we verified —
  // when chainOk, prev-walk ended exactly at the head we compared,
  // but a concurrent append after that comparison must not be
  // claimed verified, so anchor at the verified tail via max seq
  // we can prove: use head only if it still matches result state).
  const lastSeq = result.chainOk ? snapshotSeq : anchorSeq;
  const lastHash = result.chainOk
    ? snapshotHash
    : (h?.verify_last_hash ?? AUDIT_GENESIS_HASH);
  // Adv3 P2-2 conditional verdict write: a stale verifier must
  // never overwrite a newer verdict, and a non-broken verdict must
  // never erase a recorded broken one unless it is a FULL verify
  // checked after the broken verdict covering its seq. The anchor
  // is appended only when the verdict write is accepted.
  // P1-1: fencing verified before the verdict commit.
  await ctx?.verifyCurrent();
  const updated = await ds.query<Array<{ id: number }>>(
    `UPDATE public.audit_chain_head
        SET verify_status = $1, verify_checked_at = $2,
            verify_broken_at_seq = $3, verify_legacy_rows = $4,
            verify_last_seq = $5, verify_last_hash = $6,
            verify_full_at = CASE WHEN $7 THEN $2 ELSE verify_full_at END
      WHERE id = 1
        AND COALESCE(verify_last_seq, 0) <= $5
        AND (verify_checked_at IS NULL OR verify_checked_at <= $2)
        AND (
          verify_status IS DISTINCT FROM 'broken'
          OR $1 = 'broken'
          OR ($7 AND $5 >= COALESCE(verify_broken_at_seq, 0)
              AND verify_checked_at < $2)
        )
      RETURNING id`,
    [
      result.status,
      now.toISOString(),
      result.brokenAtSeq,
      result.legacyRows,
      lastSeq,
      lastHash,
      !incremental && result.chainOk,
    ],
  );
  const verdictAccepted = returningRows(updated).length > 0;
  if (!verdictAccepted) {
    console.error(
      '[audit-chain] verdict write skipped — a newer/broken verdict stands (stale verifier)',
    );
  }
  ctx?.assertCurrent();
  if (result.chainOk && verdictAccepted) {
    // Append the insert-only anchor for this verified tail
    // (idempotent on re-verifying the same tail).
    await ds.query(
      `INSERT INTO public.audit_chain_anchor (seq, last_hash, verified_at, mode)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (seq) DO NOTHING`,
      [
        lastSeq,
        lastHash,
        now.toISOString(),
        incremental ? 'incremental' : 'full',
      ],
    );
  }
  // Adv3 P2-4: a verdict that was stale/unknown before this run
  // notifies the owner (deduped per day) — stale was previously
  // visible only if the owner opened the backup list. The
  // independent watchdog covers a dead scheduler.
  const prevCheckedMs = h?.verify_checked_at
    ? new Date(h.verify_checked_at).getTime()
    : NaN;
  const wasStale =
    !Number.isFinite(prevCheckedMs) ||
    now.getTime() - prevCheckedMs > AUDIT_CHAIN_VERIFY_STALE_MS;
  if (wasStale && result.chainOk && verdictAccepted) {
    try {
      const day = now.toISOString().slice(0, 10);
      const dedupeKey = `audit-chain-stale-${day}`;
      await ds.query(
        `INSERT INTO notifications ("userId", type, "titleAr", "bodyAr", data)
         SELECT u.id, 'audit_chain_stale',
                'تحقق سلسلة سجل التدقيق كان قديم',
                'فحص سلسلة التدقيق كان متأخر أو واقف ورجع اشتغل — راجع إن المجدول شغال على نسخة واحدة على الأقل.',
                jsonb_build_object('dedupeKey', $1::text, 'dedupeWindow', $2::bigint)
           FROM users u
          WHERE u.role = 'admin' AND u.status = 'active'
            AND NOT EXISTS (
              SELECT 1 FROM notifications n
               WHERE n."userId"::text = u.id::text AND n.type = 'audit_chain_stale'
                 AND n.data->>'dedupeKey' = $1
                 AND n."createdAt" > now() - interval '7 days')`,
        [dedupeKey, Math.floor(now.getTime() / (7 * 24 * 3600_000))],
      );
    } catch {
      /* recorded status + log remain */
    }
  }
  if (!result.chainOk) {
    console.error(
      `[audit-chain] BROKEN at seq=${result.brokenAtSeq} reason=${result.reason} legacyRows=${result.legacyRows}`,
    );
    // Owner in-app alert, deduped; best-effort (the recorded
    // verify_status is the durable explicit state).
    try {
      const day = now.toISOString().slice(0, 10);
      const dedupeKey = `audit-chain-broken-${result.brokenAtSeq}-${day}`;
      await ds.query(
        `INSERT INTO notifications ("userId", type, "titleAr", "bodyAr", data)
         SELECT u.id, 'audit_chain_broken',
                'سلسلة سجل التدقيق مكسورة',
                'فحص سلسلة التدقيق لقى كسر — راجع حالة التحقق فورًا، البيانات ممكن تكون اتعدلت بره التطبيق.',
                jsonb_build_object('dedupeKey', $1::text, 'dedupeWindow', $3::bigint, 'brokenAtSeq', $2::bigint)
           FROM users u
          WHERE u.role = 'admin' AND u.status = 'active'
            AND NOT EXISTS (
              SELECT 1 FROM notifications n
               WHERE n."userId"::text = u.id::text AND n.type = 'audit_chain_broken'
                 AND n.data->>'dedupeKey' = $1
                 AND n."createdAt" > now() - interval '7 days')`,
        [
          dedupeKey,
          result.brokenAtSeq,
          Math.floor(now.getTime() / (7 * 24 * 3600_000)),
        ],
      );
    } catch {
      /* recorded status + log remain */
    }
  } else {
    console.log(
      `[audit-chain] ${result.status} mode=${incremental ? 'incremental' : 'full'} checkedRows=${result.chainedRows} legacyRows=${result.legacyRows} lastSeq=${lastSeq}`,
    );
  }
  return {
    ...result,
    mode: incremental ? 'incremental' : 'full',
    checkedAt: now.toISOString(),
    lastSeq,
    lastHash,
  };
}

/** Verification is due every 6 h (scheduler) + at boot; older
 *  than two missed cycles the recorded verdict is STALE and must
 *  be surfaced as such, never presented as current assurance. */
export const AUDIT_CHAIN_VERIFY_STALE_MS = 12 * 60 * 60 * 1000;

/** Explicit verification state for owner surfaces; 'unknown' when
 *  never verified or unreadable — never a fake 'verified'. A
 *  verdict older than AUDIT_CHAIN_VERIFY_STALE_MS carries
 *  stale=true + ageSeconds so the owner surface can alert on age,
 *  not only on 'broken'. */
export async function auditChainVerificationStatus(
  ds: DataSource,
  now = new Date(),
): Promise<Record<string, unknown>> {
  try {
    const rows = await ds.query<
      Array<{
        verify_status: string | null;
        verify_checked_at: Date | string | null;
        verify_broken_at_seq: string | null;
        verify_legacy_rows: string | null;
        verify_last_seq: string | null;
        verify_full_at: Date | string | null;
        anchor_seq: string | null;
      }>
    >(
      `SELECT h.verify_status, h.verify_checked_at,
              h.verify_broken_at_seq::text AS verify_broken_at_seq,
              h.verify_legacy_rows::text AS verify_legacy_rows,
              h.verify_last_seq::text AS verify_last_seq, h.verify_full_at,
              (SELECT max(seq)::text FROM public.audit_chain_anchor)
                AS anchor_seq
         FROM public.audit_chain_head h WHERE h.id = 1`,
    );
    const r = rows[0];
    if (!r?.verify_status)
      return {
        status: 'unknown',
        checkedAt: null,
        stale: true,
        ageSeconds: null,
      };
    const checkedAtMs = r.verify_checked_at
      ? new Date(r.verify_checked_at).getTime()
      : NaN;
    const ageSeconds = Number.isFinite(checkedAtMs)
      ? Math.max(0, Math.floor((now.getTime() - checkedAtMs) / 1000))
      : null;
    return {
      status: r.verify_status,
      checkedAt: Number.isFinite(checkedAtMs)
        ? new Date(checkedAtMs).toISOString()
        : null,
      stale:
        ageSeconds === null || ageSeconds * 1000 > AUDIT_CHAIN_VERIFY_STALE_MS,
      ageSeconds,
      brokenAtSeq: r.verify_broken_at_seq
        ? Number(r.verify_broken_at_seq)
        : null,
      legacyRows: Number(r.verify_legacy_rows ?? 0),
      lastVerifiedSeq: Number(r.verify_last_seq ?? 0),
      anchorSeq: r.anchor_seq ? Number(r.anchor_seq) : null,
      fullVerifiedAt: r.verify_full_at
        ? new Date(r.verify_full_at).toISOString()
        : null,
      fullStale:
        !r.verify_full_at ||
        now.getTime() - new Date(r.verify_full_at).getTime() >
          AUDIT_CHAIN_FULL_VERIFY_MAX_AGE_MS + AUDIT_CHAIN_VERIFY_STALE_MS,
    };
  } catch {
    return {
      status: 'unknown',
      checkedAt: null,
      stale: true,
      ageSeconds: null,
    };
  }
}
