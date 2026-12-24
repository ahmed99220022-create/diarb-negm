#!/usr/bin/env bash
# Jest e2e on CI: fresh DB per suite, alphabetical round-robin sharding,
# security-finish LAST (in the last shard — it locks the owner email for
# 15 min, so nothing may run after it on the same DB; fresh-DB-per-suite
# plus last-in-shard keeps that invariant), maxWorkers=1 per shard.
# Usage: run-e2e.sh <shard_index> <shard_count>
# ONLY_SUITE=<name>[,<name>...] runs only those suites, in the given
# order with security-finish forced last (PARTIAL targeted gate, never
# a full gate — the summary job labels it PARTIAL). Empty = full mode:
# every discovered suite, count derived from backend/test filenames at
# this SHA (never a hard-coded number).
# Adapted from the round-4 regression harness run-e2e.sh.
# Also writes, into $LOG_DIR (uploaded as the shard artifact):
#   assigned-shard<SHARD>.txt — suites assigned to this shard, run order
#   results-shard<SHARD>.tsv  — one row per suite:
#     suite<TAB>exit<TAB>passed<TAB>failed<TAB>total<TAB>seconds
#     total = passed+failed (executed tests; Jest "skipped" stays in the
#     raw Tests: line in e2e-summary-shard<SHARD>.txt, not in the TSV).
#     BOOT-FAIL / no-Tests-line rows: exit!=0 with zero counts.
# The summary job verifies these with verify_shards.py (union complete,
# no duplicates/drops, security-finish once/last, one row per suite).
set -u
SHARD="${1:-0}"
SHARDS="${2:-1}"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
BACKEND_DIR="${BACKEND_DIR:-$SCRIPT_DIR/../../backend}"
LOG_DIR="${CI_LOG_DIR:-/tmp/dn-ci-logs}"
mkdir -p "$LOG_DIR"
API_PORT="${API_PORT:-3000}"
export API_BASE="http://127.0.0.1:$API_PORT"
# Second seeded API for suite=app only: its R64 owner-delete/reset/
# bucket-failure tests run against $API_BASE_FAIL (own DB) and skip
# silently when it is unset (21 tests). run-e2e.sh therefore boots a
# second stack.sh instance (own CI_RUN_DIR/API_PORT/database, same
# FAKE_STORAGE_PORT so both APIs point SUPABASE_URL at the fake storage
# app.e2e-spec.ts itself starts) and passes API_BASE_FAIL to that one
# jest process. Boot/health failure, or any skipped test in the app
# suite, fails the run — never a silent skip. Other suites get an
# empty API_BASE_FAIL (fix-subscription-grace falls back to API_BASE).
API_PORT_FAIL="${API_PORT_FAIL:-$((API_PORT + 1))}"
export API_BASE_FAIL="http://127.0.0.1:$API_PORT_FAIL"
MAIN_RUN_DIR="${CI_RUN_DIR:-/tmp/dn-ci-run}"
FAIL_RUN_DIR="${CI_RUN_DIR_FAIL:-$MAIN_RUN_DIR-fail}"
export FAKE_STORAGE_PORT="${FAKE_STORAGE_PORT:-3865}"
export E2E_DB_HOST="${DB_HOST:-127.0.0.1}"
export E2E_DB_PORT="${DB_PORT:-5432}"
export E2E_DB_USER="${DB_USER:-diarbnegm}"
export E2E_DB_NAME="diarbnegm_ci_e2e"
E2E_DB_NAME_FAIL="${E2E_DB_NAME}_fail"
export PGPASSWORD="${PGPASSWORD:-${DB_PASSWORD:-ci-fake-pg-password}}"
export IDEA1FIN_DB_URL="postgres://$E2E_DB_USER:$PGPASSWORD@$E2E_DB_HOST:$E2E_DB_PORT/$E2E_DB_NAME"
# Cross-process e2e cases (payment-terms/agree-race) open their own PG
# client from DATABASE_URL/E2E_DB_URL in the jest process and skip
# explicitly when neither is set — so both must reach jest, pointing at
# this job's ephemeral Postgres service DB (same target as above, fake
# CI credentials only). Deliberately NOT exported from this shell and
# NOT set in the workflow env: stack.sh starts the backend as a child
# of this script, and the backend treats a set DATABASE_URL as hosted
# Postgres (SSL mode in app.module.ts/main.ts), which the local service
# is not. The value is passed only as a per-command prefix on the jest
# invocation below (and on the presence check), never printed.
JEST_DB_URL="postgres://$E2E_DB_USER:$PGPASSWORD@$E2E_DB_HOST:$E2E_DB_PORT/$E2E_DB_NAME"
# CircleCI #350 cause 1: a2-0347-money-matrix and a2-reverify-ads-ledger
# open a direct pg client from $A2_DB_URL (the seeded main DB) and died
# in beforeAll when it was absent. A2_DB_URL is therefore passed to the
# jest process only, with the same value/target as DATABASE_URL above.
# CircleCI #350 cause 2: translation-lifecycle-integration and
# translation-r2-no-updatedat-worker skip entirely without
# TRANSLATION_*_TEST_DB_URL, and their guard rightly refuses port 5432
# (they DROP content_translations), so they must never point at the
# main CI Postgres on 5432. Each gets its OWN dedicated, freshly
# created database on a SEPARATE throwaway Postgres instance
# (TRANSLATION_DB_HOST/PORT/USER; CI provides a sidecar on 55432 — see
# .circleci/config.yml and .github/workflows/ci.yml). The URLs are
# derived here and passed only to that suite's jest process; a missing
# or unreachable translation Postgres is a loud boot failure for the
# suite, never a skip counted as a pass.
TRANSLATION_DB_HOST="${TRANSLATION_DB_HOST:-127.0.0.1}"
TRANSLATION_DB_PORT="${TRANSLATION_DB_PORT:-55432}"
TRANSLATION_DB_USER="${TRANSLATION_DB_USER:-$E2E_DB_USER}"
TRANSLATION_LIFECYCLE_DB_NAME="diarbnegm_ci_translation_lifecycle"
TRANSLATION_R2_DB_NAME="diarbnegm_ci_translation_r2"
case "$TRANSLATION_DB_PORT" in ''|*[!0-9]*)
  echo "bad TRANSLATION_DB_PORT: $TRANSLATION_DB_PORT" >&2; exit 1;; esac
