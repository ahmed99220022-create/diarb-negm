#!/bin/bash
# Run the Diarb Negm migration chain in canonical order (see README.md).
#   backend/migrations/run-all.sh "$DATABASE_URL"
# or, with discrete parts:
#   PGHOST=127.0.0.1 PGPORT=5473 PGUSER=diarbnegm PGDATABASE=mydb backend/migrations/run-all.sh
# Safe to re-run: each file is idempotent, and applied files are recorded
# in schema_migrations (with a sha256 checksum) and skipped. If an
# already-applied file's content changed, the runner FAILS instead of
# silently skipping — applied migrations are immutable; write a new
# file. Exits non-zero on the first failure (ON_ERROR_STOP=1).
#
# GATED file (never run here): manual/remove-estate-listing-fee.sql
# physically drops the 6 estate-fee columns + 2 config keys —
# irreversible, and NOT approved as part of a general migration run.
# Chain step 11 is archive-estate-listing-fee.sql instead (copies the
# data to RLS archive tables, drops nothing). The drop runs only via
# manual/run-gated-estate-drop.sh with Ahmed's separate explicit
# approval. This runner only REPORTS its registry state (and
# checksum-verifies it if a previous era already applied it).
# Before any production run: checksum-precheck.sh (read-only).
#
# CONVERGENT files (below) run on EVERY invocation regardless of the
# tracking table: ultimate-db-hardening.sql adds FK/CHECK constraints
# that a synchronize boot drops (they are not in entity metadata —
# verified 2026-12-12), so "applied once" is not proof they exist.
# The file is idempotent and cheap when everything is present.
# platform-backup.sql is convergent for the same reason: its two
# tables are excluded from every backup, so a restored DB carries
# the registry row but not the tables — "applied" there is not
# proof they exist either (the restore tool recreates them too;
# this is the belt-and-braces path for any other gap).
#
# Release workflow (synchronize-off): run this BEFORE deploying code
# that needs the new schema, then gate on tools/schema-drift.js.
#
# Convergent checksum changes (adv4 P1-4) are approved PER FILE:
#   ALLOW_CONVERGENT_CHECKSUM_CHANGE="audit-hash-chain.sql:<new-sha256>"
# (comma-separated name:sha256 pairs; checksum-precheck.sh prints
# the exact token for each changed convergent file). The old bare
# ALLOW_CONVERGENT_CHECKSUM_CHANGE=1 blanket approval is REFUSED —
# it silently approved every changed convergent file in the run.
# Deploy order for a changed convergent file: run-all.sh with the
# per-file token BEFORE deploying the new code (boot enforcement
# applies the same SQL without a checksum gate, so migrations
# first keeps the registry truthful), then deploy.
#
# The session advisory lock below requires a SESSION-mode/direct
# connection (adv4 P2-9): a transaction-mode pooler (Supabase
# port 6543 / pgbouncer=true) is refused explicitly — the lock
# would not survive between statements there.
set -u
DIR="$(cd "$(dirname "$0")" && pwd)"
DB_URL="${1:-${DATABASE_URL:-}}"
if [ -z "$DB_URL" ]; then
  echo "usage: run-all.sh \"\$DATABASE_URL\" (or set DATABASE_URL / PG* env)" >&2
  exit 2
fi

