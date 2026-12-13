#!/bin/bash
# Staging DB sampler: connections by state + cumulative txns/tuples
# every 30s -> JSONL. Usage: db-sampler.sh <outfile> (runs till killed)
PSQL="env LD_LIBRARY_PATH=/var/tmp/pg-perf/lib /var/tmp/pg-perf/bin/psql -h 127.0.0.1 -p 5541 -U diarbnegm -d perf -At"
while true; do
  $PSQL -c "SELECT json_build_object('t',to_char(now() AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'),'conns',(SELECT count(*) FROM pg_stat_activity WHERE datname='perf'),'active',(SELECT count(*) FROM pg_stat_activity WHERE datname='perf' AND state='active'),'idle',(SELECT count(*) FROM pg_stat_activity WHERE datname='perf' AND state='idle'),'idleInTxn',(SELECT count(*) FROM pg_stat_activity WHERE datname='perf' AND state='idle in transaction'),'xactCommit',(SELECT xact_commit FROM pg_stat_database WHERE datname='perf'),'tupReturned',(SELECT tup_returned FROM pg_stat_database WHERE datname='perf'),'dbSizeMb',(SELECT round(pg_database_size('perf')/1048576.0,1)))" >> "$1" 2>/dev/null
  sleep 30
done
