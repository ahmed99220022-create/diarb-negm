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
//   sha256 over the row's identity fields + prevHash.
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

-- Genesis/head protection (Hassan closure): the head row is the
-- chain anchor. Deleting it would re-seed genesis on next insert;
-- rewinding it would fork the chain. Guard trigger: no DELETE,
-- no second row, UPDATE only monotonic (last_seq strictly grows,
-- id fixed). The insert trigger is the only legitimate updater.
CREATE OR REPLACE FUNCTION public.audit_chain_head_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $fn$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'audit_chain_head is append-only: DELETE forbidden';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.id <> 1 THEN
      RAISE EXCEPTION 'audit_chain_head: only genesis row id=1';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.id <> OLD.id OR NEW.last_seq <= OLD.last_seq THEN
    RAISE EXCEPTION 'audit_chain_head: only monotonic advance allowed';
  END IF;
  RETURN NEW;
END;
$fn$;
DROP TRIGGER IF EXISTS trg_audit_chain_head_guard ON public.audit_chain_head;
CREATE TRIGGER trg_audit_chain_head_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.audit_chain_head
  FOR EACH ROW EXECUTE FUNCTION public.audit_chain_head_guard();
-- DB permissions: no public/API-role access to the log or its head.
-- Guarded: anon/authenticated exist only on Supabase-shaped DBs.
REVOKE ALL ON TABLE public.audit_log FROM PUBLIC;
REVOKE ALL ON TABLE public.audit_chain_head FROM PUBLIC;
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON TABLE public.audit_log FROM %I', r);
      EXECUTE format('REVOKE ALL ON TABLE public.audit_chain_head FROM %I', r);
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
  const rows = await ds.query<Array<{ tgname: string }>>(
    `SELECT tgname FROM pg_trigger
      WHERE tgrelid = 'public.audit_log'::regclass
        AND NOT tgisinternal
        AND tgname = 'trg_audit_log_hash_chain'`,
  );
  if (rows.length !== 1) {
    throw new Error('audit hash-chain trigger missing after enforce');
  }
  return { enforced: true, triggers: rows.map((r) => r.tgname) };
}

export interface AuditChainVerification {
  ok: boolean;
  chainedRows: number;
  legacyRows: number;
  /** seq of the first broken link, when ok=false. */
  brokenAtSeq: number | null;
  reason: string | null;
}

/** Recompute the whole chain in seq order. Detects edited fields,
 *  deleted/reordered chained rows, and forged prevHash links. */
export async function verifyAuditChain(
  ds: DataSource,
): Promise<AuditChainVerification> {
  const legacy = await ds.query<Array<{ n: string }>>(
    `SELECT count(*)::text AS n FROM public.audit_log WHERE "seq" IS NULL`,
  );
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
      return {
        ok: false,
        chainedRows: rows.length,
        legacyRows: Number(legacy[0]?.n ?? 0),
        brokenAtSeq: seq,
        reason: 'prevHash does not link to previous entryHash',
      };
    }
    if (row.entryHash !== row.recomputed) {
      return {
        ok: false,
        chainedRows: rows.length,
        legacyRows: Number(legacy[0]?.n ?? 0),
        brokenAtSeq: seq,
        reason: 'entryHash mismatch: row content was altered',
      };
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
    return {
      ok: false,
      chainedRows: rows.length,
      legacyRows: Number(legacy[0]?.n ?? 0),
      brokenAtSeq: lastSeq || null,
      reason: 'chain head does not match tail: truncation or head tamper',
    };
  }
  return {
    ok: true,
    chainedRows: rows.length,
    legacyRows: Number(legacy[0]?.n ?? 0),
    brokenAtSeq: null,
    reason: null,
  };
}
