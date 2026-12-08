-- ============================================================================
-- R35 — R15 duplicate receipt pair: cleanup + partial unique index
-- SUPERSEDED BY S4 (2026-12-07): the S4 migration drops this file's
-- global index and replaces it with per-method + photo-hash indexes.
-- This file stays for pre-S4 databases only (see F32-MIG-3 guard below);
-- on an S4 database it is a no-op. Do NOT run it after s4-receipt-antifraud.sql.
-- Live background (R15 re-test, 2026-11-30): receipt R15BU-RCPT-7103 was
-- accepted for TWO different doctor bookings (BK-MX2TT1DD-XIK0 and
-- BK-MX2TW4BS-OJLC) because the R15 code checked only "one pending
-- receipt per record" — no global uniqueness, no DB constraint. Round 16
-- added the app-level check (assertReceiptNumberFree, commerce.module.ts)
-- but it is check-then-insert with no transaction/lock: a parallel burst
-- reproduces the duplicate in 9/12 rounds on a local seeded DB (R35
-- probe, ~/workspace/r35-r15-scratch/probe-e1-e4.log). This file is the
-- DB backstop: reject the duplicate claim(s), then a partial unique
-- index so no two LIVE (pending/confirmed) rows can ever share a number.
--
-- DEPLOY ORDER — READ FIRST (the index CANNOT be built before cleanup):
--   1. Run the runbook's read-only verification queries FIRST
--      (backend/migrations/RUNBOOK-r35-receipt-cleanup.md §1). If the
--      live pair's shape differs from the runbook (a CONFIRMED row in a
--      duplicate group, a paid booking, a real customer) — STOP, do not
--      run this file.
--   2. Run this file against the live DB (psql). It aborts with ZERO
--      changes if any duplicate group has TWO confirmed rows.
--   3. Deploy the R35 code (entities.ts carries the same index, so
--      TypeORM synchronize sees it and alters nothing; main.ts carries
--      the pre-boot detector, which fails the boot loudly if duplicates
--      are still present — the detector is the guardrail for step 2
--      having been missed).
--   4. Run the runbook's post-verification queries.
--
-- SAFE TO RE-RUN: backup tables are IF NOT EXISTS + dedupe-inserted, the
-- cleanup is a no-op once no duplicate group remains, the index is
-- IF NOT EXISTS. Run it with:  psql "$DATABASE_URL" -v ON_ERROR_STOP=1
--   -f backend/migrations/r35-receipt-partial-unique-index.sql
-- (ON_ERROR_STOP=1 matters: without it psql would continue past the
--  abort and build the index over uncleaned data — which then fails
--  loudly instead of silently, but the cleanup must not be skipped.)
--
-- KEEPER RULE (proved on a local copy of the shape — see runbook §3):
-- per duplicate number, the keeper is the single CONFIRMED row if one
-- exists, else the EARLIEST-created pending row (createdAt ASC, id ASC).
-- Every other live row is REJECTED with a reason citing the keeper —
-- exactly what the app's own vendor-reject does (rejectBookingReceipt /
-- rejectOrderReceipt: receipt row -> rejected, record mirror ->
-- receiptStatus rejected + paymentStatus awaiting_payment_confirmation,
-- audit row written). The number is NOT deleted: the rejected row stays
-- as evidence, and a rejected row leaves the partial index, so the
-- keeper keeps the number and the loser record can submit a corrected
-- receipt afterwards. The app's reject path also notifies the customer;
-- this SQL cannot do that — the runbook tells the operator to tell the
-- affected (test) customer.
--
-- FINISH-32 (F32-MIG-3) — ORDER + EMPTY-DB GUARDS (psql \if, see README):
--   * no payment_receipts table (fresh/empty DB) -> whole file is a
--     no-op, exit 0; the R35 index is created by synchronize on boot.
--   * S4 per-method index already present -> S4 SUPERSEDES this file:
--     skip entirely. R35's cleanup groups by the RAW number, so on an
--     S4 database it would wrongly reject a LEGAL cross-method pair,
--     and step 3 would resurrect the global index S4 dropped.
--   Run with psql; the \if below is a psql meta-command.
-- ============================================================================
SELECT (to_regclass('public.payment_receipts') IS NOT NULL
        AND to_regclass('public."IDX_payment_receipts_live_method_ref"') IS NULL) AS r35_applies \gset
\if :r35_applies

-- --------------------------------------------------------------------------
-- STEP 0 — pre-flight (read-only; printed, not gated). The runbook §1
-- queries are the real gate; these SELECTs show the state this run sees.
-- --------------------------------------------------------------------------
SELECT 'pre-flight: live duplicate receipt numbers' AS step,
  "receiptNumber", count(*) AS live_rows
