#!/usr/bin/env bash
# bookings8 proof on an isolated synthetic stack inside a disposable
# Codespace: tsc + sections7/bookings8/bookings7 specs + live HTTP/PG
# races. No production, no real data, no main. Evidence log is pushed
# to a dedicated evidence branch; the Codespace is deleted by caller.
LOG=/tmp/bk8-evidence.log
exec > >(tee -a "$LOG") 2>&1
set +e
echo "=== bk8 proof evidence $(date -u +%FT%TZ) ==="
echo "host=$(hostname) nproc=$(nproc)"
free -h | head -2
git rev-parse HEAD
git branch --show-current
export NVM_DIR="${NVM_DIR:-/usr/local/share/nvm}"
[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"
nvm install 24 && nvm use 24
node -v; npm -v
step() {
  name="$1"; shift
  echo "--- STEP $name start $(date -u +%FT%TZ) ---"
  s=$(date +%s)
  timeout 1800 "$@"; rc=$?
  echo "--- STEP $name exit=$rc duration_s=$(( $(date +%s) - s )) ---"
  return $rc
}
cd backend || exit 1
step npm-ci npm ci --no-audit --no-fund
step tsc npx tsc --noEmit -p tsconfig.json
step jest-specs env TZ=Africa/Cairo NODE_OPTIONS=--experimental-vm-modules \
  npx jest src/sections7-adv7-fix-20261221.spec.ts src/bookings8-adv8.spec.ts \
  src/bookings7-adv7.spec.ts --runInBand --ci
# --- isolated PostgreSQL (synthetic only) ---
step apt-postgres bash -c 'sudo apt-get update -qq && sudo apt-get install -y -qq postgresql'
PGBIN=$(ls -d /usr/lib/postgresql/*/bin | sort -V | tail -1)
echo "PGBIN=$PGBIN"
sudo rm -rf /tmp/bk8pg-data
sudo mkdir -p /tmp/bk8pg-data /tmp/bk8pg-run
sudo chown -R postgres:postgres /tmp/bk8pg-data /tmp/bk8pg-run
sudo chmod 700 /tmp/bk8pg-data
step pg-initdb sudo -u postgres "$PGBIN/initdb" -D /tmp/bk8pg-data -U diarbnegm --auth=trust
step pg-start sudo -u postgres "$PGBIN/pg_ctl" -D /tmp/bk8pg-data -l /tmp/bk8pg-run/pg.log \
  -o "-p 5538 -k /tmp/bk8pg-run -c listen_addresses=127.0.0.1" start
sleep 2
step pg-createdb "$PGBIN/createdb" -h 127.0.0.1 -p 5538 -U diarbnegm bk8proof
# --- boot app (synthetic seed, scheduler off) ---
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
  if curl -s -m 3 http://127.0.0.1:3538/health | head -c 300; then echo; healthy=1; break; fi
  sleep 5
done
echo "app healthy=$healthy pid=$APP_PID"
if [ "$healthy" = "1" ]; then
  step bk8-proof env API_BASE=http://127.0.0.1:3538 PG_PORT=5538 PG_DB=bk8proof \
    node test/bookings8-proof-20261222.cjs
else
  echo "--- STEP bk8-proof SKIPPED app-not-healthy ---"
  tail -40 /tmp/bk8-app.log
fi
kill "$APP_PID" 2>/dev/null
sleep 2
sudo -u postgres "$PGBIN/pg_ctl" -D /tmp/bk8pg-data stop -m fast
echo "=== bk8 proof done $(date -u +%FT%TZ) ==="
cd ..
cp "$LOG" bk8-evidence.log
git config user.name "bk8-proof-codespace"
git config user.email "bk8-proof@users.noreply.github.com"
git checkout -b codespace-bk8-evidence-20261222
git add -f bk8-evidence.log
git commit -m "bk8 proof evidence 2026-12-22 synthetic tsc/specs/HTTP-PG races"
git push origin HEAD:codespace-bk8-evidence-20261222
echo "evidence push exit=$?"
