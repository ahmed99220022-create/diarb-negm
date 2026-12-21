# RUNBOOK — LIVE cleanup of the R15 duplicate receipt pair + partial unique index
## Round 35, worker W-R15 — for the parent/coordinator (live execution only)

**Scope:** the live Supabase database behind
`https://diarb-negm-production.up.railway.app` and the live frontend.
**Never run this against any other database. Never edit the SQL below
by hand at run time — if a query's result differs from the expected
shape, STOP (see §5).**

**What this fixes.** Receipt `R15BU-RCPT-7103` is pending twice in the
live DB (two doctor bookings, R15 re-test 2026-11-30). One transfer
receipt evidencing two bookings means one transfer could pay twice —
locally proven: both bookings confirm to `confirmed + paid` on the one
number. Round 16 added the app-level check, but it is check-then-insert
and races: a parallel burst reproduces the duplicate in **9/12 rounds**
on a local seeded copy of main. The fix is (a) reject the duplicate
claim, keeping the earliest submission, and (b) a partial unique index
so it can never recur.

**Proven locally (evidence in `~/workspace/r35-r15-scratch/`):**
- `probe-e1-e4.log` — E1 sequential duplicate → 409 (R16 check works
  for sequential submits); E4 race burst 9/12 duplicate pairs via the
  API; doctor pair `BK-MX6FN55L-E9BZ` / `BK-MX6FN55Z-DMC2` with
  `R15BU-RCPT-7103` recreated exactly (2 min apart, same shape as R15).
- `probe-e2-check` output (in the same log dir) — pending-receipts
  lists 7103 twice; BOTH bookings confirm to paid on the one number
  (the hazard, demonstrated).
- `r35-cleanup-proof.log` — the migration's cleanup on a pending/pending
  pair rejects the later row, keeps the earliest, then the index builds;
  on a confirmed/confirmed pair the cleanup aborts with zero changes.
- `r35-detector-proof.log` — new code booted against a DB holding
  duplicates fails fast naming the numbers; after cleanup the same code
  boots and TypeORM synchronize creates the index.
- Full E2E on branch `r35-r15`: **1656/1657** — the single failure is
  the pre-existing W2 heavy-delete *timing* check (9.89 s vs a <5 s
  threshold), not a correctness failure: the delete returned 200 with
  exact counts, and a standalone A/B under the same cell load timed the
  same delete at **5.54 s on this branch vs 9.19 s on main @ 2da0374**
  (the fixture has zero receipt rows, so the new index does no work in
  that path at all — see `~/workspace/r35-r15-scratch/w2-ab.py`). All
  **23 R35 checks pass**. The W2 threshold is load-sensitive; re-run
  the suite when the cell is quiet if a green 1657/1657 is wanted.

---

## §0 — What you need before starting

- The live `DATABASE_URL` (Supabase session pooler) — from Railway env
  vars or the Supabase dashboard. Run the SQL with `psql` and
  `-v ON_ERROR_STOP=1`, or paste the file's steps one at a time into
  the Supabase SQL editor (the file uses no psql meta-commands; if you
  use the editor, run STEP 2 and STEP 3 as separate executions — see §3).
- The R35 code deployed or ready to deploy (branch `r35-r15`, merged
  to `main` — Railway auto-deploys). **Do not deploy the code before
  §2–§3 are done:** the new pre-boot detector fails the boot if
  duplicates are still present (by design — see §5 rollback).
- A maintenance window of ~10 minutes. The app must be STOPPED while
  §2–§3 run (Railway: stop the service): a receipt submitted between
  the cleanup and the index build would recreate a duplicate and fail
  the index build.
- Ahmed does NOT need to act — this is test data (R15 test bookings),
  not his real data. If §1 shows anything else, STOP and ask him.

## §1 — Read-only verification FIRST (run these, compare, then decide)

Run against live. **All queries are read-only.** Expected shape is in
the right column; anything else → STOP (§5).

