#!/bin/bash
# ============================================================================
# GATED, IRREVERSIBLE: physically drop the estate-listing-fee columns
# and config keys (manual/remove-estate-listing-fee.sql).
#
# This is deliberately NOT part of the default migration chain
# (run-all.sh step 11 is archive-estate-listing-fee.sql, which copies
# the data to RLS-protected archive tables and drops nothing).
# Running the chain can therefore never execute this deletion.
#
# Run this ONLY after ALL of:
#   1. Ahmed's SEPARATE explicit approval naming this physical
#      deletion (6 ad_campaigns columns + estate_listing_fee +
#      owner_payee_details config keys). A general "run migrations /
#      deploy" approval does NOT count.
#   2. A verified, restore-tested full DB backup (hash recorded).
#   3. The archive step applied and verified:
#      estate_fee_archive_manifest counts cover every source row
#      (this script re-checks that and refuses otherwise).
#   4. checksum-precheck.sh clean against the target DB.
#
# Usage:
#   ESTATE_DROP_APPROVED_BY="Ahmed <date, approval reference>" \
#     backend/migrations/manual/run-gated-estate-drop.sh "$DATABASE_URL"
#   # Plan only, executes nothing:
#   ESTATE_DROP_DRY_RUN=1 backend/migrations/manual/run-gated-estate-drop.sh "$DATABASE_URL"
#
# On success the file is recorded in schema_migrations under its
# original name remove-estate-listing-fee.sql with its sha256
# checksum, so run-all.sh thereafter reports it as gated-applied and
# checksum-verifies it like any other applied migration.
# There is NO down-migration: recovery = backup/archive restore only.
# ============================================================================
set -u
DIR="$(cd "$(dirname "$0")" && pwd)"
FILE="remove-estate-listing-fee.sql"
DB_URL="${1:-${DATABASE_URL:-}}"
if [ -z "$DB_URL" ]; then
  echo "usage: run-gated-estate-drop.sh \"\$DATABASE_URL\"" >&2
  exit 2
fi
q() { psql "$DB_URL" -v ON_ERROR_STOP=1 -q -t -A -c "$1"; }

# --- gate 1: explicit approval, named -------------------------------------
if [ "${ESTATE_DROP_DRY_RUN:-}" != "1" ] && [ -z "${ESTATE_DROP_APPROVED_BY:-}" ]; then
  echo "REFUSED: irreversible estate-fee drop requires Ahmed's separate explicit approval." >&2
  echo "Set ESTATE_DROP_APPROVED_BY=\"<who approved, when, reference>\" only with that approval in hand," >&2
  echo "or ESTATE_DROP_DRY_RUN=1 to print the plan. Nothing was executed." >&2
  exit 3
fi

# --- gate 2: archive present and covering the source ----------------------
has_archive="$(q "SELECT to_regclass('public.estate_fee_archive_manifest') IS NOT NULL;")" || exit 1
if [ "$has_archive" != "t" ]; then
  echo "REFUSED: estate_fee_archive_manifest missing — run the default chain first" >&2
  echo "(archive-estate-listing-fee.sql, step 11) and verify the archive. Nothing executed." >&2
  exit 3
fi
arch_ad="$(q "SELECT ad_rows FROM estate_fee_archive_manifest WHERE id = 1;")" || exit 1
arch_cfg="$(q "SELECT config_rows FROM estate_fee_archive_manifest WHERE id = 1;")" || exit 1
if [ -z "$arch_ad" ] || [ -z "$arch_cfg" ]; then
  echo "REFUSED: estate_fee_archive_manifest has no row — re-run the archive step. Nothing executed." >&2
  exit 3
fi
cols_present="$(q "SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='ad_campaigns' AND column_name IN ('listingFee','receiptMethod','receiptAmount','receiptStatus','receiptSubmittedAt','receiptConfirmedAt');")" || exit 1
if [ "$cols_present" = "0" ]; then
  echo "REFUSED: none of the 6 fee columns exist — the drop has already happened (or never applied)." >&2
  echo "Nothing to do, nothing executed. Check schema_migrations / checksum-precheck.sh." >&2
  exit 3
fi
if [ "$cols_present" != "6" ]; then
  echo "REFUSED: only $cols_present of the 6 fee columns exist — a partial drop already happened." >&2
  echo "Investigate by hand before any further drop. Nothing executed." >&2
  exit 3
