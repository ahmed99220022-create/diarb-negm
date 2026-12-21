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
#   4. every Trivy step pins the same Trivy binary version
#      (adv8 P1-1), every docker/buildx build context/-f path in
#      CI, Dockerfiles and tracked shell scripts exists — multi-
#      line and $VAR spellings included (adv8 P0/P1-5, supply-
#      chain9 P2: a deleted hf-space context passed this script),
#      no curl/wget pipe-to-shell in any spelling, apt installs
#      pinned in workflows/CircleCI/Dockerfiles/*.sh, cimg/node
#      tags match .nvmrc, and every continue-on-error step has
#      its own REVIEW-BY in the same step + a SECURITY.md ledger
#      row (adv8 P1-4);
#   5. the vendored OCR assets (frontend/vendor/tesseract-*/) do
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
    *'${{'*|*'<<'*) err "templated image reference cannot be digest-verified statically: $line"; continue ;;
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
allow_re='ci-fake|CHANGE_ME|example\.(com|org|net)|@example|invalid-token|placeholder|process\.env|\$\{|\$[A-Z_]|getenv|environ|sync: false|aaa\.bbb\.ccc|x-perf|dummy|fake|127\.0\.0\.1|localhost|@host[:/]|@h/|@postgres:|signature|redact|://user:(pass|s3)'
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
# Vendored assets (adv8 P1-5): excluded above only because wasm
# blobs false-positive the AKIA/JWT arms; scan them with the
# remaining high-confidence patterns so a real key/token planted
# in vendor/ still fails. Their bytes are also SHA256SUMS-pinned.
vendor_patterns='-----BEGIN [A-Z ]*PRIVATE KEY-----|ghp_[A-Za-z0-9]{30,}|gho_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|xox[baprs]-[A-Za-z0-9-]{10,}|sk_live_[A-Za-z0-9]{16,}|rk_live_[A-Za-z0-9]{16,}|AIza[0-9A-Za-z_-]{35}|npm_[A-Za-z0-9]{36}|sbp_[A-Za-z0-9]{20,}|postgres(ql)?://[^:/@[:space:]]+:[^@[:space:]]{8,}@|redis://[^:/@[:space:]]+:[^@[:space:]]{8,}@'
vhits=$(git ls-files -z -- frontend/vendor | xargs -0 grep -lE -e "$vendor_patterns" 2>/dev/null || true)
[ -z "$vhits" ] || err "possible leaked secret in vendored file(s): $vhits"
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
  # Adv8 P1-5: scan every non-vendor frontend html/js/_headers
  # (sw.js, offline/privacy, tests harnesses included), not just
  # index.html + _headers.
  fe_files=$(git ls-files frontend | grep -v '^frontend/vendor/' | grep -E '\.(html|js)$|_headers$')
  found=$(grep -rhoE "https://(cdn\.jsdelivr\.net/npm|unpkg\.com|cdnjs\.cloudflare\.com/ajax/libs)/(@[^/\"]+/)?[^/@\"]+@[^/\"' ;)]+" \
      $fe_files 2>/dev/null \
    | sed -E 's#^https://[^/]+/(npm/|ajax/libs/)?##' | sort -u)
  for host in fonts.googleapis.com fonts.gstatic.com; do
    if grep -q "$host" $fe_files 2>/dev/null; then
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
  grep -hE '^FROM (--platform=[^[:space:]]+[[:space:]]+)?node:' "$df" | while IFS= read -r line; do
    tag=$(printf '%s' "$line" | sed -E 's/^FROM (--platform=[^[:space:]]+[[:space:]]+)?node:([^@[:space:]]+).*/\2/')
    case "$tag" in
      "${nvmrc}"|"${nvmrc}-"*) ;;
      *) echo "SUPPLYCHAIN FAIL: $df node tag drifts from .nvmrc ($nvmrc): $line"; exit 1 ;;
    esac
  done || fail=1
done
# CircleCI executor node tag must match .nvmrc too (adv8 P2-4:
# Dependabot has no CircleCI ecosystem, drift was invisible).
for tag in $(grep -hoE 'cimg/node:[^@[:space:]]+' .circleci/config.yml | sort -u); do
  [ "$tag" = "cimg/node:${nvmrc}" ] || err "CircleCI $tag drifts from .nvmrc ($nvmrc)"
done

