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
    sudo -n sed -i 's|URIs: .*|URIs: http://ubuntu.mirror.constant.com|' /etc/apt/sources.list.d/ubuntu.sources
  fi
  # 2026-11-30 (R18): archive.ubuntu.com is unusable through the egress
  # proxy now — plain http stalls forever (0 bytes in 13 min) and https
  # fails the TLS handshake inside apt (curl works, apt does not).
  # ubuntu.mirror.constant.com over http fetched 35.9 MB in 35s. Force it.
  sudo -n sed -i 's|https\?://archive.ubuntu.com/ubuntu|http://ubuntu.mirror.constant.com|' /etc/apt/sources.list.d/ubuntu.sources 2>/dev/null || true
  sudo -n apt-get update -qq
  DEBIAN_FRONTEND=noninteractive sudo -n apt-get install -y -qq postgresql postgresql-contrib
fi
sudo -n pg_ctlcluster 16 main start || true
sleep 1
sudo -n -u postgres psql -tc "SELECT 1 FROM pg_roles WHERE rolname='diarbnegm'" | grep -q 1 || \
  sudo -n -u postgres psql -c "CREATE USER diarbnegm WITH PASSWORD 'diarbnegm_dev' CREATEDB;"
sudo -n -u postgres psql -tc "SELECT 1 FROM pg_database WHERE datname='diarbnegm'" | grep -q 1 || \
  sudo -n -u postgres psql -c "CREATE DATABASE diarbnegm OWNER diarbnegm;"

if [ ! -d node_modules ]; then
  echo "[setup] npm install ..."
  npm install
fi
echo "[setup] Building ..."
npm run build
echo "[setup] Starting API on http://localhost:3000 ..."
nohup env SEED=true node dist/main.js > /tmp/diarb-backend.log 2>&1 &
sleep 6
curl -s http://localhost:3000/health && echo && echo "[setup] OK — API is up"
