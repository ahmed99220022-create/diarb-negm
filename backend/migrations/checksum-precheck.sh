#!/bin/bash
# ============================================================================
# READ-ONLY migration checksum precheck — run BEFORE any production
# migration run, and stop if it exits non-zero.
#
#   backend/migrations/checksum-precheck.sh "$DATABASE_URL"
#
# It writes NOTHING (SELECTs only; does not even create
# schema_migrations). For every file in the default chain
# (run-all.sh FILES + CONVERGENT, parsed from run-all.sh so the list
# can never drift) plus the gated manual file, it compares the
# sha256 recorded in schema_migrations against the file on disk:
#
#   APPLIED-OK            recorded checksum == file checksum
#   APPLIED-NO-CHECKSUM   row exists, checksum NULL (applied by the
#                         pre-checksum runner, e.g. the ee73f38-era
#                         run-all.sh). run-all.sh would baseline the
#                         CURRENT file content on first sight — safe
#                         only after a human confirms the file's
#                         effect is already in the DB (see README
#                         "Checksum precheck"). Treat as STOP.
#   NOT-APPLIED           no row; run-all.sh will apply it
#   MISMATCH              recorded != file: an applied migration was
#                         edited. STOP. Never edit applied files;
#                         write a new migration instead.
#   UNKNOWN-RECORDED      a schema_migrations row naming no known
#                         file. STOP and investigate.
#
# Exit 0 only when every recorded row is APPLIED-OK (NOT-APPLIED is
# fine — that is the normal pre-first-run state). Exit 1 on any
# MISMATCH / APPLIED-NO-CHECKSUM / UNKNOWN-RECORDED. Exit 2 usage /
# connection failure.
#
# It also prints the estate-fee gate state (counts only, never
# values): fee columns present, config keys present, archive counts,
# and whether the gated drop is recorded as applied.
# ============================================================================
set -u
DIR="$(cd "$(dirname "$0")" && pwd)"
DB_URL="${1:-${DATABASE_URL:-}}"
if [ -z "$DB_URL" ]; then
  echo "usage: checksum-precheck.sh \"\$DATABASE_URL\"" >&2
  exit 2
fi
q() { psql "$DB_URL" -v ON_ERROR_STOP=1 -q -t -A -c "$1"; }
q "SELECT 1;" >/dev/null || { echo "PRECHECK FAILED: cannot connect/query" >&2; exit 2; }

# Chain list parsed from run-all.sh (single source of truth).
# adv8 P2-7: dedupe dual-listed files (platform-backup,
# rls-deny-all-tables) -- each file is checked/reported once.
mapfile -t CHAIN < <(sed -n '/^FILES=(/,/^)/p; /^CONVERGENT=(/,/^)/p' "$DIR/run-all.sh" \
  | grep -oE '[A-Za-z0-9_.-]+\.sql' | awk '!seen[$0]++')
GATED="remove-estate-listing-fee.sql"
if [ "${#CHAIN[@]}" -eq 0 ]; then
  echo "PRECHECK FAILED: could not parse chain from run-all.sh" >&2
  exit 2
fi

FAIL=0
has_registry="$(q "SELECT to_regclass('public.schema_migrations') IS NOT NULL;")"
has_checksum_col=0
if [ "$has_registry" = "t" ]; then
  has_checksum_col="$(q "SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='schema_migrations' AND column_name='checksum';")"
  echo "schema_migrations: present (checksum column: $([ "$has_checksum_col" = 1 ] && echo yes || echo NO — pre-checksum runner era))"
else
  echo "schema_migrations: ABSENT — the tracked chain has never been recorded on this DB."
  echo "  (Individual files may still have been applied by hand; the estate state below"
  echo "   and a schema-drift run are how you tell. run-all.sh will apply the full chain.)"
fi

# Convergent files (adv4 P1-4): a checksum change there is
# approved per file in run-all.sh — print the exact token.
CONVERGENT_NAMES=" $(sed -n '/^CONVERGENT=(/,/^)/p' "$DIR/run-all.sh" | grep -oE '[A-Za-z0-9_.-]+\.sql' | tr '\n' ' ')"

check_file() { # $1 = display name, $2 = path on disk
  local name="$1" path="$2" sum recorded
  sum="$(sha256sum "$path" | cut -d' ' -f1)"
  if [ "$has_registry" != "t" ]; then
    echo "NOT-APPLIED          $name"
    return
  fi
  if [ "$has_checksum_col" = "1" ]; then
    recorded="$(q "SELECT COALESCE(checksum, '<null>') FROM schema_migrations WHERE name = '$name';")"
  else
    recorded="$(q "SELECT '<null>' FROM schema_migrations WHERE name = '$name';")"
  fi
  if [ -z "$recorded" ]; then
    echo "NOT-APPLIED          $name"
  elif [ "$recorded" = "<null>" ]; then
    echo "APPLIED-NO-CHECKSUM  $name  (STOP: confirm effect already in DB before baselining; file sha256=$sum)"
    FAIL=1
  elif [ "$recorded" = "$sum" ]; then
    echo "APPLIED-OK           $name"
  else
    case "$CONVERGENT_NAMES" in
      *" $name "*)
        echo "MISMATCH-CONVERGENT  $name  recorded=$recorded file=$sum  (STOP: review this file's diff; if approved, run-all.sh needs ALLOW_CONVERGENT_CHECKSUM_CHANGE=\"$name:$sum\" — per file, never a blanket =1)"
        ;;
      *)
        echo "MISMATCH             $name  recorded=$recorded file=$sum  (STOP: applied migration edited)"
        ;;
    esac
    FAIL=1
  fi
}

for f in "${CHAIN[@]}"; do check_file "$f" "$DIR/$f"; done
check_file "$GATED" "$DIR/manual/$GATED"
echo "                     ^ gated manual file: NOT-APPLIED is the expected, safe state"

if [ "$has_registry" = "t" ]; then
  known="$(printf "'%s'," "${CHAIN[@]}" "$GATED" | sed 's/,$//')"
  unknown="$(q "SELECT string_agg(name, ', ') FROM schema_migrations WHERE name NOT IN ($known);")"
  if [ -n "$unknown" ]; then
    echo "UNKNOWN-RECORDED     $unknown  (STOP: recorded names with no file in chain/manual)"
    FAIL=1
  fi
fi

echo "--- estate-fee gate state (counts only) ---"
echo "fee columns present on ad_campaigns: $(q "SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='ad_campaigns' AND column_name IN ('listingFee','receiptMethod','receiptAmount','receiptStatus','receiptSubmittedAt','receiptConfirmedAt');")/6"
if [ "$(q "SELECT to_regclass('public.app_config') IS NOT NULL;")" = "t" ]; then
  echo "estate config keys present: $(q "SELECT count(*) FROM app_config WHERE key IN ('estate_listing_fee','owner_payee_details');")/2"
else
  echo "estate config keys present: app_config table absent"
fi
if [ "$(q "SELECT to_regclass('public.estate_fee_archive_manifest') IS NOT NULL;")" = "t" ]; then
  echo "archive manifest (ad_rows|config_rows|source_columns_present): $(q "SELECT ad_rows || '|' || config_rows || '|' || source_columns_present FROM estate_fee_archive_manifest WHERE id = 1;")"
else
  echo "archive manifest: absent (archive step not applied yet)"
fi

if [ "$FAIL" != "0" ]; then
  echo "PRECHECK: STOP — resolve the flagged rows above before running migrations." >&2
  exit 1
fi
echo "PRECHECK: OK — every recorded checksum matches its file; safe to run run-all.sh."
exit 0
