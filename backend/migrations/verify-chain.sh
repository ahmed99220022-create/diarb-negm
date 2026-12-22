#!/bin/bash
# Regression test for the Diarb Negm migration chain (finish-32).
# Creates and drops its OWN scratch databases on the throwaway PG —
# never touches live data or any existing database.
#
#   PGHOST=127.0.0.1 PGPORT=5473 PGUSER=diarbnegm backend/migrations/verify-chain.sh
#
# Checks:
#  1. EMPTY DB (no tables at all): every file exits 0, twice in a row;
#     run-all.sh records every chain file + the convergent files
#     and skips the chain on the second run (convergent re-runs by
#     design). Counts are derived from FILES below, never hardcoded.
#     D-4 future-table proof: a PUBLIC default-privilege grant is
#     planted before the chain; after it, a newly created table /
#     sequence / function inherits no PUBLIC grant (owner access
#     preserved). anon/authenticated need the Supabase roles and
#     are proven on a dedicated throwaway cluster, not here —
#     roles are cluster-global and this script must not create
#     them on a shared PG.
#  2. FIXTURE DB (minimal schema + adversarial receipt rows): the chain
#     runs in order; S4 backfill values match normalizeReceiptRef
#     (incl. degenerate ' - . ' / '   ' -> NULL, Arabic-Indic digits,
#     stale-norm correction, NULL-number norm clearing); the R35 global
#     index is dropped by S4; the S4 per-method + photo-hash indexes
#     exist; row counts are unchanged by a re-run.
#  3. DUP DB: two LIVE rows normalising to the same (method, norm)
#     make the S4 index build FAIL loudly (exit != 0); after the pair
#     is resolved by hand (one row rejected) the file succeeds.
#  4. STATIC: no duplicate IDX_/UQ_ index name across the chain
#     files (4 allowlisted UQ re-declarations must be identical); the
#     Coupon entity index name matches the SQL file; the gated
#     irreversible drop is absent from run-all.sh's chain.
#  5. ESTATE GATE: a DB carrying estate-fee columns+data and both
#     config keys survives the full default chain with columns/keys
#     intact and archived (counts+hash, RLS on archive tables);
#     checksum-precheck passes, then fails on a tampered checksum;
#     the gated drop wrapper refuses without approval and dry-runs
#     clean. The physical drop itself is never executed here.
set -u
DIR="$(cd "$(dirname "$0")" && pwd)"
PGHOST="${PGHOST:-127.0.0.1}"
PGPORT="${PGPORT:-5473}"
PGUSER="${PGUSER:-diarbnegm}"
export PGHOST PGPORT PGUSER
PSQL="psql -v ON_ERROR_STOP=1 -q"
# adv8: scratch logs under TMPDIR (shared /tmp fills up)
VTMP="${TMPDIR:-/tmp}"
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
  psql -d "$1" -v ON_ERROR_STOP=1 -q -f "$DIR/$2" >$VTMP/mig-verify-last.log 2>&1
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
  archive-estate-listing-fee.sql
  rls-legacy-early-sweep-20261222.sql
  cars-subtypes.sql
  pay-first-first-listing-allowed.sql
  commission-statements.sql
  # Early REVOKE companion (2026-12-22): commission-statements.sql is
  # checksum-immutable with RLS but no REVOKE; revoke
  # PUBLIC/anon/authenticated immediately after creation.
  commission-statements-revoke-20261222.sql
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
  # Early REVOKE companion (2026-12-22): idea2-delivery-company-couriers.sql is
  # checksum-immutable with RLS but no REVOKE; revoke
  # PUBLIC/anon/authenticated immediately after creation.
  idea2-delivery-company-couriers-revoke-20261222.sql
  phasea-product-quantity-type.sql
  f32-discovery-favorites-stockwatch-rls.sql
  f32-delivery-review-prompt.sql
  stale-order-cancelled-by.sql
  stale-order-reminder-columns.sql
  recurring-orders.sql
  # Early REVOKE companion (2026-12-22): recurring-orders.sql is
  # checksum-immutable with RLS but no REVOKE; revoke
  # PUBLIC/anon/authenticated immediately after creation.
  recurring-orders-revoke-20261222.sql
  platform-backup.sql
  # Early REVOKE companion (2026-12-22): platform-backup.sql is
  # checksum-immutable with RLS but no REVOKE; revoke
  # PUBLIC/anon/authenticated immediately after creation.
  platform-backup-revoke-20261222.sql
  audit-arch2-indexes.sql
  ultimate-db-courier-unique.sql
  ultimate-db-hardening-indexes.sql
  final-prod-gate-rls.sql
  fresh-schema-convergence.sql
  blocker-verification-document-fileurl.sql
  audit-finance-wallet-credit-unique.sql
  audit-auth-pending-credential.sql
  phase2-track-c-data-finance.sql
  auth-continuous-sessions.sql
  # Early REVOKE companion (2026-12-22): auth-continuous-sessions.sql is
  # checksum-immutable with RLS but no REVOKE; revoke
  # PUBLIC/anon/authenticated immediately after creation.
  auth-continuous-sessions-revoke-20261222.sql
  offline-logout-nonce.sql
  offline-logout-nonce-registry.sql
  # Early REVOKE companion (2026-12-22): offline-logout-nonce-registry.sql is
  # checksum-immutable with RLS but no REVOKE; revoke
  # PUBLIC/anon/authenticated immediately after creation.
  offline-logout-nonce-registry-revoke-20261222.sql
  phase4-d3-ledger-sum-indexes.sql
  fk-support-indexes.sql
  taskd-legacy-tables-rls.sql
  fix-d-session-revocation.sql
  vendor-team-permission-windows.sql
  prio-roles-grant-duration.sql
  global-money-wallet-ledger-immutable.sql
  option-toggles.sql
  # Early REVOKE companion (2026-12-22): option-toggles.sql is
  # checksum-immutable with RLS but no REVOKE; revoke
  # PUBLIC/anon/authenticated immediately after creation.
  option-toggles-revoke-20261222.sql
  delivery-fee-place-name-en.sql
  design216-ease-order-extras-policy.sql
  content-i18n-columns.sql
  split-online-order-balance-paid.sql
  points-ledger.sql
  # Early REVOKE companion (2026-12-22): points-ledger.sql is
  # checksum-immutable with RLS but no REVOKE; revoke
  # PUBLIC/anon/authenticated immediately after creation.
  points-ledger-revoke-20261222.sql
  ai-product-image-variants.sql
  # db8-residual P2-1 (57A): early REVOKE right after creation
  # (57 is applied/immutable; its REVOKE otherwise waited for 58V).
  ai-product-image-variants-revoke-20261222.sql
  notification-en-columns.sql
  content-i18n-ar-columns.sql
  clinic-emergency-scheduling.sql
  card-gateway-off.sql
  # Early REVOKE companion (2026-12-22): card-gateway-off.sql is
  # checksum-immutable with RLS but no REVOKE; revoke
  # PUBLIC/anon/authenticated immediately after creation.
  card-gateway-off-revoke-20261222.sql
  card-gateway-transactions.sql
  # Early REVOKE companion (2026-12-22): card-gateway-transactions.sql is
  # checksum-immutable with RLS but no REVOKE; revoke
  # PUBLIC/anon/authenticated immediately after creation.
  card-gateway-transactions-revoke-20261222.sql
  emergency-recovery.sql
  translation-lifecycle.sql
  # Early REVOKE companion (2026-12-22): translation-lifecycle.sql is
  # checksum-immutable with RLS but no REVOKE; revoke
  # PUBLIC/anon/authenticated immediately after creation.
  translation-lifecycle-revoke-20261222.sql
  emergency-delegation.sql
  gap-ops-d-delivery-snapshots.sql
  gap-ops-e-past-booking-columns.sql
  gap-ops-f-escalation-stamps.sql
  gap-ops-g-pending-escalation.sql
  rc-f1-settlement-recalc.sql
  # Early REVOKE companion (2026-12-22): rc-f1-settlement-recalc.sql is
  # checksum-immutable with RLS but no REVOKE; revoke
  # PUBLIC/anon/authenticated immediately after creation.
  rc-f1-settlement-recalc-revoke-20261222.sql
  money-adv3-courier-cash-settled.sql
  money-medium-receipt-photo-unfetchable.sql
  action-idempotency.sql
  # Early REVOKE companion (2026-12-22): action-idempotency.sql is
  # checksum-immutable with RLS but no REVOKE; revoke
  # PUBLIC/anon/authenticated immediately after creation.
  action-idempotency-revoke-20261222.sql
  money-adv4-audit-marker-index.sql
  auth-extra-phone-claims.sql
  i18n-extra-columns.sql
  reviews-extra-20261221.sql
  team-extra-20261221.sql
  capacity-extra-prep.sql
  capacity-extra-indexes.sql
  capacity-adv5-search-indexes.sql
  catalog-extra-ai-image-states.sql
  wallet-extra-coupons-points-booking.sql
  assistant-extra-20261221.sql
  news-events-extra.sql
  education-resources-deposit-policy-snapshot.sql
  services-extra-20261221.sql
  food-extra-20261221.sql
  beauty-salon-booking.sql
  sec-backup-adv6-20261221.sql
  classifieds-admin-adv5-20261221.sql
  bookings-catalog-adv6-20261221.sql
  delivery-geo-adv5-20261221.sql
  # Subs-wallet adv5 (58Z): wallet spend/reversal uniques ->
  # non-unique lookups + coupon/wallet CHECKs (NOT VALID).
  subs-wallet-adv5-20261221.sql
  money-adv5-20261221.sql
  money-adv6-20261221.sql
  # Coverage-card P2-12: per-provider uniques + FKs (no new table).
  card-coverage-fix-20261221.sql
  coverage1-banners-recurring.sql
  # Coverage-service recruiter-uuid convergence (2026-12-22):
  # MUST precede coverage-service-20261221.sql — converts a
  # synchronize-built varchar vendor_recruiter_history to uuid
  # (fail-closed on non-uuid values) so its backfill cannot die
  # on varchar = uuid; no-op on fresh/already-uuid DBs.
  coverage-service-recruiter-uuid-20261222.sql
  coverage-service-20261221.sql
  # Coverage-seed (2026-12-21): explicit isDemo marker columns +
  # partial indexes; no new table, RLS sweep below re-asserts.
  coverage-seed-demo-flag.sql
  # Semantic2 (2026-12-21) FIRST: wallet_ledger.reversesEntryId
  # uuid + unique partial index + kind CHECK (NOT VALID) + RLS.
  semantic2-wallet-reversal-link-20261221.sql
  # Money-adv7 (2026-12-21): same column/index, idempotent no-op
  # after semantic2 (kept chained; varchar ADD is IF NOT EXISTS).
  money-adv7-20261221.sql
  # Bookings7 (58AQ, adv8 merge): bookings.extraProductIds +
  # paymentReminderSentAt; RLS re-asserted in-file.
  bookings-adv7-columns.sql
  # Reliability7 (58AR, adv8 merge): notifications dedupe partial
  # unique index (CONCURRENTLY) + duplicate archive; RLS in-file.
  # Both AFTER 58AO/58AP (never reorder those) and BEFORE sweep 59.
  reliability7-20261221.sql
  classifieds8-20261222.sql
  sections7-expired-status-20261221.sql
  sections8-20261222.sql
  rls-deny-all-tables.sql
  rls-default-privileges.sql
  ultimate-db-hardening.sql
  audit-append-only.sql
  audit-hash-chain.sql
  coverage-db-convergent.sql
)

