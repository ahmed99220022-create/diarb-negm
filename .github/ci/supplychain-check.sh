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
  ref="${ref%%#*}"
  case "$ref" in
    ./*) ;; # local composite action in this repo
    *@*)
      sha="${ref##*@}"
      case "$sha" in
        *[!0-9a-f]*|'') err "action not SHA-pinned (non-hex ref): $line" ;;
        ????????????????????????????????????????) ;;
        *) err "action not SHA-pinned (ref not 40 hex): $line" ;;
      esac ;;
    *) err "action not SHA-pinned: $line" ;;
  esac
done <<EOF
$(grep -hE '^[[:space:]]*-?[[:space:]]*uses:' .github/workflows/*.yml)
EOF
# Per-checkout persist-credentials (coverage-infra P1-5): each
# checkout step's own block (until the next step) must carry
# persist-credentials: false — a comment or another step's line
# must not compensate for a missing one.
for wf in .github/workflows/*.yml; do
  awk '
    /^[[:space:]]*-[[:space:]]+(name:|uses:)/ {
      if (incheckout && !persist) { print FILENAME": checkout step without persist-credentials: false"; bad=1 }
      incheckout=0; persist=0
    }
    /uses:[[:space:]]*actions\/checkout@/ { incheckout=1 }
    incheckout && /persist-credentials:[[:space:]]*false/ { persist=1 }
    END { if (incheckout && !persist) { print FILENAME": checkout step without persist-credentials: false"; bad=1 } exit bad }
  ' "$wf" || err "persist-credentials missing on a checkout in $wf"
done

# 2. Docker images digest-pinned.
# Discover image-bearing files instead of a fixed list
# (coverage-infra P1-5): any tracked Dockerfile*/compose/workflow/
# CircleCI config is scanned, so a new one cannot slip the digest
# check. node_modules and docs prose are not image definitions.
img_files=$(git ls-files | grep -E '(^|/)(Dockerfile[^/]*|docker-compose[^/]*\.ya?ml|compose[^/]*\.ya?ml)$|^\.github/workflows/[^/]+\.ya?ml$|^\.circleci/config\.yml$' | tr '\n' ' ')
[ -n "$img_files" ] || err "no image-bearing files discovered (discovery broken?)"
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
patterns='-----BEGIN [A-Z ]*PRIVATE KEY-----|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{30,}|gho_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|xox[baprs]-[A-Za-z0-9-]{10,}|sk_live_[A-Za-z0-9]{16,}|rk_live_[A-Za-z0-9]{16,}|AIza[0-9A-Za-z_-]{35}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|sbp_[A-Za-z0-9]{20,}|postgres(ql)?://[^:/@[:space:]]+:[^@[:space:]]{8,}@|redis://[^:/@[:space:]]+:[^@[:space:]]{8,}@'
# Generic quoted-literal assignments + literal Bearer tokens: scanned
# outside test fixtures (specs/e2e carry documented fake credentials;
# the high-confidence patterns above still scan them).
generic_patterns='Bearer[[:space:]]+[A-Za-z0-9._-]{30,}|(password|passwd|secret|api[_-]?key|access[_-]?token)[[:space:]]*[:=][[:space:]]*["'"'"'][A-Za-z0-9+/=_-]{16,}["'"'"']'
# Fake/placeholder values documented in-repo must not trip the
# generic password= pattern; filter hit LINES, not whole files.
allow_re='ci-fake|CHANGE_ME|example|invalid|placeholder|process\.env|\$\{|\$[A-Z_]|getenv|environ|sync: false|aaa\.bbb\.ccc|x-perf|dummy|fake|127\.0\.0\.1|localhost|@host[:/]|@h/|@postgres:|signature|redact|://user:(pass|s3)'
hits=$(git ls-files -z | grep -zvE '\.(png|jpg|jpeg|gif|ico|zip|pdf|woff2?)$' \
  | grep -zvE '^(backend/package-lock\.json|\.github/ci/supplychain-check\.sh)$' \
  | xargs -0 grep -lE -e "$patterns" 2>/dev/null || true)
real_hits=""
for h in $hits; do
  if grep -E -e "$patterns" "$h" 2>/dev/null | grep -vqE "$allow_re"; then
    real_hits="$real_hits $h"
  fi
done
if [ -n "$real_hits" ]; then
  err "possible leaked secret in tracked file(s):$real_hits"
fi
ghits=$(git ls-files -z | grep -zvE '\.(png|jpg|jpeg|gif|ico|zip|pdf|woff2?|gz)$' \
  | grep -zvE '^(backend/package-lock\.json|\.github/ci/supplychain-check\.sh)$' \
  | grep -zvE '\.spec\.ts$|^backend/test/' \
  | xargs -0 grep -lE -e "$generic_patterns" 2>/dev/null || true)
for h in $ghits; do
  if grep -E -e "$generic_patterns" "$h" 2>/dev/null | grep -vqE "$allow_re"; then
    err "possible leaked secret (generic pattern) in tracked file: $h"
  fi
done
# Tracked archives are scanned too (coverage-infra P1-5): the
# hf-space tarball previously escaped via the *.gz exclusion.
# List members and grep their text in-stream; never extract to disk.
for arc in $(git ls-files | grep -E '\.(tar\.gz|tgz)$'); do
  if tar -xzOf "$arc" 2>/dev/null | grep -aqE -e "$patterns"; then
    if tar -xzOf "$arc" 2>/dev/null | grep -aE -e "$patterns" -e "$generic_patterns" | grep -qvE "$allow_re"; then
      err "possible leaked secret inside tracked archive: $arc"
    fi
  fi
done

# 4. Render must not auto-deploy ahead of CI (P1-7).
grep -q 'autoDeploy: false' render.yaml || err "render.yaml autoDeploy is not false"

if [ "$fail" = 0 ]; then
  echo "supplychain-check: OK (actions SHA-pinned, images digest-pinned, no leaked-secret patterns, render autoDeploy off)"
fi
exit "$fail"
