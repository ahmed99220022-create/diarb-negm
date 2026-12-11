#!/usr/bin/env bash
# Resolve the partial-gate suite list for one CI run; print it
# normalized (comma-separated, security-finish last) or print nothing
# for a full run. Exit 1 on any ambiguity — a partial run must never
# be mistaken for, or silently become, a full gate (or vice versa).
#
# Sources, exactly one may be set:
#   1. $ONLY_SUITE_INPUT — workflow_dispatch input only_e2e_suite
#      (usable once the workflow file is on the default branch).
#   2. .github/ci/only-e2e-suites.txt committed on an explicit
#      verification branch (ci-verify-*) — the pre-main route: push
#      triggers carry no inputs, so the list rides on the verify
#      branch tip and is never merged. One name per line or
#      comma-separated; blank lines and #-comments ignored.
# Guards:
#   - both sources set            -> fail (ambiguous)
#   - file present on the ci-github-actions branch -> fail (that
#     branch is the full-gate branch; a stray file must not shrink it)
#   - file present on any ref that is not ci-verify-* and not a
#     dispatch run                 -> fail
# Usage: resolve-only-suites.sh <ref_name> <event_name>
#   env ONLY_SUITE_INPUT, ONLY_SUITES_FILE (default path above)
set -u
REF="${1:-}"
EVENT="${2:-}"
FILE="${ONLY_SUITES_FILE:-.github/ci/only-e2e-suites.txt}"
INPUT="${ONLY_SUITE_INPUT:-}"

normalize() {
  # stdin: raw list text -> stdout: comma list, security-finish last.
  # Fails on invalid or duplicate names.
  local out="" s
  for s in $(tr ',' ' ' | sed 's/#.*$//'); do
    case "$s" in
      *[!A-Za-z0-9._-]*|*..*|'')
        echo "invalid suite name in only list: $s" >&2; return 1;;
    esac
    case ",$out," in
      *",$s,"*) echo "duplicate suite in only list: $s" >&2; return 1;;
    esac
    out="${out:+$out,}$s"
  done
  case ",$out," in
    *",security-finish,"*)
      if [ "${out##*,}" != "security-finish" ]; then
        out="$(printf '%s' "$out" | sed 's/security-finish,//;s/,security-finish//'),security-finish"
      fi;;
  esac
  printf '%s' "$out"
}

file_list=""
if [ -f "$FILE" ]; then
  if [ "$REF" = "ci-github-actions" ]; then
    echo "$FILE present on ci-github-actions (full-gate branch) — refusing" >&2
    exit 1
  fi
  case "$REF" in
    ci-verify-*) ;;
    *)
      if [ "$EVENT" != "workflow_dispatch" ]; then
        echo "$FILE present on ref '$REF' (not ci-verify-*) — refusing" >&2
        exit 1
      fi;;
  esac
  file_list="$(normalize < "$FILE")" || exit 1
  if [ -z "$file_list" ]; then
    echo "$FILE present but empty — refusing ambiguous partial" >&2
    exit 1
  fi
fi

input_list=""
if [ -n "$INPUT" ]; then
  input_list="$(printf '%s' "$INPUT" | normalize)" || exit 1
  if [ -z "$input_list" ]; then
    echo "only_e2e_suite input set but empty after normalization" >&2
    exit 1
  fi
fi

if [ -n "$file_list" ] && [ -n "$input_list" ]; then
  echo "both only_e2e_suite input and $FILE set — ambiguous, refusing" >&2
  exit 1
fi

printf '%s' "${input_list:-$file_list}"