fi
src_ad="$(q "SELECT count(*) FROM ad_campaigns WHERE \"listingFee\" IS NOT NULL OR \"receiptMethod\" IS NOT NULL OR \"receiptAmount\" IS NOT NULL OR \"receiptStatus\" IS NOT NULL OR \"receiptSubmittedAt\" IS NOT NULL OR \"receiptConfirmedAt\" IS NOT NULL;")" || exit 1
if [ "$(q "SELECT to_regclass('public.app_config') IS NOT NULL;")" = "t" ]; then
  src_cfg="$(q "SELECT count(*) FROM app_config WHERE key IN ('estate_listing_fee','owner_payee_details');")" || exit 1
else
  src_cfg=0
fi
echo "archive coverage: ad archive=$arch_ad source=$src_ad | config archive=$arch_cfg source=$src_cfg"
if [ "$arch_ad" -lt "$src_ad" ] || [ "$arch_cfg" -lt "$src_cfg" ]; then
  echo "REFUSED: archive does not cover all source rows. Re-run archive-estate-listing-fee.sql" >&2
  echo "and investigate before any drop. Nothing executed." >&2
  exit 3
fi
# Exact-match gate (Task E audit 2026-12-14): counts alone cannot
# prove coverage — a source row mutated after archiving (same row
# count, new receipt amount / payee details) passed the count check
# and the drop would have destroyed the only copy of the new
# values. Every fee-bearing source row and both config rows must
# match the archive byte-for-byte (IS NOT DISTINCT FROM semantics
# via EXCEPT, which treats NULLs as equal). Archive rows with no
# source twin are fine (first snapshot wins; the source row may
# have been deleted since — the archive is then the only copy and
# must be kept, which it is: this drop never touches archives).
ad_mismatch="$(q "SELECT count(*) FROM (SELECT id::text, \"listingFee\", \"receiptMethod\", \"receiptAmount\", \"receiptStatus\", \"receiptSubmittedAt\", \"receiptConfirmedAt\" FROM ad_campaigns WHERE \"listingFee\" IS NOT NULL OR \"receiptMethod\" IS NOT NULL OR \"receiptAmount\" IS NOT NULL OR \"receiptStatus\" IS NOT NULL OR \"receiptSubmittedAt\" IS NOT NULL OR \"receiptConfirmedAt\" IS NOT NULL EXCEPT SELECT ad_id, \"listingFee\", \"receiptMethod\", \"receiptAmount\", \"receiptStatus\", \"receiptSubmittedAt\", \"receiptConfirmedAt\" FROM ad_campaigns_estate_fee_archive) d;")" || exit 1
if [ "$ad_mismatch" != "0" ]; then
  echo "REFUSED: $ad_mismatch fee-bearing ad_campaigns row(s) differ from the archive" >&2
  echo "(mutated or added after archiving). The archive is first-snapshot-wins, so re-running" >&2
  echo "archive-estate-listing-fee.sql will NOT overwrite it — reconcile by hand and update" >&2
  echo "the archive deliberately before any drop. Nothing executed." >&2
  exit 3
fi
if [ "$src_cfg" != "0" ]; then
  cfg_mismatch="$(q "SELECT count(*) FROM (SELECT key, value, description, \"updatedAt\" FROM app_config WHERE key IN ('estate_listing_fee','owner_payee_details') EXCEPT SELECT key, value, description, \"updatedAt\" FROM app_config_archive) d;")" || exit 1
  if [ "$cfg_mismatch" != "0" ]; then
    echo "REFUSED: $cfg_mismatch estate config row(s) differ from the archive" >&2
    echo "(mutated after archiving; first snapshot wins). Reconcile by hand before any drop." >&2
    echo "Nothing executed." >&2
    exit 3
  fi
fi
echo "archive exact-match: every fee-bearing source row and config row matches the archive"

if [ "${ESTATE_DROP_DRY_RUN:-}" = "1" ]; then
  echo "DRY RUN: would execute manual/$FILE (drop 6 ad_campaigns columns, delete 2 app_config keys)"
  echo "DRY RUN: archive coverage OK. Nothing executed."
  exit 0
fi

echo "APPROVAL: $ESTATE_DROP_APPROVED_BY"
echo "APPLY gated $FILE"
psql "$DB_URL" -v ON_ERROR_STOP=1 -f "$DIR/$FILE" || { echo "FAILED gated $FILE" >&2; exit 1; }
sum="$(sha256sum "$DIR/$FILE" | cut -d' ' -f1)"
q "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());
   ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS checksum text;
   ALTER TABLE schema_migrations ENABLE ROW LEVEL SECURITY;
   INSERT INTO schema_migrations (name, checksum) VALUES ('$FILE', '$sum')
   ON CONFLICT (name) DO UPDATE SET checksum = EXCLUDED.checksum, applied_at = now();" || exit 1
echo "OK gated $FILE applied and recorded (checksum $sum). Recovery: backup/archive restore only."
