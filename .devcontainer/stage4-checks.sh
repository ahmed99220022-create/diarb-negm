#!/usr/bin/env bash
# Stage4 candidate heavy checks inside a disposable Codespace.
# Synthetic only: fake CI credentials, loopback Postgres containers,
# no production, no real secrets, main untouched. Evidence log is
# pushed to a disposable evidence branch at the end, pass or fail.
set +e
ROOT="$(pwd)"
LOG=/tmp/stage4-evidence.log
: > "$LOG"
exec > >(tee -a "$LOG") 2>&1
echo "=== stage4 codespace evidence start $(date -u +%FT%TZ) ==="
echo "host=$(hostname) nproc=$(nproc)"
free -h | head -n 2
df -h . | tail -n 1
git rev-parse HEAD
git branch --show-current
RESULTS=""
step() {
  local name="$1" cap="$2"; shift 2
  echo "--- STEP $name start $(date -u +%FT%TZ) cap_s=$cap ---"
  local t0 t1 rc
  t0=$(date +%s)
  timeout "$cap" "$@"; rc=$?
  t1=$(date +%s)
  echo "--- STEP $name exit=$rc duration_s=$((t1-t0)) end $(date -u +%FT%TZ) ---"
  RESULTS="$RESULTS
$name exit=$rc duration_s=$((t1-t0))"
  return $rc
}

push_evidence() {
  local tag="$1"
  echo "--- push evidence ($tag) $(date -u +%FT%TZ) ---"
  cp "$LOG" "$ROOT/codespace-stage4-evidence.log"
  git -C "$ROOT" config user.name "codespace-stage4-check"
  git -C "$ROOT" config user.email "codespace-stage4-check@users.noreply.github.com"
  git -C "$ROOT" checkout -B codespace-stage4-evidence-20261222 >/dev/null 2>&1
  git -C "$ROOT" add -f codespace-stage4-evidence.log
  git -C "$ROOT" commit -m "codespace stage4 262b790d evidence $tag" >/dev/null 2>&1
  git -C "$ROOT" push -f origin HEAD:codespace-stage4-evidence-20261222 2>&1 | tail -n 2
  echo "evidence push ($tag) exit=${PIPESTATUS[0]}"
  git -C "$ROOT" checkout codespace-stage4-262b790d-20261222 >/dev/null 2>&1
}
# Node 24 is mandatory for this repo (engines 24.x; Node 22 breaks Jest ESM).
export NVM_DIR="${NVM_DIR:-/usr/local/share/nvm}"
[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"
step node24-install 600 nvm install 24.24.0
nvm use 24.24.0
node -v; npm -v
step supplychain-secret-scan 300 bash .github/ci/supplychain-check.sh
cd backend || exit 1
step npm-ci 900 npm ci --ignore-scripts --no-audit --no-fund
step npm-rebuild-native 300 npm rebuild bcrypt @parcel/watcher
step lint 600 npm run lint
step tsc-noemit 600 npx tsc --noEmit -p tsconfig.json
step jest-unit-full 900 npm test -- --ci
step backend-build 600 npm run build
cd "$ROOT" && push_evidence after-unit-build && cd backend
cd "$ROOT" || exit 1
# --- e2e partial (targeted stage4 areas; rest NOT RUN by design) ---
echo "--- E2E PARTIAL setup $(date -u +%FT%TZ) ---"
sudo apt-get update -qq && sudo apt-get install -y -qq --no-install-recommends postgresql-client python3 curl >/tmp/apt.log 2>&1
echo "apt exit=$? psql=$(command -v psql || echo MISSING) python3=$(command -v python3 || echo MISSING)"
PGIMG="postgres:16@sha256:ecbbbb0453093dc78b6b392958709fe7a7c631c1e860f0123ef4938c2c5246ea"
docker version --format 'docker server {{.Server.Version}}' 2>&1 | head -n 2
docker rm -f dn-pg-main dn-pg-trans >/dev/null 2>&1
docker run -d --name dn-pg-main -e POSTGRES_USER=diarbnegm -e POSTGRES_PASSWORD=ci-fake-pg-password -e POSTGRES_DB=postgres -p 127.0.0.1:5432:5432 "$PGIMG" >/dev/null
echo "pg-main start exit=$?"
docker run -d --name dn-pg-trans -e POSTGRES_USER=diarbnegm -e POSTGRES_PASSWORD=ci-fake-pg-password -e POSTGRES_DB=postgres -p 127.0.0.1:55432:5432 "$PGIMG" >/dev/null
echo "pg-trans start exit=$?"
export PGPASSWORD=ci-fake-pg-password
for port in 5432 55432; do
  ok=0
  for i in $(seq 1 45); do
    if psql -h 127.0.0.1 -p "$port" -U diarbnegm -d postgres -tAc 'select 1' >/dev/null 2>&1; then ok=1; break; fi
    sleep 2
  done
  echo "pg port $port ready=$ok"
done
keys="$(cd backend && node -e "const k=require('web-push').generateVAPIDKeys();console.log(k.publicKey);console.log(k.privateKey)")"
export VAPID_PUBLIC_KEY="$(printf '%s\n' "$keys" | sed -n 1p)"
export VAPID_PRIVATE_KEY="$(printf '%s\n' "$keys" | sed -n 2p)"
echo "vapid throwaway generated: public_len=${#VAPID_PUBLIC_KEY} private_set=$([ -n "$VAPID_PRIVATE_KEY" ] && echo yes || echo no)"
export DB_HOST=127.0.0.1 DB_PORT=5432 DB_USER=diarbnegm DB_PASSWORD=ci-fake-pg-password
export TRANSLATION_DB_HOST=127.0.0.1 TRANSLATION_DB_PORT=55432 TRANSLATION_DB_USER=diarbnegm
export CI_LOG_DIR=/tmp/dn-ci-logs
export ONLY_SUITE="unified-login,fix-refund-loop,reports-money-wallet-verify,platform-backup,receipt-antifraud,translation-lifecycle-integration,security-finish"
echo "ONLY_SUITE=$ONLY_SUITE (PARTIAL e2e, security-finish forced last by harness; all other e2e suites NOT RUN)"
step jest-e2e-partial 1200 bash .github/ci/run-e2e.sh 0 1
echo "--- e2e results tsv ---"
cat "$CI_LOG_DIR/results-shard0.tsv" 2>/dev/null || echo "no results tsv"
echo "--- e2e summary ---"
cat "$CI_LOG_DIR/e2e-summary-shard0.txt" 2>/dev/null || echo "no e2e summary"
echo "--- e2e suite Tests lines ---"
for f in "$CI_LOG_DIR"/*.log; do
  [ -f "$f" ] || continue
  line="$(grep -E '^Tests:' "$f" | tail -n 1)"
  [ -n "$line" ] && echo "$(basename "$f"): $line"
done
echo "=== STEP SUMMARY ==="
printf '%s\n' "$RESULTS"
echo "=== stage4 codespace evidence end $(date -u +%FT%TZ) ==="
# Push final evidence log (always, pass or fail).
push_evidence final
echo "=== done $(date -u +%FT%TZ) ==="
