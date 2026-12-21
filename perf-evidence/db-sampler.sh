#!/bin/bash
# Staging DB sampler: connections by state + cumulative txns/tuples
# every 30s -> JSONL. Usage: db-sampler.sh <outfile>
# Bounded (coverage-infra P2-10): MAX_SAMPLES (default 2880 = 24h)
# and INTERVAL_SEC; outfile must be under /tmp, /var/tmp or results/.
OUT="${1:?usage: db-sampler.sh <outfile>}"
case "$OUT" in /tmp/*|/var/tmp/*|*/results/*) ;; *) echo "outfile must be under /tmp, /var/tmp or results/" >&2; exit 2;; esac
MAX_SAMPLES="${MAX_SAMPLES:-2880}"; INTERVAL_SEC="${INTERVAL_SEC:-30}"
case "$MAX_SAMPLES$INTERVAL_SEC" in *[!0-9]*) echo "MAX_SAMPLES/INTERVAL_SEC must be numeric" >&2; exit 2;; esac
n=0
while [ "$n" -lt "$MAX_SAMPLES" ]; do
  n=$((n+1))
  env LD_LIBRARY_PATH=/var/tmp/pg-perf/lib /var/tmp/pg-perf/bin/psql -h 127.0.0.1 -p 5541 -U diarbnegm -d perf -At -c "SELECT json_build_object('t',to_char(now() AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'),'conns',(SELECT count(*) FROM pg_stat_activity WHERE datname='perf'),'active',(SELECT count(*) FROM pg_stat_activity WHERE datname='perf' AND state='active'),'idle',(SELECT count(*) FROM pg_stat_activity WHERE datname='perf' AND state='idle'),'idleInTxn',(SELECT count(*) FROM pg_stat_activity WHERE datname='perf' AND state='idle in transaction'),'xactCommit',(SELECT xact_commit FROM pg_stat_database WHERE datname='perf'),'tupReturned',(SELECT tup_returned FROM pg_stat_database WHERE datname='perf'),'dbSizeMb',(SELECT round(pg_database_size('perf')/1048576.0,1)))" >> "$OUT" 2>/dev/null
  sleep "$INTERVAL_SEC"
done
