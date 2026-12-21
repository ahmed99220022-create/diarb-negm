#!/usr/bin/env bash
# Supply-chain pin + secret scan (2026-12-21, P1-1/P1-3/P1-4/P2-7).
# Fails the gate if:
#   1. any GitHub Action is referenced by a movable tag instead of a
#      full 40-char commit SHA, or a checkout persists credentials;
#   2. any Docker image (Dockerfile FROM, compose image:, CI service /
#      executor image:) is not digest-pinned (@sha256:...), or uses
#      :latest;
#   3. a tracked file contains a high-confidence leaked-secret pattern
#      (private keys, cloud/GitHub/Slack/Stripe tokens). This is a
#      tripwire, not a replacement for GitHub secret scanning + push
#      protection (repo settings — see SECURITY.md).
# Fake CI-only values in the workflow env blocks are documented as
# fake and deliberately do not match these patterns.
set -u
cd "$(dirname "$0")/../.." || exit 1
fail=0
err() { echo "SUPPLYCHAIN FAIL: $*"; fail=1; }

# 1. Actions SHA-pinned + persist-credentials: false on every checkout.
while IFS= read -r line; do
  ref="${line##*uses: }"
  ref="${ref%% *}"
  case "$ref" in
    *@????????????????????????????????????????) ;;
    *) err "action not SHA-pinned: $line" ;;
  esac
done <<EOF
$(grep -hE '^[[:space:]]*-?[[:space:]]*uses:' .github/workflows/*.yml)
EOF
checkouts=$(grep -hc 'actions/checkout@' .github/workflows/*.yml | awk '{s+=$1} END {print s}')
persist=$(grep -hc 'persist-credentials: false' .github/workflows/*.yml | awk '{s+=$1} END {print s}')
[ "$checkouts" = "$persist" ] || err "checkout count $checkouts != persist-credentials:false count $persist"

# 2. Docker images digest-pinned.
img_files=".github/workflows/ci.yml .circleci/config.yml backend/Dockerfile backend/docker-compose.yml hf-space/Dockerfile infra/compose/docker-compose.staging.yml"
while IFS= read -r line; do
  case "$line" in
    *@sha256:*) ;;
    *) err "image not digest-pinned: $line" ;;
  esac
  case "$line" in
    *:latest*) err ":latest image forbidden: $line" ;;
  esac
done <<EOF
$(grep -hE '^[[:space:]]*-?[[:space:]]*(image:|FROM )' $img_files)
EOF

# 3. Leaked-secret tripwire over tracked text files (skip binaries,
# the lockfile's integrity hashes, and this script's own patterns).
patterns='-----BEGIN [A-Z ]*PRIVATE KEY-----|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|xox[baprs]-[A-Za-z0-9-]{10,}|sk_live_[A-Za-z0-9]{16,}|AIza[0-9A-Za-z_-]{35}'
hits=$(git ls-files -z | grep -zvE '\.(png|jpg|jpeg|gif|ico|gz|zip|pdf|woff2?)$' \
  | grep -zvE '^(backend/package-lock\.json|\.github/ci/supplychain-check\.sh)$' \
  | xargs -0 grep -lE "$patterns" 2>/dev/null || true)
if [ -n "$hits" ]; then
  err "possible leaked secret in tracked file(s): $hits"
fi

# 4. Render must not auto-deploy ahead of CI (P1-7).
grep -q 'autoDeploy: false' render.yaml || err "render.yaml autoDeploy is not false"

if [ "$fail" = 0 ]; then
  echo "supplychain-check: OK (actions SHA-pinned, images digest-pinned, no leaked-secret patterns, render autoDeploy off)"
fi
exit "$fail"
