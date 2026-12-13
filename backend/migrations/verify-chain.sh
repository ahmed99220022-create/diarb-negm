#!/bin/bash
# Regression test for the Diarb Negm migration chain (finish-32).
# Creates and drops its OWN scratch databases on the throwaway PG —
# never touches live data or any existing database.
#
#   PGHOST=127.0.0.1 PGPORT=5473 PGUSER=diarbnegm backend/migrations/verify-chain.sh
#
# Checks:
#  1. EMPTY DB (no tables at all): every file exits 0, twice in a row;
#     run-all.sh records all 36 chain files + 1 convergent and skips
#     the chain on the second run (convergent re-runs by design).
#  2. FIXTURE DB (minimal schema + adversarial receipt rows): the chain
#     runs in order; S4 backfill values match normalizeReceiptRef
#     (incl. degenerate ' - . ' / '   ' -> NULL, Arabic-Indic digits,
#     stale-norm correction, NULL-number norm clearing); the R35 global
#     index is dropped by S4; the S4 per-method + photo-hash indexes
#     exist; row counts are unchanged by a re-run.
#  3. DUP DB: two LIVE rows normalising to the same (method, norm)
#     make the S4 index build FAIL loudly (exit != 0); after the pair
#     is resolved by hand (one row rejected) the file succeeds.
#  4. STATIC: no duplicate index name across the chain files; the
#     Coupon entity index name matches the SQL file.
set -u
DIR="$(cd "$(dirname "$0")" && pwd)"
PGHOST="${PGHOST:-127.0.0.1}"
PGPORT="${PGPORT:-5473}"
PGUSER="${PGUSER:-diarbnegm}"
export PGHOST PGPORT PGUSER
PSQL="psql -v ON_ERROR_STOP=1 -q"
FAIL=0
say() { echo "--- $*"; }
ok() { echo "PASS: $*"; }
bad() { echo "FAIL: $*"; FAIL=1; }
check() { # check <label> <expected> <actual>
  if [ "$2" = "$3" ]; then ok "$1 (=$3)"; else bad "$1 (expected $2, got $3)"; fi
}

mkdb() { # $1 = db name
  dropdb --if-exists "$1" >/dev/null 2>&1
  createdb -O "$PGUSER" "$1" >/dev/null || { bad "createdb $1"; exit 1; }
  # Same uuid shim the harness creates per database (see run-all-final.sh mkdb).
  psql -d "$1" -q -c 'CREATE OR REPLACE FUNCTION public.uuid_generate_v4() RETURNS uuid AS $$ SELECT gen_random_uuid() $$ LANGUAGE sql VOLATILE' || { bad "uuid shim $1"; exit 1; }
}

run_file() { # $1 = db, $2 = file ; returns psql exit code, quiet
  psql -d "$1" -v ON_ERROR_STOP=1 -q -f "$DIR/$2" >/tmp/mig-verify-last.log 2>&1
  return $?
}

FILES=(
  r2-forms-coupons.sql
  fix-r2-fees-address-zone.sql
  r35-receipt-partial-unique-index.sql
  r56-token-version.sql
  r61-order-delivery-phone.sql
  s4-receipt-antifraud.sql
  perf-report-indexes.sql
  r3-new-tables-rls.sql
  r4-delivery-fee-matrix-rls.sql
  three-changes-booking-capacity.sql
  remove-estate-listing-fee.sql
  cars-subtypes.sql
  pay-first-first-listing-allowed.sql
  commission-statements.sql
  r2fix-order-idempotency.sql
  r3fix-order-idempotency-fingerprint.sql
  r3fix-commission-statement-last-reminded.sql
  r3fix-settlement-unique.sql
  r4-payment-reference-claims-rls.sql
  commission-late-freeze.sql
  fix-money-vendor-terms-history-rls.sql
  audit-arch-indexes.sql
  ultimate-perf-indexes.sql
  idea2-delivery-company-couriers.sql
  phasea-product-quantity-type.sql
  f32-discovery-favorites-stockwatch-rls.sql
  f32-delivery-review-prompt.sql
  stale-order-cancelled-by.sql
  stale-order-reminder-columns.sql
  recurring-orders.sql
  platform-backup.sql
  audit-arch2-indexes.sql
  ultimate-db-courier-unique.sql
  ultimate-db-hardening-indexes.sql
  final-prod-gate-rls.sql
  fresh-schema-convergence.sql
  blocker-verification-document-fileurl.sql
  ultimate-db-hardening.sql
)

