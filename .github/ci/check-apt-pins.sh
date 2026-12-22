#!/usr/bin/env bash
# Exceptions group Ha #32: verify apt tool versions against
# apt-tool-pins.txt. Mode "installed" (default) checks dpkg;
# mode "candidate" checks apt-cache policy (scheduled rot check).
set -euo pipefail
mode="${1:-installed}"
pins="$(dirname "$0")/apt-tool-pins.txt"
fail=0
while IFS="$(printf '\t')" read -r pkg regex; do
  case "$pkg" in ''|'#'*) continue;; esac
  if [ "$mode" = candidate ]; then
    ver="$(apt-cache policy "$pkg" | awk '/Candidate:/{print $2}')"
  else
    ver="$(dpkg-query -W -f='${Version}' "$pkg" 2>/dev/null || echo MISSING)"
  fi
  if printf '%s' "$ver" | grep -Eq "$regex"; then
    echo "apt-pin OK: $pkg $ver ($mode)"
  else
    echo "apt-pin DRIFT: $pkg $ver does not match $regex ($mode) — update .github/ci/apt-tool-pins.txt deliberately" >&2
    fail=1
  fi
done < "$pins"
exit "$fail"
