#!/usr/bin/env bash
# Frontend size budget (capacity-adv5 P1-3, capacity-debt).
# frontend/index.html is one 6.15MB file; the PUBLISHED file is
# minified by tools/minify-frontend.mjs at stamp time (measured
# 2026-12-21: 6,152,488 -> 4,537,796 bytes raw, gzip-9
# 1,651,429 -> 1,186,469). Splitting it into fingerprinted assets
# is a publish-pipeline restructure (154 spec files read
# index.html; stamp-version.sh + sw.js assume one shell document)
# and is documented as an explicit limit, not done here. What this
# gate does: the source may not GROW past the budget silently —
# every increase must be a reviewed budget bump in this file.
set -eu
cd "$(dirname "$0")/../.." || exit 1
RAW_BUDGET=6300000
GZIP_BUDGET=1700000
raw=$(wc -c < frontend/index.html | tr -d ' ')
gz=$(gzip -9 -c frontend/index.html | wc -c | tr -d ' ')
echo "frontend/index.html: raw=$raw (budget $RAW_BUDGET) gzip-9=$gz (budget $GZIP_BUDGET); published file is minified at stamp time (~26% smaller)"
fail=0
[ "$raw" -le "$RAW_BUDGET" ] || { echo "FAIL: frontend raw size $raw exceeds budget $RAW_BUDGET — split/lazy-load or bump the budget in a reviewed change"; fail=1; }
[ "$gz" -le "$GZIP_BUDGET" ] || { echo "FAIL: frontend gzip size $gz exceeds budget $GZIP_BUDGET — split/lazy-load or bump the budget in a reviewed change"; fail=1; }
exit "$fail"
