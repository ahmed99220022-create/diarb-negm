#!/bin/bash
# Controlled staging soak driver. Phases (honest wall-clock):
#  idle-baseline 60s | moderate 30m (auth conc6 + guest conc6)
#  idle 5m | sustained 60m (auth conc15 + guest conc10) | idle 5m
#  repeat-moderate 10m | idle 5m
# Monitor preload samples the API every 5s separately.
cd "$(dirname "$0")"
# Coverage-infra P2-10: never source shell from /var/tmp. Parse only
# the CUST= line as data and validate its charset; token reaches
# load.mjs via PERF_TOKEN env, never argv.
CUST=$(sed -n 's/^\(export \)\?CUST=//p' /var/tmp/perf-run/tokens.sh | head -1 | tr -d "\"'")
case "$CUST" in ''|*[!A-Za-z0-9._-]*) echo "tokens.sh: CUST missing/invalid" >&2; exit 2;; esac
export PERF_TOKEN="$CUST"
OUT=${SOAK_OUT:-/var/tmp/perf-run/soak-phases.jsonl}
gcprobe() { pid=$(cat /var/tmp/perf-run/api-a.pid 2>/dev/null); case "$pid" in ''|*[!0-9]*) echo "gcprobe: bad pid" >&2;; *) grep -aq 'dist/main' "/proc/$pid/cmdline" 2>/dev/null && kill -WINCH "$pid" 2>/dev/null || echo "gcprobe: pid $pid is not the API, not signalling" >&2;; esac; sleep 2; phase "gc-probe-$1"; }
phase() { echo "{\"phase\":\"$1\",\"t\":\"$(date -u +%FT%TZ)\"}" >> "$OUT"; echo "== $1 $(date -u +%FT%TZ)"; }
bench2() { # seconds authConc guestConc label
  phase "$4-start"
  node load.mjs bench --seconds "$1" --conc "$2" --mix vendors,vendors,products,categories,vendor1,health > "/var/tmp/perf-run/soak-$4-auth.json" &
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
