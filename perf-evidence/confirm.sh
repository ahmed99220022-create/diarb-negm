#!/bin/bash
# Post-restart confirmation cycle (raw monitor/db/bench -> results/,
# which survives VM restarts unlike /var/tmp). The full 30m moderate
# + 60m sustained soak completed 2026-12-13 07:58-09:40Z; a VM
# restart during repeat10 wiped its /var/tmp raw logs, so this
# shorter cycle re-measures plateau slope + idle/GC recovery with
# durable raw evidence: idle60 | warm5 (15/10) | sustained20 (15/10)
# | idle5+GC | repeat-moderate5 (6/6) | idle5+GC.
cd "$(dirname "$0")"; . /var/tmp/perf-run/tokens.sh
R=$PWD/results; OUT=$R/phases-confirm.jsonl; : > "$OUT"
phase() { echo "{\"phase\":\"$1\",\"t\":\"$(date -u +%FT%TZ)\"}" >> "$OUT"; echo "== $1 $(date -u +%FT%TZ)"; }
gcprobe() { kill -WINCH $(cat /var/tmp/perf-run/api-a.pid) 2>/dev/null; sleep 2; phase "gc-probe-$1"; }
bench2() {
  phase "$4-start"
  node load.mjs bench --seconds "$1" --conc "$2" --mix vendors,vendors,products,categories,vendor1,health --token "$CUST" > "$R/confirm-$4-auth.json" &
  local p1=$!
  node load.mjs bench --seconds "$1" --conc "$3" --mix vendors,products,categories,search,health > "$R/confirm-$4-guest.json" &
  local p2=$!; wait $p1 $p2; phase "$4-end"
}
phase idle-baseline-start; sleep 60; phase idle-baseline-end; gcprobe baseline
bench2 300 15 10 warm5
bench2 1200 15 10 sustained20
phase idle-after-sustained-start; sleep 300; phase idle-after-sustained-end; gcprobe after-sustained
bench2 300 6 6 repeat5
phase idle-final-start; sleep 300; phase idle-final-end; gcprobe final
phase confirm-complete
