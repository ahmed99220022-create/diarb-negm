#!/usr/bin/env bash
# Diarb Negm backend — one-command (re)setup on this VM.
# NOTE: PostgreSQL installed via apt does NOT survive a VM replacement
# (only ~/workspace persists). If the DB/server is gone after a restart,
# just run this script again — it reinstalls PostgreSQL, recreates the
# database, rebuilds the backend, seeds demo data and starts the API.
set -e
cd "$(dirname "$0")"

if ! command -v psql >/dev/null 2>&1; then
  echo "[setup] Installing PostgreSQL 16 ..."
  # 2026-11-25: the stock mirror list (azure + cogentco) made `apt-get update`
  # hang for 10+ minutes on this VM. archive.ubuntu.com finished in ~46s.
  # Switch the mirror first so a future VM replacement does not stall here.
  if grep -q "cogentco\|azure.archive.ubuntu.com" /etc/apt/sources.list.d/ubuntu.sources 2>/dev/null; then
    sudo -n cp /etc/apt/sources.list.d/ubuntu.sources /tmp/ubuntu.sources.bak 2>/dev/null || true
    sudo -n sed -i 's|URIs: .*|URIs: https://ubuntu.mirror.constant.com|' /etc/apt/sources.list.d/ubuntu.sources
  fi
  # 2026-11-30 (R18): archive.ubuntu.com is unusable through the egress
  # proxy. ubuntu.mirror.constant.com fetched fast. Supplychain P2-4:
  # https only — never downgrade apt sources to plain http (a hostile
  # mirror could withhold/serve stale signed metadata). If https to
  # this mirror fails on a future VM, pick another https mirror; do
  # not fall back to http.
  sudo -n sed -i 's|https\?://archive.ubuntu.com/ubuntu|https://ubuntu.mirror.constant.com|' /etc/apt/sources.list.d/ubuntu.sources 2>/dev/null || true
  sudo -n apt-get update -qq
  # Adv8 P2-1: pin the PG major (script already assumes cluster 16).
  DEBIAN_FRONTEND=noninteractive sudo -n apt-get install -y -qq postgresql-16 postgresql-contrib-16
fi
sudo -n pg_ctlcluster 16 main start || true
sleep 1
# Local-dev DB password from env; default is the documented dev-only
# value the backend's local defaults expect (prod boot refuses it).
# Override with DB_PASSWORD=... for anything beyond this VM.
DB_PASSWORD="${DB_PASSWORD:-diarbnegm_dev}"
sudo -n -u postgres psql -tc "SELECT 1 FROM pg_roles WHERE rolname='diarbnegm'" | grep -q 1 || \
  sudo -n -u postgres psql -v pw="$DB_PASSWORD" -c "CREATE USER diarbnegm WITH PASSWORD :'pw' CREATEDB;"
sudo -n -u postgres psql -tc "SELECT 1 FROM pg_database WHERE datname='diarbnegm'" | grep -q 1 || \
  sudo -n -u postgres psql -c "CREATE DATABASE diarbnegm OWNER diarbnegm;"

if [ ! -d node_modules ]; then
  echo "[setup] npm ci (lockfile-exact; install scripts off + allowlist rebuild) ..."
  npm ci --ignore-scripts
  npm rebuild bcrypt @parcel/watcher
fi
echo "[setup] Building ..."
npm run build
echo "[setup] Starting API on http://localhost:3000 ..."
nohup env SEED=true node dist/main.js > /tmp/diarb-backend.log 2>&1 &
sleep 6
curl -s http://localhost:3000/health && echo && echo "[setup] OK — API is up"
