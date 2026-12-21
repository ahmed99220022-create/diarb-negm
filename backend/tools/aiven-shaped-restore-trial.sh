#!/usr/bin/env bash
# تجربة استعادة اصطناعية بشكل Aiven — محلية فقط، بيانات اصطناعية فقط.
# لا اتصال بـAiven ولا إنتاج ولا أسرار. Aiven free: PG18.7, 1CPU/1GB/1GB.
# الاستخدام: PG_BIN=/path/bin PORT=5599 bash aiven-shaped-restore-trial.sh
set -euo pipefail
PG_BIN="${PG_BIN:-$HOME/workspace/pg-w4/bin}"
PORT="${PORT:-5599}"
WORK="${WORK:-/var/tmp/aiven-shaped-trial-$$}"
# Coverage-infra P2-13: validate every env-supplied path/value
# before chown/su — a wrong WORK must never chown a whole tree and
# no value may inject shell into the su -c strings below.
case "$WORK" in
  /var/tmp/aiven-shaped-trial-*|/tmp/aiven-shaped-trial-*) ;;
  *) echo "WORK must be /var/tmp/aiven-shaped-trial-* or /tmp/aiven-shaped-trial-*, got $WORK" >&2; exit 2 ;;
esac
case "$WORK" in *[!A-Za-z0-9_./-]*) echo "WORK has unsafe characters" >&2; exit 2 ;; esac
case "$PG_BIN" in /*) ;; *) echo "PG_BIN must be absolute" >&2; exit 2 ;; esac
case "$PG_BIN" in *[!A-Za-z0-9_./-]*) echo "PG_BIN has unsafe characters" >&2; exit 2 ;; esac
[ -x "$PG_BIN/initdb" ] && [ -x "$PG_BIN/pg_ctl" ] || { echo "PG_BIN lacks initdb/pg_ctl: $PG_BIN" >&2; exit 2; }
case "$PORT" in ''|*[!0-9]*) echo "PORT must be numeric" >&2; exit 2 ;; esac
[ "$PORT" -ge 1024 ] && [ "$PORT" -le 65535 ] || { echo "PORT out of range" >&2; exit 2; }
export LD_LIBRARY_PATH="$(dirname "$PG_BIN")/lib:${LD_LIBRARY_PATH:-}"
mkdir -p "$WORK/data" "$WORK/run"
chmod 700 "$WORK/data"
cleanup(){ su -s /bin/bash nobody -c "LD_LIBRARY_PATH=$LD_LIBRARY_PATH $PG_BIN/pg_ctl -D $WORK/data stop -m immediate" >/dev/null 2>&1 || true; }
trap cleanup EXIT
# initdb/postgres لا يعملان كـroot — nobody تحت /var/tmp
chown -R nobody:nogroup "$WORK" 2>/dev/null || chown -R nobody "$WORK"
su -s /bin/bash nobody -c "LD_LIBRARY_PATH=$LD_LIBRARY_PATH $PG_BIN/initdb -D $WORK/data -A trust" >/dev/null
su -s /bin/bash nobody -c "LD_LIBRARY_PATH=$LD_LIBRARY_PATH $PG_BIN/pg_ctl -D $WORK/data -o '-p $PORT -k $WORK/run -c listen_addresses=127.0.0.1 -c shared_buffers=128MB -c max_connections=15' -l $WORK/pg.log start" >/dev/null
PSQL="$PG_BIN/psql -h 127.0.0.1 -p $PORT -U nobody -v ON_ERROR_STOP=1 -At"
$PSQL -d postgres -c "CREATE DATABASE src" -c "CREATE DATABASE dst" >/dev/null
# بيانات اصطناعية بشكل التطبيق + RLS
$PSQL -d src >/dev/null <<'SQL'
CREATE TABLE users(id int PRIMARY KEY, name text);
CREATE TABLE orders(id int PRIMARY KEY, user_id int REFERENCES users(id), total numeric);
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
INSERT INTO users SELECT g,'synthetic-'||g FROM generate_series(1,100) g;
INSERT INTO orders SELECT g, (g%100)+1, g*1.5 FROM generate_series(1,500) g;
SQL
SRC_SUM=$($PSQL -d src -c "SELECT md5(string_agg(id||':'||total,',' ORDER BY id)) FROM orders")
$PG_BIN/pg_dump -h 127.0.0.1 -p $PORT -U nobody -Fc src -f "$WORK/backup.dump"
$PG_BIN/pg_restore -h 127.0.0.1 -p $PORT -U nobody -d dst "$WORK/backup.dump"
DST_SUM=$($PSQL -d dst -c "SELECT md5(string_agg(id||':'||total,',' ORDER BY id)) FROM orders")
USERS=$($PSQL -d dst -c "SELECT count(*) FROM users")
ORDERS=$($PSQL -d dst -c "SELECT count(*) FROM orders")
RLS=$($PSQL -d dst -c "SELECT count(*) FROM pg_class WHERE relname IN ('users','orders') AND relrowsecurity")
[ "$SRC_SUM" = "$DST_SUM" ] && [ "$USERS" = 100 ] && [ "$ORDERS" = 500 ] && [ "$RLS" = 2 ]
echo "PASS aiven-shaped synthetic restore: users=$USERS orders=$ORDERS rls_tables=$RLS checksum_match=yes port=$PORT max_connections=15 shared_buffers=128MB"
