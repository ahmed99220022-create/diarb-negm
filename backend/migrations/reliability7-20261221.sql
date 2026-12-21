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
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "UQ_notifications_dedupe_window"
  ON public.notifications
    ("userId", type, (data->>'dedupeKey'), (data->>'dedupeWindow'))
  WHERE data->>'dedupeKey' IS NOT NULL
    AND data->>'dedupeWindow' IS NOT NULL;
\endif
