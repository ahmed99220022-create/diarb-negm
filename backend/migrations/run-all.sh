#!/bin/bash
# Run the Diarb Negm migration chain in canonical order (see README.md).
#   backend/migrations/run-all.sh "$DATABASE_URL"
# or, with discrete parts:
#   PGHOST=127.0.0.1 PGPORT=5473 PGUSER=diarbnegm PGDATABASE=mydb backend/migrations/run-all.sh
# Safe to re-run: each file is idempotent, and applied files are recorded
# in schema_migrations and skipped. Exits non-zero on the first failure
# (ON_ERROR_STOP=1) — fix the cause and re-run.
# Never touches live data beyond the migrations themselves; creates only
# the schema_migrations tracking table.
set -u
DIR="$(cd "$(dirname "$0")" && pwd)"
DB_URL="${1:-${DATABASE_URL:-}}"
if [ -z "$DB_URL" ]; then
  echo "usage: run-all.sh \"\$DATABASE_URL\" (or set DATABASE_URL / PG* env)" >&2
  exit 2
fi

# Query helper: tuples-only, unaligned output (single scalar per call).
q() { psql "$DB_URL" -v ON_ERROR_STOP=1 -q -t -A -c "$1"; }
# File helper: full output, stop on first error. Each file gets its own
# psql invocation — perf-report-indexes.sql uses CREATE INDEX
# CONCURRENTLY, which cannot run inside a transaction block, so there
# is no -1 anywhere here.
run_file() { psql "$DB_URL" -v ON_ERROR_STOP=1 -f "$1"; }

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
)

# RLS in the same breath as creation (AGENTS.md rule: every new
# table enables RLS in its own migration) — schema_migrations is
# not an entity table, so rls.ts at boot never covers it.
q "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now()); ALTER TABLE schema_migrations ENABLE ROW LEVEL SECURITY;" || exit 1

for f in "${FILES[@]}"; do
  applied="$(q "SELECT count(*) FROM schema_migrations WHERE name = '$f';")"
  if [ "$applied" != "0" ]; then
    echo "SKIP $f (already applied)"
    continue
  fi
  echo "APPLY $f"
  run_file "$DIR/$f" || { echo "FAILED $f — fix the cause and re-run run-all.sh" >&2; exit 1; }
  q "INSERT INTO schema_migrations (name) VALUES ('$f');" || exit 1
  echo "OK $f"
done
echo "MIGRATIONS DONE: ${#FILES[@]} files in chain, all applied or already applied."