# ---------------------------------------------------------------- test 1: empty DB
say "TEST 1 — empty DB (no tables): every file exits 0, twice"
mkdb mig_verify_empty
for round in 1 2; do
  for f in "${FILES[@]}"; do
    if run_file mig_verify_empty "$f"; then ok "empty round $round: $f"; else bad "empty round $round: $f (see /tmp/mig-verify-last.log)"; tail -5 /tmp/mig-verify-last.log; fi
  done
done
# run-all.sh on the empty DB records 37 chain + 1 convergent = 38,
# then skips the 37 chain files (convergent re-runs).
if "$DIR/run-all.sh" "postgresql://$PGUSER@$PGHOST:$PGPORT/mig_verify_empty" > /tmp/mig-verify-runall.log 2>&1; then ok "run-all.sh on empty DB"; else bad "run-all.sh on empty DB"; cat /tmp/mig-verify-runall.log; fi
check "schema_migrations rows after run-all" 38 "$(psql -d mig_verify_empty -t -A -c 'SELECT count(*) FROM schema_migrations;')"
if "$DIR/run-all.sh" "postgresql://$PGUSER@$PGHOST:$PGPORT/mig_verify_empty" > /tmp/mig-verify-runall2.log 2>&1; then
  check "run-all.sh second run skips" 37 "$(grep -c '^SKIP' /tmp/mig-verify-runall2.log)"
else bad "run-all.sh second run"; cat /tmp/mig-verify-runall2.log; fi

# ---------------------------------------------------------------- test 2: fixture DB
say "TEST 2 — fixture DB: backfill correctness + chain convergence"
mkdb mig_verify_fixture
psql -d mig_verify_fixture -v ON_ERROR_STOP=1 -q <<'SQL'
CREATE TABLE payment_receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind varchar, "orderId" varchar, "bookingId" varchar, "adId" varchar,
  "userId" varchar, "vendorId" varchar, method varchar,
  "receiptNumber" varchar, "receiptNumberNorm" varchar,
  "receiptPhotoHash" varchar(64), "crossMethodDuplicate" boolean NOT NULL DEFAULT false,
  "payeeMismatch" boolean NOT NULL DEFAULT false, "payeeMismatchDetail" varchar,
  "escalationNotifiedAt" timestamptz,
  amount numeric(10,2), status varchar DEFAULT 'pending',
  "rejectReason" varchar, "confirmedBy" varchar, "confirmedAt" timestamptz,
  "createdAt" timestamptz NOT NULL DEFAULT now(), "updatedAt" timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE subscription_payment_receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  method varchar, "receiptNumber" varchar, "receiptNumberNorm" varchar,
  status varchar DEFAULT 'pending', "createdAt" timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), role varchar, "createdAt" timestamptz NOT NULL DEFAULT now());
CREATE TABLE categories (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), slug varchar);
CREATE TABLE vendors (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), "nameAr" varchar, "categoryId" uuid);
CREATE TABLE orders (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), "orderNumber" varchar, "receiptStatus" varchar, "paymentStatus" varchar, "vendorId" varchar, "userId" uuid, status varchar, "createdAt" timestamptz NOT NULL DEFAULT now());
CREATE TABLE bookable_resources (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), type varchar);
CREATE TABLE bookings (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), "bookingNumber" varchar, "receiptStatus" varchar, "paymentStatus" varchar, "vendorId" varchar, "resourceId" uuid, date varchar, "startTime" varchar, status varchar, "createdAt" timestamptz NOT NULL DEFAULT now());
CREATE TABLE settlements (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), "vendorId" uuid, period varchar, "createdAt" timestamptz NOT NULL DEFAULT now());
CREATE TABLE refund_requests (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
CREATE TABLE addresses (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
CREATE TABLE audit_log (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), "actorId" uuid, action varchar, "resourceType" varchar, "resourceId" varchar, details jsonb, "createdAt" timestamptz NOT NULL DEFAULT now());
CREATE TABLE order_items (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), "orderId" varchar);
CREATE TABLE ad_payments (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), "paidAt" timestamptz);
CREATE TABLE deliveries (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), "courierId" uuid, status varchar, "createdAt" timestamptz NOT NULL DEFAULT now());
INSERT INTO users (role) VALUES ('admin');
-- Adversarial rows: (receiptNumber, method, status, preset norm)
INSERT INTO payment_receipts ("receiptNumber", method, status, "receiptNumberNorm") VALUES
  ('123 456',        'vodafone_cash', 'pending', NULL),    -- -> 123456
  ('123-456',        'instapay',      'pending', NULL),    -- -> 123456, cross-method legal
  ('١٢٣٤٥٦',         'vodafone_cash', 'rejected', NULL),   -- -> 123456, rejected: out of index
  (' - . ',          'vodafone_cash', 'pending', NULL),    -- -> NULL (degenerate, F32-MIG-1)
  ('   ',            'vodafone_cash', 'pending', NULL),    -- -> NULL (degenerate)
  ('txn_abc.123',    'vodafone_cash', 'pending', NULL),    -- -> TXNABC123
  ('TXN-ABC 123',    'bank_transfer', 'pending', NULL),    -- -> TXNABC123, cross-method legal
  (NULL,             'vodafone_cash', 'pending', NULL),    -- photo-only -> NULL
  ('123 456',        'vodafone_cash', 'pending', 'WRONG'), -- stale norm -> corrected to 123456... (see note)
  (NULL,             'vodafone_cash', 'pending', 'STALE'); -- NULL number, stale norm -> cleared
