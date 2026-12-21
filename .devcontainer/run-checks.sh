#!/bin/bash
# bookings7-proof2 external checks (synthetic only, disposable branch).
# Evidence log pushed to codespace-bk7p2-evidence-20261222 at the end.
exec > >(tee -a /tmp/bk7p2-evidence.log) 2>&1
set -u
cd "$(dirname "$0")/.." || exit 1
echo "== bk7p2 external checks $(date -u) HEAD=$(git rev-parse HEAD)"
export NVM_DIR="$HOME/.nvm"
[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"
nvm install 24 >/dev/null 2>&1; nvm use 24
echo "node $(node -v) cores=$(nproc)"; free -m | head -2
cd backend
echo "== npm ci"; npm ci --no-audit --no-fund 2>&1 | tail -2; echo "npm-ci exit=${PIPESTATUS[0]}"
echo "== lint"; timeout 900 npm run lint 2>&1 | tail -15; echo "lint exit=${PIPESTATUS[0]}"
echo "== build"; timeout 600 npm run build 2>&1 | tail -10; echo "build exit=${PIPESTATUS[0]}"
echo "== unit adv7+capacity-extra"
TZ=Africa/Cairo NODE_OPTIONS=--experimental-vm-modules timeout 600 npx jest src/bookings7-adv7.spec.ts src/capacity-extra.spec.ts --maxWorkers=2 2>&1 | tail -15
echo "unit exit=${PIPESTATUS[0]}"
cd ..
echo "== install postgres"
if sudo apt-get update -qq >/dev/null 2>&1 && sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq postgresql postgresql-contrib >/dev/null 2>&1; then
  echo "postgres installed: $(ls /usr/lib/postgresql/)"
  PGBIN=$(ls -d /usr/lib/postgresql/*/bin | head -1)
  export PATH="$PGBIN:$PATH"
  mkdir -p /tmp/bk7p2-pgdata /tmp/bk7p2-pgrun
  "$PGBIN/initdb" -D /tmp/bk7p2-pgdata -U diarbnegm --auth=trust >/dev/null 2>&1
  "$PGBIN/pg_ctl" -D /tmp/bk7p2-pgdata -l /tmp/bk7p2-pg.log -o "-p 5537 -h 127.0.0.1 -k /tmp/bk7p2-pgrun" start
  "$PGBIN/psql" -h 127.0.0.1 -p 5537 -U diarbnegm -d postgres -c "CREATE DATABASE bk7proof2"
  "$PGBIN/psql" -h 127.0.0.1 -p 5537 -U diarbnegm -d bk7proof2 -c "CREATE OR REPLACE FUNCTION public.uuid_generate_v4() RETURNS uuid AS \$\$ SELECT gen_random_uuid() \$\$ LANGUAGE sql VOLATILE"
  echo "== verify-chain"
  PGHOST=127.0.0.1 PGPORT=5537 PGUSER=diarbnegm timeout 1200 bash backend/migrations/verify-chain.sh > /tmp/bk7p2-vc.log 2>&1
  echo "verify-chain exit=$? PASS=$(grep -c '^PASS' /tmp/bk7p2-vc.log) FAIL=$(grep -c '^FAIL' /tmp/bk7p2-vc.log)"
  grep '^FAIL' /tmp/bk7p2-vc.log | head -10; tail -2 /tmp/bk7p2-vc.log
  echo "== boot app (dist, scheduler off, seed)"
  export OWNER_PASSWORD="Bk7p2-$(openssl rand -hex 8)" SEED_DEFAULT_PASSWORD="Bk7p2-$(openssl rand -hex 8)"
  cd backend
  PORT=3537 DB_HOST=127.0.0.1 DB_PORT=5537 DB_USER=diarbnegm DB_NAME=bk7proof2 \
  DB_PASSWORD=synthetic-local-only SEED=true SCHEDULER_ENABLED=false \
  NODE_ENV=development TZ=Africa/Cairo JWT_SECRET="bk7p2-$(openssl rand -hex 16)" \
  nohup node dist/main.js > /tmp/bk7p2-app.log 2>&1 &
  for i in $(seq 1 60); do code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 http://127.0.0.1:3537/health); [ "$code" = 200 ] && break; sleep 5; done
  echo "health=$code $(curl -s http://127.0.0.1:3537/health)"
  echo "== jest e2e bookings7 proof + proof2"
  API_BASE=http://127.0.0.1:3537 PGHOST=127.0.0.1 PGPORT=5537 PGUSER=diarbnegm PGDATABASE=bk7proof2 \
  TZ=Africa/Cairo NODE_OPTIONS=--experimental-vm-modules timeout 1200 \
  npx jest --config ./test/jest-e2e.json test/bookings7-proof-20261221.e2e-spec.ts test/bookings7-proof2-20261222.e2e-spec.ts --runInBand 2>&1 | tail -25
  echo "jest-e2e exit=${PIPESTATUS[0]}"
  cd ..
else
  echo "postgres install FAILED — verify-chain/e2e NOT RUN externally"
fi
echo "== done $(date -u)"
# push evidence
git config user.email "bk7p2@synthetic.local"; git config user.name "bk7p2 checks"
git checkout -b codespace-bk7p2-evidence-20261222 2>/dev/null || git checkout codespace-bk7p2-evidence-20261222
cp /tmp/bk7p2-evidence.log bk7p2-evidence.log
[ -f /tmp/bk7p2-vc.log ] && grep -E "^(PASS|FAIL|---|===)" /tmp/bk7p2-vc.log > bk7p2-verify-chain-summary.log
git add bk7p2-evidence.log bk7p2-verify-chain-summary.log 2>/dev/null
git commit -m "evidence(bookings7-proof2): codespace lint/build/unit/verify-chain/e2e log" >/dev/null 2>&1
git push origin codespace-bk7p2-evidence-20261222 2>&1 | tail -3
echo "evidence push exit=$?"