# 7. Render must not auto-deploy ahead of CI (P1-7).
grep -q 'autoDeploy: false' render.yaml || err "render.yaml autoDeploy is not false"

# 8. Adv8 P1-1/P1-5 + supplychain9 P2 (parser limits): Trivy binary
# pinned identically on every Trivy step (whole step block, not a
# fixed -A window); docker/podman build contexts exist — including
# `docker buildx build`, backslash-continued multi-line commands,
# -f/--file paths, and $VAR contexts resolved from a literal
# assignment in the same file (unresolvable/remote/stdin contexts
# fail closed, so a deleted context such as hf-space cannot pass in
# any spelling); no pipe-to-shell / process-substitution /
# download-then-exec in CI, Dockerfiles or tracked shell scripts;
# apt installs pinned in workflows, CircleCI, Dockerfiles AND every
# tracked *.sh; every continue-on-error carries its own REVIEW-BY
# in the same step (proximity, not a file-wide count) and the
# SECURITY.md REVIEW-BY ledger covers them.
#
# Documented parser limits (fail-closed, never silent-pass):
# - Full-line comments are skipped (a commented-out example cannot
#   execute); an INLINE trailing comment mentioning e.g. curl|sh
#   still fails — conservative tripwire, put examples on their own
#   comment line. Quoted strings containing a pipe-to-shell pattern
#   or a shell operator inside a docker/apt argument likewise fail
#   or split conservatively.
# - Docker contexts/-f paths resolve relative to the repo root; a
#   step that cd's elsewhere must still name a root-relative path.
# - Unknown docker/apt flags without "=" fail (they might swallow
#   the context/package); add them to the flag tables deliberately.
# - apt pin = "pkg=version" or a major-versioned package name
#   (postgresql-16, postgresql-client-16). ONE documented exception:
#   CircleCI ensure-tools' python3/curl/tzdata on the digest-pinned
#   executor (exact apt pins rot with the archive; see SECURITY.md
#   Known limits). Any NEW unpinned package anywhere fails.
# - This script itself is excluded from the *.sh scan (it contains
#   the patterns as text); it is the only exclusion.
trivy_report=$(for f in .github/workflows/*.yml .github/workflows/*.yaml; do
  [ -f "$f" ] || continue
  awk -v file="$f" '
    function indent_of(s,   n) { n = 0; while (substr(s, n + 1, 1) == " ") n++; return n }
    /^[[:space:]]*#/ { next }
    inblock && /^[[:space:]]*-[[:space:]]/ && indent_of($0) <= block_indent { inblock = 0 }
    /uses:[[:space:]]*aquasecurity\/trivy-action@/ {
      steps++; inblock = 1; block_indent = indent_of($0); ver = ""; next
    }
    inblock && /^[[:space:]]*version:[[:space:]]*v[0-9]+\.[0-9]+\.[0-9]+/ {
      v = $0; sub(/.*version:[[:space:]]*/, "", v); sub(/[^0-9A-Za-z.].*/, "", v)
      if (ver == "") { ver = v; pinned++ }
      versions[v] = 1
    }
    END {
      printf "%d %d\n", steps, pinned
      for (k in versions) print "VER " k
    }
  ' "$f"
done)
trivy_steps=$(printf '%s\n' "$trivy_report" | awk '$1 ~ /^[0-9]+$/ { s += $1 } END { print s + 0 }')
trivy_pinned=$(printf '%s\n' "$trivy_report" | awk '$1 ~ /^[0-9]+$/ { p += $2 } END { print p + 0 }')
trivy_versions=$(printf '%s\n' "$trivy_report" | sed -n 's/^VER //p' | sort -u)
[ "$trivy_steps" = "$trivy_pinned" ] || err "Trivy steps $trivy_steps but only $trivy_pinned pin a version (adv8 P1-1)"
[ "$(printf '%s\n' "$trivy_versions" | grep -c .)" -le 1 ] || err "Trivy versions diverge across steps: $trivy_versions"

# Files scanned for docker-build / pipe-to-shell / apt patterns.
scan_files=$( { printf '%s\n' "$wf_files"; echo .circleci/config.yml; \
  git ls-files '*.sh' | grep -v '^\.github/ci/supplychain-check\.sh$'; \
  git ls-files | grep -E '(^|/)Dockerfile[^/]*$'; } | sort -u )
