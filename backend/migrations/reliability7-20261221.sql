-- Reliability gate 9 (2026-12-21) P2-10: atomic owner-alert dedupe.
-- Check-then-insert on (userId, type, data->>'dedupeKey') raced
-- across replicas and deduped forever. Code now inserts with
-- ON CONFLICT against this partial unique index, keyed also by a
-- weekly dedupeWindow (floor(epoch_ms / 7d), reliability.ts
-- dedupeWindowFor) so a reused key alerts again after the window.
-- adv8 P2-2 hardening: (a) legacy rows with a dedupeKey but no
-- dedupeWindow get the window backfilled from createdAt (same
-- formula) so they enter the index instead of staying outside
-- it forever; (b) duplicate rows are ARCHIVED to
-- notifications_dedupe_archive (new table: RLS + REVOKE in this
-- file, sweep 59 re-asserts) with a NOTICE count before the
-- earliest-kept delete -- nothing is silently destroyed;
-- (c) the unique index builds CONCURRENTLY (no write lock on
-- notifications); run-all/verify run CONCURRENTLY files
-- unwrapped. psql-only guards (\gset/\if) like semantic2.
-- db8-residual P2-3: re-running THIS FILE ALONE after a failed
-- CONCURRENTLY build used to leave the INVALID index in place
-- (CREATE IF NOT EXISTS skips it) -- silent false success with
-- uniqueness unenforced. The file now repairs that itself:
-- duplicates are archived/deleted above FIRST, then an INVALID
-- leftover is dropped CONCURRENTLY and rebuilt, and a final
-- in-file assertion fails LOUDLY if the index is still missing
-- or invalid. (run-all.sh also repairs INVALID indexes before
-- the chain; this makes the standalone file safe too.)
-- No other new table; notifications RLS re-asserted in-file.
SELECT to_regclass('public.notifications') IS NOT NULL AS has_notifications \gset
\if :has_notifications
DO $$
DECLARE archived integer;
BEGIN
  CREATE TABLE IF NOT EXISTS public.notifications_dedupe_archive (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    archived_at timestamptz NOT NULL DEFAULT now(),
    reason text NOT NULL,
    row_json jsonb NOT NULL
  );
  ALTER TABLE public.notifications_dedupe_archive ENABLE ROW LEVEL SECURITY;
  REVOKE ALL ON public.notifications_dedupe_archive FROM PUBLIC;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON public.notifications_dedupe_archive FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON public.notifications_dedupe_archive FROM authenticated';
  END IF;
  -- (a) backfill weekly window for legacy dedupe rows.
  UPDATE public.notifications
     SET data = data || jsonb_build_object(
           'dedupeWindow',
           floor(extract(epoch from "createdAt") * 1000 / 604800000)::bigint)
   WHERE data->>'dedupeKey' IS NOT NULL
     AND data->>'dedupeWindow' IS NULL
     AND "createdAt" IS NOT NULL;
  -- (b) archive later duplicates of the SAME alert, then delete.
  WITH dupes AS (
    SELECT DISTINCT ON (n.id) n.id, to_jsonb(n) AS row_json
      FROM public.notifications n
      JOIN public.notifications keep
        ON n."userId" = keep."userId"
       AND n.type = keep.type
       AND n.data->>'dedupeKey' IS NOT NULL
       AND n.data->>'dedupeKey' = keep.data->>'dedupeKey'
       AND n.data->>'dedupeWindow' IS NOT NULL
       AND n.data->>'dedupeWindow' = keep.data->>'dedupeWindow'
       AND (n."createdAt", n.id) > (keep."createdAt", keep.id)
  ), ins AS (
    INSERT INTO public.notifications_dedupe_archive (reason, row_json)
    SELECT 'reliability7 duplicate dedupe row (earliest kept)', row_json FROM dupes
    RETURNING 1
  )
  DELETE FROM public.notifications WHERE id IN (SELECT id FROM dupes);
  GET DIAGNOSTICS archived = ROW_COUNT;
  RAISE NOTICE 'reliability7: archived+deleted % duplicate dedupe notification(s); see notifications_dedupe_archive', archived;
  ALTER TABLE public.notifications ENABLE ROW LEVEL SECURITY;
END $$;
-- P2-3: an INVALID leftover from a failed CONCURRENTLY build
-- must not be skipped by IF NOT EXISTS below. Duplicates were
-- already archived+deleted above, so dropping and rebuilding
-- is safe; a racing duplicate inserted meanwhile makes the
-- rebuild fail loudly (and the next re-run repairs again).
SELECT EXISTS (
  SELECT 1 FROM pg_index i
   WHERE i.indexrelid = to_regclass('public."UQ_notifications_dedupe_window"')
     AND NOT i.indisvalid
) AS dedupe_index_invalid \gset
\if :dedupe_index_invalid
\echo 'reliability7: UQ_notifications_dedupe_window is INVALID (failed CONCURRENTLY build) -- dropping and rebuilding'
DROP INDEX CONCURRENTLY IF EXISTS public."UQ_notifications_dedupe_window";
\endif
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "UQ_notifications_dedupe_window"
  ON public.notifications
    ("userId", type, (data->>'dedupeKey'), (data->>'dedupeWindow'))
  WHERE data->>'dedupeKey' IS NOT NULL
    AND data->>'dedupeWindow' IS NOT NULL;
-- P2-3 final assertion: never exit 0 with uniqueness unenforced.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_index i
     WHERE i.indexrelid = to_regclass('public."UQ_notifications_dedupe_window"')
       AND i.indisvalid AND i.indisunique
  ) THEN
    RAISE EXCEPTION 'reliability7: UQ_notifications_dedupe_window missing or INVALID after rebuild -- dedupe uniqueness NOT enforced; clean duplicates and re-run';
  END IF;
END $$;
\endif