# Query helper: tuples-only, unaligned output (single scalar per call).
q() { psql "$DB_URL" -v ON_ERROR_STOP=1 -q -t -A -c "$1"; }
# File helper: full output, stop on first error. Adv3 P2-7: each
# file runs in ONE transaction (psql -1) so a mid-file failure
# rolls the whole file back instead of leaving partial DDL that a
# re-run may not converge from — except files using CREATE/REINDEX
# INDEX CONCURRENTLY, which cannot run inside a transaction block
# (their partial-failure mode is the invalid-index repair below).
# Files with their own BEGIN/COMMIT (adv4 P2-9): the wrapper -1
# transaction is ended early by their COMMIT and the rest runs
# autocommit while looking wrapped — worse than honest. Such a
# file runs WITHOUT -1 (its own transaction governs the section
# it wraps; the rest is autocommit exactly as pre-adv3).
run_file() {
  if grep -qiE 'create( unique)? index concurrently|reindex( index)? concurrently' "$1"; then
    psql "$DB_URL" -v ON_ERROR_STOP=1 -f "$1"
  elif grep -qiE '^[[:space:]]*(BEGIN|COMMIT)[[:space:]]*;' "$1"; then
    echo "NOTE $(basename "$1") manages its own BEGIN/COMMIT — running without wrapper transaction"
    psql "$DB_URL" -v ON_ERROR_STOP=1 -f "$1"
  else
    psql "$DB_URL" -v ON_ERROR_STOP=1 -1 -f "$1"
  fi
}
checksum() { sha256sum "$1" | cut -d' ' -f1; }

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
  # Adv8-backup P2-3: early dynamic RLS sweep right after the
  # archive step — coupons (step 1) + r35 copies (step 3) were
  # created without in-file RLS in immutable applied files;
  # this shrinks their exposed window on an interrupted fresh
  # chain from step 36/sweep-end to here. Idempotent.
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
  # Money-adv3 P2-6: orders.courierCashSettledAt column (no new
  # table; orders RLS already enabled, deny-all sweep below).
  money-adv3-courier-cash-settled.sql
  # Money-medium item 11 (adv4 P1-1): receiptPhotoUnfetchable
  # columns on both receipt tables (entities already read them;
  # synchronize-off deploys need this file in the chain, it was
  # an orphan that stopped run-all at the guard below).
  money-medium-receipt-photo-unfetchable.sql
  # Durable action-registry idempotency table (own RLS in-file),
  # before the deny-all sweep so the sweep covers it too.
  action-idempotency.sql
  # Early REVOKE companion (2026-12-22): action-idempotency.sql is
  # checksum-immutable with RLS but no REVOKE; revoke
  # PUBLIC/anon/authenticated immediately after creation.
  action-idempotency-revoke-20261222.sql
  # Money-adv4 P2-5: audit marker expression indexes (no new
  # table; audit_log RLS already enabled).
  money-adv4-audit-marker-index.sql
  auth-extra-phone-claims.sql
  i18n-extra-columns.sql
  reviews-extra-20261221.sql
  team-extra-20261221.sql
  # Capacity extra: pg_trgm + audit columns first (transactional
  # prep, adv5-backup P2-7), then search/notification-ref
  # indexes (CONCURRENTLY only; no new table).
  capacity-extra-prep.sql
  capacity-extra-indexes.sql
  capacity-adv5-search-indexes.sql
  # Catalog-extra AI-image states (generating/failed reservation rows;
  # no new table, RLS re-asserted in-file) before the deny-all sweep.
  catalog-extra-ai-image-states.sql
  # Wallet-extra (2026-12-21): coupon caps + DIARB10 tombstone +
  # points per-user idempotency + booking wallet credit (no new
  # table; existing tables keep their RLS, sweep below re-asserts).
  wallet-extra-coupons-points-booking.sql
  assistant-extra-20261221.sql
  news-events-extra.sql
  education-resources-deposit-policy-snapshot.sql
  services-extra-20261221.sql
  food-extra-20261221.sql
  # Beauty/salon bookings: service duration/deposit, booking
  # duration/reminder stamp, general waitlist (own RLS in-file),
  # before the deny-all sweep so the sweep covers it too.
  beauty-salon-booking.sql
  sec-backup-adv6-20261221.sql
  classifieds-admin-adv5-20261221.sql
  bookings-catalog-adv6-20261221.sql
  # Delivery/geo ADV5: address pin columns + delivery-list indexes
  # (CONCURRENTLY; no new table, RLS re-asserted in-file).
  delivery-geo-adv5-20261221.sql
  # Subs-wallet adv5 (58Z): wallet spend/reversal uniques ->
  # non-unique lookups + coupon/wallet CHECKs (NOT VALID).
  subs-wallet-adv5-20261221.sql
  # Money-adv5 (2026-12-21): orders.couponId/couponMinSubtotal
  # snapshot columns (no new table; RLS sweep below re-asserts).
  money-adv5-20261221.sql
  # Money-adv6 (2026-12-21): bookings.originalAppointmentAt
  # (cancel-band anchor; no new table, RLS sweep re-asserts).
  money-adv6-20261221.sql
  # Coverage-card P2-12: per-provider uniques + FKs (no new table).
  card-coverage-fix-20261221.sql
  # Coverage1 (2026-12-21): banner window/link/idempotency +
  # recurring idempotency columns/indexes; RLS re-asserted in-file.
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
  # Classifieds adv8 (2026-12-22): ad receiptNumberNorm column/index
  # + one-open-report partial unique (no new table; RLS in-file),
  # before the deny-all sweep.
  classifieds8-20261222.sql
  # sections7 proof (2026-12-21): 'expired' status CHECK union for
  # service_requests/viewing_requests (ADV7 P2-S1/P2-N6 writes).
  sections7-expired-status-20261221.sql
  # Sections8 (2026-12-22): booking_waitlist.guests column (no new
  # table; RLS sweep below re-asserts). Chained at stage6 merge —
  # the file shipped unchained on the sections8 branch.
  sections8-20261222.sql
  rls-deny-all-tables.sql
  rls-default-privileges.sql
)