for f in $scan_files; do
  [ -f "$f" ] || continue
  scan_out=$(awk -v file="$f" '
    function fail(msg) { print "FAIL\t" msg " (" file ":" startline ")" }
    function stripq(s) { gsub(/^["\x27]|["\x27]$/, "", s); return s }
    function tokenize(seg, tok,   n, i, c, cur, q) {
      n = 0; cur = ""; q = ""
      for (i = 1; i <= length(seg); i++) {
        c = substr(seg, i, 1)
        if (q != "") { if (c == q) q = ""; else cur = cur c; continue }
        if (c == "\"" || c == "\x27") { q = c; continue }
        if (c == " " || c == "\t") { if (cur != "") { tok[++n] = cur; cur = "" } continue }
        cur = cur c
      }
      if (cur != "") tok[++n] = cur
      return n
    }
    function resolve_var(tok,   name) {
      name = tok; sub(/^\$\{/, "", name); sub(/^\$/, "", name); sub(/\}$/, "", name)
      if (name in assign) return assign[name]
      return ""
    }
    function check_path(path, what,   v) {
      sub(/\)$/, "", path)
      if (path == "-" || path ~ /:\/\// || path ~ /^git@/ || path ~ /\$\(/ || path ~ /`/) {
        fail(what " is remote/stdin/computed and cannot be verified: " path); return
      }
      if (path ~ /^\$/) {
        v = resolve_var(path)
        if (v == "") { fail(what " uses an unresolvable variable (no literal assignment in file): " path); return }
        path = v
      } else if (path ~ /\$/) {
        fail(what " contains a variable and cannot be verified: " path); return
      }
      print "CTX\t" path "\t" what "\t" file ":" startline
    }
    function check_pkg(pkg,   base, v, m, parts, j) {
      sub(/\)$/, "", pkg); sub(/;$/, "", pkg)
      if (pkg == "") return
      if (pkg ~ /\$\(/ || pkg ~ /`/) { fail("apt package computed by command substitution, unverifiable: " pkg); return }
      if (pkg ~ /^\$/) {
        v = resolve_var(pkg)
        if (v == "") { fail("apt package variable unresolvable (no literal assignment in file): " pkg); return }
        m = split(v, parts, /[[:space:]]+/)
        for (j = 1; j <= m; j++) check_pkg(parts[j])
        return
      }
      if (pkg ~ /\$/) { fail("apt package contains a variable, unverifiable: " pkg); return }
      if (pkg ~ /=/) return
      base = pkg; sub(/:[a-z0-9]+$/, "", base); sub(/\/[a-z]+$/, "", base)
      if (base ~ /-[0-9]+$/) return
      if (file == ".circleci/config.yml" && (base == "python3" || base == "curl" || base == "tzdata")) return
      fail("apt install without version pin: " pkg)
    }
    function parse_docker(tok, n, i,   j, t, ctx, nctx) {
      j = i + 1
      while (j <= n && tok[j] ~ /^-/) {
        t = tok[j]
        if (t ~ /^--(context|host|config|log-level)=/ || t ~ /^-H/) { j++; continue }
        if (t == "--context" || t == "--host" || t == "-H" || t == "--config" || t == "--log-level" || t == "-l") { j += 2; continue }
        if (t == "--debug" || t == "-D" || t ~ /^--tls/) { j++; continue }
        fail("unparseable docker global flag (fail-closed): " t); return
      }
      if (j > n) return
      if (tok[j] == "buildx") {
        j++
        while (j <= n && tok[j] ~ /^-/) {
          if (tok[j] == "--builder") { j += 2; continue }
          if (tok[j] ~ /^--builder=/) { j++; continue }
          fail("unparseable docker buildx flag (fail-closed): " tok[j]); return
        }
        if (j > n || tok[j] != "build") return
        j++
      } else if (tok[j] == "build") {
        j++
      } else return
      ctx = ""; nctx = 0
      while (j <= n) {
        t = tok[j]; sub(/\)$/, "", t)
        if (t == "#" || t ~ /^>/) break
        if (t == "-f" || t == "--file") { if (j + 1 <= n) check_path(tok[j + 1], "docker build -f path"); j += 2; continue }
        if (t ~ /^--file=/) { sub(/^--file=/, "", t); check_path(t, "docker build -f path"); j++; continue }
        if (t ~ /^-f./) { sub(/^-f/, "", t); check_path(t, "docker build -f path"); j++; continue }
        if (t ~ /^--[a-z-]+=/ || t ~ /^-[a-zA-Z]=/) { j++; continue }
        if (t ~ /^--(tag|build-arg|target|platform|cache-from|cache-to|output|label|network|add-host|secret|ssh|progress|builder|iidfile|metadata-file|provenance|sbom|attest|annotation|call|build-context|shm-size|memory|cpus|isolation|ulimit|dns|extra-host|group-add|cap-add|cap-drop|device|env|volume|mount|tmpfs|workdir|user|entrypoint|hostname|name|pull-policy|rootfs)$/) { j += 2; continue }
        if (t ~ /^-[to]$/) { j += 2; continue }
        if (t ~ /^--(pull|push|load|no-cache|quiet|rm|squash|compress|disable-content-trust|check|help)$/ || t == "-q" || t == "-D") { j++; continue }
        if (t ~ /^-/) { fail("unparseable docker build flag (fail-closed, may swallow context): " t); return }
        ctx = t; nctx++; j++
      }
      if (nctx == 0) { fail("docker build without a verifiable context on the command line"); return }
      if (nctx > 1) { fail("docker build with multiple positional contexts (unparseable)"); return }
      check_path(ctx, "docker build context")
    }
    function parse_apt(tok, n, i,   j, t, m, parts, k) {
      j = i + 1
      while (j <= n && tok[j] != "install") {
        t = tok[j]
        if (t == "-o" || t == "--option" || t == "-t" || t == "--target-release" || t == "-c" || t == "--config-file") { j += 2; continue }
        if (t ~ /^-/) { j++; continue }
        return
      }
      if (j > n) return
      j++
      while (j <= n) {
        t = tok[j]
        if (t == "#" || t ~ /^>/ || t ~ /^[0-9]>/) break
        if (t == "<<") {
          if (tok[j + 1] ~ /parameters\.packages/) {
            if (circle_pkgs == "") fail("CircleCI << parameters.packages >> with no packages: values found to verify")
            m = split(circle_pkgs, parts, /[[:space:]]+/)
            for (k = 1; k <= m; k++) check_pkg(parts[k])
          } else {
            fail("apt install with unverifiable templated packages: << " tok[j + 1] " >>")
          }
          j += 3; continue
        }
        if (t ~ /^<<.*>>$/) {
          if (t ~ /parameters\.packages/) {
            m = split(circle_pkgs, parts, /[[:space:]]+/)
            for (k = 1; k <= m; k++) check_pkg(parts[k])
          } else fail("apt install with unverifiable templated packages: " t)
          j++; continue
        }
        if (t == "-o" || t == "--option" || t == "-t" || t == "--target-release" || t == "-c" || t == "--config-file") { j += 2; continue }
        if (t ~ /^--(no-install-recommends|no-install-suggests|yes|assume-yes|quiet|fix-broken|allow-downgrades|allow-remove-essential|allow-change-held-packages|reinstall|simulate|dry-run|download-only|ignore-missing|fix-missing|show-progress|verbose-versions)$/ || t ~ /^-[yqfs]+$/) { j++; continue }
        if (t ~ /^-/) { fail("unparseable apt install flag (fail-closed): " t); return }
        check_pkg(t); j++
      }
    }
    function scan_line(line,   seg, nseg, segs, s, tok, n, i, t, dl, d) {
      if (line ~ /^[[:space:]]*#/) return
      if (file ~ /\.ya?ml$/ && line ~ /^[[:space:]]*-?[[:space:]]*name:/) return
      # pipe-to-shell family (raw line, before segment splitting)
      if (line ~ /(curl|wget)[^#]*\|[[:space:]]*(sudo[[:space:]]+(-[a-zA-Z]+[[:space:]]+)*)?(env[[:space:]]+([A-Za-z_][A-Za-z0-9_]*=[^[:space:]]*[[:space:]]+)*)?(sh|bash|dash|zsh)([[:space:]]|$|[^a-zA-Z0-9_-])/)
        fail("curl/wget pipe-to-shell in CI: " line)
      if (line ~ /(^|[^a-zA-Z0-9_-])(sh|bash|dash|zsh|source|\.)[[:space:]]+<?[[:space:]]*<\([[:space:]]*(curl|wget)([[:space:]]|$)/)
        fail("curl/wget pipe-to-shell in CI (process substitution): " line)
      if (line ~ /(eval|sh|bash|dash|zsh)[^#]*(\$\(|`)[[:space:]]*(curl|wget)([[:space:]]|$)/)
        fail("curl/wget pipe-to-shell in CI (command substitution into shell): " line)
      # download-then-exec: remember files curl/wget write, fail if
      # this or a later line executes one of them.
      dl = ""
      if (match(line, /(curl|wget)[^#]*[[:space:]](-o|--output|-O)[[:space:]=]+[^[:space:];&|]+/)) {
        dl = substr(line, RSTART, RLENGTH); sub(/.*(-o|--output|-O)[[:space:]=]+/, "", dl)
      } else if (match(line, /(curl|wget)[^#]*>[[:space:]]*[^[:space:];&|]+/)) {
        dl = substr(line, RSTART, RLENGTH); sub(/.*>[[:space:]]*/, "", dl)
      }
      if (dl != "") { sub(/.*\//, "", dl); sub(/["\x27)]$/, "", dl); if (dl != "" && dl != "-") downloaded[dl] = 1 }
      for (d in downloaded) {
        if (line ~ ("(^|[^a-zA-Z0-9_/-])(sh|bash|dash|zsh|source|\\.|chmod[[:space:]]+\\+x)[[:space:]]+([^[:space:]]*/)?" d "([[:space:]]|$)") \
            || line ~ ("^[[:space:]]*([^[:space:]]*/)?" d "([[:space:]]|$)"))
          fail("curl/wget pipe-to-shell in CI (download-then-exec of " d "): " line)
      }
      # docker build / apt install per shell segment
      seg = line; gsub(/&&|\|\||;|\|/, "\n", seg)
      nseg = split(seg, segs, /\n/)
      for (s = 1; s <= nseg; s++) {
        n = tokenize(segs[s], tok)
        for (i = 1; i <= n; i++) {
          t = tok[i]; sub(/^\(+/, "", t)
          if (t == "docker" || t == "podman" || t ~ /\/(docker|podman)$/) parse_docker(tok, n, i)
          else if (t == "apt-get" || t == "apt") parse_apt(tok, n, i)
        }
      }
    }
    FNR == 1 { pass++; buf = "" }
    pass == 1 {
      line = $0
      if (match(line, /^[[:space:]]*(export[[:space:]]+)?[A-Za-z_][A-Za-z0-9_]*="[^"]*"/) \
          || match(line, /^[[:space:]]*(export[[:space:]]+)?[A-Za-z_][A-Za-z0-9_]*=\x27[^\x27]*\x27/)) {
        a = substr(line, RSTART, RLENGTH); sub(/^[[:space:]]*(export[[:space:]]+)?/, "", a)
        eq = index(a, "="); name = substr(a, 1, eq - 1); val = stripq(substr(a, eq + 1))
        if (val !~ /\$|`|<</) assign[name] = val
      } else if (match(line, /^[[:space:]]*(export[[:space:]]+)?[A-Za-z_][A-Za-z0-9_]*=[^[:space:]#]+/)) {
        a = substr(line, RSTART, RLENGTH); sub(/^[[:space:]]*(export[[:space:]]+)?/, "", a)
        eq = index(a, "="); name = substr(a, 1, eq - 1); val = stripq(substr(a, eq + 1))
        if (val !~ /\$|`|<</) assign[name] = val
      } else if (match(line, /^[[:space:]]*[A-Za-z_][A-Za-z0-9_]*:[[:space:]]+[^[:space:]#]+[[:space:]]*$/)) {
        a = line; sub(/^[[:space:]]*/, "", a); sub(/[[:space:]]*$/, "", a)
        colon = index(a, ":"); name = substr(a, 1, colon - 1)
        val = substr(a, colon + 1); sub(/^[[:space:]]+/, "", val); val = stripq(val)
        if (val !~ /\$|`|<</) assign[name] = val
      }
      if (match(line, /packages:[[:space:]]*\x27[^\x27]*\x27/) || match(line, /packages:[[:space:]]*"[^"]*"/)) {
        a = substr(line, RSTART, RLENGTH); sub(/packages:[[:space:]]*/, "", a)
        circle_pkgs = circle_pkgs " " stripq(a)
      }
      if (line ~ /^[[:space:]]*packages:[[:space:]]*$/) want_default = 1
      else if (want_default && match(line, /default:[[:space:]]*\x27[^\x27]*\x27/)) {
        a = substr(line, RSTART, RLENGTH); sub(/default:[[:space:]]*/, "", a)
        circle_pkgs = circle_pkgs " " stripq(a); want_default = 0
      }
      next
    }
    {
      if (buf == "") startline = FNR
      line = $0; sub(/[[:space:]]+$/, "", line)
      if (line ~ /\\$/) { sub(/\\$/, "", line); buf = buf line " "; next }
      scan_line(buf line); buf = ""
    }
    END { if (buf != "") scan_line(buf) }
  ' "$f" "$f")
  scan_msgs=$(printf '%s\n' "$scan_out" | while IFS="$(printf '\t')" read -r kind a b c; do
    case "$kind" in
      FAIL) echo "SUPPLYCHAIN FAIL: $a" ;;
      CTX) [ -e "$a" ] || echo "SUPPLYCHAIN FAIL: $b does not exist: $a (adv8 P0 class) [$c]" ;;
    esac
  done)
  if [ -n "$scan_msgs" ]; then printf '%s\n' "$scan_msgs"; fail=1; fi
done

# REVIEW-BY proximity (adv8 P1-4, supplychain9): every
# continue-on-error must have its OWN REVIEW-BY comment in the
# comment block directly above its step (or inside the step before
# the coe line, or directly above its job for a job-level coe).
# Deleting one and adding another elsewhere keeps the count but
# fails here. SECURITY.md must carry the literal REVIEW-BY ledger
# with at least as many dated rows as there are coe steps.
coe_total=0
for f in $wf_files .circleci/config.yml; do
  [ -f "$f" ] || continue
  review_out=$(awk -v file="$f" '
    function indent_of(s,   n) { n = 0; while (substr(s, n + 1, 1) == " ") n++; return n }
    /^[[:space:]]*#/ {
      if ($0 ~ /REVIEW-BY[[:space:]]+[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]/) {
        # Comment deeper than the step dash is inside the step;
        # at step indent it belongs to the NEXT step (pending).
        if (in_step && indent_of($0) > step_indent) step_review = 1; else pending = 1
      }
      next
    }
    /^[[:space:]]*$/ { next }
    /^[[:space:]]*-[[:space:]]+[A-Za-z]/ && indent_of($0) <= 8 {
      in_step = 1; step_indent = indent_of($0); step_review = pending; pending = 0; next
    }
    /^  [A-Za-z0-9_-]+:[[:space:]]*$/ {
      in_step = 0; job_review = pending; pending = 0; step_review = 0; next
    }
    /continue-on-error:[[:space:]]*true/ {
      coe++
      if (step_review) { step_review = 0 }
      else if (job_review && indent_of($0) <= 4) { job_review = 0 }
      else if (pending) { pending = 0 }
      else print "FAIL\tcontinue-on-error without its own REVIEW-BY in the same step/job (" file ":" FNR ") (adv8 P1-4)"
      next
    }
    { pending = 0 }
    END { print "COE\t" coe + 0 }
  ' "$f")
  review_msgs=$(printf '%s\n' "$review_out" | sed -n 's/^FAIL\t//p' | sed 's/^/SUPPLYCHAIN FAIL: /')
  if [ -n "$review_msgs" ]; then printf '%s\n' "$review_msgs"; fail=1; fi
  coe_total=$((coe_total + $(printf '%s\n' "$review_out" | sed -n 's/^COE\t//p')))
done
if ! grep -qE '^\|.*REVIEW-BY.*\|[[:space:]]*$' SECURITY.md; then
  err "SECURITY.md report-only ledger lacks the literal REVIEW-BY marker (adv8 P1-4)"
else
  ledger_rows=$(grep -cE '^\|.*\|[[:space:]]*[0-9]{4}-[0-9]{2}-[0-9]{2}[[:space:]]*\|[[:space:]]*$' SECURITY.md || true)
  [ "$ledger_rows" -ge "$coe_total" ] || err "SECURITY.md REVIEW-BY ledger rows ($ledger_rows) fewer than continue-on-error steps ($coe_total) (adv8 P1-4)"
fi

if [ "$fail" = 0 ]; then
  echo "supplychain-check: OK (actions SHA-pinned, checkout credentials off, images digest-pinned, Trivy version pinned, docker/buildx contexts exist, no pipe-to-shell/download-exec, apt pinned in CI/Dockerfiles/scripts, no leaked-secret patterns, CDN inventory matches, vendored OCR hashes match, node/cimg tags = .nvmrc, per-step REVIEW-BY + ledger, render autoDeploy off)"
fi
exit "$fail"