-- NOTE: the 'WRONG' row shares (vodafone_cash, '123456') with row 1 once
-- backfilled, so it would break the unique index. It is inserted here
-- only to prove the recompute; it is rejected before the index build
-- below (a rejected row leaves the partial index).
INSERT INTO subscription_payment_receipts ("receiptNumber", method, status) VALUES
  ('٧٨٩- ٠١٢', 'vodafone_cash', 'pending'),  -- -> 789012 (Arabic-Indic + dash + space)
  (' - ',       'instapay',      'pending');  -- -> NULL
SQL
# Reject the deliberate same-method duplicate before the index build.
psql -d mig_verify_fixture -q -c "UPDATE payment_receipts SET status='rejected' WHERE \"receiptNumberNorm\"='WRONG';"
BEFORE="$(psql -d mig_verify_fixture -t -A -c 'SELECT count(*) FROM payment_receipts;')"
for f in "${FILES[@]}"; do
  if run_file mig_verify_fixture "$f"; then ok "fixture: $f"; else bad "fixture: $f"; tail -8 /tmp/mig-verify-last.log; fi
done
check "payment_receipts row count unchanged by chain" "$BEFORE" "$(psql -d mig_verify_fixture -t -A -c 'SELECT count(*) FROM payment_receipts;')"
# Backfill values vs normalizeReceiptRef expectations.
check "norm mismatches (expect 0)" 0 "$(psql -d mig_verify_fixture -t -A -c "
  SELECT count(*) FROM payment_receipts WHERE
    (\"receiptNumber\" = '123 456' AND method = 'vodafone_cash' AND status = 'pending' AND \"receiptNumberNorm\" <> '123456')
    OR (\"receiptNumber\" = '123-456' AND \"receiptNumberNorm\" <> '123456')
    OR (\"receiptNumber\" = '١٢٣٤٥٦' AND \"receiptNumberNorm\" <> '123456')
    OR (\"receiptNumber\" = ' - . ' AND \"receiptNumberNorm\" IS NOT NULL)
    OR (\"receiptNumber\" = '   ' AND \"receiptNumberNorm\" IS NOT NULL)
    OR (\"receiptNumber\" = 'txn_abc.123' AND \"receiptNumberNorm\" <> 'TXNABC123')
    OR (\"receiptNumber\" = 'TXN-ABC 123' AND \"receiptNumberNorm\" <> 'TXNABC123')
    OR (\"receiptNumber\" IS NULL AND status = 'pending' AND \"receiptNumberNorm\" IS NOT NULL);
")"
check "sub-receipt norm mismatches (expect 0)" 0 "$(psql -d mig_verify_fixture -t -A -c "
  SELECT count(*) FROM subscription_payment_receipts WHERE
    (\"receiptNumber\" = '٧٨٩- ٠١٢' AND \"receiptNumberNorm\" <> '789012')
    OR (\"receiptNumber\" = ' - ' AND \"receiptNumberNorm\" IS NOT NULL);
")"
check "S4 method index exists" 1 "$(psql -d mig_verify_fixture -t -A -c "SELECT count(*) FROM pg_indexes WHERE indexname='IDX_payment_receipts_live_method_ref';")"
check "S4 photo-hash index exists" 1 "$(psql -d mig_verify_fixture -t -A -c "SELECT count(*) FROM pg_indexes WHERE indexname='IDX_payment_receipts_live_photo_hash';")"
check "S4 sub-receipt index exists" 1 "$(psql -d mig_verify_fixture -t -A -c "SELECT count(*) FROM pg_indexes WHERE indexname='IDX_sub_receipts_live_method_ref';")"
check "R35 global index dropped by S4" 0 "$(psql -d mig_verify_fixture -t -A -c "SELECT count(*) FROM pg_indexes WHERE indexname='IDX_payment_receipts_live_receipt_number';")"
check "coupons DIARB10 seeded" 1 "$(psql -d mig_verify_fixture -t -A -c "SELECT count(*) FROM coupons WHERE code='DIARB10';")"
# Final prod gate: coupons + backup tables RLS-enabled with PUBLIC
# privileges revoked (deny policies for anon/authenticated need the
# Supabase roles, absent on throwaway PG — covered by the role test).
check "coupons+backup RLS enabled (expect 3)" 3 "$(psql -d mig_verify_fixture -t -A -c "SELECT count(*) FROM pg_class WHERE relname IN ('coupons','platform_backups','platform_backup_chunks') AND relrowsecurity;")"
check "coupons+backup PUBLIC privileges revoked (expect 0)" 0 "$(psql -d mig_verify_fixture -t -A -c "SELECT count(*) FROM information_schema.role_table_grants WHERE table_name IN ('coupons','platform_backups','platform_backup_chunks') AND grantee='PUBLIC';")"
check "users.tokenVersion column exists" 1 "$(psql -d mig_verify_fixture -t -A -c "SELECT count(*) FROM information_schema.columns WHERE table_name='users' AND column_name='tokenVersion';")"
check "orders.deliveryPhone column exists" 1 "$(psql -d mig_verify_fixture -t -A -c "SELECT count(*) FROM information_schema.columns WHERE table_name='orders' AND column_name='deliveryPhone';")"
check "addresses.zoneId column exists" 1 "$(psql -d mig_verify_fixture -t -A -c "SELECT count(*) FROM information_schema.columns WHERE table_name='addresses' AND column_name='zoneId';")"
check "orders.idempotencyKey column exists" 1 "$(psql -d mig_verify_fixture -t -A -c "SELECT count(*) FROM information_schema.columns WHERE table_name='orders' AND column_name='idempotencyKey';")"
check "orders.idempotencyFingerprint column exists" 1 "$(psql -d mig_verify_fixture -t -A -c "SELECT count(*) FROM information_schema.columns WHERE table_name='orders' AND column_name='idempotencyFingerprint';")"
check "commission_statements.lastRemindedOn column exists" 1 "$(psql -d mig_verify_fixture -t -A -c "SELECT count(*) FROM information_schema.columns WHERE table_name='commission_statements' AND column_name='lastRemindedOn';")"
check "commission_statements RLS enabled" t "$(psql -d mig_verify_fixture -t -A -c "SELECT relrowsecurity FROM pg_class WHERE relname='commission_statements';")"
check "settlements unique index created (no dups in fixture)" 1 "$(psql -d mig_verify_fixture -t -A -c "SELECT count(*) FROM pg_indexes WHERE indexname='UQ_settlements_vendor_period';")"
check "vendors.carsKind + firstListingAllowed columns exist" 2 "$(psql -d mig_verify_fixture -t -A -c "SELECT count(*) FROM information_schema.columns WHERE table_name='vendors' AND column_name IN ('carsKind','firstListingAllowed');")"
check "perf indexes created (expect 15)" 15 "$(psql -d mig_verify_fixture -t -A -c "SELECT count(*) FROM pg_indexes WHERE indexname LIKE 'IDX_perf_%';")"
# Idempotent re-run: second full pass exits 0 and changes nothing.
for f in "${FILES[@]}"; do
  run_file mig_verify_fixture "$f" || bad "fixture re-run: $f"
done
check "payment_receipts row count unchanged by re-run" "$BEFORE" "$(psql -d mig_verify_fixture -t -A -c 'SELECT count(*) FROM payment_receipts;')"
check "norm mismatches after re-run (expect 0)" 0 "$(psql -d mig_verify_fixture -t -A -c "SELECT count(*) FROM payment_receipts WHERE \"receiptNumber\" = ' - . ' AND \"receiptNumberNorm\" IS NOT NULL;")"
check "stale norm corrected on rejected row (expect 1)" 1 "$(psql -d mig_verify_fixture -t -A -c "SELECT count(*) FROM payment_receipts WHERE status='rejected' AND \"receiptNumber\"='123 456' AND \"receiptNumberNorm\"='123456';")"
check "stale norm cleared on NULL-number rows (expect 2: photo-only + cleared)" 2 "$(psql -d mig_verify_fixture -t -A -c "SELECT count(*) FROM payment_receipts WHERE \"receiptNumber\" IS NULL AND status='pending' AND \"receiptNumberNorm\" IS NULL;")"

# ---------------------------------------------------------------- test 3: dup pair
say "TEST 3 — same-method duplicate pair: S4 index build must FAIL loudly"
mkdb mig_verify_dup
psql -d mig_verify_dup -v ON_ERROR_STOP=1 -q <<'SQL'
CREATE TABLE payment_receipts (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), method varchar, "receiptNumber" varchar, "receiptNumberNorm" varchar, "receiptPhotoHash" varchar(64), status varchar DEFAULT 'pending', "createdAt" timestamptz NOT NULL DEFAULT now());
CREATE TABLE subscription_payment_receipts (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), method varchar, "receiptNumber" varchar, "receiptNumberNorm" varchar, status varchar DEFAULT 'pending');
CREATE TABLE users (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
CREATE TABLE vendors (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
CREATE TABLE orders (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
CREATE TABLE bookings (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
CREATE TABLE refund_requests (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
INSERT INTO payment_receipts ("receiptNumber", method, status) VALUES
  ('999888', 'vodafone_cash', 'pending'),
  ('999 888', 'vodafone_cash', 'pending');
SQL
if run_file mig_verify_dup s4-receipt-antifraud.sql; then
  bad "dup pair: S4 file SUCCEEDED (expected index-build failure)"
else
  ok "dup pair: S4 file failed loudly as required (exit $?)"
  grep -i "duplicate key\|already exists" /tmp/mig-verify-last.log | head -2
fi
# Resolve by hand (reject the later row, as the runbook requires), re-run -> OK.
psql -d mig_verify_dup -q -c "UPDATE payment_receipts SET status='rejected' WHERE \"receiptNumber\"='999 888';"
if run_file mig_verify_dup s4-receipt-antifraud.sql; then ok "dup pair resolved: S4 file succeeds"; else bad "dup pair resolved: S4 still fails"; tail -5 /tmp/mig-verify-last.log; fi
check "dup DB: norm backfilled on both rows (expect 2)" 2 "$(psql -d mig_verify_dup -t -A -c "SELECT count(*) FROM payment_receipts WHERE \"receiptNumberNorm\"='999888';")"

# ---------------------------------------------------------------- test 4: static checks
say "TEST 4 — static: no duplicate index names; entity/SQL name match"
# Only CREATE INDEX statements count as "creating" a name: a DROP in S4
# naming the R35 index, or a to_regclass guard mentioning an S4 index,
# is not a duplicate creation.
DUPES="$(grep -h 'CREATE .*INDEX.*IDX_' $(ls "$DIR"/*.sql | grep -v fresh-schema-convergence) | grep -ho 'IDX_[A-Za-z0-9_]*' | sort | uniq -d | tr '\n' ' ')" # fresh-schema-convergence.sql re-declares entity indexes IF NOT EXISTS by design
check "duplicate index names across chain (expect empty)" "" "$DUPES"
if grep -q "IDX_coupons_code_unique" "$DIR/../src/entities.ts" && grep -q "IDX_coupons_vendorId" "$DIR/../src/entities.ts"; then ok "Coupon entity carries IDX_coupons_code_unique + IDX_coupons_vendorId"; else bad "Coupon entity missing SQL-matching index name(s)"; fi

dropdb --if-exists mig_verify_empty >/dev/null 2>&1
dropdb --if-exists mig_verify_fixture >/dev/null 2>&1
dropdb --if-exists mig_verify_dup >/dev/null 2>&1
echo "=== VERIFY-CHAIN: $([ "$FAIL" = 0 ] && echo ALL PASS || echo FAILURES PRESENT) ==="
exit "$FAIL"