if [ "$TRANSLATION_DB_PORT" = "5432" ]; then
  echo "TRANSLATION_DB_PORT must not be 5432 (translation suites refuse the shared/main port by design)" >&2
  exit 1
fi
if [ "$TRANSLATION_DB_HOST" = "$E2E_DB_HOST" ] && [ "$TRANSLATION_DB_PORT" = "$E2E_DB_PORT" ]; then
  echo "translation Postgres ($TRANSLATION_DB_HOST:$TRANSLATION_DB_PORT) must be a separate instance from the main e2e Postgres" >&2
  exit 1
fi
# SAFETY (coverage-infra P1-4): DROP DATABASE paths below (via
# stack.sh and provision_translation_db) must only ever target a
# loopback Postgres and diarbnegm_ci* throwaway names, whatever the
# inherited environment carries.
for _h in "$E2E_DB_HOST" "$TRANSLATION_DB_HOST"; do
  case "$_h" in
    127.0.0.1|localhost|::1) ;;
    *) echo "run-e2e.sh REFUSING non-loopback DB host: $_h" >&2; exit 2 ;;
  esac
done
case "$E2E_DB_PORT" in ''|*[!0-9]*) echo "bad DB_PORT: $E2E_DB_PORT" >&2; exit 2 ;; esac
export LEGACY_EMAIL="${LEGACY_EMAIL:-legacy-ci@example.com}"
export LEGACY_PASSWORD="${LEGACY_PASSWORD:-ci-fake-legacy-password}"
export NODE_TLS_REJECT_UNAUTHORIZED=0
PSQL="psql -h $E2E_DB_HOST -p $E2E_DB_PORT -U $E2E_DB_USER -v ON_ERROR_STOP=1"

