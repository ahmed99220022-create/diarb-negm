#!/usr/bin/env python3
"""Verifier for the sharded e2e CI matrix (16 shards; see ci.yml).

Lifted from the audited dry-run model (round4/ci-matrix-dryrun) with
logic unchanged, including the E1-E8 strictness fixes: strict ASCII
numerics, finite seconds, exit=0/total=0 rejected, parse errors fed
into verify_results so they deny the gate itself.

Mirrors .github/ci/run-e2e.sh distribution exactly (read-only reference):
  - all backend/test/*.e2e-spec.ts names, excluding security-finish,
    sorted alphabetically
  - round-robin: suite at index i goes to shard i % SHARDS
  - security-finish appended LAST to the LAST shard

The expected suite count is DERIVED from discovery (the filenames in
--test-dir at the checked-out SHA), never a hard-coded number: when a
fix branch adds suites, the union check grows with it, and a dropped
or duplicated suite still fails. security-finish must be discovered
exactly once; its absence is a failure, not a smaller union.

Runs in the summary job over shard artifacts; also usable locally
for dry-runs. It runs no tests and touches no DB/stack.

CLI usage (summary-job shape):
  # generate + verify from a checkout (names only, nothing executed)
  python3 verify_shards.py generate --test-dir backend/test --shards 16 \
      --out assigned/
  # verify shard lists collected from artifacts against the checkout
  python3 verify_shards.py verify --test-dir backend/test --shards 16 \
      --assigned-dir assigned/
  # verify per-suite result TSV rows against the assigned lists
  # (one row per suite: suite<TAB>exit<TAB>passed<TAB>failed<TAB>total<TAB>seconds)
  python3 verify_shards.py verify-results --assigned-dir assigned/ \
      --shards 16 --results results.tsv
  # partial run (one suite, or a comma-separated list): labelled
  # partial, never a full gate (exit 2)
  python3 verify_shards.py verify-results --assigned-dir assigned/ \
      --shards 16 --results-dir results/ \
      --only-e2e-suite r4fix-payment-terms,receipt-antifraud
Exit codes: 0 = all checks pass and (for verify-results) no failing suite;
1 = at least one named failure; 2 = structurally sound PARTIAL run
(only_e2e_suite), explicitly not accepted as a full gate.
"""
import argparse
import math
import os
import re
import sys
from collections import Counter

SPECIAL = "security-finish"
SUFFIX = ".e2e-spec.ts"


def read_suite_names(test_dir):
    """Suite names from filenames only; nothing is executed."""
    names = [f[: -len(SUFFIX)] for f in os.listdir(test_dir) if f.endswith(SUFFIX)]
    return sorted(names)


def distribute(all_names, shards):
    """Same algorithm as run-e2e.sh: alphabetical round-robin over the
    non-special suites, security-finish last in the last shard."""
    rest = [n for n in sorted(all_names) if n != SPECIAL]
    lists = [[] for _ in range(shards)]
    for i, name in enumerate(rest):
        lists[i % shards].append(name)
    if SPECIAL in all_names:
        lists[shards - 1].append(SPECIAL)
    return lists


