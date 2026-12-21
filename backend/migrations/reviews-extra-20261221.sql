-- Reviews-extra adversarial fixes (2026-12-21): P1-1/P1-2/P2-3.
-- 1. support_tickets."disputeKind"/"disputeRefId": the financial-
--    dispute marker only the commerce dispute flows set. Ordinary
--    type='payment' support tickets stay NULL and can neither block
--    nor impersonate a receipt/refund dispute.
-- 2. Legacy backfill: refund disputes from the authoritative
--    refund_requests."disputeTicketId" link; receipt disputes from
--    the 'receipt.dispute_opened' audit rows (details ticketId +
--    receiptId). Subject text is never trusted (forgeable).
-- 3. reviews: one courier review per (userId, orderId) — dedupe
--    keeping the newest row, then the partial unique index the
--    entity declares (vendor reviews keep their own unique index;
--    NULL orderId rows are untouched by the partial predicate).
-- No new table; RLS re-asserted on both touched tables in-file.
ALTER TABLE IF EXISTS support_tickets
  ADD COLUMN IF NOT EXISTS "disputeKind" varchar;
ALTER TABLE IF EXISTS support_tickets
  ADD COLUMN IF NOT EXISTS "disputeRefId" varchar;

DO $$
BEGIN
  IF to_regclass('public.support_tickets') IS NOT NULL
     AND to_regclass('public.refund_requests') IS NOT NULL
     AND EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public'
                    AND table_name = 'refund_requests'
                    AND column_name = 'disputeTicketId') THEN
    UPDATE support_tickets t
       SET "disputeKind" = 'refund',
           "disputeRefId" = r.id::text
      FROM refund_requests r
     WHERE r."disputeTicketId" = t.id::text
       AND t."disputeKind" IS NULL;
  END IF;
  IF to_regclass('public.support_tickets') IS NOT NULL
     AND to_regclass('public.audit_log') IS NOT NULL THEN
    UPDATE support_tickets t
       SET "disputeKind" = 'receipt',
           "disputeRefId" = a.details->>'receiptId'
      FROM audit_log a
     WHERE a.action = 'receipt.dispute_opened'
       AND a.details->>'ticketId' = t.id::text
       AND a.details->>'receiptId' IS NOT NULL
       AND t."disputeKind" IS NULL;
    UPDATE support_tickets t
       SET "disputeKind" = 'refund',
           "disputeRefId" = a."resourceId"::text
      FROM audit_log a
     WHERE a.action = 'refund.dispute_opened'
       AND a.details->>'ticketId' = t.id::text
       AND t."disputeKind" IS NULL;
  END IF;
END $$;

DO $$ BEGIN
  IF to_regclass('public.support_tickets') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS "IDX_tickets_dispute_kind_ref"
      ON support_tickets ("disputeKind", "disputeRefId");
  END IF;
END $$;

DO $$
BEGIN
  IF to_regclass('public.reviews') IS NOT NULL THEN
    -- Keep the newest courier review per (userId, orderId); older
    -- race duplicates go (they were never a second opinion the
    -- customer could see distinctly — submit updates one row).
    DELETE FROM reviews r
     USING reviews newer
     WHERE r."orderId" IS NOT NULL
       AND newer."orderId" = r."orderId"
       AND newer."userId" = r."userId"
       AND (newer."updatedAt", newer."createdAt", newer.id::text)
           > (r."updatedAt", r."createdAt", r.id::text);
  END IF;
END $$;

DO $$ BEGIN
  IF to_regclass('public.reviews') IS NOT NULL THEN
    CREATE UNIQUE INDEX IF NOT EXISTS "IDX_reviews_user_order_unique"
      ON reviews ("userId", "orderId")
      WHERE "orderId" IS NOT NULL;
  END IF;
END $$;

ALTER TABLE IF EXISTS support_tickets ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS reviews ENABLE ROW LEVEL SECURITY;
