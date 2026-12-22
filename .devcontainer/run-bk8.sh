#!/usr/bin/env bash
# bookings8 proof v2: live HTTP/PG races FIRST, then tsc + specs.
# Evidence log is force-pushed after every step so an idle shutdown
# cannot lose results. Synthetic isolated stack only; no main.
LOG=/tmp/bk8-evidence.log
exec > >(tee -a "$LOG") 2>&1
set +e
echo "=== bk8 proof evidence v2 $(date -u +%FT%TZ) ==="
echo "host=$(hostname) nproc=$(nproc)"
free -h | head -2
git rev-parse HEAD
git branch --show-current
git config user.name "bk8-proof-codespace"
git config user.email "bk8-proof@users.noreply.github.com"
ROOT=$(pwd)
push_evidence() {
  cp "$LOG" "$ROOT/bk8-evidence.log"
  git -C "$ROOT" add -f bk8-evidence.log
  git -C "$ROOT" commit -q -m "bk8 proof evidence 2026-12-22 synthetic (incremental)" \
    && git -C "$ROOT" push -q -f origin HEAD:codespace-bk8-evidence-20261222
  echo "evidence push exit=$? at $(date -u +%FT%TZ)"
}
export NVM_DIR="${NVM_DIR:-/usr/local/share/nvm}"
[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"
nvm install 24 && nvm use 24
node -v; npm -v
step() {
  name="$1"; shift
  echo "--- STEP $name start $(date -u +%FT%TZ) ---"
  s=$(date +%s)
  timeout 900 "$@"; rc=$?
  echo "--- STEP $name exit=$rc duration_s=$(( $(date +%s) - s )) ---"
  push_evidence
  return $rc
}
cd backend || exit 1
step npm-ci npm ci --no-audit --no-fund
# Embedded PostgreSQL binaries via npm (apt-get hung >10min in v1/v2).
step pg-npm npm install --no-save --no-audit --no-fund embedded-postgres
cat > ./bk8-pg.cjs <<'EOF'
const EmbeddedPostgres = require('embedded-postgres').default;
(async () => {
  const pg = new EmbeddedPostgres({
    databaseDir: '/tmp/bk8pg-data', user: 'diarbnegm',
    password: 'synthetic', port: 5538, persistent: true,
  });
  await pg.initialise();
  await pg.start();
  await pg.createDatabase('bk8proof');
  console.log('embedded pg up on 5538');
  setInterval(() => {}, 1 << 30);
})().catch((e) => { console.error('PG FATAL', e); process.exit(1); });
EOF
echo "--- STEP pg-embedded start $(date -u +%FT%TZ) ---"
node ./bk8-pg.cjs > /tmp/bk8-pg.log 2>&1 &
PG_PID=$!
for i in $(seq 1 36); do
  if grep -q 'embedded pg up' /tmp/bk8-pg.log; then break; fi
  sleep 5
done
cat /tmp/bk8-pg.log
echo "pg pid=$PG_PID"
push_evidence
export PORT=3538 DB_HOST=127.0.0.1 DB_PORT=5538 DB_USER=diarbnegm \
  DB_PASSWORD=synthetic DB_NAME=bk8proof SEED=true SCHEDULER_ENABLED=false \
  NODE_ENV=development
export OWNER_PASSWORD="Bk8Owner-$(date +%s)-synthetic!"
export SEED_DEFAULT_PASSWORD="Bk8Seed-$(date +%s)-synthetic!"
export JWT_SECRET="bk8-synthetic-jwt-$(date +%s)-0123456789abcdef0123456789"
echo "--- STEP app-boot start $(date -u +%FT%TZ) ---"
node --max-old-space-size=3072 -r ts-node/register/transpile-only src/main.ts > /tmp/bk8-app.log 2>&1 &
APP_PID=$!
healthy=0
for i in $(seq 1 60); do
  h=$(curl -s -m 3 http://127.0.0.1:3538/health)
  if [ -n "$h" ]; then echo "health: $h"; healthy=1; break; fi
  sleep 5
done
echo "app healthy=$healthy pid=$APP_PID at $(date -u +%FT%TZ)"
push_evidence
if [ "$healthy" = "1" ]; then
  step bk8-proof env API_BASE=http://127.0.0.1:3538 PG_PORT=5538 PG_DB=bk8proof PG_PASSWORD=synthetic \
    node test/bookings8-proof-20261222.cjs
else
  echo "--- STEP bk8-proof SKIPPED app-not-healthy ---"
  tail -40 /tmp/bk8-app.log
  push_evidence
fi
kill "$APP_PID" 2>/dev/null
sleep 2
kill "$PG_PID" 2>/dev/null
step tsc npx tsc --noEmit -p tsconfig.json
step jest-specs env TZ=Africa/Cairo NODE_OPTIONS=--experimental-vm-modules \
  npx jest src/sections7-adv7-fix-20261221.spec.ts src/bookings8-adv8.spec.ts \
  src/bookings7-adv7.spec.ts --runInBand --ci
echo "=== bk8 proof done $(date -u +%FT%TZ) ==="
push_evidence
