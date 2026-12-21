#!/usr/bin/env bash
# Supply-chain pin + secret scan (2026-12-21, P1-1/P1-3/P1-4/P2-7;
# hardened supply-adv5 P2-2/P1-1). Fails the gate if:
#   1. any GitHub Action (workflows *.yml/*.yaml + composite actions
#      under .github/actions/) is not pinned to a full 40-char hex
#      commit SHA (anchored — any 40 chars no longer passes), or a
#      checkout step lacks persist-credentials: false IN ITS OWN
#      step block (comment lines never count);
#   2. any Docker image in a tracked Dockerfile / compose file /
#      workflow / CircleCI config is not digest-pinned
#      (@sha256:<64 hex>), or uses :latest — files are discovered
#      from git, not a hand-written list;
#   3. a tracked file (or a tracked *.tar.gz's contents) contains a
#      high-confidence leaked-secret pattern (private keys, cloud/
#      GitHub/Slack/Stripe/npm tokens, JWTs). Tripwire only, not a
#      replacement for GitHub secret scanning + push protection
#      (repo settings — see SECURITY.md);
#   4. the vendored OCR assets (frontend/vendor/tesseract-*/) do
#      not match their SHA256SUMS, a Dockerfile node tag drifts
#      from .nvmrc, or frontend/index.html/_headers reference a CDN
#      package@version missing from .github/ci/frontend-cdn-deps.txt
#      (runtime deps npm audit/SBOM/Dependabot cannot see), or the
#      inventory lists a pin that no longer appears (stale).
# Fake CI-only values in the workflow env blocks are documented as
# fake and deliberately do not match these patterns. The JWT arm
# requires a >=27-char signature segment so synthetic test fixtures
# (short fake signatures) do not trip it.
set -u
cd "$(dirname "$0")/../.." || exit 1
fail=0
err() { echo "SUPPLYCHAIN FAIL: $*"; fail=1; }

# Workflow + composite-action files (both extensions).
wf_files=$(git ls-files '.github/workflows/*.yml' '.github/workflows/*.yaml' \
  '.github/actions/*/action.yml' '.github/actions/*/action.yaml')
[ -n "$wf_files" ] || err "no workflow files found (discovery broken)"

# 1a. Actions SHA-pinned: ref must end in @<40 lowercase hex>.
# Local actions (./path) are repo code, reviewed in-tree: allowed.
while IFS= read -r line; do
  [ -n "$line" ] || continue
  ref="${line##*uses: }"
  ref="${ref%% *}"
  ref="${ref%%#*}"
  ref="${ref%\"}"; ref="${ref#\"}"; ref="${ref%\'}"; ref="${ref#\'}"
  case "$ref" in
    ./*) ;; # local composite action in this repo
    *@*)
      sha="${ref##*@}"
      if ! printf '%s' "$sha" | grep -qE '^[0-9a-f]{40}$'; then
        err "action not SHA-pinned (non-hex ref / not 40 hex): $line"
      fi
      ;;
    *) err "action not SHA-pinned: $line" ;;
  esac
done <<EOF
$(printf '%s\n' "$wf_files" | xargs grep -hE '^[[:space:]]*-?[[:space:]]*uses:' 2>/dev/null)
EOF

# 1b. Every checkout step carries persist-credentials: false in its
# own step block. awk: a pending checkout fails when the next step
# (same-or-less indent "- ") or a new job key starts, or at EOF;
# comment lines are ignored entirely.
for f in $wf_files; do
  awk '
    function indent_of(s,   n) { n = 0; while (substr(s, n + 1, 1) == " ") n++; return n }
    /^[[:space:]]*#/ { next }
    pending && /^[[:space:]]*persist-credentials:[[:space:]]*false[[:space:]]*(#.*)?$/ { pending = 0; next }
    /^[[:space:]]*-[[:space:]]/ {
      if (pending && indent_of($0) <= pend_indent) { print FILENAME ": checkout step without persist-credentials: false (line " pend_line ")"; bad = 1; pending = 0 }
    }
    /uses:[[:space:]]*actions\/checkout@/ {
      if (pending) { print FILENAME ": checkout step without persist-credentials: false (line " pend_line ")"; bad = 1 }
      pending = 1; pend_indent = indent_of($0); pend_line = FNR; next
    }
    END {
      if (pending) { print FILENAME ": checkout step without persist-credentials: false (line " pend_line ")"; bad = 1 }
      exit bad
    }
  ' "$f" || fail=1
done

# 2. Docker images digest-pinned, files discovered from git:
# every tracked Dockerfile*/compose file + workflows + CircleCI.
img_files=$(git ls-files | grep -E '(^|/)(Dockerfile[^/]*|[^/]*compose[^/]*\.ya?ml)$' || true)
img_files="$img_files
$wf_files
.circleci/config.yml"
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
  [ -n "$line" ] || continue
  case "$line" in
    *'${{'*|*'<<'*) continue ;; # templated, cannot pin statically
  esac
  if ! printf '%s' "$line" | grep -qE '@sha256:[0-9a-f]{64}([[:space:]]|$)'; then
    err "image not digest-pinned (@sha256:<64hex>): $line"
  fi
  case "$line" in
    *:latest*) err ":latest image forbidden: $line" ;;
  esac
done <<EOF
$(printf '%s\n' "$img_files" | sort -u | xargs grep -hE '^[[:space:]]*-?[[:space:]]*(image:|FROM )' 2>/dev/null | grep -vE '^[[:space:]]*#')
EOF
# docker run/pull with an image argument in tracked shell/YAML.
run_hits=$(git ls-files -z -- '*.sh' '*.yml' '*.yaml' \
  | xargs -0 grep -hE 'docker (run|pull)[[:space:]]' 2>/dev/null \
  | grep -vE '@sha256:[0-9a-f]{64}' || true)