def verify(shard_lists, expected_names, shards):
    """Return a list of human-readable errors; empty list means PASS.

    Checks (per ci-matrix-plan.md summary-job spec):
      1. exactly `shards` shard lists, none of them empty (an empty
         shard must never pass silently)
      2. balanced sizes: every shard has total/shards suites when the
         total divides evenly; otherwise sizes differ by <=1
         with the special suite's shard not exceeding the max
      3. union of shard lists == expected suite set (nothing dropped,
         nothing invented); `expected` is derived from discovery at
         the checked-out SHA, so the count is never hard-coded
      4. pairwise intersections empty (no suite in two shards / twice)
      5. security-finish is discovered, appears exactly once, in the
         last shard, as its last element
      6. each shard list equals the deterministic distribution exactly
         (membership AND run order) — a suite running in the wrong
         shard or out of order is a failure, not a pass
    """
    errors = []
    expected = sorted(expected_names)
    total = len(expected)

    if total == 0:
        errors.append("discovery found no e2e suites (empty test dir?)")
    if SPECIAL not in expected:
        errors.append(
            f"{SPECIAL} not discovered in test dir — it must exist "
            "exactly once; a missing special suite is not a smaller union"
        )
    if len(shard_lists) != shards:
        errors.append(f"shard count: got {len(shard_lists)}, expected {shards}")
    for idx, lst in enumerate(shard_lists):
        if lst is not None and len(lst) == 0:
            errors.append(f"shard {idx} is empty (empty shards never pass)")

    # 2) sizes
    if total % shards == 0:
        want = total // shards
        for idx, lst in enumerate(shard_lists):
            if len(lst) != want:
                errors.append(
                    f"shard {idx} size: got {len(lst)}, expected {want}"
                )
    else:
        sizes = [len(lst) for lst in shard_lists]
        if sizes and max(sizes) - min(sizes) > 1:
            errors.append(f"shard sizes unbalanced: {sizes}")

    # 4) duplicates / intersections (checked before union so a duplicated
    #    suite is named as duplicated, not just as a size error)
    counts = Counter(name for lst in shard_lists for name in lst)
    for name, c in sorted(counts.items()):
        if c > 1:
            where = [i for i, lst in enumerate(shard_lists) if name in lst]
            errors.append(f"suite duplicated x{c}: {name} (shards {where})")

    # 3) union vs expected
    union = set(counts)
    for name in sorted(set(expected) - union):
        errors.append(f"suite dropped (in repo, in no shard): {name}")
    for name in sorted(union - set(expected)):
        errors.append(f"suite invented (in a shard, not in repo): {name}")
    if len(union) != total:
        errors.append(f"union size: got {len(union)}, expected {total}")

    # 5) security-finish placement
    positions = [
        (i, lst.index(SPECIAL)) for i, lst in enumerate(shard_lists) if SPECIAL in lst
    ]
    if SPECIAL in expected:
        if len(positions) != 1:
            errors.append(
                f"{SPECIAL} occurrences: got {len(positions)}, expected 1"
            )
        else:
            shard_idx, pos = positions[0]
            if shard_idx != shards - 1:
                errors.append(
                    f"{SPECIAL} in shard {shard_idx}, expected last shard {shards - 1}"
                )
            elif pos != len(shard_lists[shard_idx]) - 1:
                errors.append(
                    f"{SPECIAL} at position {pos} of shard {shard_idx} "
                    f"(size {len(shard_lists[shard_idx])}), expected last position"
                )

    # 6) exact distribution (membership + order per shard)
    if len(shard_lists) == shards and all(
            lst is not None for lst in shard_lists):
        want_lists = distribute(expected, shards)
        for idx, (got, want) in enumerate(zip(shard_lists, want_lists)):
            if list(got) != want:
                errors.append(
                    f"shard {idx} assignment mismatch: got {list(got)}, "
                    f"expected {want} (deterministic distribution)"
                )
    return errors


# ---------------------------------------------------------------------------
# Per-suite result rows (TSV). One row per suite, tab-separated:
#   suite <TAB> exit <TAB> passed <TAB> failed <TAB> total <TAB> seconds
# An optional header line exactly matching RESULT_HEADER is skipped.
# ---------------------------------------------------------------------------
RESULT_HEADER = "suite\texit\tpassed\tfailed\ttotal\tseconds"
RESULT_FIELDS = ("suite", "exit", "passed", "failed", "total", "seconds")
# Strict ASCII numerics: Python's int()/float() also accept "nan", "inf",
# "1_0", "+5" and non-ASCII digits — a shell-written TSV never contains
# those, and nan/inf seconds previously passed as a full gate (review
# 2026-12-10). Reject anything outside these shapes at parse time.
_INT_RE = re.compile(r"-?[0-9]+\Z")
_SECONDS_RE = re.compile(
    r"-?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?\Z")