# FILES above mirrors run-all.sh exactly: its chain FILES followed by
# its convergent-only files (ultimate-db-hardening.sql,
# audit-append-only.sql, audit-hash-chain.sql and
# coverage-db-convergent.sql, the last four entries).
# platform-backup.sql and rls-deny-all-tables.sql
# are dual-listed in run-all.sh (chain position for order/checksum
# immutability + CONVERGENT re-assertion, because its tables are
# excluded from backups and a restored registry row is not proof
# they exist), so it already appears in its chain position above.
# run-all.sh records every one of them in schema_migrations, but on
# a second run it SKIPs only the chain files — the convergent files
# re-run by design. Derive the expected counts from the list itself
# so adding a migration cannot leave stale hardcoded numbers behind
# (the old 67 rows / 65 skips assertions did exactly that).
CONVERGENT_COUNT=6
# Convergent files NOT also in the chain: only these reduce the
# second-run SKIP count below the registry row count (the
# dual-listed platform-backup.sql and rls-deny-all-tables.sql
# still SKIP in the chain loop).
CONVERGENT_ONLY_COUNT=4
EXPECTED_ROWS=${#FILES[@]}
EXPECTED_SKIPS=$((EXPECTED_ROWS - CONVERGENT_ONLY_COUNT))

# ---------------------------------------------------------------- test 1: empty DB
say "TEST 1 — empty DB (no tables): every file exits 0, twice"
mkdb mig_verify_empty
# D-4 setup: simulate the Supabase default-privilege grant (PUBLIC
# flavour; per-database, creator = $PGUSER, touches no other DB).
# The chain-end rls-default-privileges.sql must revoke it.
psql -d mig_verify_empty -v ON_ERROR_STOP=1 -q -c "ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO PUBLIC; ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO PUBLIC; ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO PUBLIC; ALTER DEFAULT PRIVILEGES GRANT ALL ON TABLES TO PUBLIC; ALTER DEFAULT PRIVILEGES GRANT ALL ON SEQUENCES TO PUBLIC; ALTER DEFAULT PRIVILEGES GRANT ALL ON FUNCTIONS TO PUBLIC;" || bad "D-4 default-grant setup"
for round in 1 2; do
  for f in "${FILES[@]}"; do
    if run_file mig_verify_empty "$f"; then ok "empty round $round: $f"; else bad "empty round $round: $f (see $VTMP/mig-verify-last.log)"; tail -5 $VTMP/mig-verify-last.log; fi
  done
done
# run-all.sh on the empty DB records every FILES entry (chain +
# convergent-only = EXPECTED_ROWS), then on the second run skips
# only the chain files (EXPECTED_SKIPS = rows - convergent-only).
if "$DIR/run-all.sh" "postgresql://$PGUSER@$PGHOST:$PGPORT/mig_verify_empty" > $VTMP/mig-verify-runall.log 2>&1; then ok "run-all.sh on empty DB"; else bad "run-all.sh on empty DB"; cat $VTMP/mig-verify-runall.log; fi
check "schema_migrations rows after run-all" "$EXPECTED_ROWS" "$(psql -d mig_verify_empty -t -A -c 'SELECT count(*) FROM schema_migrations;')"
if "$DIR/run-all.sh" "postgresql://$PGUSER@$PGHOST:$PGPORT/mig_verify_empty" > $VTMP/mig-verify-runall2.log 2>&1; then
  check "run-all.sh second run skips" "$EXPECTED_SKIPS" "$(grep -c '^SKIP' $VTMP/mig-verify-runall2.log)"
else bad "run-all.sh second run"; cat $VTMP/mig-verify-runall2.log; fi
# Deny-all sweep (rls-deny-all-tables.sql, penultimate chain file): every public table the chain built has RLS on.
check "public tables with RLS off after chain" 0 "$(psql -d mig_verify_empty -t -A -c "SELECT count(*) FROM pg_tables WHERE schemaname='public' AND NOT rowsecurity;")"
# D-4 future-table proof (rls-default-privileges.sql, last chain file): objects created AFTER the chain
# inherit no PUBLIC privileges from the planted default grant, even
# before RLS is enabled on them (the creating migration must still
# enable RLS — AGENTS.md rule — this proves grants alone no longer
# open the window). Owner/backend access is preserved.
psql -d mig_verify_empty -v ON_ERROR_STOP=1 -q -c "CREATE TABLE d4_future_probe (id int); CREATE SEQUENCE d4_future_seq; CREATE FUNCTION d4_future_fn() RETURNS int LANGUAGE sql AS 'SELECT 1'; INSERT INTO d4_future_probe VALUES (1);" || bad "D-4 future-object creation"
check "future table PUBLIC grants (expect 0)" 0 "$(psql -d mig_verify_empty -t -A -c "SELECT count(*) FROM pg_class c, aclexplode(c.relacl) a WHERE c.relname='d4_future_probe' AND a.grantee=0;")"
check "future sequence PUBLIC grants (expect 0)" 0 "$(psql -d mig_verify_empty -t -A -c "SELECT count(*) FROM pg_class c, aclexplode(c.relacl) a WHERE c.relname='d4_future_seq' AND a.grantee=0;")"
check "future function PUBLIC grants (expect 0)" 0 "$(psql -d mig_verify_empty -t -A -c "SELECT count(*) FROM pg_proc p, aclexplode(p.proacl) a WHERE p.proname='d4_future_fn' AND a.grantee=0;")"
check "future table owner access preserved" 1 "$(psql -d mig_verify_empty -t -A -c 'SELECT count(*) FROM d4_future_probe;')"
check "default ACL PUBLIC entries global+public (expect 0)" 0 "$(psql -d mig_verify_empty -t -A -c "SELECT count(*) FROM pg_default_acl d, aclexplode(d.defaclacl) a WHERE d.defaclnamespace IN (0, 'public'::regnamespace) AND a.grantee=0;")"
check "future table PUBLIC SELECT privilege (expect f)" f "$(psql -d mig_verify_empty -t -A -c "SELECT has_table_privilege('public','d4_future_probe','SELECT');")"
check "future function PUBLIC EXECUTE privilege (expect f)" f "$(psql -d mig_verify_empty -t -A -c "SELECT has_function_privilege('public','d4_future_fn()','EXECUTE');")"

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
  if run_file mig_verify_fixture "$f"; then ok "fixture: $f"; else bad "fixture: $f"; tail -8 $VTMP/mig-verify-last.log; fi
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
  grep -i "duplicate key\|already exists" $VTMP/mig-verify-last.log | head -2
fi
# Resolve by hand (reject the later row, as the runbook requires), re-run -> OK.
psql -d mig_verify_dup -q -c "UPDATE payment_receipts SET status='rejected' WHERE \"receiptNumber\"='999 888';"
if run_file mig_verify_dup s4-receipt-antifraud.sql; then ok "dup pair resolved: S4 file succeeds"; else bad "dup pair resolved: S4 still fails"; tail -5 $VTMP/mig-verify-last.log; fi
check "dup DB: norm backfilled on both rows (expect 2)" 2 "$(psql -d mig_verify_dup -t -A -c "SELECT count(*) FROM payment_receipts WHERE \"receiptNumberNorm\"='999888';")"