[ -z "$run_hits" ] || err "docker run/pull without digest pin: $run_hits"

# 3. Leaked-secret tripwire over tracked text files (skip binaries,
# the lockfile's integrity hashes, and this script's own patterns).
patterns='-----BEGIN [A-Z ]*PRIVATE KEY-----|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{30,}|gho_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|xox[baprs]-[A-Za-z0-9-]{10,}|sk_live_[A-Za-z0-9]{16,}|rk_live_[A-Za-z0-9]{16,}|AIza[0-9A-Za-z_-]{35}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|npm_[A-Za-z0-9]{36}|sbp_[A-Za-z0-9]{20,}|postgres(ql)?://[^:/@[:space:]]+:[^@[:space:]]{8,}@|redis://[^:/@[:space:]]+:[^@[:space:]]{8,}@'
# Generic quoted-literal assignments + literal Bearer tokens: scanned
# outside test fixtures (specs/e2e carry documented fake credentials;
# the high-confidence patterns above still scan them).
generic_patterns='Bearer[[:space:]]+[A-Za-z0-9._-]{30,}|(password|passwd|secret|api[_-]?key|access[_-]?token)[[:space:]]*[:=][[:space:]]*["'"'"'][A-Za-z0-9+/=_-]{16,}["'"'"']'
# Fake/placeholder values documented in-repo must not trip the
# generic password= pattern; filter hit LINES, not whole files.
allow_re='ci-fake|CHANGE_ME|example|invalid|placeholder|process\.env|\$\{|\$[A-Z_]|getenv|environ|sync: false|aaa\.bbb\.ccc|x-perf|dummy|fake|127\.0\.0\.1|localhost|@host[:/]|@h/|@postgres:|signature|redact|://user:(pass|s3)'
hits=$(git ls-files -z | grep -zvE '\.(png|jpg|jpeg|gif|ico|zip|pdf|woff2?)$' \
  | grep -zvE '^frontend/vendor/' \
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

# 4. Frontend CDN inventory (supply-adv5 P1-1): every jsDelivr /
# unpkg / cdnjs package@version and Google Fonts host referenced by
# the frontend must be listed in frontend-cdn-deps.txt, and every
# listed pin must still appear (no stale inventory).
cdn_inventory=".github/ci/frontend-cdn-deps.txt"
if [ ! -f "$cdn_inventory" ]; then
  err "missing $cdn_inventory"
else
  found=$(grep -rhoE "https://(cdn\.jsdelivr\.net/npm|unpkg\.com|cdnjs\.cloudflare\.com/ajax/libs)/(@[^/\"]+/)?[^/@\"]+@[^/\"' ;)]+" \
      frontend/index.html frontend/_headers 2>/dev/null \
    | sed -E 's#^https://[^/]+/(npm/|ajax/libs/)?##' | sort -u)
  for host in fonts.googleapis.com fonts.gstatic.com; do
    if grep -q "$host" frontend/index.html frontend/_headers 2>/dev/null; then
      found="$found
$host"
    fi
  done
  listed=$(grep -vE '^[[:space:]]*(#|$)' "$cdn_inventory" | sort -u)
  for pin in $found; do
    printf '%s\n' "$listed" | grep -qxF "$pin" \
      || err "frontend CDN dependency not in $cdn_inventory: $pin"
  done
  for pin in $listed; do
    printf '%s\n' "$found" | grep -qxF "$pin" \
      || err "stale entry in $cdn_inventory (not referenced): $pin"
  done
fi

# 5. Vendored frontend assets match their pinned hashes
# (capacity-debt, supply-adv5 P1-1): self-hosted tesseract bytes
# are verified, not trusted — any in-place edit fails the gate.
for sums in frontend/vendor/*/SHA256SUMS; do
  [ -f "$sums" ] || continue
  (cd "$(dirname "$sums")" && sha256sum -c --quiet SHA256SUMS) \
    || err "vendored asset hash mismatch: $sums"
done
ls frontend/vendor/tesseract-*/SHA256SUMS >/dev/null 2>&1 \
  || err "vendored tesseract SHA256SUMS missing (self-hosted OCR unpinned)"

# 6. Node version drift (supply-adv5 P2-8): every Dockerfile node
# tag must name the exact .nvmrc version (digest pin alone hid
# which patch production ran). Dependabot bumps tag+digest
# together; .nvmrc moves in the same reviewed change.
nvmrc=$(tr -d ' \t\r\n' < .nvmrc)
for df in $(git ls-files | grep -E '(^|/)Dockerfile[^/]*$'); do
  grep -hE '^FROM node:' "$df" | while IFS= read -r line; do
    case "$line" in
      "FROM node:${nvmrc}-"*|"FROM node:${nvmrc}@"*|"FROM node:${nvmrc} "*) ;;
      *) echo "SUPPLYCHAIN FAIL: $df node tag drifts from .nvmrc ($nvmrc): $line"; exit 1 ;;
    esac
  done || fail=1
done

# 7. Render must not auto-deploy ahead of CI (P1-7).
grep -q 'autoDeploy: false' render.yaml || err "render.yaml autoDeploy is not false"

if [ "$fail" = 0 ]; then
  echo "supplychain-check: OK (actions SHA-pinned, checkout credentials off, images digest-pinned, no leaked-secret patterns, CDN inventory matches, vendored OCR hashes match, node tag = .nvmrc, render autoDeploy off)"
fi
exit "$fail"