def parse_results_tsv(text, source="<tsv>"):
    """Parse TSV text into (rows, errors). Rows are dicts; malformed lines
    become named errors, never silently skipped."""
    rows, errors = [], []
    for lineno, line in enumerate(text.splitlines(), start=1):
        if not line.strip() or line.strip() == RESULT_HEADER:
            continue
        parts = line.split("\t")
        if len(parts) != len(RESULT_FIELDS):
            errors.append(
                f"{source}:{lineno}: expected {len(RESULT_FIELDS)} "
                f"tab-separated fields, got {len(parts)}: {line!r}"
            )
            continue
        suite, exit_s, passed_s, failed_s, total_s, seconds_s = (
            p.strip() for p in parts
        )
        if not suite:
            errors.append(
                f"{source}:{lineno}: empty suite name: {line!r}"
            )
            continue
        if not all(_INT_RE.match(v)
                   for v in (exit_s, passed_s, failed_s, total_s)) \
                or not _SECONDS_RE.match(seconds_s):
            errors.append(
                f"{source}:{lineno}: non-numeric exit/passed/failed/total/"
                f"seconds for suite {suite!r}: {line!r}"
            )
            continue
        rows.append({
            "suite": suite,
            "exit": int(exit_s),
            "passed": int(passed_s),
            "failed": int(failed_s),
            "total": int(total_s),
            "seconds": float(seconds_s),
        })
    return rows, errors


def parse_only_suites(value):
    """Normalize an only_e2e_suite value (comma/space separated names)
    into a list, or None for a full run. Raises ValueError on empty
    tokens, duplicates, or names that cannot be suite names."""
    if value is None:
        return None
    if isinstance(value, (list, tuple)):
        names = [str(v).strip() for v in value]
    else:
        names = [t.strip() for t in re.split(r"[,\s]+", str(value).strip())
                 if t.strip()]
    if not names:
        return None
    for name in names:
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*", name) \
                or ".." in name:
            raise ValueError(f"invalid suite name in only list: {name!r}")
    dupes = [n for n, c in Counter(names).items() if c > 1]
    if dupes:
        raise ValueError(f"duplicate suite(s) in only list: {dupes}")
    # security-finish always runs last, even in a partial list.
    if SPECIAL in names and names[-1] != SPECIAL:
        names = [n for n in names if n != SPECIAL] + [SPECIAL]
    return names


