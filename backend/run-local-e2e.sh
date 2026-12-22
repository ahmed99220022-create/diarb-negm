#!/usr/bin/env bash
# Local one-shot verification for the Diarb Negm backend (2026-11-28 fix batch).
# Installs PostgreSQL 16 if missing, (re)creates the dev DB, builds, seeds,
# boots the API on localhost:3000 and runs test-e2e.py (real HTTP).
# Run from the backend dir: bash run-local-e2e.sh
set -e
cd "$(dirname "$0")"

if ! command -v psql >/dev/null 2>&1; then
  echo "[local] apt-get update ..."
  sudo -n apt-get update -qq
  echo "[local] installing postgresql ..."
  sudo -n DEBIAN_FRONTEND=noninteractive apt-get install -y -qq postgresql-16 postgresql-contrib-16
fi
sudo -n pg_ctlcluster 16 main start || true
sleep 1
DB_PASSWORD="${DB_PASSWORD:-diarbnegm_dev}" # local dev only; prod boot refuses this value
sudo -n -u postgres psql -tc "SELECT 1 FROM pg_roles WHERE rolname='diarbnegm'" | grep -q 1 || \
  sudo -n -u postgres psql -v pw="$DB_PASSWORD" -c "CREATE USER diarbnegm WITH PASSWORD :'pw' CREATEDB;"
sudo -n -u postgres psql -tc "SELECT 1 FROM pg_database WHERE datname='diarbnegm'" | grep -q 1 || \
  sudo -n -u postgres psql -c "CREATE DATABASE diarbnegm OWNER diarbnegm;"

echo "[local] building ..."
npm run build

# Kill any previous local backend on :3000
pkill -f "node dist/main.js" || true
sleep 1
echo "[local] starting API (SEED=true) ..."
nohup env SEED=true node dist/main.js > /tmp/diarb-backend.log 2>&1 &
for i in $(seq 1 30); do
  if curl -s -m 2 http://localhost:3000/health >/dev/null 2>&1; then break; fi
  sleep 1
done
curl -s http://localhost:3000/health && echo

echo "[local] running test-e2e.py ..."
python3 test-e2e.py