# ---------------------------------------------------------------- test 4: static checks
say "TEST 4 — static: no duplicate index names; entity/SQL name match"
# Only CREATE INDEX statements count as "creating" a name: a DROP in S4
# naming the R35 index, or a to_regclass guard mentioning an S4 index,
# is not a duplicate creation.
# Stage6 DB audit (2026-12-22): an IDENTICAL re-declaration
# (IF NOT EXISTS, same table/columns/predicate) is convergence, not
# a conflict — 58AL2 re-asserts the recruiter-history indexes so a
# synchronize-built table whose coverage-service file already
# applied/skipped still gets them. What must fail is the same name
# with a DIFFERENT definition (first creator silently wins).
conflicting_index_dupes() { # $1 = name prefix (IDX_|UQ_), rest = files
  _prefix="$1"; shift
  awk -v prefix="$_prefix" '
    /CREATE[[:space:]]+(UNIQUE[[:space:]]+)?INDEX/ && $0 ~ prefix { stmt = $0; collecting = 1 }
    collecting && stmt != $0 { stmt = stmt " " $0 }
    collecting && /;/ {
      collecting = 0
      name = stmt
      sub(".*" prefix, prefix, name); sub(/[^A-Za-z0-9_].*/, "", name)
      def = stmt
      gsub(/"/, "", def); gsub(/[[:space:]]+/, " ", def)
      sub(/^ /, "", def); sub(/;.*/, ";", def)
      if (name in seen && seen[name] != def) conflict[name] = 1
      seen[name] = def
      stmt = ""
    }
    END { for (n in conflict) printf "%s ", n }
  ' "$@"
}
DUPES="$(conflicting_index_dupes 'IDX_' $(ls "$DIR"/*.sql | grep -v fresh-schema-convergence))" # fresh-schema-convergence.sql re-declares entity indexes IF NOT EXISTS by design
check "conflicting duplicate index names across chain (expect empty)" "" "$DUPES"
# adv8 P2-4: IDX_-only matching let duplicate UQ_ indexes and
# duplicate constraint names through (semantic2 x money-adv7
# UQ_wallet_ledger_reverses_entry, CHK_ai_image_variant_state).
# Same rule for UQ_ creations and ADD CONSTRAINT names across
# chain files (fresh-schema + convergent-only excluded as above;
# convergent files re-assert by design and are not in this list).
# Strip comment lines FIRST and dedupe (stage6 DB audit): a chain
# comment naming coverage-service-20261221.sql made that file grep
# twice, reporting its UQ_ indexes as duplicates of themselves.
CHAIN_SQL="$(sed -n '/^FILES=(/,/^)/p' "$DIR/run-all.sh" | grep -vE '^[[:space:]]*#' | grep -oE '[A-Za-z0-9_.-]+\.sql' | awk '!seen[$0]++' | grep -v fresh-schema-convergence | sed "s|^|$DIR/|")"
UQ_DUPES="$(conflicting_index_dupes 'UQ_' $CHAIN_SQL)"
check "conflicting duplicate UQ_ index names across chain (expect empty)" "" "$UQ_DUPES"
CON_DUPES="$(grep -h 'ADD CONSTRAINT' $CHAIN_SQL | grep -hoE 'ADD CONSTRAINT "?[A-Za-z0-9_]+' | sed -E 's/ADD CONSTRAINT "?//' | sort | uniq -d | tr '\n' ' ')"
check "duplicate ADD CONSTRAINT names across chain (expect empty)" "" "$CON_DUPES"
if grep -q "IDX_coupons_code_unique" "$DIR/../src/entities.ts" && grep -q "IDX_coupons_vendorId" "$DIR/../src/entities.ts"; then ok "Coupon entity carries IDX_coupons_code_unique + IDX_coupons_vendorId"; else bad "Coupon entity missing SQL-matching index name(s)"; fi

# Static gate check: the irreversible drop must not be in the chain.
if sed -n '/^FILES=(/,/^)/p; /^CONVERGENT=(/,/^)/p' "$DIR/run-all.sh" | grep -q 'remove-estate-listing-fee'; then
  bad "gated remove-estate-listing-fee.sql is IN the default chain"
else
  ok "gated remove-estate-listing-fee.sql absent from default chain"
fi
check "archive step in chain (expect 1)" 1 "$(sed -n '/^FILES=(/,/^)/p' "$DIR/run-all.sh" | grep -c 'archive-estate-listing-fee.sql')"

# ---------------------------------------------------------------- test 5: estate gate
say "TEST 5 — estate-fee gate: default chain archives, never drops"
mkdb mig_verify_estate
psql -d mig_verify_estate -v ON_ERROR_STOP=1 -q <<'SQL'
CREATE TABLE ad_campaigns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "listingFee" numeric(10,2), "receiptMethod" varchar,
  "receiptAmount" numeric(10,2), "receiptStatus" varchar,
  "receiptSubmittedAt" timestamptz, "receiptConfirmedAt" timestamptz);