def verify_results(rows, assigned_names, only_e2e_suite=None,
                   parse_errors=()):
    """Verify result rows against the assigned suite list.

    Returns (errors, summary). `errors` are structural defects (missing /
    duplicated / invented row, inconsistent counts, bad values); an empty
    list means the rows are structurally sound. Failing suites (exit != 0
    or failed > 0) are NOT structural errors: they are listed in
    summary["failing"] and make summary["gate_accepted"] False.
    `parse_errors` from parse_results_tsv must be passed in so a malformed
    extra line also denies the gate (previously gate_accepted could stay
    True alongside a parse error; only the CLI exit code caught it).

    Full mode (only_e2e_suite=None): exactly one row per assigned suite
    (count derived from discovery, never hard-coded), no more, no less.
    Partial mode (only_e2e_suite=<name> or comma-separated names):
    exactly one row per requested suite and no others;
    summary["partial"] is True and gate_accepted is always False — a
    partial run is labelled as such and never accepted as a full gate,
    however clean its rows are.
    """
    errors = list(parse_errors)
    assigned = list(assigned_names)
    try:
        only_names = parse_only_suites(only_e2e_suite)
    except ValueError as exc:
        only_names = []
        errors.append(str(exc))
    partial = only_names is not None
    only_label = ",".join(only_names) if only_names else None

    assigned_dupes = [n for n, c in Counter(assigned).items() if c > 1]
    for name in sorted(assigned_dupes):
        errors.append(f"assigned suite duplicated: {name}")

    counts = Counter(r["suite"] for r in rows)
    for name, c in sorted(counts.items()):
        if c > 1:
            errors.append(f"result row duplicated x{c}: {name}")

    if partial:
        for name in only_names:
            if name not in assigned:
                errors.append(
                    f"only_e2e_suite {name!r} is not an assigned suite"
                )
            if name not in counts:
                errors.append(
                    f"partial run (only_e2e_suite={only_label}) has no "
                    f"result row for {name}"
                )
        for name in sorted(set(counts) - set(only_names)):
            errors.append(
                f"partial run (only_e2e_suite={only_label}) has a row "
                f"for another suite: {name}"
            )
        if len(rows) != len(only_names):
            errors.append(
                f"partial result row count: got {len(rows)}, "
                f"expected {len(only_names)}"
            )
    else:
        for name in sorted(set(assigned) - set(counts)):
            errors.append(f"result row missing for assigned suite: {name}")
        for name in sorted(set(counts) - set(assigned)):
            errors.append(f"result row for unassigned suite: {name}")
        if len(rows) != len(assigned):
            errors.append(
                f"result row count: got {len(rows)}, expected {len(assigned)}"
            )

    for r in rows:
        name = r["suite"]
        if r["exit"] < 0:
            errors.append(f"{name}: exit is negative ({r['exit']})")
        for field in ("passed", "failed", "total"):
            if r[field] < 0:
                errors.append(f"{name}: {field} is negative ({r[field]})")
        if not math.isfinite(r["seconds"]):
            errors.append(
                f"{name}: seconds is not finite ({r['seconds']})")
        elif r["seconds"] < 0:
            errors.append(f"{name}: seconds is negative ({r['seconds']})")
        if r["passed"] + r["failed"] != r["total"]:
            errors.append(
                f"{name}: passed+failed ({r['passed']}+{r['failed']}="
                f"{r['passed'] + r['failed']}) != total ({r['total']})"
            )
        if r["exit"] == 0 and r["failed"] > 0:
            errors.append(
                f"{name}: exit=0 but failed={r['failed']} (inconsistent)"
            )
        if r["exit"] == 0 and r["total"] == 0:
            # Zero tests reported as success means nothing ran. A
            # zero-count row is only sound as BOOT-FAIL (exit != 0),
            # which lands in summary["failing"] instead.
            errors.append(
                f"{name}: exit=0 but total=0 (no tests ran; zero-count "
                "row is only sound with exit!=0)"
            )

    failing = sorted(
        r["suite"] for r in rows if r["exit"] != 0 or r["failed"] > 0
    )
    slowest5 = [
        (r["suite"], r["seconds"])
        for r in sorted(rows, key=lambda r: (-r["seconds"], r["suite"]))[:5]
    ]
    summary = {
        "partial": partial,
        "only_e2e_suite": only_label,
        "rows": len(rows),
        "expected_rows": len(only_names) if partial else len(assigned),
        "passed": sum(r["passed"] for r in rows),
        "failed": sum(r["failed"] for r in rows),
        "total": sum(r["total"] for r in rows),
        "seconds": round(sum(r["seconds"] for r in rows), 3),
        "failing": failing,
        "slowest5": slowest5,
        # A full gate needs: full mode, no structural errors, no failing suite.
        "gate_accepted": (not partial) and not errors and not failing,
    }
    return errors, summary


