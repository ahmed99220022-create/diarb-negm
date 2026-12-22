-- Classifieds adv8 fixes (2026-12-22): P1-1 + P2-6. No new table;
-- RLS re-asserted on both touched tables in-file.
-- 1. ad_campaigns."receiptNumberNorm": the JS-normalised receipt
--    reference (normalizeReceiptRef folds EVERY Unicode Nd digit
--    block + NFKC). The old SQL candidate query folded only
--    Arabic/fullwidth digits, so e.g. a Devanagari-digit receipt
--    evaded same-owner duplicate detection. Backfill below covers
--    the SQL-expressible subset (Arabic-Indic, Eastern Arabic,
--    fullwidth, separators, case); rows whose reference needs full
--    JS folding stay NULL and the service dedup scans NULL-norm
--    legacy rows in JS, so no legacy row is ever skipped.
ALTER TABLE IF EXISTS ad_campaigns
  ADD COLUMN IF NOT EXISTS "receiptNumberNorm" varchar;

DO $$
BEGIN
  -- Partial-schema safe (stage6 DB audit 2026-12-22): a pre-existing
  -- ad_campaigns without "receiptNumber" (estate fixture shape)
  -- must skip the backfill, not fail the whole chain; the norm
  -- column + index above/below still land.
  IF to_regclass('public.ad_campaigns') IS NOT NULL
     AND EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public'
                    AND table_name = 'ad_campaigns'
                    AND column_name = 'receiptNumber') THEN
    UPDATE ad_campaigns
       SET "receiptNumberNorm" = NULLIF(
             upper(regexp_replace(
               translate("receiptNumber",
                 '٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹０１２３４５６７８９',
                 '012345678901234567890123456789'),
               '[^A-Za-z0-9/]', '', 'g')), '')
     WHERE "receiptNumber" IS NOT NULL
       AND "receiptNumberNorm" IS NULL
       AND "receiptNumber" ~ '^[A-Za-z0-9٠-٩۰-۹０-９[:space:]_.#/:;,''-]+$';
  END IF;
  IF to_regclass('public.ad_campaigns') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS "IDX_ad_campaigns_receipt_norm"
      ON ad_campaigns ("receiptNumberNorm");
  END IF;
END $$;

-- 2. user_reports: one OPEN report per (reporterId, kind, targetId).
--    Race duplicates (adv8 P2-6) are dismissed keeping the earliest
--    open report, then the partial unique index the entity declares.
DO $$
BEGIN
  -- Same partial-schema rule: every column the dedupe/index touch
  -- must exist, else skip (never fail the chain on a legacy shape).
  IF to_regclass('public.user_reports') IS NOT NULL
     AND (SELECT count(*) FROM information_schema.columns
           WHERE table_schema = 'public'
             AND table_name = 'user_reports'
             AND column_name IN ('id', 'reporterId', 'kind', 'targetId',
                                 'status', 'actionTaken', 'actionNote',
                                 'createdAt')) = 8 THEN
    UPDATE user_reports r
       SET status = 'dismissed',
           "actionTaken" = 'dismiss',
           "actionNote" = 'duplicate open report (adv8 P2-6 migration)'
     WHERE r.status = 'new'
       AND EXISTS (SELECT 1 FROM user_reports earlier
                    WHERE earlier."reporterId" = r."reporterId"
                      AND earlier.kind = r.kind
                      AND earlier."targetId" = r."targetId"
                      AND earlier.status = 'new'
                      AND (earlier."createdAt", earlier.id::text)
                          < (r."createdAt", r.id::text));
    CREATE UNIQUE INDEX IF NOT EXISTS "UQ_reports_open_dup"
      ON user_reports ("reporterId", kind, "targetId")
      WHERE status = 'new';
  END IF;
END $$;

ALTER TABLE IF EXISTS ad_campaigns ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS user_reports ENABLE ROW LEVEL SECURITY;
