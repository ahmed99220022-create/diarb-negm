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
#   - minifies the stamped copy before publishing (tools/minify-frontend.mjs:
#     terser with toplevel names preserved, conservative CSS/HTML) — the
#     source file stays readable, only the published file shrinks. Needs
#     node + terser from backend/node_modules (`cd backend && npm ci` once);
#     preflight fails BEFORE writing anything if either is missing.
#     DN_MINIFY=0 publishes the stamped file unminified (escape hatch).
#   - writes provenance.json into the gh-pages worktree: source commit
#     (full SHA), build stamp, timestamp and sha256 of every published
#     file, so what is live can be tied back to an exact commit
#     (supplychain P1-7/P2-10; cryptographic signing needs a CI publish
#     pipeline and is not claimed here).
#   - verifies BEFORE replacing the published file: assignment stamped (1),
#     placeholder left in the guard only (1 minified / 2 unminified),
#     0 localhost refs, index.html identical to 404.html, prints sizes
#     (raw + gzip) and sha256. Then commit + push gh-pages as usual
#     (NOT done here).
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
# Provenance honesty (coverage-infra P1-6/P2-16): refuse to stamp a
# dirty source tree (uncommitted bytes would ship under a commit SHA
# that does not contain them) and refuse a publish dir that is not
# the gh-pages branch of its repo.
if [ -n "$(git -C "$MAIN" status --porcelain)" ]; then
  echo "refusing to stamp: source worktree $MAIN is dirty — commit or stash first (provenance must match HEAD $SHA)" >&2
  git -C "$MAIN" status --porcelain >&2
  exit 1
fi
PAGES_BRANCH="$(git -C "$PAGES" rev-parse --abbrev-ref HEAD 2>/dev/null || echo '')"
if [ "$PAGES_BRANCH" != "gh-pages" ]; then
  echo "refusing to publish into $PAGES: branch is '${PAGES_BRANCH:-not-a-git-worktree}', expected gh-pages" >&2
  exit 1
fi
case "${DN_MIN_BUILD:-}" in
  ''|*[!0-9a-f]*) [ -z "${DN_MIN_BUILD:-}" ] || { echo "DN_MIN_BUILD must be a hex build stamp, got: $DN_MIN_BUILD" >&2; exit 1; } ;;
esac
ASSIGN_COUNT="$(grep -c "^var DN_BUILD = '__DN_BUILD__';" "$MAIN/frontend/index.html" || true)"
[ "$ASSIGN_COUNT" = "1" ] || { echo "expected exactly 1 DN_BUILD assignment line in source, found $ASSIGN_COUNT" >&2; exit 1; }
# R4-D431 preflight: every relative companion asset must exist and be
# non-empty BEFORE index.html is written, so a partial publish cannot
# masquerade as complete.
for asset in privacy.html offline.html sw.js manifest.webmanifest manifest-en.webmanifest icon-192.png icon-512.png icon-maskable-512.png apple-touch-icon.png favicon.png; do
  [ -s "$MAIN/frontend/$asset" ] || { echo "missing companion asset $MAIN/frontend/$asset — refusing to publish index.html alone" >&2; exit 1; }
done
grep -q '"icons"' "$MAIN/frontend/manifest.webmanifest" || { echo "manifest.webmanifest has no icons array" >&2; exit 1; }
# تصغير الواجهة عند النشر: فحص مسبق قبل كتابة أي شيء — لو node أو terser
# غير موجودين يقف النشر برسالة واضحة بدل نشر ملف ناقص؛ DN_MINIFY=0
# ينشر النسخة المختومة من غير تصغير كحل احتياطي.
MINIFY="${DN_MINIFY:-1}"
if [ "$MINIFY" != "0" ]; then
  command -v node >/dev/null 2>&1 || { echo "minify: node not found — install node or publish once with DN_MINIFY=0" >&2; exit 1; }
  [ -f "$MAIN/tools/minify-frontend.mjs" ] || { echo "minify: missing $MAIN/tools/minify-frontend.mjs" >&2; exit 1; }
  [ -d "$MAIN/backend/node_modules/terser" ] || { echo "minify: terser not installed — run: cd $MAIN/backend && npm ci (or publish once with DN_MINIFY=0)" >&2; exit 1; }