FROM payment_receipts WHERE status IN ('pending','confirmed')
GROUP BY "receiptNumber" HAVING count(*) > 1 ORDER BY "receiptNumber";

SELECT 'pre-flight: index present?' AS step, indexname, indexdef
FROM pg_indexes WHERE tablename = 'payment_receipts'
  AND indexdef ILIKE '%receiptNumber%';

-- --------------------------------------------------------------------------
-- STEP 1 — backup (only the affected rows; kept until post-verification
-- passes — see runbook §6 for the drop + the rollback procedure).
-- --------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS payment_receipts_r35_backup_20261202 (LIKE payment_receipts INCLUDING ALL);
INSERT INTO payment_receipts_r35_backup_20261202
SELECT * FROM payment_receipts
WHERE "receiptNumber" IN (
  SELECT "receiptNumber" FROM payment_receipts
  WHERE status IN ('pending','confirmed') GROUP BY "receiptNumber" HAVING count(*) > 1
)
AND id NOT IN (SELECT id FROM payment_receipts_r35_backup_20261202);

CREATE TABLE IF NOT EXISTS bookings_r35_backup_20261202 (LIKE bookings INCLUDING ALL);
INSERT INTO bookings_r35_backup_20261202
SELECT * FROM bookings WHERE id IN (
  -- NOTE: payment_receipts."bookingId" is varchar, bookings.id is uuid —
  -- the cast is required (uuid = varchar has no operator).
  SELECT "bookingId"::uuid FROM payment_receipts
  WHERE "receiptNumber" IN (
    SELECT "receiptNumber" FROM payment_receipts
    WHERE status IN ('pending','confirmed') GROUP BY "receiptNumber" HAVING count(*) > 1
  ) AND "bookingId" IS NOT NULL
)
AND id NOT IN (SELECT id FROM bookings_r35_backup_20261202);

CREATE TABLE IF NOT EXISTS orders_r35_backup_20261202 (LIKE orders INCLUDING ALL);
INSERT INTO orders_r35_backup_20261202
SELECT * FROM orders WHERE id IN (
  -- Same varchar-vs-uuid cast as the bookings backup above.
  SELECT "orderId"::uuid FROM payment_receipts
  WHERE "receiptNumber" IN (
    SELECT "receiptNumber" FROM payment_receipts
    WHERE status IN ('pending','confirmed') GROUP BY "receiptNumber" HAVING count(*) > 1
  ) AND "orderId" IS NOT NULL
)
AND id NOT IN (SELECT id FROM orders_r35_backup_20261202);

-- --------------------------------------------------------------------------
-- STEP 2 — cleanup (ONE transaction; aborts with ZERO changes if any
-- duplicate group has TWO confirmed rows — one transfer confirmed
-- twice is a money question for a human, never an automatic reject).
-- --------------------------------------------------------------------------
BEGIN;
DO $$
DECLARE
  grp RECORD;
  keeper_id uuid;
  keeper_kind text;
  keeper_ref text;
  loser RECORD;
  confirmed_count int;
  owner_id uuid;
  n_cleaned int := 0;