def format_results_summary(summary, errors):
    lines = []
    if summary["partial"]:
        lines.append(
            f"PARTIAL RUN (only_e2e_suite={summary['only_e2e_suite']}) — "
            "تشغيل جزئي، ليس بوابة كاملة"
        )
    lines.append(
        f"rows={summary['rows']}/{summary['expected_rows']} "
        f"tests passed={summary['passed']} failed={summary['failed']} "
        f"total={summary['total']} seconds={summary['seconds']}"
    )
    lines.append(
        "failing suites: "
        + (", ".join(summary["failing"]) if summary["failing"] else "(none)")
    )
    lines.append(
        "slowest 5: "
        + ", ".join(f"{n}={s}s" for n, s in summary["slowest5"])
    )
    if errors:
        lines.append("RESULTS VERIFY: FAIL")
        lines += [f"  - {e}" for e in errors]
    elif summary["partial"]:
        lines.append("RESULTS VERIFY: PARTIAL (sound rows, NOT a full gate)")
    elif summary["failing"]:
        lines.append("RESULTS VERIFY: FAIL (failing suites present)")
    else:
        lines.append("RESULTS VERIFY: PASS (full gate)")
    return lines


def verify_shard_results(results_dir, shard_lists, only_names=None):
    """Per-shard result-file check: results-shard<N>.tsv must contain
    exactly shard N's assigned suites, in run order — so every
    discovered suite appears once in assigned and once in results, in
    its own shard, and security-finish is the last result row of the
    last shard. Partial mode: only results-shard0.tsv may carry rows,
    exactly the requested suites in order (security-finish last); any
    other shard result file with rows is an error.
    Returns a list of errors (empty = PASS)."""
    errors = []
    shards = len(shard_lists)
    if only_names is not None:
        want = {0: list(only_names)}
    else:
        want = {i: list(lst) for i, lst in enumerate(shard_lists)}
    for idx in range(shards):
        path = os.path.join(results_dir, f"results-shard{idx}.tsv")
        if idx not in want:
            if os.path.exists(path):
                with open(path, encoding="utf-8") as fh:
                    rows, perr = parse_results_tsv(fh.read(), source=path)
                if rows or perr:
                    errors.append(
                        f"partial run: {path} has result rows but only "
                        "shard 0 may run suites"
                    )
            continue
        if not os.path.exists(path):
            errors.append(f"missing result file for shard {idx}: {path}")
            continue
        with open(path, encoding="utf-8") as fh:
            rows, perr = parse_results_tsv(fh.read(), source=path)
        errors += perr
        got = [r["suite"] for r in rows]
        if got != want[idx]:
            errors.append(
                f"shard {idx} result rows mismatch: got {got}, "
                f"expected assigned order {want[idx]}"
            )
    if only_names is None and shards:
        last_path = os.path.join(
            results_dir, f"results-shard{shards - 1}.tsv")
        if os.path.exists(last_path):
            with open(last_path, encoding="utf-8") as fh:
                rows, _ = parse_results_tsv(fh.read(), source=last_path)
            last = rows[-1]["suite"] if rows else None
            if last != SPECIAL:
                errors.append(
                    f"{SPECIAL} is not the last result row of shard "
                    f"{shards - 1} (last row: {last!r})"
                )
            if [r["suite"] for r in rows].count(SPECIAL) != 1:
                errors.append(
                    f"{SPECIAL} result rows in shard {shards - 1}: "
                    f"got {[r['suite'] for r in rows].count(SPECIAL)}, "
                    "expected 1"
                )
    return errors


def write_assigned(shard_lists, out_dir):
    os.makedirs(out_dir, exist_ok=True)
    for idx, lst in enumerate(shard_lists):
        path = os.path.join(out_dir, f"assigned-shard{idx}.txt")
        with open(path, "w", encoding="utf-8") as fh:
            fh.write("\n".join(lst) + "\n")


def read_assigned(assigned_dir, shards):
    lists = []
    for idx in range(shards):
        path = os.path.join(assigned_dir, f"assigned-shard{idx}.txt")
        if not os.path.exists(path):
            lists.append(None)
            continue
        with open(path, encoding="utf-8") as fh:
            lists.append([line.strip() for line in fh if line.strip()])
    return lists


