#!/bin/bash
# Controlled staging soak driver. Phases (honest wall-clock):
#  idle-baseline 60s | moderate 30m (auth conc6 + guest conc6)
#  idle 5m | sustained 60m (auth conc15 + guest conc10) | idle 5m
#  repeat-moderate 10m | idle 5m
# Monitor preload samples the API every 5s separately.
cd "$(dirname "$0")"
. /var/tmp/perf-run/tokens.sh
OUT=${SOAK_OUT:-/var/tmp/perf-run/soak-phases.jsonl}
gcprobe() { kill -WINCH $(cat /var/tmp/perf-run/api-a.pid) 2>/dev/null; sleep 2; phase "gc-probe-$1"; }
phase() { echo "{\"phase\":\"$1\",\"t\":\"$(date -u +%FT%TZ)\"}" >> "$OUT"; echo "== $1 $(date -u +%FT%TZ)"; }
bench2() { # seconds authConc guestConc label
  phase "$4-start"
  node load.mjs bench --seconds "$1" --conc "$2" --mix vendors,vendors,products,categories,vendor1,health --token "$CUST" > "/var/tmp/perf-run/soak-$4-auth.json" &
  local p1=$!
  node load.mjs bench --seconds "$1" --conc "$3" --mix vendors,products,categories,search,health > "/var/tmp/perf-run/soak-$4-guest.json" &
  local p2=$!
  wait $p1 $p2
  phase "$4-end"
  cat "/var/tmp/perf-run/soak-$4-auth.json" "/var/tmp/perf-run/soak-$4-guest.json"
}
phase idle-baseline-start; sleep 60; phase idle-baseline-end; gcprobe baseline
bench2 1800 6 6 moderate30
phase idle-after-moderate-start; sleep 300; phase idle-after-moderate-end; gcprobe after-moderate
bench2 3600 15 10 sustained60
phase idle-after-sustained-start; sleep 300; phase idle-after-sustained-end; gcprobe after-sustained
bench2 600 6 6 repeat10
phase idle-final-start; sleep 300; phase idle-final-end; gcprobe final
phase soak-complete