```sql
-- Q1: every live duplicate receipt number (expect exactly one row: 7103, 2 rows, both pending)
SELECT "receiptNumber", count(*) AS live_rows,
  string_agg(id::text, ', ' ORDER BY "createdAt") AS receipt_ids,
  string_agg(status, ', ' ORDER BY "createdAt") AS statuses,
  string_agg(kind || ':' || COALESCE("bookingId", "orderId")::text, ', ' ORDER BY "createdAt") AS records
FROM payment_receipts WHERE status IN ('pending','confirmed')
GROUP BY "receiptNumber" HAVING count(*) > 1 ORDER BY "receiptNumber";

-- Q2: the 7103 pair in full (expect 2 rows, both status='pending', created minutes apart)
SELECT id, kind, "orderId", "bookingId", "userId", "vendorId", method, amount, status,
  "rejectReason", "createdAt", "updatedAt"
FROM payment_receipts WHERE "receiptNumber" = 'R15BU-RCPT-7103' ORDER BY "createdAt";

-- Q3: the linked bookings (expect 2 rows: status='awaiting_payment_confirmation',
-- paymentStatus='receipt_submitted', receiptStatus='pending', paidAt IS NULL)
SELECT id, "bookingNumber", "userId", status, "paymentStatus", "receiptStatus",
  "receiptNumber", "totalPrice", "paidAt", "createdAt"
FROM bookings WHERE "receiptNumber" = 'R15BU-RCPT-7103' ORDER BY "createdAt";

-- Q4: linked orders (expect 0 rows — the pair is bookings-only)
SELECT id, "orderNumber", "userId", status, "paymentStatus", "receiptStatus",
  "receiptNumber", "totalPrice", "paidAt", "createdAt"
FROM orders WHERE "receiptNumber" = 'R15BU-RCPT-7103' ORDER BY "createdAt";

-- Q5: the customers (expect the R15 test customers — test accounts, NOT real customers)
SELECT id, "fullName", email, phone FROM users
WHERE id::text IN (SELECT "userId"::text FROM payment_receipts WHERE "receiptNumber" = 'R15BU-RCPT-7103');

-- Q6: money moved? (expect 0 rows in both — no refund, no wallet entry touches these bookings)
SELECT id, "requestNumber", kind, amount, status FROM refund_requests
WHERE "bookingId" IN (SELECT "bookingId" FROM payment_receipts WHERE "receiptNumber" = 'R15BU-RCPT-7103');
SELECT id, kind, amount, "balanceAfter", note FROM wallet_ledger
WHERE "orderId" IN (SELECT "orderId" FROM payment_receipts WHERE "receiptNumber" = 'R15BU-RCPT-7103')
   OR "refundRequestId"::text IN (SELECT id::text FROM refund_requests
     WHERE "bookingId" IN (SELECT "bookingId" FROM payment_receipts WHERE "receiptNumber" = 'R15BU-RCPT-7103'));

-- Q7: the index must NOT exist yet (expect 0 rows — if it exists, the cleanup already ran)
SELECT indexname, indexdef FROM pg_indexes
WHERE tablename = 'payment_receipts' AND indexdef ILIKE '%receiptNumber%';
```

**Decision table**

| Result | Action |
|---|---|
| Exactly the expected shape above | Proceed to §2. |
| Q1 shows a group with TWO confirmed rows, or Q3 shows a `paidAt` set, or Q5 shows a real (non-test) customer, or Q6 returns rows | **STOP — BLOCKED.** Do not run the migration. Escalate to Ahmed/coordinator (see §5). |
| Q1 shows OTHER duplicate numbers besides 7103 | The migration handles every group with the same keeper rule, but list them in the run report first and confirm each group's shape with Q2/Q3-style queries before proceeding. |
| Q1 returns 0 rows (no live duplicates — already cleaned) | Skip §2–§3 cleanup; run only the index step (§3, STEP 3) + §4 verification. |
| Q7 shows the index already exists | The work is done — run §4 verification only. |

## §2 — Stop the app, back up, run the migration

1. **Stop the Railway backend service** (no receipt submits in flight).
2. Copy the migration file to the machine that holds `DATABASE_URL`:
   `backend/migrations/r35-receipt-partial-unique-index.sql` (committed
   on branch `r35-r15`).
