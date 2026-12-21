#!/bin/bash
# Count TypeORM "query:" log lines for ONE request (API must run
# DB_LOGGING=true, staging only). Node buffers stdout to a file, so
# wait for log size to stabilise before each count.
# Usage: PERF_TOKEN=... qcount.sh <label> <path> [savefile]
# Token via env only (coverage-infra P2-10: never argv/ps).
cd "$(dirname "$0")"
LOG=${API_LOG:-/var/tmp/perf-run/api-a.log}
stable() { local a b; a=$(stat -c%s "$LOG"); for i in 1 2 3 4 5 6 7 8 9 10; do sleep 0.7; b=$(stat -c%s "$LOG"); [ "$a" = "$b" ] && break; a=$b; done; }
# warm with a DIFFERENT cache key so guest public-cache doesn't turn
# the measured request into a hit
case "$2" in /*) ;; *) echo "path must start with /" >&2; exit 2;; esac
case "${API_PORT:-3541}" in *[!0-9]*) echo "bad API_PORT" >&2; exit 2;; esac
if [ -n "${PERF_TOKEN:-}" ]; then
  curl -s -o /dev/null -H "Authorization: Bearer $PERF_TOKEN" "http://127.0.0.1:${API_PORT:-3541}$2&cbwarm=$RANDOM$RANDOM"
else
  curl -s -o /dev/null "http://127.0.0.1:${API_PORT:-3541}$2&cbwarm=$RANDOM$RANDOM"
fi
stable
before=$(grep -c "^query:" "$LOG")
if [ -n "${3:-}" ]; then
  node load.mjs single --base "http://127.0.0.1:${API_PORT:-3541}" --path "$2" --save "$3"
else
  node load.mjs single --base "http://127.0.0.1:${API_PORT:-3541}" --path "$2"
fi
stable
after=$(grep -c "^query:" "$LOG")
echo "$1 queries=$((after-before))"
