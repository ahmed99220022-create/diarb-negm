#!/usr/bin/env bash
# CI stack control for Diarb Negm heavy suites (GitHub Actions).
# Adapted from the round-4 regression harness (stack.sh/run-e2e.sh):
# fresh DB per suite, uuid_generate_v4 shim per DB, fake Supabase storage.
# Usage: stack.sh fresh <dbname> | start-backend <dbname> | stop-backend
#        | start-storage | stop-storage
# All secrets are fake CI values supplied via env by the workflow.
# start-backend unsets DATABASE_URL/E2E_DB_URL/A2_DB_URL and
# TRANSLATION_*_TEST_DB_URL for the backend process: those names are
# jest-only in run-e2e.sh (cross-process/a2/translation e2e cases), and
# a set DATABASE_URL would switch the backend to hosted-Postgres SSL
# mode against this job's plain local Postgres service.
set -u
ROOT="${CI_RUN_DIR:-/tmp/dn-ci-run}"
mkdir -p "$ROOT"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
BACKEND_DIR="${BACKEND_DIR:-$SCRIPT_DIR/../../backend}"
API_PORT="${API_PORT:-3000}"
STORAGE_PORT="${FAKE_STORAGE_PORT:-3865}"
DB_HOST="${DB_HOST:-127.0.0.1}"
DB_PORT="${DB_PORT:-5432}"
DB_USER="${DB_USER:-diarbnegm}"
# SAFETY (coverage-infra P1-4): this script DROPs databases. It must
# never run against a non-loopback host or a database whose name is
# not a CI throwaway, whatever the inherited environment says — a
# local run with a production DB_HOST/PGPASSWORD in env would
# otherwise drop a live database.
case "$DB_HOST" in
  127.0.0.1|localhost|::1) ;;
  *) echo "stack.sh REFUSING non-loopback DB_HOST=$DB_HOST (DROP DATABASE guard)" >&2; exit 2 ;;
esac
case "$DB_PORT" in ''|*[!0-9]*) echo "stack.sh bad DB_PORT: $DB_PORT" >&2; exit 2 ;; esac
case "$DB_USER" in ''|*[!A-Za-z0-9_-]*) echo "stack.sh bad DB_USER: $DB_USER" >&2; exit 2 ;; esac
guard_db_name() {
  case "$1" in
    diarbnegm_ci|diarbnegm_ci_*[!A-Za-z0-9_]*|diarbnegm_ci_)
      echo "stack.sh REFUSING database name '$1' (must match ^diarbnegm_ci(_[a-z0-9_]+)?$)" >&2; exit 2 ;;
    diarbnegm_ci_*) ;;
    *) echo "stack.sh REFUSING database name '$1' (must match ^diarbnegm_ci(_[a-z0-9_]+)?$)" >&2; exit 2 ;;
  esac
}
export PGPASSWORD="${PGPASSWORD:-${DB_PASSWORD:-ci-fake-pg-password}}"
PSQL="psql -h $DB_HOST -p $DB_PORT -U $DB_USER -v ON_ERROR_STOP=1"

stop_pid() {
  local pidfile="$1"
  if [ -f "$pidfile" ]; then
    local pid
    pid="$(cat "$pidfile")"
    kill "$pid" 2>/dev/null || true
    for _ in $(seq 1 15); do kill -0 "$pid" 2>/dev/null || break; sleep 1; done
    kill -9 "$pid" 2>/dev/null || true
    rm -f "$pidfile"
  fi
}

case "${1:-}" in
stop-backend) stop_pid "$ROOT/backend.pid" ;;
stop-storage) stop_pid "$ROOT/storage.pid"; sleep 1 ;;
start-storage)
  if [ ! -f "$ROOT/storage.pid" ] || ! kill -0 "$(cat "$ROOT/storage.pid")" 2>/dev/null; then
    FAKE_STORAGE_PORT="$STORAGE_PORT" nohup python3 "$SCRIPT_DIR/fake-storage.py" \
      > "$ROOT/storage.log" 2>&1 < /dev/null &
    echo $! > "$ROOT/storage.pid"
    sleep 1
  fi
  ;;
fresh)
  DB="${2:-}"; guard_db_name "$DB"
  "$0" stop-backend
  $PSQL -d postgres -q -c "DROP DATABASE IF EXISTS \"$DB\" WITH (FORCE)" -c "CREATE DATABASE \"$DB\"" || exit 1
  $PSQL -d "$DB" -q -c "CREATE OR REPLACE FUNCTION uuid_generate_v4() RETURNS uuid AS \$\$ SELECT gen_random_uuid() \$\$ LANGUAGE sql;" || exit 1
  "$0" start-backend "$DB"
  ;;
dropdb)
  guard_db_name "${2:-}"
  "$0" stop-backend
  $PSQL -d postgres -q -c "DROP DATABASE IF EXISTS \"$2\" WITH (FORCE)"
  ;;
start-backend)
  DB="${2:-}"; guard_db_name "$DB"
  cd "$BACKEND_DIR" || exit 1
  PORT="$API_PORT" DB_HOST="$DB_HOST" DB_PORT="$DB_PORT" DB_USER="$DB_USER" \
  DB_PASSWORD="$PGPASSWORD" DB_NAME="$DB" DB_SYNCHRONIZE=true \
  TZ=Africa/Cairo NODE_ENV=test LOCAL_DEV=true SEED=true \
  ALLOW_LOOPBACK_RECEIPT_PHOTOS=1 NODE_TLS_REJECT_UNAUTHORIZED=0 \
  SUPABASE_URL="http://127.0.0.1:$STORAGE_PORT" \
  SUPABASE_SERVICE_ROLE_KEY="${SUPABASE_SERVICE_ROLE_KEY:-aaa.bbb.ccc}" \
  NODE_OPTIONS=--max-old-space-size=2048 \
  PLATFORM_BACKUP_ENABLED=true PLATFORM_BACKUP_NIGHTLY_DISABLED=true \
  BUILD_COMMIT_SHA="${GITHUB_SHA:-${CIRCLE_SHA1:-ci-local}}" \
  WHATSAPP_APP_SECRET="${WHATSAPP_APP_SECRET:-ci-fake-whatsapp-secret}" \
  env -u DATABASE_URL -u E2E_DB_URL -u A2_DB_URL \
  -u TRANSLATION_LIFECYCLE_TEST_DB_URL -u TRANSLATION_R2_TEST_DB_URL \
  nohup node dist/main.js > "$ROOT/backend.log" 2>&1 < /dev/null &
  echo $! > "$ROOT/backend.pid"
  for _ in $(seq 1 90); do
    if curl -sf -m 2 "http://127.0.0.1:$API_PORT/health" >/dev/null 2>&1; then
      echo "backend up pid=$(cat "$ROOT/backend.pid") db=$DB"
      exit 0
    fi
    if ! kill -0 "$(cat "$ROOT/backend.pid")" 2>/dev/null; then
      echo "backend died"; tail -n 40 "$ROOT/backend.log"; exit 1
    fi
    sleep 2
  done
  echo "backend timeout"; tail -n 40 "$ROOT/backend.log"; exit 1
  ;;
*)
  echo "usage: stack.sh fresh|start-backend|stop-backend|start-storage|stop-storage [dbname]" >&2
  exit 2
  ;;
esac
