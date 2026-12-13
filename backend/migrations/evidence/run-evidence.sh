#!/bin/bash
# blocker-drift evidence harness (local throwaway PG only).
# Usage: PGHOST=127.0.0.1 PGPORT=5511 PGUSER=diarbnegm \
#   PRODSHAPE_DUMP=/tmp/drift-prodshape.dump bash run-evidence.sh
# PRODSHAPE_DUMP = pg_dump -Fc of a synchronize-created (pre-fix entity
# metadata) schema with representative rows + RLS, i.e. the
# production-shaped restore path. Writes JSON evidence next to itself.
set -u
DIR="$(cd "$(dirname "$0")" && pwd)"
BACKEND="$(cd "$DIR/../.." && pwd)"
PGHOST="${PGHOST:-127.0.0.1}"; PGPORT="${PGPORT:-5511}"; PGUSER="${PGUSER:-diarbnegm}"
export PGHOST PGPORT PGUSER
PSQL="psql -h $PGHOST -p $PGPORT -U $PGUSER"
OUT="$DIR"
mkdir -p "$OUT/logs"

mkdb() { # $1 name
  $PSQL -d postgres -q -c "DROP DATABASE IF EXISTS $1" -c "CREATE DATABASE $1" >/dev/null
  $PSQL -d "$1" -q -v ON_ERROR_STOP=1 -c 'CREATE OR REPLACE FUNCTION public.uuid_generate_v4() RETURNS uuid AS $$ SELECT gen_random_uuid() $$ LANGUAGE sql VOLATILE;'
}
drift() { # $1 db, $2 logfile ; echoes exit code
  (cd "$BACKEND" && DB_HOST=$PGHOST DB_PORT=$PGPORT DB_USER=$PGUSER DB_PASSWORD=x DB_NAME=$1 \
    node tools/schema-drift.js) > "$2" 2>&1; echo $?
}
runall() { # $1 db, $2 logfile ; echoes exit code
  bash "$BACKEND/migrations/run-all.sh" "postgres://$PGUSER@$PGHOST:$PGPORT/$1" > "$2" 2>&1; echo $?
}
snapshot() { # $1 db, $2 prefix
  $PSQL -d "$1" -tA -c "SELECT indexname FROM pg_indexes WHERE schemaname='public' ORDER BY 1" > "$2.indexes"
  $PSQL -d "$1" -tA -c "SELECT conname||'|'||contype::text||'|'||convalidated FROM pg_constraint WHERE connamespace='public'::regnamespace ORDER BY 1" > "$2.constraints"
  $PSQL -d "$1" -tA -c "SELECT table_name||'.'||column_name||'|'||udt_name||'|'||COALESCE(character_maximum_length::text,'')||'|'||is_nullable||'|'||COALESCE(column_default,'') FROM information_schema.columns WHERE table_schema='public' ORDER BY 1" > "$2.columns"
  $PSQL -d "$1" -tA -c "SELECT tablename||'|'||rowsecurity FROM pg_tables WHERE schemaname='public' ORDER BY 1" > "$2.rls"
  $PSQL -d "$1" -tA -c "SELECT table_name||'|'||grantee||'|'||privilege_type FROM information_schema.role_table_grants WHERE table_schema='public' ORDER BY 1" > "$2.grants"
  $PSQL -d "$1" -tA -c "SELECT tablename||'|'||policyname||'|'||cmd FROM pg_policies WHERE schemaname='public' ORDER BY 1" > "$2.policies"
}

# --- A: completely empty PG -> full chain -> drift (twice: idempotent)
mkdb drift_evidence_fresh
A_RUN1=$(runall drift_evidence_fresh "$OUT/logs/A-runall-1.log")
A_DRIFT1=$(drift drift_evidence_fresh "$OUT/logs/A-drift-1.log")
A_RUN2=$(runall drift_evidence_fresh "$OUT/logs/A-runall-2.log")
A_DRIFT2=$(drift drift_evidence_fresh "$OUT/logs/A-drift-2.log")
snapshot drift_evidence_fresh "$OUT/logs/A"

# --- B: production-shaped restore -> full chain -> drift (twice)
# No shim pre-created: the dump carries uuid_generate_v4 itself.
$PSQL -d postgres -q -c "DROP DATABASE IF EXISTS drift_evidence_prod" -c "CREATE DATABASE drift_evidence_prod" >/dev/null
pg_restore -h $PGHOST -p $PGPORT -U $PGUSER -d drift_evidence_prod "$PRODSHAPE_DUMP" > "$OUT/logs/B-restore.log" 2>&1; B_RESTORE=$?
B_DRIFT_PRE=$(drift drift_evidence_prod "$OUT/logs/B-drift-pre.log")
B_RUN1=$(runall drift_evidence_prod "$OUT/logs/B-runall-1.log")
B_DRIFT1=$(drift drift_evidence_prod "$OUT/logs/B-drift-1.log")
B_RUN2=$(runall drift_evidence_prod "$OUT/logs/B-runall-2.log")
B_DRIFT2=$(drift drift_evidence_prod "$OUT/logs/B-drift-2.log")
snapshot drift_evidence_prod "$OUT/logs/B"
B_ROWS=$($PSQL -d drift_evidence_prod -tA -c "SELECT (SELECT count(*) FROM coupons)||'|'||(SELECT count(*) FROM commission_statements)||'|'||(SELECT \"vendorId\" FROM commission_statements)||'|'||(SELECT count(*) FROM recurring_orders)||'|'||(SELECT count(*) FROM platform_backups)")

