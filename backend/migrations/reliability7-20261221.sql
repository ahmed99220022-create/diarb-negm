-- Reliability gate 9 (2026-12-21) P2-10: atomic owner-alert dedupe.
-- Check-then-insert on (userId, type, data->>'dedupeKey') raced
-- across replicas and deduped forever. Code now inserts with
-- ON CONFLICT against this partial unique index, keyed also by a
-- weekly dedupeWindow so a reused key alerts again after the
-- window. No new table; notifications RLS re-asserted in-file.
-- Pre-existing duplicate dedupe rows (same user/type/key/window)
-- would block the unique index: keep the earliest, delete later
-- duplicates of the SAME alert only.
DO $$
BEGIN
  IF to_regclass('public.notifications') IS NOT NULL THEN
    DELETE FROM public.notifications n
    USING public.notifications keep
    WHERE n."userId" = keep."userId"
      AND n.type = keep.type
      AND n.data->>'dedupeKey' IS NOT NULL
      AND n.data->>'dedupeKey' = keep.data->>'dedupeKey'
      AND n.data->>'dedupeWindow' IS NOT NULL
      AND n.data->>'dedupeWindow' = keep.data->>'dedupeWindow'
      AND (n."createdAt", n.id) > (keep."createdAt", keep.id);
    CREATE UNIQUE INDEX IF NOT EXISTS "UQ_notifications_dedupe_window"
      ON public.notifications
        ("userId", type, (data->>'dedupeKey'), (data->>'dedupeWindow'))
      WHERE data->>'dedupeKey' IS NOT NULL
        AND data->>'dedupeWindow' IS NOT NULL;
    ALTER TABLE public.notifications ENABLE ROW LEVEL SECURITY;
  END IF;
END $$;