def report(shard_lists, errors, shards):
    sizes = [len(lst) if lst is not None else None for lst in shard_lists]
    print(f"shards={shards} sizes={sizes} union="
          f"{len({n for lst in shard_lists if lst for n in lst})}")
    if errors:
        print("VERIFY: FAIL")
        for e in errors:
            print(f"  - {e}")
        return 1
    print("VERIFY: PASS (sizes balanced, union complete, intersections "
          "empty, security-finish once/last-shard/last-position)")
    return 0


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__)
    sub = ap.add_subparsers(dest="cmd", required=True)
    for name in ("generate", "verify"):
        p = sub.add_parser(name)
        p.add_argument("--test-dir", required=True,
                       help="dir containing *.e2e-spec.ts (names only)")
        p.add_argument("--shards", type=int, default=16)
        p.add_argument("--out", help="generate: write assigned-shard<N>.txt here")
        p.add_argument("--assigned-dir",
                       help="verify: dir with assigned-shard<N>.txt files")
    p = sub.add_parser("verify-results")
    p.add_argument("--assigned-dir", required=True,
                   help="dir with assigned-shard<N>.txt files")
    p.add_argument("--shards", type=int, default=16)
    p.add_argument("--results", action="append", default=[],
                   help="result TSV file (repeatable; e.g. one per shard)")
    p.add_argument("--results-dir",
                   help="dir whose *.tsv files are all read (sorted)")
    p.add_argument("--only-e2e-suite",
                   help="partial run, one suite or comma-separated list: "
                        "labelled partial, exit 2, never a full gate")
    args = ap.parse_args(argv)

    if args.cmd == "verify-results":
        lists = read_assigned(args.assigned_dir, args.shards)
        missing = [i for i, lst in enumerate(lists) if lst is None]
        if missing:
            print(f"RESULTS VERIFY: FAIL\n  - missing assigned files "
                  f"for shards {missing}")
            return 1
        assigned = [n for lst in lists for n in lst]
        paths = list(args.results)
        if args.results_dir:
            paths += [os.path.join(args.results_dir, f)
                      for f in sorted(os.listdir(args.results_dir))
                      if f.endswith(".tsv")]
        if not paths:
            print("RESULTS VERIFY: FAIL\n  - no --results/--results-dir given")
            return 1
        rows, errors = [], []
        for path in paths:
            with open(path, encoding="utf-8") as fh:
                r, e = parse_results_tsv(fh.read(), source=path)
            rows += r
            errors += e
        errors, summary = verify_results(
            rows, assigned, only_e2e_suite=args.only_e2e_suite,
            parse_errors=errors)
        if args.results_dir:
            # Per-shard binding: each shard's result file must carry
            # exactly its assigned suites in run order (partial: only
            # shard 0, exactly the requested suites).
            try:
                only_names = parse_only_suites(args.only_e2e_suite)
            except ValueError:
                only_names = []
            shard_errors = verify_shard_results(
                args.results_dir, lists, only_names=only_names)
            # Parse errors already counted above; keep only new ones.
            errors += [e for e in shard_errors if e not in errors]
            if errors:
                summary["gate_accepted"] = False
        for line in format_results_summary(summary, errors):
            print(line)
        if errors or summary["failing"]:
            return 1
        return 2 if summary["partial"] else 0

    expected = read_suite_names(args.test_dir)
    if args.cmd == "generate":
        lists = distribute(expected, args.shards)
        for idx, lst in enumerate(lists):
            print(f"shard {idx}/{args.shards} suites: {' '.join(lst)}")
        if args.out:
            write_assigned(lists, args.out)
        return report(lists, verify(lists, expected, args.shards), args.shards)

    lists = read_assigned(args.assigned_dir, args.shards)
    missing = [i for i, lst in enumerate(lists) if lst is None]
    if missing:
        print(f"VERIFY: FAIL\n  - missing assigned files for shards {missing}")
        return 1
    return report(lists, verify(lists, expected, args.shards), args.shards)


if __name__ == "__main__":
    sys.exit(main())