# --- C: SQL-created tables WITH rows (pre-fix chain shape) -> new
# migration only: uuid->varchar conversion must preserve values.
mkdb drift_evidence_sqlrows
for f in r2-forms-coupons.sql commission-statements.sql r3fix-commission-statement-last-reminded.sql \
         commission-late-freeze.sql idea2-delivery-company-couriers.sql recurring-orders.sql platform-backup.sql; do
  $PSQL -d drift_evidence_sqlrows -q -v ON_ERROR_STOP=1 -f "$BACKEND/migrations/$f" >> "$OUT/logs/C-setup.log" 2>&1 || echo "C setup failed $f"
done
$PSQL -d drift_evidence_sqlrows -q -v ON_ERROR_STOP=1 >> "$OUT/logs/C-setup.log" 2>&1 <<'SQL'
INSERT INTO commission_statements ("vendorId",period,amount) VALUES ('11111111-1111-4111-8111-111111111111','2026-11',42.50);
INSERT INTO recurring_orders ("userId","vendorId",name,"dayOfWeek","timeOfDay","nextRunAt") VALUES ('22222222-2222-4222-8222-222222222222','11111111-1111-4111-8111-111111111111','weekly',4,'10:00',now());
INSERT INTO recurring_order_drafts ("recurringOrderId","userId","vendorId","scheduledFor","expiresAt") VALUES ('33333333-3333-4333-8333-333333333333','22222222-2222-4222-8222-222222222222','11111111-1111-4111-8111-111111111111',now(),now());
SQL
C_SETUP=$?
$PSQL -d drift_evidence_sqlrows -v ON_ERROR_STOP=1 -f "$BACKEND/migrations/fresh-schema-convergence.sql" > "$OUT/logs/C-migration.log" 2>&1; C_MIG=$?
# convergent hardening is part of the chain; apply it as run-all would
$PSQL -d drift_evidence_sqlrows -q -v ON_ERROR_STOP=1 -f "$BACKEND/migrations/ultimate-db-hardening.sql" >> "$OUT/logs/C-migration.log" 2>&1; C_HARD=$?
C_DRIFT=$(drift drift_evidence_sqlrows "$OUT/logs/C-drift.log")
C_ROWS=$($PSQL -d drift_evidence_sqlrows -tA -c "SELECT (SELECT \"vendorId\" FROM commission_statements)||'|'||(SELECT \"userId\" FROM recurring_orders)||'|'||(SELECT \"recurringOrderId\" FROM recurring_order_drafts)||'|'||(SELECT count(*) FROM coupons WHERE code='DIARB10')")
C_TYPES=$($PSQL -d drift_evidence_sqlrows -tA -c "SELECT string_agg(table_name||'.'||column_name||'='||udt_name, ',' ORDER BY 1) FROM information_schema.columns WHERE table_schema='public' AND (table_name,column_name) IN (('commission_statements','vendorId'),('recurring_orders','userId'),('recurring_orders','vendorId'),('recurring_order_drafts','recurringOrderId'),('recurring_order_drafts','userId'),('recurring_order_drafts','vendorId'))")

python3 - "$OUT" <<PYEOF
import json, subprocess, pathlib
out = pathlib.Path("$OUT")
def lines(p): return pathlib.Path(p).read_text().splitlines()
def diff(a,b):
    A,B=set(lines(a)),set(lines(b)); return {"onlyA":sorted(A-B),"onlyB":sorted(B-A)}
ev = {
 "generatedBy": "backend/migrations/evidence/run-evidence.sh",
 "baseCommit": "40d30f2a2618a623a2598ca939510f5615c70a4d",
 "postgres": subprocess.check_output(["psql","-h","$PGHOST","-p","$PGPORT","-U","$PGUSER","-d","postgres","-tAc","SELECT version()"]).decode().strip(),
 "A_fresh_empty_chain_drift": {"runAllExit": int("$A_RUN1"), "driftExit": int("$A_DRIFT1"),
   "rerunExit": int("$A_RUN2"), "driftAfterRerunExit": int("$A_DRIFT2"),
   "driftLog": lines(out/"logs/A-drift-1.log")},
 "B_production_shaped_restore_chain_drift": {"restoreExit": int("$B_RESTORE"),
   "driftPreChainExit": int("$B_DRIFT_PRE"), "runAllExit": int("$B_RUN1"), "driftExit": int("$B_DRIFT1"),
   "rerunExit": int("$B_RUN2"), "driftAfterRerunExit": int("$B_DRIFT2"),
   "representativeRowsCouponsCommissionVendorRecurringBackups": "$B_ROWS",
   "driftLog": lines(out/"logs/B-drift-1.log")},
 "C_sql_created_tables_with_rows": {"setupExit": int("$C_SETUP"), "migrationExit": int("$C_MIG"),
   "hardeningExit": int("$C_HARD"), "driftExit": int("$C_DRIFT"),
   "preservedValuesCommissionVendorRecurringUserDraftOrderDiarb10": "$C_ROWS",
   "convertedColumnTypes": "$C_TYPES"},
 "comparison_A_vs_B": {k: diff(out/f"logs/A.{k}", out/f"logs/B.{k}")
   for k in ["indexes","constraints","columns","rls","grants","policies"]},
 "counts": {k: {"A": len(lines(out/f"logs/A.{k}")), "B": len(lines(out/f"logs/B.{k}"))}
   for k in ["indexes","constraints","columns","rls","grants","policies"]},
}
(out/"drift-evidence.json").write_text(json.dumps(ev, indent=1, ensure_ascii=False)+"\n")
print(json.dumps({k: ev[k] for k in ev if k[0] in "ABC"}, indent=1))
print("comparison diffs:", {k: (len(v["onlyA"]), len(v["onlyB"])) for k,v in ev["comparison_A_vs_B"].items()})
print("counts:", ev["counts"])
PYEOF
