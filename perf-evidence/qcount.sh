#!/bin/bash
# Count TypeORM "query:" log lines for ONE request (API must run
# DB_LOGGING=true, staging only). Node buffers stdout to a file, so
# wait for log size to stabilise before each count.
# Usage: qcount.sh <label> <path> [token] [savefile]
cd "$(dirname "$0")"
LOG=${API_LOG:-/var/tmp/perf-run/api-a.log}
stable() { local a b; a=$(stat -c%s "$LOG"); for i in 1 2 3 4 5 6 7 8 9 10; do sleep 0.7; b=$(stat -c%s "$LOG"); [ "$a" = "$b" ] && break; a=$b; done; }
# warm with a DIFFERENT cache key so guest public-cache doesn't turn
# the measured request into a hit
curl -s -o /dev/null ${3:+-H "Authorization: Bearer $3"} "http://127.0.0.1:${API_PORT:-3541}$2&cbwarm=$RANDOM$RANDOM"
stable
before=$(grep -c "^query:" "$LOG")
node load.mjs single --base "http://127.0.0.1:${API_PORT:-3541}" --path "$2" ${3:+--token "$3"} ${4:+--save "$4"}
stable
after=$(grep -c "^query:" "$LOG")
echo "$1 queries=$((after-before))"
