-- Sec/backup adv6 (2026-12-21): booking_waitlist hardening.
-- No new table (booking_waitlist already enables RLS in its own
-- migration, beauty-salon-booking.sql; the deny-all sweep after
-- this file re-asserts it). Idempotent + empty-DB safe.
--
-- 1) Sec P2-3 belt, widened by semantic-stage3 P1-1
--    (2026-12-21): one WAITING row per user+vendor+date+slot+
--    resource+product+duration — the same duplicate definition
--    joinBookingWaitlist uses (ADV6 P2-22), so waiting on two
--    doctors of one clinic at the same hour stays legal and the
--    dedupe below never cancels a different-resource row.
--    Duplicate waiting rows created by the pre-fix race are
--    cancelled first (earliest kept) so index creation cannot
--    fail on them; cancelled rows stay as history.
-- 2) Backup P2-8: ghost waiting rows whose user/vendor no longer
--    exists are cancelled (the reminder sweep does the same
--    continuously; this cleans the backlog once).
-- 3) Backup P2-10: varchar lengths converge to 255 (entity) so a
--    migration-built DB and a synchronize-built DB produce the
--    same backup column signature. Values are uuids / HH:MM /
--    status words; a value longer than 255 aborts the ALTER
--    loudly instead of truncating silently.
DO $$
BEGIN
  IF to_regclass('public.booking_waitlist') IS NULL THEN
    RETURN;
  END IF;

  UPDATE booking_waitlist w
     SET status = 'cancelled', "updatedAt" = now()
   WHERE w.status = 'waiting'
     AND EXISTS (
       SELECT 1 FROM booking_waitlist earlier
        WHERE earlier.status = 'waiting'
          AND earlier."userId" = w."userId"
          AND earlier."vendorId" = w."vendorId"
          AND earlier.date = w.date
          AND earlier."startTime" = w."startTime"
          AND earlier."resourceId" IS NOT DISTINCT FROM w."resourceId"
          AND earlier."productId" IS NOT DISTINCT FROM w."productId"
          AND earlier."durationMinutes" = w."durationMinutes"
          AND (earlier."createdAt", earlier.id) < (w."createdAt", w.id));

  IF to_regclass('public.users') IS NOT NULL
     AND to_regclass('public.vendors') IS NOT NULL THEN
    UPDATE booking_waitlist w
       SET status = 'cancelled', "updatedAt" = now()
     WHERE w.status = 'waiting'
       AND (NOT EXISTS (SELECT 1 FROM users u WHERE u.id::text = w."userId")
         OR NOT EXISTS (SELECT 1 FROM vendors v WHERE v.id::text = w."vendorId"));
  END IF;
END $$;

DO $$
DECLARE def text;
BEGIN
  IF to_regclass('public.booking_waitlist') IS NULL THEN
    RETURN;
  END IF;
  -- Semantic-stage3 P1-1: an index left by the narrow definition
  -- (or by a synchronize boot, which cannot express NULLS NOT
  -- DISTINCT) must be REPLACED, not kept by IF NOT EXISTS. The
  -- dedupe above already removed exact duplicates under the
  -- wide definition, so recreation cannot fail on them.
  SELECT indexdef INTO def FROM pg_indexes
   WHERE schemaname = 'public'
     AND indexname = 'UQ_booking_waitlist_waiting_slot';
  IF def IS NOT NULL
     AND (def NOT ILIKE '%NULLS NOT DISTINCT%'
          OR def NOT ILIKE '%"resourceId"%'
          OR def NOT ILIKE '%"productId"%'
          OR def NOT ILIKE '%"durationMinutes"%') THEN
    DROP INDEX public."UQ_booking_waitlist_waiting_slot";
    def := NULL;
  END IF;
  IF def IS NULL THEN
    EXECUTE 'CREATE UNIQUE INDEX "UQ_booking_waitlist_waiting_slot"'
         || ' ON booking_waitlist ("userId", "vendorId", date, "startTime",'
         || ' "resourceId", "productId", "durationMinutes")'
         || ' NULLS NOT DISTINCT'
         || ' WHERE status = ''waiting''';
  END IF;
END $$;

DO $$
DECLARE
  col text;
BEGIN
  IF to_regclass('public.booking_waitlist') IS NULL THEN
    RETURN;
  END IF;
  FOREACH col IN ARRAY ARRAY['userId', 'vendorId', 'resourceId', 'productId', 'startTime', 'status']
  LOOP
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'booking_waitlist'
         AND column_name = col
         AND data_type = 'character varying'
         AND (character_maximum_length IS NULL
              OR character_maximum_length <> 255)
    ) THEN
      EXECUTE format(
        'ALTER TABLE booking_waitlist ALTER COLUMN %I TYPE varchar(255)', col);
    END IF;
  END LOOP;
END $$;

-- Re-assert RLS (no-op when already on).
ALTER TABLE IF EXISTS booking_waitlist ENABLE ROW LEVEL SECURITY;