fi
# الختم والتصغير على ملفات مؤقتة، والتحقق منها، قبل لمس ملفات النشر —
# أي فشل يترك index.html المنشور الحالي كما هو.
TMP_STAMPED="$(mktemp)"
TMP_FINAL="$(mktemp)"
trap 'rm -f "$TMP_STAMPED" "$TMP_FINAL"' EXIT INT TERM
sed "/^var DN_BUILD = '__DN_BUILD__';/s/__DN_BUILD__/$SHA/" "$MAIN/frontend/index.html" > "$TMP_STAMPED"
if [ "$MINIFY" != "0" ]; then
  node "$MAIN/tools/minify-frontend.mjs" "$TMP_STAMPED" "$TMP_FINAL"
  EXPECT_PLACEHOLDER=1
else
  cp "$TMP_STAMPED" "$TMP_FINAL"
  EXPECT_PLACEHOLDER=2
  echo "minify: SKIPPED (DN_MINIFY=0) — publishing stamped file unminified"
fi
# تحقق صلب قبل الاستبدال (grep -o لأن الملف المصغّر سطوره قليلة وgrep -c
# يعدّ السطور لا مرات الظهور): الختم مرة واحدة، placeholder الحارس باقٍ
# بالعدد المتوقع، وصفر localhost.
STAMPED_COUNT="$(grep -oE "DN_BUILD *= *['\"]$SHA['\"]" "$TMP_FINAL" | wc -l | tr -d ' ')"
[ "$STAMPED_COUNT" = "1" ] || { echo "expected exactly 1 stamped DN_BUILD assignment, found $STAMPED_COUNT — refusing to publish" >&2; exit 1; }
PLACEHOLDER_COUNT="$(grep -o '__DN_BUILD__' "$TMP_FINAL" | wc -l | tr -d ' ')"
[ "$PLACEHOLDER_COUNT" = "$EXPECT_PLACEHOLDER" ] || { echo "expected $EXPECT_PLACEHOLDER __DN_BUILD__ placeholder(s) left (version guard), found $PLACEHOLDER_COUNT — refusing to publish" >&2; exit 1; }
# Known localhost refs in the source (supplychain P2-6): the meta CSP
# connect-src loopback entries (local dev) + the dev-origin guard in
# code — 4 occurrences at 2026-12-21. Ratchet: more than that, or any
# concrete localhost:<port> endpoint, refuses to publish. (The old
# expect-0 check could never pass since the CSP loopback landed.)
LOCALHOST_COUNT="$(grep -o 'localhost' "$TMP_FINAL" | wc -l | tr -d ' ')"
[ "$LOCALHOST_COUNT" -le 4 ] || { echo "found $LOCALHOST_COUNT localhost refs (known max 4: CSP + dev guard) — refusing to publish" >&2; exit 1; }
LOCALHOST_ENDPOINTS="$(grep -oE 'https?://localhost:[0-9]+' "$TMP_FINAL" | wc -l | tr -d ' ')"
[ "$LOCALHOST_ENDPOINTS" = "0" ] || { echo "found $LOCALHOST_ENDPOINTS localhost:<port> endpoints — refusing to publish" >&2; exit 1; }
chmod 644 "$TMP_FINAL"
# Stage every publish file in a temp dir inside PAGES first, then
# rename them into place (coverage-infra P2-16): a failure while
# preparing assets leaves the current publish untouched instead of
# a half-updated site. Renames on the same filesystem are atomic
# per file; index/version/provenance move last.
STAGE_DIR="$(mktemp -d "$PAGES/.stamp-stage.XXXXXX")"
trap 'rm -f "$TMP_STAMPED" "$TMP_FINAL"; rm -rf "$STAGE_DIR"' EXIT INT TERM
cp "$TMP_FINAL" "$STAGE_DIR/index.html"
cp "$STAGE_DIR/index.html" "$STAGE_DIR/404.html"
for asset in privacy.html offline.html sw.js manifest.webmanifest manifest-en.webmanifest icon-192.png icon-512.png icon-maskable-512.png apple-touch-icon.png favicon.png; do
  cp "$MAIN/frontend/$asset" "$STAGE_DIR/$asset"