case "$SHARD" in ''|*[!0-9]*) echo "bad shard index: $SHARD" >&2; exit 1;; esac
case "$SHARDS" in ''|*[!0-9]*|0) echo "bad shard count: $SHARDS" >&2; exit 1;; esac
if [ "$SHARD" -ge "$SHARDS" ]; then
  echo "shard index $SHARD >= shard count $SHARDS" >&2; exit 1
fi
if [ "$API_PORT_FAIL" = "$API_PORT" ]; then
  echo "API_PORT_FAIL ($API_PORT_FAIL) must differ from API_PORT" >&2; exit 1
fi

cd "$BACKEND_DIR" || exit 1
HASH="$(node -e "require('bcrypt').hash(process.env.LEGACY_PASSWORD,10).then(h=>console.log(h))")" || exit 1

ALL="$(ls test/*.e2e-spec.ts 2>/dev/null | xargs -n1 basename | sed 's/\.e2e-spec\.ts$//' | grep -v '^security-finish$' | sort)"
if [ -z "$ALL" ]; then
  echo "discovery found no e2e suites in test/ — refusing to pass empty" >&2
  exit 1
fi
if [ -n "${ONLY_SUITE:-}" ]; then
  # Partial list: comma/space separated, validated, no duplicates,
  # security-finish forced last.
  SUITES=""
  for s in $(printf '%s' "$ONLY_SUITE" | tr ',' ' '); do
    case "$s" in
      *[!A-Za-z0-9._-]*|*..*|'')
        echo "ONLY_SUITE: invalid suite name: $s" >&2; exit 1;;
    esac
    if [ ! -f "test/$s.e2e-spec.ts" ]; then
      echo "ONLY_SUITE=$ONLY_SUITE: test/$s.e2e-spec.ts does not exist" >&2
      exit 1
    fi
    case " $SUITES " in
      *" $s "*) echo "ONLY_SUITE: duplicate suite: $s" >&2; exit 1;;
    esac
    SUITES="$SUITES $s"
  done
  case " $SUITES " in
    *" security-finish "*)
      SUITES="$(printf '%s' "$SUITES" | sed 's/ security-finish//') security-finish"
      echo "PARTIAL: security-finish forced last";;
  esac
  echo "PARTIAL RUN (only_e2e_suite=$ONLY_SUITE) — تشغيل جزئي، ليس بوابة كاملة"
else
  if [ ! -f "test/security-finish.e2e-spec.ts" ]; then
    echo "security-finish.e2e-spec.ts missing — full gate refuses a smaller union" >&2
    exit 1
  fi
  SUITES=""
  i=0
  for s in $ALL; do
    if [ $((i % SHARDS)) -eq "$SHARD" ]; then SUITES="$SUITES $s"; fi
    i=$((i + 1))
  done
  if [ "$SHARD" -eq $((SHARDS - 1)) ]; then SUITES="$SUITES security-finish"; fi
fi
SUITES="$(printf '%s' "$SUITES" | sed 's/^ *//')"
if [ -z "$SUITES" ]; then
  echo "shard $SHARD/$SHARDS has no suites — empty shard never passes silently" >&2
  exit 1
fi
echo "shard $SHARD/$SHARDS suites:$SUITES"
# Assigned list in run order (full mode; in ONLY_SUITE mode the
# requested suites — the summary job treats that run as partial).
printf '%s\n' $SUITES > "$LOG_DIR/assigned-shard$SHARD.txt"
RESULTS="$LOG_DIR/results-shard$SHARD.tsv"
printf 'suite\texit\tpassed\tfailed\ttotal\tseconds\n' > "$RESULTS"
# Seconds between two `date +%s.%N` stamps, plain ASCII decimal.
elapsed() { awk -v a="$1" -v b="$2" 'BEGIN { printf "%.3f", b - a }'; }