CONVERGENT=(
  ultimate-db-hardening.sql
  # Audit append-only triggers: re-asserted every run (a dropped
  # trigger must not stay dropped because the file once applied).
  audit-append-only.sql
  # Audit hash-chain trigger + columns: re-asserted every run for
  # the same reason (a dropped chain trigger must not stay dropped;
  # boot src/audit-hash-chain.ts enforces the same SQL).
  audit-hash-chain.sql
  # Backup-storage tables: excluded from every backup, so a restored
  # DB has the registry row without the tables and the chain SKIP
  # above would leave production unable to boot (RLS gate: missing).
  # Also stays in FILES for chain order + checksum immutability.
  platform-backup.sql
  # Coverage-DB (2026-12-21): status/date CHECKs + conditional
  # unique guards re-checked every run (a skipped guard warns
  # every run instead of being recorded applied once) + VALIDATE
  # attempts for every NOT VALID constraint + legacy RLS window.
  coverage-db-convergent.sql
  # Deny-all RLS sweep dual-listed convergent (coverage P2-1):
  # an interrupted chain or a table created after the chain-end
  # sweep must not wait for the next boot to lose PUBLIC/anon/
  # authenticated grants. Also stays in FILES (penultimate) for
  # chain order + checksum immutability; content unchanged, so
  # no convergent-checksum token is needed for this listing.
  rls-deny-all-tables.sql
)

# Adv4 P2-9: refuse a transaction-mode pooler URL — the session
# advisory lock below is meaningless there (the server session
# returns to the pool between statements). Session-mode pooler
# (Supabase port 5432) or a direct connection only.
case "$DB_URL" in
  *":6543/"*|*":6543?"*|*"pgbouncer=true"*)
    echo "FAILED DB_URL looks like a transaction-mode pooler (port 6543 / pgbouncer=true) — the migration session lock cannot hold there. Use the session-mode/direct connection string for run-all.sh" >&2
    exit 1 ;;
esac

# Adv3 P2-7: one run-all at a time. A holder session keeps a
# session advisory lock for the whole run (FIFO keeps its stdin
# open); a second concurrent runner fails explicitly instead of
# racing DDL/checksum writes. Released on exit via trap.
LOCK_DIR="$(mktemp -d)"
LOCK_FIFO="$LOCK_DIR/lock.fifo"
LOCK_OUT="$LOCK_DIR/lock.out"
mkfifo "$LOCK_FIFO"
psql "$DB_URL" -v ON_ERROR_STOP=1 -q -t -A < "$LOCK_FIFO" > "$LOCK_OUT" 2>"$LOCK_DIR/lock.err" &
LOCK_PID=$!
exec 9>"$LOCK_FIFO"
cleanup_lock() {
  exec 9>&- 2>/dev/null || true
  kill "$LOCK_PID" 2>/dev/null || true
  rm -rf "$LOCK_DIR"
}
trap cleanup_lock EXIT
echo "SELECT pg_try_advisory_lock(hashtext('dn-run-all-migrations'));" >&9
# Adv4 P2-9: wait up to 60s for the lock answer (a slow/cold DB
# used to false-refuse at 10s), and distinguish a dead lock
# session from a held lock.
_lock_wait=0
while [ ! -s "$LOCK_OUT" ] && [ "$_lock_wait" -lt 600 ]; do
  if ! kill -0 "$LOCK_PID" 2>/dev/null; then break; fi
  sleep 0.1
  _lock_wait=$((_lock_wait + 1))
done
if grep -qx 'f' "$LOCK_OUT"; then
  echo "FAILED another run-all.sh holds the migration lock — refusing to race migrations" >&2
  exit 1