3. Run it:
   ```bash
   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
     -f backend/migrations/r35-receipt-partial-unique-index.sql
   ```
   What it does, in order:
   - **STEP 0** prints the pre-flight state (duplicates, index presence).
   - **STEP 1** backs up only the affected rows into
     `payment_receipts_r35_backup_20261202`,
     `bookings_r35_backup_20261202`, `orders_r35_backup_20261202`.
   - **STEP 2** (one transaction) rejects every duplicate claim except
     the keeper and mirrors the app's own vendor-reject exactly
     (receipt row → `rejected` with a reason citing the keeper;
     booking/order mirror → `receiptStatus='rejected'`,
     `paymentStatus='awaiting_payment_confirmation'`; audit row
     `booking.receipt_rejected` / `order.receipt_rejected`).
     **Keeper rule:** the single CONFIRMED row if one exists, else the
     EARLIEST-created pending row. For the 7103 pair (both pending)
     the keeper is the earlier submission; the later row is rejected.
     The transaction **aborts with zero changes** if any group has
     two confirmed rows.
   - **STEP 3** creates the index:
     `CREATE UNIQUE INDEX IF NOT EXISTS
     "IDX_payment_receipts_live_receipt_number" ON payment_receipts
     ("receiptNumber") WHERE status IN ('pending','confirmed')`.
   - **STEP 4** prints post-verification (0 duplicate groups, index
     present, 7103 = 1 pending + 1 rejected).
4. **If you use the Supabase SQL editor instead of psql:** run STEP 2
   and STEP 3 as two separate executions (the editor does not stop on
   error the way `ON_ERROR_STOP=1` does — if STEP 2 aborts, do NOT run
   STEP 3).
5. Expected output: `R35 cleanup: rejected 1 duplicate receipt row(s)`
   (for the 7103 pair), then STEP 4 showing 0 duplicate groups and the
   index present. Any `ERROR` / `ABORT` → STOP (§5).

## §3 — Deploy the code, restart, verify the boot

1. Deploy branch `r35-r15` (merge to `main` → Railway auto-deploys;
   frontend is unchanged by this round — no gh-pages push needed).
2. Start the Railway service. The new pre-boot detector
   (`assertNoDuplicateLiveReceipts`, `backend/src/main.ts`) logs
   `[duplicate-receipts] {"duplicates":0}` and the boot proceeds;
   TypeORM synchronize sees the index already exists (same name) and
   alters nothing.
3. If the boot logs
   `[duplicate-receipts] FATAL: live duplicate receipt numbers still
   present` — the cleanup did not run or did not finish: STOP, do not
   force-start; go to §5 rollback.

## §4 — Post-run verification (live)

```sql
-- V1: no live duplicate numbers remain (expect 0 rows)
SELECT "receiptNumber", count(*) FROM payment_receipts
WHERE status IN ('pending','confirmed')
GROUP BY "receiptNumber" HAVING count(*) > 1;

-- V2: the index exists (expect 1 row, exactly this definition)
SELECT indexname, indexdef FROM pg_indexes
WHERE tablename = 'payment_receipts'
  AND indexname = 'IDX_payment_receipts_live_receipt_number';

-- V3: the 7103 pair (expect 1 pending keeper + 1 rejected loser)
SELECT id, kind, "bookingId", status, "rejectReason", "createdAt"
FROM payment_receipts WHERE "receiptNumber" = 'R15BU-RCPT-7103' ORDER BY "createdAt";

-- V4: the loser booking is back to awaiting a corrected receipt
-- (expect receiptStatus='rejected', paymentStatus='awaiting_payment_confirmation';
--  run for the loser booking id from V3 — the later-created row)
SELECT id, "bookingNumber", status, "paymentStatus", "receiptStatus", "receiptNumber"
FROM bookings WHERE id = '<loser booking id from V3>';

-- V5: audit trail (expect 1 row, action booking.receipt_rejected)
SELECT id, "actorId", action, "resourceType", "resourceId", details, "createdAt"
FROM audit_log WHERE action = 'booking.receipt_rejected'
  AND details->>'receiptNumber' = 'R15BU-RCPT-7103' ORDER BY "createdAt" DESC LIMIT 5;
```