# Presence proof for the jest-only DB env (booleans only — the URL and
# its fake password are never printed): both names set, identical, and
# targeting this job's ephemeral DB (host/port/name match E2E_DB_*).
# Runs with the exact env prefix the jest invocation below uses; a
# mismatch fails the shard instead of silently skipping cross-process
# cases. Also asserts this shell itself does not export them, so the
# backend child started via stack.sh cannot inherit DATABASE_URL.
if [ -n "${DATABASE_URL:-}" ] || [ -n "${E2E_DB_URL:-}" ] \
   || [ -n "${A2_DB_URL:-}" ] \
   || [ -n "${TRANSLATION_LIFECYCLE_TEST_DB_URL:-}" ] \
   || [ -n "${TRANSLATION_R2_TEST_DB_URL:-}" ]; then
  echo "DATABASE_URL/E2E_DB_URL/A2_DB_URL/TRANSLATION_*_TEST_DB_URL leaked into run-e2e.sh shell env — must be jest-only" >&2
  exit 1
fi
DATABASE_URL="$JEST_DB_URL" E2E_DB_URL="$JEST_DB_URL" A2_DB_URL="$JEST_DB_URL" node -e '
  const a = process.env.DATABASE_URL || "";
  const b = process.env.E2E_DB_URL || "";
  const c = process.env.A2_DB_URL || "";
  let ok = a.length > 0 && a === b && a === c;
  try {
    const u = new URL(a);
    ok = ok && u.hostname === process.env.E2E_DB_HOST
      && u.port === process.env.E2E_DB_PORT
      && u.pathname === "/" + process.env.E2E_DB_NAME;
  } catch { ok = false; }
  console.log("jest DB env: DATABASE_URL=" + (a ? "present" : "MISSING")
    + " E2E_DB_URL=" + (b ? "present" : "MISSING")
    + " A2_DB_URL=" + (c ? "present" : "MISSING")
    + " same-ephemeral-target=" + (ok ? "yes" : "NO")
    + " (values not printed)");
  if (!ok) process.exit(1);
' || exit 1

# Provision one dedicated translation database, fresh, on the separate
# translation Postgres. $1 = fixed database name (constants above only,
# never caller input). Waits for the sidecar, then drop+create so the
# suite proves its migration from an empty database. Returns non-zero
# (loudly) if the sidecar is unreachable — the caller records a boot
# failure instead of running the suite into a silent skip.
provision_translation_db() {
  local db="$1" i
  case "$db" in
    diarbnegm_ci_*) ;;
    *) echo "provision_translation_db REFUSING database name '$db'" >&2; return 1 ;;
  esac
  case "$db" in *[!A-Za-z0-9_]*) echo "provision_translation_db REFUSING database name '$db'" >&2; return 1 ;; esac
  for i in $(seq 1 30); do
    if psql -h "$TRANSLATION_DB_HOST" -p "$TRANSLATION_DB_PORT" \
         -U "$TRANSLATION_DB_USER" -d postgres -tAc 'select 1' \
         >/dev/null 2>&1; then
      break
    fi
    if [ "$i" -eq 30 ]; then
      echo "translation Postgres unreachable at $TRANSLATION_DB_HOST:$TRANSLATION_DB_PORT after 60s" >&2
      return 1
    fi
    sleep 2
  done
  psql -h "$TRANSLATION_DB_HOST" -p "$TRANSLATION_DB_PORT" \
    -U "$TRANSLATION_DB_USER" -v ON_ERROR_STOP=1 -d postgres -q \
    -c "DROP DATABASE IF EXISTS \"$db\" WITH (FORCE)" \
    -c "CREATE DATABASE \"$db\"" || return 1
  psql -h "$TRANSLATION_DB_HOST" -p "$TRANSLATION_DB_PORT" \
    -U "$TRANSLATION_DB_USER" -v ON_ERROR_STOP=1 -d "$db" -q \
    -c "CREATE OR REPLACE FUNCTION uuid_generate_v4() RETURNS uuid AS \$\$ SELECT gen_random_uuid() \$\$ LANGUAGE sql;"
}

