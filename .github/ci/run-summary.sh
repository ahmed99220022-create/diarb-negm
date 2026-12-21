#!/usr/bin/env bash
# Summary job: verify sharded e2e coverage + aggregate per-suite TSV rows.
# Usage: run-summary.sh <artifacts_dir> <shard_count>
# Env: ONLY_SUITE (partial run: one suite or comma-separated list,
# resolved by resolve-only-suites.sh), E2E_RESULT (needs.e2e.result)
# Full mode fails explicitly on any dropped/duplicated suite, missing or
# malformed result row, failing suite, empty shard, wrong-shard/order
# assignment or results, or security-finish misplacement — the expected
# count is derived from discovery at this SHA, never hard-coded, and a
# partial-coverage run can never read as a green full gate.
# Partial mode (ONLY_SUITE set) is labelled PARTIAL and is never a gate;
# it succeeds only if every requested suite's row is sound and passing.
set -u
INPUT_DIR="${1:?artifacts dir required}"
SHARDS="${2:?shard count required}"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_DIR="$SCRIPT_DIR/../.."
VERIFY="$SCRIPT_DIR/verify_shards.py"
ONLY_SUITE="${ONLY_SUITE:-}"
E2E_RESULT="${E2E_RESULT:-}"

out="$(mktemp)"
trap 'rm -f "$out"' EXIT
status=0

if [ -n "$ONLY_SUITE" ]; then
  echo "PARTIAL RUN (only_e2e_suite=$ONLY_SUITE) — تشغيل جزئي، ليس بوابة كاملة" | tee -a "$out"
  # Assigned lists are deterministic from the checkout; generate them to
  # check the requested suite is a real assigned suite.
  gen_dir="$(mktemp -d)"
  if ! python3 "$VERIFY" generate --test-dir "$REPO_DIR/backend/test" \
    --shards "$SHARDS" --out "$gen_dir" >> "$out" 2>&1; then
    echo "discovery/generate failed — partial run cannot be verified" >> "$out"
    status=1
  fi
  python3 "$VERIFY" verify-results --assigned-dir "$gen_dir" \
    --shards "$SHARDS" --results-dir "$INPUT_DIR" \
    --only-e2e-suite "$ONLY_SUITE" >> "$out" 2>&1
  code=$?
  rm -rf "$gen_dir"
  # verify-results exit 2 = sound partial rows, explicitly not a gate.
  if [ "$code" -eq 2 ] && [ "$status" -eq 0 ]; then status=0; else status=1; fi
else
  python3 "$VERIFY" verify --test-dir "$REPO_DIR/backend/test" \
    --shards "$SHARDS" --assigned-dir "$INPUT_DIR" >> "$out" 2>&1 || status=1
  python3 "$VERIFY" verify-results --assigned-dir "$INPUT_DIR" \
    --shards "$SHARDS" --results-dir "$INPUT_DIR" >> "$out" 2>&1 || status=1
  # security-finish must also be the LAST result row of its shard
  # (last shard = SHARDS-1), not just last in the assigned list.
  last_results="$INPUT_DIR/results-shard$((SHARDS - 1)).tsv"
  if [ -f "$last_results" ]; then
    last_row="$(grep -v '^suite' "$last_results" | tail -n 1 | cut -f1)"
    if [ "$last_row" = "security-finish" ]; then
      echo "security-finish last result row of shard $((SHARDS - 1)): OK" >> "$out"
    else
      echo "security-finish is NOT the last result row of shard $((SHARDS - 1)) (last row: ${last_row:-<none>})" >> "$out"
      status=1
    fi
  else
    echo "missing $last_results — cannot check security-finish last row" >> "$out"
    status=1
  fi
  echo "note: TSV total = passed+failed (executed); Jest skipped counts stay in each shard's e2e-summary txt raw Tests: line." >> "$out"
fi

# ADV2: every gate job counts, not only e2e. A green summary must
# never coexist with a red lint/unit/frontend/Python FULL job.
for pair in "e2e:$E2E_RESULT" "lint:${LINT_RESULT:-}" "unit:${UNIT_RESULT:-}" \
            "frontend:${FRONTEND_RESULT:-}" "python-full:${PYTHON_FULL_RESULT:-}" \
            "supplychain:${SUPPLYCHAIN_RESULT:-}"; do
  job="${pair%%:*}"; result="${pair#*:}"
  # ADV3: a missing/empty result is a failure, never silently
  # ignored — a workflow edit that forgets to pass a variable (or
  # a local run) must not read as a green gate.
  if [ -z "$result" ]; then
    echo "$job job result: MISSING (not passed to summary) — summary fails" >> "$out"
    status=1
  elif [ "$result" != "success" ]; then
    echo "$job job result: $result (not success) — summary fails" >> "$out"
    status=1
  else
    echo "$job job result: success" >> "$out"
  fi
done

cat "$out"
if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  { echo "### Jest e2e summary (coverage + totals)"; echo '```'; cat "$out"; echo '```'; } >> "$GITHUB_STEP_SUMMARY"
fi
exit "$status"
