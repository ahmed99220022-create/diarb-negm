#!/bin/sh
# R52 — stamp the frontend build marker and publish version.json for gh-pages.
#
# WHY: a tab that loaded an older deploy (GitHub Pages needs minutes to
# propagate + the browser may cache index.html) keeps running old code with
# no visible sign — the live R51 re-check (2026-12-05) tested the OLD file
# while the new one was already pushed. The frontend now carries a build
# stamp (window.__DN_BUILD) and compares it against version.json on load
# and every 5 minutes, showing a sticky "new version — reload" prompt on
# mismatch. This script produces both halves at deploy time.
#
# USAGE: sh tools/stamp-version.sh [main-worktree] [gh-pages-worktree]
#   Defaults: ~/workspace/diarb-negm-deploy  ~/workspace/diarb-negm-deploy-gh-pages
#   - replaces __DN_BUILD__ in the ASSIGNMENT line only of a COPY of
#     frontend/index.html with the short commit sha of main HEAD (the source
#     file in main is NEVER modified — it keeps the placeholder so every
#     deploy stamps fresh). NOTE: the literal __DN_BUILD__ also appears in a
#     comment and in checkAppVersion's unstamped-build guard — those MUST
#     keep the placeholder, so the replacement is anchored to the assignment
#     line; replacing them would silently disable the version check.
#   - copies the stamped index.html verbatim to 404.html in the gh-pages
#     worktree (GitHub Pages SPA fallback for deep links) — 404.html must
#     ALWAYS be identical to the current index.html; before this step it
#     was never written and stayed at the 2026-11-29 build, so deep links
#     served a stale app.
#   - writes version.json {build, builtAt} into the gh-pages worktree
#   - copies frontend/sw.js (R55 Web Push service worker) and
#     frontend/manifest.webmanifest (R55 PWA manifest) verbatim into the
#     gh-pages worktree — the worker MUST sit next to index.html so its
#     scope is the app's /diarb-negm/ subpath; a stale sw.js from an
#     older deploy would keep serving old push behaviour.
#   - R4-D431: also copies the PWA icons (icon-192/512, apple-touch-icon,
#     favicon) and FAILS BEFORE writing anything if any companion asset
#     (privacy/sw/manifest/icons) is missing — publishing index.html
#     alone must never look complete while its relative assets 404.
#   - verifies: assignment stamped (1), placeholder left exactly twice
#     (comment + guard), 0 localhost refs, prints sha256. Then commit +
#     push gh-pages as usual (NOT done here).
#
# After pushing, confirm the live file before any browser re-check:
#   curl -s https://ahmed99220022-create.github.io/diarb-negm/version.json
#   curl -s https://ahmed99220022-create.github.io/diarb-negm/ | grep -o '__DN_BUILD__\|<sha>'
# If version.json still shows the old build, wait — Pages has not propagated yet.
set -eu
MAIN="${1:-$HOME/workspace/diarb-negm-deploy}"
PAGES="${2:-$HOME/workspace/diarb-negm-deploy-gh-pages}"
SHA="$(git -C "$MAIN" rev-parse --short HEAD)"
BUILT_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
[ -f "$MAIN/frontend/index.html" ] || { echo "missing $MAIN/frontend/index.html" >&2; exit 1; }
[ -d "$PAGES" ] || { echo "missing gh-pages worktree $PAGES" >&2; exit 1; }
ASSIGN_COUNT="$(grep -c "^var DN_BUILD = '__DN_BUILD__';" "$MAIN/frontend/index.html" || true)"
[ "$ASSIGN_COUNT" = "1" ] || { echo "expected exactly 1 DN_BUILD assignment line in source, found $ASSIGN_COUNT" >&2; exit 1; }
# R4-D431 preflight: every relative companion asset must exist and be
# non-empty BEFORE index.html is written, so a partial publish cannot
# masquerade as complete.
for asset in privacy.html sw.js manifest.webmanifest icon-192.png icon-512.png apple-touch-icon.png favicon.png; do
  [ -s "$MAIN/frontend/$asset" ] || { echo "missing companion asset $MAIN/frontend/$asset — refusing to publish index.html alone" >&2; exit 1; }
done
grep -q '"icons"' "$MAIN/frontend/manifest.webmanifest" || { echo "manifest.webmanifest has no icons array" >&2; exit 1; }
sed "/^var DN_BUILD = '__DN_BUILD__';/s/__DN_BUILD__/$SHA/" "$MAIN/frontend/index.html" > "$PAGES/index.html"
# SPA fallback: 404.html is ALWAYS a verbatim copy of the stamped index.html
# just produced, so deep links serve the current app, never a stale one.
cp "$PAGES/index.html" "$PAGES/404.html"
# R55 — privacy page: same copy rule as index.html (frontend/ is the source,
# gh-pages root is what GitHub Pages serves). Without this line the page
# never reaches the live site.
cp "$MAIN/frontend/privacy.html" "$PAGES/privacy.html"
printf '{\n  "build": "%s",\n  "builtAt": "%s"\n}\n' "$SHA" "$BUILT_AT" > "$PAGES/version.json"
# R55 — service worker + PWA manifest ship next to index.html.
[ -f "$MAIN/frontend/sw.js" ] || { echo "missing $MAIN/frontend/sw.js" >&2; exit 1; }
[ -f "$MAIN/frontend/manifest.webmanifest" ] || { echo "missing $MAIN/frontend/manifest.webmanifest" >&2; exit 1; }
cp "$MAIN/frontend/sw.js" "$PAGES/sw.js"
cp "$MAIN/frontend/manifest.webmanifest" "$PAGES/manifest.webmanifest"
# R4-D431: PWA icons next to index.html (manifest/head/sw.js reference
# them relatively).
for asset in icon-192.png icon-512.png apple-touch-icon.png favicon.png; do
  cp "$MAIN/frontend/$asset" "$PAGES/$asset"
done
echo "build: $SHA  builtAt: $BUILT_AT"
echo "assignment stamped in published index.html: $(grep -c "^var DN_BUILD = '$SHA';" "$PAGES/index.html" || true)"
echo "placeholder left in published index.html (comment + guard = 2): $(grep -c '__DN_BUILD__' "$PAGES/index.html" || true)"
echo "localhost refs in published index.html: $(grep -c 'localhost' "$PAGES/index.html" || true)"
echo "onrender refs in published index.html: $(grep -c 'onrender.com' "$PAGES/index.html" || true)"
echo "sha256 index.html: $(sha256sum "$PAGES/index.html" | cut -d' ' -f1)"
echo "sha256 404.html: $(sha256sum "$PAGES/404.html" | cut -d' ' -f1) (must match index.html)"
echo "sw.js copied: $(grep -c "addEventListener('push'" "$PAGES/sw.js" || true) (push handler, expect 1)"
echo "manifest copied: $(grep -c '"name"' "$PAGES/manifest.webmanifest" || true) (name field, expect 1)"
echo "manifest icons: $(grep -c 'icon-192.png' "$PAGES/manifest.webmanifest" || true)+$(grep -c 'icon-512.png' "$PAGES/manifest.webmanifest" || true) (192+512 refs, expect 1+1)"
for asset in icon-192.png icon-512.png apple-touch-icon.png favicon.png; do
  [ -s "$PAGES/$asset" ] || { echo "icon $asset missing from publish dir after copy" >&2; exit 1; }
  echo "icon copied: $asset $(wc -c < "$PAGES/$asset" | tr -d ' ') bytes"
done
echo "version.json: $(cat "$PAGES/version.json" | tr -d '\n ')"