fi
if ! grep -qx 't' "$LOCK_OUT"; then
  echo "FAILED migration lock session gave no answer in 60s or died ($(cat "$LOCK_DIR/lock.err" 2>/dev/null)) — refusing to race migrations" >&2
  exit 1
fi
echo "migration lock acquired (dn-run-all-migrations)"
# Adv4 P2-9: the holder session must stay alive for the WHOLE
# run — if it dies (pooler idle-kill, network drop) the lock is
# gone and continuing would race another runner silently.
assert_lock_alive() {
  if ! kill -0 "$LOCK_PID" 2>/dev/null; then
    echo "FAILED migration lock holder session died mid-run — lock lost, stopping before racing another runner; re-run run-all.sh (applied files skip by checksum)" >&2
    exit 1
  fi
}

# Orphan guard (gap audit 2026-12-15): a migration file on disk that
# is in neither FILES nor CONVERGENT would silently never reach a
# synchronize-off deploy. Fail loudly; allowlist = rollback tool only.
for _f in "$DIR"/*.sql; do
  _b="$(basename "$_f")"
  case " ${FILES[*]} ${CONVERGENT[*]} ultimate-db-hardening-rollback.sql " in
    *" $_b "*) ;;
    *) echo "FAILED orphan migration not in chain: $_b" >&2; exit 1 ;;
  esac
done

# Phase8-C fresh-DB preflight: the chain's uuid PK defaults call
# uuid_generate_v4() (uuid-ossp). Supabase provides it; a plain fresh
# Postgres (Aiven / self-hosted restore target) does not, and the
# chain used to die on file 1 there. Create the gen_random_uuid()
# shim ONLY when no uuid_generate_v4() is resolvable on the current
# search_path — never shadow a provider's function. Idempotent.
q "DO \$\$ BEGIN IF to_regprocedure('uuid_generate_v4()') IS NULL THEN CREATE FUNCTION public.uuid_generate_v4() RETURNS uuid LANGUAGE sql VOLATILE AS \$f\$ SELECT gen_random_uuid() \$f\$; END IF; END \$\$;" || exit 1

# RLS in the same breath as creation (AGENTS.md rule: every new
# table enables RLS in its own migration) — schema_migrations is
# not an entity table, so rls.ts at boot never covers it.
q "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now()); ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS checksum text; ALTER TABLE schema_migrations ENABLE ROW LEVEL SECURITY; REVOKE ALL ON TABLE schema_migrations FROM PUBLIC; DO \$\$ DECLARE r text; BEGIN FOREACH r IN ARRAY ARRAY['anon','authenticated'] LOOP IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN EXECUTE format('REVOKE ALL ON TABLE public.schema_migrations FROM %I', r); END IF; END LOOP; END \$\$;" || exit 1

# INVALID-index repair (R4 partial-failure, 2026-12-17): a failed
# CREATE INDEX CONCURRENTLY (8 chain files use it) leaves an INVALID
# index behind. The file fails and is NOT recorded — but on re-run,
# CREATE INDEX CONCURRENTLY IF NOT EXISTS sees the name, skips it,
# and the runner would record a false success with a dead index
# (planner ignores it; performance only, no data loss). So before
# applying anything, REINDEX CONCURRENTLY every invalid public
# index; if any is still invalid afterwards (e.g. a unique index
# whose duplicates still exist), fail explicitly instead of
# recording success. REINDEX CONCURRENTLY cannot run in a
# transaction block — q() sends one statement per call, fine.
repair_invalid_indexes() {
  local idx
  for idx in $(q "SELECT format('%I.%I', n.nspname, c.relname) FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE NOT i.indisvalid AND n.nspname = 'public';"); do
    echo "REINDEX $idx (invalid index left by a failed CREATE INDEX CONCURRENTLY)"
    q "REINDEX INDEX CONCURRENTLY $idx;" || { echo "FAILED reindex $idx — fix the cause (e.g. duplicate rows for a unique index) and re-run run-all.sh" >&2; return 1; }
  done
  local remaining
  remaining="$(q "SELECT count(*) FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE NOT i.indisvalid AND n.nspname = 'public';")"
  if [ "$remaining" != "0" ]; then
    echo "FAILED $remaining invalid index(es) remain after reindex — refusing to record migration success" >&2
    return 1
  fi
}
repair_invalid_indexes || exit 1

for f in "${FILES[@]}"; do
  assert_lock_alive
  sum="$(checksum "$DIR/$f")"
  recorded="$(q "SELECT COALESCE(checksum, '') FROM schema_migrations WHERE name = '$f';")"
  if [ -n "$recorded" ]; then
    if [ "$recorded" != "$sum" ]; then
      echo "FAILED $f — file changed after it was applied (checksum mismatch). Applied migrations are immutable; write a new migration file instead." >&2
      exit 1
    fi
    echo "SKIP $f (already applied)"
    continue
  fi
  applied="$(q "SELECT count(*) FROM schema_migrations WHERE name = '$f';")"
  if [ "$applied" != "0" ]; then
    # Applied before checksums existed: record current content as the
    # baseline (first sight) and skip — the file already ran.
    q "UPDATE schema_migrations SET checksum = '$sum' WHERE name = '$f';" || exit 1
    echo "SKIP $f (already applied; checksum baselined)"
    continue
  fi
  echo "APPLY $f"
  run_file "$DIR/$f" || { echo "FAILED $f — fix the cause and re-run run-all.sh" >&2; exit 1; }
  q "INSERT INTO schema_migrations (name, checksum) VALUES ('$f', '$sum') ON CONFLICT (name) DO UPDATE SET checksum = EXCLUDED.checksum;" || exit 1
  echo "OK $f"
done

for f in "${CONVERGENT[@]}"; do
  assert_lock_alive
  sum="$(checksum "$DIR/$f")"
  # Adv3 P2-7 + adv4 P1-4: convergent files re-run every time,
  # but a CHANGED convergent file must be a reviewed decision,
  # approved PER FILE by name + exact new checksum:
  #   ALLOW_CONVERGENT_CHECKSUM_CHANGE="$f:$sum"
  # (comma-separated for several files; checksum-precheck.sh
  # prints the token). A bare =1 blanket approval is refused: it
  # approved every changed convergent file in the run at once.
  recorded="$(q "SELECT COALESCE(checksum, '') FROM schema_migrations WHERE name = '$f';")"
  if [ -n "$recorded" ] && [ "$recorded" != "$sum" ]; then
    case ",${ALLOW_CONVERGENT_CHECKSUM_CHANGE:-}," in
      *",$f:$sum,"*)
        echo "CONVERGE $f — checksum changed, applying under per-file approval ALLOW_CONVERGENT_CHECKSUM_CHANGE=$f:$sum (reviewed operator decision)" ;;
      *)
        echo "FAILED $f — convergent file changed since last apply (recorded=$recorded file=$sum). Review the diff of THIS file, then re-run with ALLOW_CONVERGENT_CHECKSUM_CHANGE=\"$f:$sum\" (add comma-separated name:sha256 pairs for any other changed convergent file — each is approved separately; a bare =1 is refused)." >&2
        exit 1 ;;
    esac
  fi
  echo "CONVERGE $f"
  run_file "$DIR/$f" || { echo "FAILED $f — fix the cause and re-run run-all.sh" >&2; exit 1; }
  q "INSERT INTO schema_migrations (name, checksum) VALUES ('$f', '$sum') ON CONFLICT (name) DO UPDATE SET checksum = EXCLUDED.checksum, applied_at = now();" || exit 1
  echo "OK $f (convergent)"
done
# Gated irreversible file: report only, never execute (see header).
# If a previous era already applied it (recorded in the registry),
# its checksum must still match the byte-identical manual/ copy.
gated="remove-estate-listing-fee.sql"
gated_recorded="$(q "SELECT COALESCE(checksum, '') FROM schema_migrations WHERE name = '$gated';")"
gated_applied="$(q "SELECT count(*) FROM schema_migrations WHERE name = '$gated';")"
if [ "$gated_applied" = "0" ]; then
  echo "GATED $gated NOT applied — physical estate-fee drop skipped by design (manual/run-gated-estate-drop.sh, separate explicit approval only)."
elif [ -n "$gated_recorded" ] && [ "$gated_recorded" != "$(checksum "$DIR/manual/$gated")" ]; then
  echo "FAILED $gated — recorded checksum does not match manual/$gated. Applied migrations are immutable." >&2
  exit 1
else
  echo "GATED $gated already applied in a previous era (checksum verified); nothing to do."
fi
# Belt-and-braces: nothing this run created may be left invalid.
repair_invalid_indexes || exit 1
echo "MIGRATIONS DONE: ${#FILES[@]} files in chain + ${#CONVERGENT[@]} convergent, all applied or already applied."