done
[ -f "$MAIN/frontend/_headers" ] && cp "$MAIN/frontend/_headers" "$STAGE_DIR/_headers"
if [ -n "${DN_MIN_BUILD:-}" ]; then
  printf '{\n  "build": "%s",\n  "builtAt": "%s",\n  "minBuild": "%s"\n}\n' "$SHA" "$BUILT_AT" "$DN_MIN_BUILD" > "$STAGE_DIR/version.json"
else
  printf '{\n  "build": "%s",\n  "builtAt": "%s"\n}\n' "$SHA" "$BUILT_AT" > "$STAGE_DIR/version.json"
fi
cmp -s "$STAGE_DIR/index.html" "$STAGE_DIR/404.html" || { echo "index.html and 404.html differ — do not publish" >&2; exit 1; }
for f in privacy.html offline.html sw.js manifest.webmanifest manifest-en.webmanifest icon-192.png icon-512.png icon-maskable-512.png apple-touch-icon.png favicon.png; do
  mv "$STAGE_DIR/$f" "$PAGES/$f"
done
[ -f "$STAGE_DIR/_headers" ] && mv "$STAGE_DIR/_headers" "$PAGES/_headers"
mv "$STAGE_DIR/404.html" "$PAGES/404.html"
mv "$STAGE_DIR/index.html" "$PAGES/index.html"
mv "$STAGE_DIR/version.json" "$PAGES/version.json"
rmdir "$STAGE_DIR"
# (Legacy direct-copy block below is now unreachable for the files
# above; kept variables/checks after it verify the published dir.)
if false; then
mv "$TMP_FINAL" "$PAGES/index.html"
# SPA fallback: 404.html is ALWAYS a verbatim copy of the stamped index.html
# just produced, so deep links serve the current app, never a stale one.
cp "$PAGES/index.html" "$PAGES/404.html"
# R55 — privacy page: same copy rule as index.html (frontend/ is the source,
# gh-pages root is what GitHub Pages serves). Without this line the page
# never reaches the live site.
cp "$MAIN/frontend/privacy.html" "$PAGES/privacy.html"
cp "$MAIN/frontend/offline.html" "$PAGES/offline.html"
# PWA P1-4: DN_MIN_BUILD=<sha> publishes a hard minimum client build;
# older tabs then show a non-dismissible update prompt and block
# mutations until reload. Unset = soft re-notifying prompt only.
if [ -n "${DN_MIN_BUILD:-}" ]; then
  printf '{\n  "build": "%s",\n  "builtAt": "%s",\n  "minBuild": "%s"\n}\n' "$SHA" "$BUILT_AT" "$DN_MIN_BUILD" > "$PAGES/version.json"
else
  printf '{\n  "build": "%s",\n  "builtAt": "%s"\n}\n' "$SHA" "$BUILT_AT" > "$PAGES/version.json"