Then, in the live app (owner account): `GET /payments/pending-receipts`
must list `R15BU-RCPT-7103` **once**. The duplicate is gone when V1–V5
all match. Tell the affected test customer (if any) that the duplicate
claim was rejected and they can submit a corrected receipt — the SQL
cannot send the app's usual rejection notification.

## §5 — Rollback + BLOCKED conditions

**Per-step rollback**

| Step | Rollback |
|---|---|
| §1 verification | Nothing to roll back (read-only). |
| §2 STEP 1 backup | `DROP TABLE payment_receipts_r35_backup_20261202, bookings_r35_backup_20261202, orders_r35_backup_20261202;` — only after §4 passes (keep the backups until then). |
| §2 STEP 2 cleanup (if it ran but the index was not built) | Restore the affected rows from the backup tables, then re-run §1: `UPDATE payment_receipts pr SET status = b.status, "rejectReason" = b."rejectReason" FROM payment_receipts_r35_backup_20261202 b WHERE pr.id = b.id;` and the same shape for `bookings` / `orders` from their backup tables (mirror columns `receiptStatus`, `paymentStatus`); delete the audit rows the cleanup wrote (`DELETE FROM audit_log WHERE action IN ('booking.receipt_rejected','order.receipt_rejected') AND details->>'reason' = 'R35 duplicate-receipt cleanup' AND "createdAt" >= <run time>`). The cleanup transaction itself is atomic — a mid-run abort changes nothing. |
| §2 STEP 3 index | `DROP INDEX IF EXISTS "IDX_payment_receipts_live_receipt_number";` — only if the index must come off (it must not: the code depends on it; dropping it re-opens the race). |
| §3 code deploy (boot fails on the detector) | The detector failing means the cleanup did not run — redeploy the previous release (pre-R35 code boots fine: no detector, no index expected) and return to §1. **Never** bypass the detector by editing it out: it is the guardrail that proves the cleanup happened. |

**BLOCKED — do not proceed, escalate to Ahmed/coordinator:**
- Any duplicate group with **two confirmed rows** (the same transfer
  confirmed twice — a money decision, not a data fix).
- Either 7103 booking has `paidAt` set or Q6 returns rows (money may
  have moved on the duplicate).
- Either 7103 customer is a real customer, not a test account.
- The live pair's shape differs from §1 in any other way (different
  numbers, an order instead of a booking, a third row).
- The migration aborts (RAISE EXCEPTION) for any reason.

## §6 — After the run

- Keep the three `*_r35_backup_20261202` tables until Ahmed's own live
  trial confirms the app is fine, then drop them (see §5).
- The keeper booking keeps its pending receipt; the vendor confirms or
  rejects it normally. The loser booking is awaiting a corrected
  receipt from its customer.
- No frontend change in this round; no user-facing text changes.

## §7 — Regression evidence (local, branch `r35-r15`)

- `npm run build` — exit 0.
- jest unit (`npm test`) — 47/47.
- jest smoke (`npm run test:e2e`) — 50/50.
- `python3 test-e2e.py` — **1656/1657** (1634 baseline + 23 new R35,
  0 other failures). The single failure is the pre-existing W2
  heavy-delete *timing* check (9.89 s vs the <5 s threshold; the delete
  itself returned 200 with exact counts). It is NOT caused by this
  round: the W2 fixture contains zero receipt rows (so the new index
  does no work in that path), the check ran before any R35 code path
  executed, and a standalone A/B under the same cell load timed the
  same delete at **5.54 s on this branch vs 9.19 s on main @ 2da0374**
  — the branch is faster, the variance is cell load (see
  `~/workspace/r35-r15-scratch/w2-ab.py` + `r35-r15-notes.md` §5).
- The 23 new R35 checks (all passing): 6 burst rounds × (two bookings
  created + exactly one 201 + one 409 + pending list exactly once) =
  18, + loser untouched, + vendor reject, + rejected number reusable,
  + pending-once after reuse, + third booking 409 = 5.
- The E2E burst proves the outcome the index guarantees; the pre-index
  burst (9/12 duplicates) proves the index is load-bearing, not
  redundant.