CREATE TABLE app_config (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), key varchar,
  value jsonb, description varchar, "updatedAt" timestamptz DEFAULT now());
INSERT INTO ad_campaigns ("listingFee","receiptMethod","receiptAmount","receiptStatus","receiptSubmittedAt","receiptConfirmedAt") VALUES
  (150.00,'instapay',150.00,'confirmed',now(),now()),
  (NULL,NULL,NULL,'pending',now(),NULL),
  (NULL,NULL,NULL,NULL,NULL,NULL);
INSERT INTO app_config (key, value) VALUES
  ('estate_listing_fee','150'::jsonb),
  ('owner_payee_details','{"synthetic":true}'::jsonb),
  ('unrelated_key','1'::jsonb);
SQL
ESTATE_URL="postgresql://$PGUSER@$PGHOST:$PGPORT/mig_verify_estate"
if "$DIR/run-all.sh" "$ESTATE_URL" > $VTMP/mig-verify-estate.log 2>&1; then ok "run-all.sh on estate fixture"; else bad "run-all.sh on estate fixture"; cat $VTMP/mig-verify-estate.log; fi
check "gated line printed (expect 1)" 1 "$(grep -c '^GATED remove-estate-listing-fee.sql NOT applied' $VTMP/mig-verify-estate.log)"
check "6 fee columns SURVIVE default chain" 6 "$(psql -d mig_verify_estate -t -A -c "SELECT count(*) FROM information_schema.columns WHERE table_name='ad_campaigns' AND column_name IN ('listingFee','receiptMethod','receiptAmount','receiptStatus','receiptSubmittedAt','receiptConfirmedAt');")"
check "fee data intact (sum listingFee)" "150.00" "$(psql -d mig_verify_estate -t -A -c 'SELECT sum("listingFee") FROM ad_campaigns;')"
check "both config keys SURVIVE" 2 "$(psql -d mig_verify_estate -t -A -c "SELECT count(*) FROM app_config WHERE key IN ('estate_listing_fee','owner_payee_details');")"
check "archive ad rows (2 with data, all-null excluded)" 2 "$(psql -d mig_verify_estate -t -A -c 'SELECT count(*) FROM ad_campaigns_estate_fee_archive;')"
check "archive config rows" 2 "$(psql -d mig_verify_estate -t -A -c 'SELECT count(*) FROM app_config_archive;')"
check "manifest counts match archive" "2|2|true" "$(psql -d mig_verify_estate -t -A -c "SELECT ad_rows||'|'||config_rows||'|'||source_columns_present FROM estate_fee_archive_manifest WHERE id=1;")"
check "manifest hashes are sha256 hex (expect 2)" 2 "$(psql -d mig_verify_estate -t -A -c "SELECT (ad_sha256 ~ '^[0-9a-f]{64}$')::int + (config_sha256 ~ '^[0-9a-f]{64}$')::int FROM estate_fee_archive_manifest WHERE id=1;")"
check "archive tables RLS enabled (expect 3)" 3 "$(psql -d mig_verify_estate -t -A -c "SELECT count(*) FROM pg_class WHERE relname IN ('ad_campaigns_estate_fee_archive','app_config_archive','estate_fee_archive_manifest') AND relrowsecurity;")"
check "archive tables PUBLIC privileges revoked (expect 0)" 0 "$(psql -d mig_verify_estate -t -A -c "SELECT count(*) FROM information_schema.role_table_grants WHERE table_name IN ('ad_campaigns_estate_fee_archive','app_config_archive','estate_fee_archive_manifest') AND grantee='PUBLIC';")"
check "registry has archive step, NOT gated drop" "1|0" "$(psql -d mig_verify_estate -t -A -c "SELECT (SELECT count(*) FROM schema_migrations WHERE name='archive-estate-listing-fee.sql')||'|'||(SELECT count(*) FROM schema_migrations WHERE name='remove-estate-listing-fee.sql');")"
# Re-run: idempotent, archive unchanged, still nothing dropped.
"$DIR/run-all.sh" "$ESTATE_URL" >$VTMP/mig-verify-estate2.log 2>&1 || bad "estate re-run run-all.sh"
check "archive rows unchanged after re-run" 2 "$(psql -d mig_verify_estate -t -A -c 'SELECT count(*) FROM ad_campaigns_estate_fee_archive;')"
check "columns still present after re-run" 6 "$(psql -d mig_verify_estate -t -A -c "SELECT count(*) FROM information_schema.columns WHERE table_name='ad_campaigns' AND column_name IN ('listingFee','receiptMethod','receiptAmount','receiptStatus','receiptSubmittedAt','receiptConfirmedAt');")"
# Checksum precheck: clean now, must STOP after tampering.
if "$DIR/checksum-precheck.sh" "$ESTATE_URL" >$VTMP/mig-verify-precheck.log 2>&1; then ok "checksum-precheck clean after chain"; else bad "checksum-precheck clean after chain"; cat $VTMP/mig-verify-precheck.log; fi
psql -d mig_verify_estate -q -c "UPDATE schema_migrations SET checksum='tampered' WHERE name='cars-subtypes.sql';"
if "$DIR/checksum-precheck.sh" "$ESTATE_URL" >$VTMP/mig-verify-precheck2.log 2>&1; then bad "checksum-precheck accepted tampered checksum"; else ok "checksum-precheck STOPs on tampered checksum"; fi
psql -d mig_verify_estate -q -c "UPDATE schema_migrations SET checksum=NULL WHERE name='cars-subtypes.sql';"
if "$DIR/checksum-precheck.sh" "$ESTATE_URL" >/dev/null 2>&1; then bad "checksum-precheck accepted no-checksum row"; else ok "checksum-precheck STOPs on APPLIED-NO-CHECKSUM row"; fi
# Gated wrapper: refuses without approval; dry-run executes nothing.
if "$DIR/manual/run-gated-estate-drop.sh" "$ESTATE_URL" >$VTMP/mig-verify-gated.log 2>&1; then bad "gated drop ran WITHOUT approval"; else ok "gated drop refused without approval (exit $?)"; fi
if ESTATE_DROP_DRY_RUN=1 "$DIR/manual/run-gated-estate-drop.sh" "$ESTATE_URL" >$VTMP/mig-verify-gated2.log 2>&1; then ok "gated drop dry-run (archive coverage verified)"; else bad "gated drop dry-run"; cat $VTMP/mig-verify-gated2.log; fi
check "columns intact after gated refusal+dry-run" 6 "$(psql -d mig_verify_estate -t -A -c "SELECT count(*) FROM information_schema.columns WHERE table_name='ad_campaigns' AND column_name IN ('listingFee','receiptMethod','receiptAmount','receiptStatus','receiptSubmittedAt','receiptConfirmedAt');")"

dropdb --if-exists mig_verify_empty >/dev/null 2>&1
dropdb --if-exists mig_verify_fixture >/dev/null 2>&1
dropdb --if-exists mig_verify_dup >/dev/null 2>&1
dropdb --if-exists mig_verify_estate >/dev/null 2>&1
echo "=== VERIFY-CHAIN: $([ "$FAIL" = 0 ] && echo ALL PASS || echo FAILURES PRESENT) ==="
exit "$FAIL"