fi
# R55 — service worker + PWA manifest ship next to index.html.
[ -f "$MAIN/frontend/sw.js" ] || { echo "missing $MAIN/frontend/sw.js" >&2; exit 1; }
[ -f "$MAIN/frontend/manifest.webmanifest" ] || { echo "missing $MAIN/frontend/manifest.webmanifest" >&2; exit 1; }
cp "$MAIN/frontend/sw.js" "$PAGES/sw.js"
# Ultimate-infra: Cloudflare Pages _headers (security/cache for the
# mirror). GitHub Pages ignores it; copying keeps both publish dirs
# identical so whichever dir the mirror deploys carries the headers.
[ -f "$MAIN/frontend/_headers" ] && cp "$MAIN/frontend/_headers" "$PAGES/_headers"
cp "$MAIN/frontend/manifest.webmanifest" "$PAGES/manifest.webmanifest"
cp "$MAIN/frontend/manifest-en.webmanifest" "$PAGES/manifest-en.webmanifest"
# R4-D431: PWA icons next to index.html (manifest/head/sw.js reference
# them relatively).
for asset in icon-192.png icon-512.png icon-maskable-512.png apple-touch-icon.png favicon.png; do
  cp "$MAIN/frontend/$asset" "$PAGES/$asset"
done
fi
cmp -s "$PAGES/index.html" "$PAGES/404.html" || { echo "index.html and 404.html differ — do not publish" >&2; exit 1; }
echo "build: $SHA  builtAt: $BUILT_AT"
echo "assignment stamped in published index.html: $STAMPED_COUNT"
echo "placeholder left in published index.html (guard only, expect $EXPECT_PLACEHOLDER): $PLACEHOLDER_COUNT"
echo "localhost refs in published index.html: $LOCALHOST_COUNT (known max 4), endpoints: $LOCALHOST_ENDPOINTS"
echo "onrender refs in published index.html: $(grep -o 'onrender.com' "$PAGES/index.html" | wc -l | tr -d ' ')"
echo "index.html size: $(wc -c < "$PAGES/index.html" | tr -d ' ') bytes raw, $(gzip -9 -c "$PAGES/index.html" | wc -c | tr -d ' ') bytes gzip -9"
echo "sha256 index.html: $(sha256sum "$PAGES/index.html" | cut -d' ' -f1)"
echo "sha256 404.html: $(sha256sum "$PAGES/404.html" | cut -d' ' -f1) (must match index.html)"
echo "sw.js copied: $(grep -c "addEventListener('push'" "$PAGES/sw.js" || true) (push handler, expect 1)"
echo "manifest copied: $(grep -c '"name"' "$PAGES/manifest.webmanifest" || true) (name field, expect 1)"
echo "manifest icons: $(grep -c 'icon-192.png' "$PAGES/manifest.webmanifest" || true)+$(grep -c 'icon-512.png' "$PAGES/manifest.webmanifest" || true) (192+512 refs, expect 1+1)"
for asset in icon-192.png icon-512.png icon-maskable-512.png apple-touch-icon.png favicon.png; do
  [ -s "$PAGES/$asset" ] || { echo "icon $asset missing from publish dir after copy" >&2; exit 1; }
  echo "icon copied: $asset $(wc -c < "$PAGES/$asset" | tr -d ' ') bytes"
done
echo "version.json: $(cat "$PAGES/version.json" | tr -d '\n ')"
# Provenance manifest (see header): full source SHA + sha256 per file.
FULL_SHA="$(git -C "$MAIN" rev-parse HEAD)"
{
  printf '{\n  "sourceCommit": "%s",\n  "build": "%s",\n  "builtAt": "%s",\n  "files": {\n' "$FULL_SHA" "$SHA" "$BUILT_AT"
  first=1
  for f in index.html 404.html privacy.html offline.html sw.js manifest.webmanifest manifest-en.webmanifest _headers icon-192.png icon-512.png icon-maskable-512.png apple-touch-icon.png favicon.png version.json; do
    [ -f "$PAGES/$f" ] || continue
    [ "$first" = "1" ] || printf ',\n'
    first=0
    printf '    "%s": "sha256:%s"' "$f" "$(sha256sum "$PAGES/$f" | cut -d' ' -f1)"
  done
  printf '\n  }\n}\n'
} > "$PAGES/provenance.json"
echo "provenance.json: sourceCommit=$FULL_SHA files=$(grep -c 'sha256:' "$PAGES/provenance.json")"