BEGIN
  SELECT id INTO owner_id FROM users WHERE role = 'admin'
    ORDER BY "createdAt" ASC, id ASC LIMIT 1;

  FOR grp IN
    SELECT "receiptNumber" AS rn, count(*) AS n
    FROM payment_receipts WHERE status IN ('pending','confirmed')
    GROUP BY "receiptNumber" HAVING count(*) > 1
  LOOP
    SELECT count(*) INTO confirmed_count FROM payment_receipts
      WHERE "receiptNumber" = grp.rn AND status = 'confirmed';
    IF confirmed_count > 1 THEN
      RAISE EXCEPTION
        'R35 cleanup ABORT: receipt % has % CONFIRMED rows — the same transfer was confirmed twice; a human must decide (runbook §5). No rows were changed.',
        grp.rn, confirmed_count;
    END IF;

    -- Keeper: the confirmed row if one exists, else the earliest pending.
    SELECT id, kind INTO keeper_id, keeper_kind FROM payment_receipts
      WHERE "receiptNumber" = grp.rn AND status IN ('pending','confirmed')
      ORDER BY (status = 'confirmed') DESC, "createdAt" ASC, id ASC LIMIT 1;

    IF keeper_kind = 'booking' THEN
      SELECT b."bookingNumber" INTO keeper_ref FROM bookings b
        JOIN payment_receipts r ON r."bookingId"::uuid = b.id WHERE r.id = keeper_id;
    ELSE
      SELECT o."orderNumber" INTO keeper_ref FROM orders o
        JOIN payment_receipts r ON r."orderId"::uuid = o.id WHERE r.id = keeper_id;
    END IF;

    FOR loser IN
      SELECT * FROM payment_receipts
        WHERE "receiptNumber" = grp.rn AND status IN ('pending','confirmed')
          AND id <> keeper_id
        ORDER BY "createdAt" ASC, id ASC
    LOOP
      IF loser.status <> 'pending' THEN
        RAISE EXCEPTION
          'R35 cleanup ABORT: loser % in group % is % (expected pending). No rows were changed.',
          loser.id, grp.rn, loser.status;
      END IF;

      -- Mirror of rejectBookingReceipt / rejectOrderReceipt.
      UPDATE payment_receipts SET status = 'rejected',
        "rejectReason" = 'R35 cleanup: duplicate receipt number — the same transfer receipt was already submitted for '
          || keeper_kind || ' ' || COALESCE(keeper_ref, '?')
          || ' (keeper receipt ' || keeper_id || '); this duplicate claim is rejected so the number evidences exactly one payment'
        WHERE id = loser.id;

      IF loser.kind = 'booking' AND loser."bookingId" IS NOT NULL THEN
        UPDATE bookings SET "receiptStatus" = 'rejected',
          "paymentStatus" = 'awaiting_payment_confirmation'
          WHERE id = loser."bookingId"::uuid AND "receiptStatus" = 'pending';
        INSERT INTO audit_log (id, "actorId", action, "resourceType", "resourceId", details, "createdAt")
          VALUES (gen_random_uuid(), owner_id, 'booking.receipt_rejected', 'booking', loser."bookingId",
            jsonb_build_object(
              'bookingNumber', (SELECT "bookingNumber" FROM bookings WHERE id = loser."bookingId"::uuid),
              'receiptNumber', grp.rn, 'reason', 'R35 duplicate-receipt cleanup',
              'keeperReceiptId', keeper_id), now());
      ELSIF loser.kind = 'order' AND loser."orderId" IS NOT NULL THEN
        UPDATE orders SET "receiptStatus" = 'rejected',
          "paymentStatus" = 'awaiting_payment_confirmation'
          WHERE id = loser."orderId"::uuid AND "receiptStatus" = 'pending';
        INSERT INTO audit_log (id, "actorId", action, "resourceType", "resourceId", details, "createdAt")
          VALUES (gen_random_uuid(), owner_id, 'order.receipt_rejected', 'order', loser."orderId",
            jsonb_build_object(
              'orderNumber', (SELECT "orderNumber" FROM orders WHERE id = loser."orderId"::uuid),
              'receiptNumber', grp.rn, 'reason', 'R35 duplicate-receipt cleanup',
              'keeperReceiptId', keeper_id), now());
      END IF;

      n_cleaned := n_cleaned + 1;
    END LOOP;
  END LOOP;
  RAISE NOTICE 'R35 cleanup: rejected % duplicate receipt row(s)', n_cleaned;
END $$;
COMMIT;

-- --------------------------------------------------------------------------
-- STEP 3 — the guard. Same index the entity carries
-- (PaymentReceipt @Index('IDX_payment_receipts_live_receipt_number',
-- ['receiptNumber'], { unique: true, where: "status" IN
-- ('pending','confirmed') })); the name matches so TypeORM synchronize
-- on the next boot sees it and alters nothing. A REJECTED row leaves
-- the index (its number was disproven as a payment, so the rightful
-- record may still prove it — the same rule assertReceiptNumberFree
-- enforces). CONCURRENTLY is deliberately NOT used: this runs in a
-- maintenance window with the app stopped (runbook §2), and a plain
-- CREATE INDEX inside a short lock is the predictable shape.
-- --------------------------------------------------------------------------
CREATE UNIQUE INDEX IF NOT EXISTS "IDX_payment_receipts_live_receipt_number"
  ON payment_receipts ("receiptNumber")
  WHERE status IN ('pending','confirmed');

-- --------------------------------------------------------------------------
-- STEP 4 — post-verification (read-only; every query must show the
-- expected value — see runbook §4).
-- --------------------------------------------------------------------------
SELECT 'post: live duplicate receipt numbers (expect 0 rows)' AS step,
  "receiptNumber", count(*) AS live_rows
FROM payment_receipts WHERE status IN ('pending','confirmed')
GROUP BY "receiptNumber" HAVING count(*) > 1;

SELECT 'post: index exists (expect 1 row)' AS step, indexname, indexdef
FROM pg_indexes WHERE tablename = 'payment_receipts'
  AND indexname = 'IDX_payment_receipts_live_receipt_number';

SELECT 'post: R15BU-RCPT-7103 rows (expect 1 pending keeper + 1 rejected)' AS step,
  id, kind, "bookingId", "orderId", status, "rejectReason", "createdAt"
FROM payment_receipts WHERE "receiptNumber" = 'R15BU-RCPT-7103'
ORDER BY "createdAt";
\endif
-- (F32-MIG-3: end of the \if :r35_applies guard — skipped entirely on
-- an empty DB or on an S4 database.)