"$SCRIPT_DIR/stack.sh" start-storage
SUMMARY="$LOG_DIR/e2e-summary-shard$SHARD.txt"
: > "$SUMMARY"
FAILED=""
PASSED=0
for s in $SUITES; do
  echo "=== $s $(date -u +%H:%M:%S) UTC"
  t0="$(date +%s.%N)"
  if ! "$SCRIPT_DIR/stack.sh" fresh "$E2E_DB_NAME" > "$LOG_DIR/$s.boot.log" 2>&1; then
    echo "$s BOOT-FAIL" | tee -a "$SUMMARY"
    printf '%s\t1\t0\t0\t0\t%s\n' "$s" "$(elapsed "$t0" "$(date +%s.%N)")" >> "$RESULTS"
    tail -n 20 "$LOG_DIR/$s.boot.log"
    FAILED="$FAILED $s(boot)"
    continue
  fi
  $PSQL -d "$E2E_DB_NAME" -q -c "INSERT INTO users (id, phone, \"passwordHash\", \"fullName\", role, status, email, \"emailVerified\", \"phoneVerified\") VALUES (gen_random_uuid(), NULL, '$HASH', 'Legacy CI User Test', 'customer', 'active', '$LEGACY_EMAIL', true, false) ON CONFLICT DO NOTHING"
  # app.e2e-spec starts its own fake storage on FAKE_STORAGE_PORT.
  fail_base=""
  if [ "$s" = "app" ]; then
    "$SCRIPT_DIR/stack.sh" stop-storage
    # Second seeded API ($API_BASE_FAIL, own DB/run dir) for the R64
    # tests. If this wiring fails the suite must NOT run (its 21 R64
    # tests would skip silently): record a boot failure and fail the
    # whole run instead.
    if ! CI_RUN_DIR="$FAIL_RUN_DIR" API_PORT="$API_PORT_FAIL" \
        "$SCRIPT_DIR/stack.sh" fresh "$E2E_DB_NAME_FAIL" \
        > "$LOG_DIR/$s-fail.boot.log" 2>&1 \
        || ! curl -sf -m 3 "$API_BASE_FAIL/health" >/dev/null 2>&1; then
      echo "$s FAIL-API-BOOT-FAIL (second API $API_BASE_FAIL db=$E2E_DB_NAME_FAIL) — refusing to run app suite with R64 tests skipping" | tee -a "$SUMMARY"
      printf '%s\t1\t0\t0\t0\t%s\n' "$s" "$(elapsed "$t0" "$(date +%s.%N)")" >> "$RESULTS"
      tail -n 20 "$LOG_DIR/$s-fail.boot.log"
      FAILED="$FAILED $s(fail-api-boot)"
      CI_RUN_DIR="$FAIL_RUN_DIR" API_PORT="$API_PORT_FAIL" \
        "$SCRIPT_DIR/stack.sh" dropdb "$E2E_DB_NAME_FAIL" >/dev/null 2>&1 || true
      "$SCRIPT_DIR/stack.sh" start-storage
      "$SCRIPT_DIR/stack.sh" dropdb "$E2E_DB_NAME" >/dev/null 2>&1 || true
      continue
    fi
    fail_base="$API_BASE_FAIL"
    echo "app: second API up at $API_BASE_FAIL (db=$E2E_DB_NAME_FAIL) — R64 tests execute, not skip"
  fi
  # Translation suites: fresh dedicated DB on the separate translation
  # Postgres, URL only on this suite's jest process. Provisioning
  # failure = boot failure (never run jest into a full skip).
  trans_lifecycle_url=""
  trans_r2_url=""
  trans_db=""
  case "$s" in
    translation-lifecycle-integration) trans_db="$TRANSLATION_LIFECYCLE_DB_NAME" ;;
    translation-r2-no-updatedat-worker) trans_db="$TRANSLATION_R2_DB_NAME" ;;
  esac
  if [ -n "$trans_db" ]; then
    if ! provision_translation_db "$trans_db" > "$LOG_DIR/$s.translation-db.log" 2>&1; then
      echo "$s TRANSLATION-DB-BOOT-FAIL (dedicated db=$trans_db on $TRANSLATION_DB_HOST:$TRANSLATION_DB_PORT) — refusing to run translation suite into a skip" | tee -a "$SUMMARY"
      printf '%s\t1\t0\t0\t0\t%s\n' "$s" "$(elapsed "$t0" "$(date +%s.%N)")" >> "$RESULTS"
      tail -n 20 "$LOG_DIR/$s.translation-db.log"
      FAILED="$FAILED $s(translation-db-boot)"
      "$SCRIPT_DIR/stack.sh" dropdb "$E2E_DB_NAME" >/dev/null 2>&1 || true
      continue
    fi
    if [ "$s" = "translation-lifecycle-integration" ]; then
      trans_lifecycle_url="postgres://$TRANSLATION_DB_USER:$PGPASSWORD@$TRANSLATION_DB_HOST:$TRANSLATION_DB_PORT/$trans_db"
    else
      trans_r2_url="postgres://$TRANSLATION_DB_USER:$PGPASSWORD@$TRANSLATION_DB_HOST:$TRANSLATION_DB_PORT/$trans_db"
    fi
    echo "$s: dedicated translation DB $trans_db fresh on $TRANSLATION_DB_HOST:$TRANSLATION_DB_PORT — suite executes, not skips"
  fi
  # notify8-proof: dedicated fresh DB (name must contain
  # notify8proof; the spec dropSchema-syncs it) on the main ephemeral
  # Postgres, URL only on this suite's jest process. Without this
  # wiring the suite skipped all 7 tests and failed the shard.
  notify8_url=""
  if [ "$s" = "notify8-proof" ]; then
    if ! { $PSQL -d postgres -q \
        -c 'DROP DATABASE IF EXISTS "diarbnegm_ci_notify8proof" WITH (FORCE)' \
        -c 'CREATE DATABASE "diarbnegm_ci_notify8proof"' \
        && $PSQL -d diarbnegm_ci_notify8proof -q \
        -c "CREATE OR REPLACE FUNCTION uuid_generate_v4() RETURNS uuid AS \$\$ SELECT gen_random_uuid() \$\$ LANGUAGE sql;"; } \
        > "$LOG_DIR/$s.notify8-db.log" 2>&1; then
      echo "$s NOTIFY8-DB-BOOT-FAIL — refusing to run notify8-proof into a skip" | tee -a "$SUMMARY"
      printf '%s\t1\t0\t0\t0\t%s\n' "$s" "$(elapsed "$t0" "$(date +%s.%N)")" >> "$RESULTS"
      tail -n 20 "$LOG_DIR/$s.notify8-db.log"
      FAILED="$FAILED $s(notify8-db-boot)"
      "$SCRIPT_DIR/stack.sh" dropdb "$E2E_DB_NAME" >/dev/null 2>&1 || true
      continue
    fi
    notify8_url="postgres://$E2E_DB_USER:$PGPASSWORD@$E2E_DB_HOST:$E2E_DB_PORT/diarbnegm_ci_notify8proof"
    echo "$s: dedicated DB diarbnegm_ci_notify8proof fresh — suite executes, not skips"
  fi
  # DATABASE_URL/E2E_DB_URL/A2_DB_URL only on this jest process (see
  # JEST_DB_URL above) — cross-process and a2 cases read them here;
  # backend never sees them. API_BASE_FAIL likewise: set only for
  # suite=app, empty otherwise. TRANSLATION_*_TEST_DB_URL likewise:
  # set only for its own translation suite, empty otherwise.
  API_BASE_FAIL="$fail_base" \
  DATABASE_URL="$JEST_DB_URL" E2E_DB_URL="$JEST_DB_URL" A2_DB_URL="$JEST_DB_URL" \
  TRANSLATION_LIFECYCLE_TEST_DB_URL="$trans_lifecycle_url" \
  TRANSLATION_R2_TEST_DB_URL="$trans_r2_url" \
  NOTIFY8_PROOF_DB_URL="$notify8_url" \
  NODE_OPTIONS='--max-old-space-size=2048' \
    ./node_modules/.bin/jest --config ./test/jest-e2e.json --maxWorkers=1 --runTestsByPath "test/$s.e2e-spec.ts" \
    > "$LOG_DIR/$s.log" 2>&1
  code=$?
  if [ "$s" = "app" ]; then
    CI_RUN_DIR="$FAIL_RUN_DIR" API_PORT="$API_PORT_FAIL" \
      "$SCRIPT_DIR/stack.sh" dropdb "$E2E_DB_NAME_FAIL" >/dev/null 2>&1 || true
    "$SCRIPT_DIR/stack.sh" start-storage
  fi
  line="$(grep -E '^Tests:' "$LOG_DIR/$s.log" | tail -1)"
  echo "$s exit=$code $line" | tee -a "$SUMMARY"
  t_passed="$(printf '%s' "$line" | grep -oE '[0-9]+ passed' | grep -oE '^[0-9]+' || true)"
  t_failed="$(printf '%s' "$line" | grep -oE '[0-9]+ failed' | grep -oE '^[0-9]+' || true)"
  t_passed="${t_passed:-0}"; t_failed="${t_failed:-0}"
  t_total=$((t_passed + t_failed))
  row_exit="$code"
  # A zero-count row is only sound as a failure (verify_shards.py rejects
  # exit=0/total=0): Jest crashed without a Tests: line, or ran nothing.
  if [ "$t_total" -eq 0 ] && [ "$row_exit" -eq 0 ]; then row_exit=1; fi
  # ADV3: ANY skipped test in ANY suite fails the run. The wiring
  # for every conditional suite is provided here (app's second API,
  # the translation suites' dedicated DBs, r4fix-payment-terms'
  # DATABASE_URL), and no suite has a legitimate skip — the old
  # 3-suite allowlist let r4fix-payment-terms skip silently if its
  # DATABASE_URL wiring broke, and any future conditional suite
  # would have inherited that hole.
  t_skipped="$(printf '%s' "$line" | grep -oE '[0-9]+ skipped' | grep -oE '^[0-9]+' || true)"
  if [ "${t_skipped:-0}" -ne 0 ]; then
    echo "$s: $t_skipped skipped test(s) despite dedicated wiring — failing run" | tee -a "$SUMMARY"
    row_exit=1
  fi
  printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$s" "$row_exit" "$t_passed" "$t_failed" \
    "$t_total" "$(elapsed "$t0" "$(date +%s.%N)")" >> "$RESULTS"
  if [ $code -ne 0 ] || [ "$row_exit" -ne 0 ]; then
    FAILED="$FAILED $s"
    tail -n 40 "$LOG_DIR/$s.log"
  else
    PASSED=$((PASSED + 1))
  fi
  "$SCRIPT_DIR/stack.sh" dropdb "$E2E_DB_NAME" >/dev/null 2>&1 || true
done
echo "SHARD $SHARD DONE passed=$PASSED failed:${FAILED:- none}" | tee -a "$SUMMARY"
if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  { echo "### Jest e2e shard $SHARD/$SHARDS"; echo '```'; cat "$SUMMARY"; echo '```'; } >> "$GITHUB_STEP_SUMMARY"
fi
[ -z "$FAILED" ]
