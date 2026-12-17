# R4 — Partial migration failure & INVALID index

Date: 2026-12-17. Branch: `fix/r4-partial-migration-failure-20261217`
(base `4d9136c`). Isolated throwaway PostgreSQL 16.4 only
(own port/data dir under `/var/tmp`, user `nobody`). No production,
no `main` merge, gate `4085475` untouched.

## The risk

`run-all.sh` runs each migration file in its own `psql` invocation
with `ON_ERROR_STOP=1` and no `-1` transaction wrapper, because 8
chain files use `CREATE INDEX CONCURRENTLY`, which cannot run inside
a transaction block. Consequences of a mid-file failure:

1. Statements before the failure persist (no atomicity per file).
2. The file is **not** recorded in `schema_migrations` — recording
   happens only after the file exits 0. The registry never claims a
   failed file succeeded.
3. A failed `CREATE INDEX CONCURRENTLY` leaves an **INVALID** index.
   On re-run, `CREATE INDEX CONCURRENTLY IF NOT EXISTS` sees the
   name, skips it, exits 0, and the runner would record a **false
   success** with a dead index (planner ignores invalid indexes:
   performance impact only, no data loss, no wrong results).

Affected files (chain): `perf-report-indexes.sql`,
`audit-arch-indexes.sql`, `audit-arch2-indexes.sql`,
`fk-support-indexes.sql`, `phase4-d3-ledger-sum-indexes.sql`,
`ultimate-db-hardening-indexes.sql`, `ultimate-perf-indexes.sql`
(+ `manual/scale-search-trigram.sql`, outside the chain).
All are non-unique indexes, so an invalid one is always repairable
by reindex; it cannot be blocked by duplicate data.

## The fix (`run-all.sh`)

`repair_invalid_indexes()` runs before the chain and again after it:

- Finds every invalid index in `public`
  (`pg_index.indisvalid = false`).
- `REINDEX INDEX CONCURRENTLY` each one (own statement, no
  transaction block).
- If reindex fails, or any invalid index remains, the runner exits
  non-zero with an explicit `FAILED` line — it never records
  migration success over a dead index. A unique index that is still
  invalid because duplicates exist therefore blocks loudly until a
  human resolves the duplicates.

## Proof (29 PASS / 0 FAIL, throwaway PG)

1. **Clean reference run**: exit 0, 68 registry rows, 0 invalid
   indexes, catalog fingerprint
   `84620f16850f8eb5094f7cb26e4e898b` (columns, indexes,
   constraints, triggers, RLS flags, registry name+checksum).
2. **Partial failure after first DDL** (scratch copy of the chain,
   `SELECT 1/0` injected immediately after the
   `CREATE TABLE content_translations` statement in
   `translation-lifecycle.sql`): runner exit 1, `FAILED
   translation-lifecycle.sql`, file **not** recorded, 63 prior
   files recorded, first DDL persisted (table exists), later DDL in
   the same file absent (status index missing), gated estate drop
   not applied.
3. **Recovery re-run** (original file restored): exit 0, 68 rows,
   0 invalid indexes, fingerprint **identical to the clean run**.
4. **No-op re-run**: exit 0, `SKIP` 66, `APPLY` 0, fingerprint
   unchanged.
5. **Invalid-index mechanism**: `CREATE UNIQUE INDEX CONCURRENTLY`
   over duplicate rows fails and leaves 1 invalid index;
   `IF NOT EXISTS` re-run exits 0 while the index stays invalid
   (the false-success mechanism, demonstrated).
6. **Unrepairable**: with duplicates still present, `run-all.sh`
   exits 1 with `FAILED reindex …` — explicit, no success recorded.
7. **Repair**: after removing the duplicate, `run-all.sh` prints
   `REINDEX public.r4p_dup_uniq`, exits 0, index valid+unique,
   0 invalid indexes, fingerprint back to the clean value after
   scratch cleanup.

`verify-chain.sh` re-run: **PASS 266/0, exit 0** (`VERIFY-CHAIN:
ALL PASS`), completed 2026-12-17 on a fresh healthy private
throwaway PostgreSQL 16.4 (own port 5637 and data dir under
`/var/tmp`, user `nobody`; no shared cluster, no production, gate
`4085475` untouched). An earlier attempt on a different throwaway
PG had crashed mid-run with an environment write-permission
failure after 141 PASS lines; that was environmental, and the
full re-run on the healthy cluster closes it.

## Completion proof — unique index with duplicates (25 PASS / 0 FAIL)

Scratch copy of the chain plus one appended test file
(`r4final-unique-dup-test.sql`, scratch only, never in the real
chain) creating a table with duplicate codes and then
`CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS`, on the same
private PG:

1. **Duplicates present**: runner exit 1, explicit
   `FAILED r4final-unique-dup-test.sql`, duplicate cause visible
   in the log, test file **not recorded** in `schema_migrations`
   (66 prior chain rows, convergent not reached), index left
   `indisvalid=false, indisready=false, indisunique=true`.
2. **Re-run, duplicates still present**: repair pass exit 1 with
   explicit `FAILED reindex public.r4final_dup_code_uniq`, test
   file still not recorded, registry unchanged at 66 rows, index
   still invalid. No false success is ever recorded.
3. **Duplicate removed, re-run**: `REINDEX
   public.r4final_dup_code_uniq`, exit 0, `MIGRATIONS DONE`, test
   file recorded only now (69 rows = 67 chain incl. test file +
   2 convergent), index state
   `indisvalid=true, indisready=true, indisunique=true`, and all
   341 public indexes valid and ready (0 invalid, 0 not-ready).
4. **No-op re-run**: exit 0, `SKIP` 67, index still
   valid+ready.

## Scope of the fix — what it does and does not cover

Does:

- Repair invalid indexes in the **`public` schema only**, before
  the chain and again after it, via `REINDEX INDEX CONCURRENTLY`
  per index (quoted `schema.index` names via `format('%I.%I')`).
- Fail explicitly (non-zero exit, `FAILED …` line, no
  `MIGRATIONS DONE`) when a reindex fails or any invalid public
  index remains — e.g. a unique index whose duplicates still
  exist blocks until a human removes them.
- Preserve the registry rule: a chain file is recorded in
  `schema_migrations` only after it exits 0, so a file that
  failed on a unique-index build is never recorded as success
  (proven above).

Does not:

- Make migration files atomic. Per-file partial DDL still
  persists by design (`CREATE INDEX CONCURRENTLY` cannot run in
  a transaction block); convergence relies on idempotent DDL,
  proven by fingerprint equality.
- Fix duplicate data, drop/recreate indexes, or repair indexes
  outside `public`. It also keys on `indisvalid=false`; the
  completion proof verifies `indisready` returns to `true`
  alongside validity after repair.
- Support two `run-all.sh` invocations racing each other: an
  index still being built concurrently by another runner also
  reads `indisvalid=false`. Run one migration runner at a time
  (the existing operating assumption).
- Change any chain file. All 8 chain `CREATE INDEX CONCURRENTLY`
  files are non-unique, so their invalid indexes are always
  reindex-repairable; the unique-index path above is the
  future/manual case and blocks loudly instead of succeeding
  falsely.

## Irreversible DDL & recovery plan

- Chain files contain no `DROP TABLE` / `DROP COLUMN` / `TRUNCATE`
  (grep-verified; `audit-append-only.sql` mentions DELETE only in
  trigger definitions that *block* it). Chain DDL is additive and
  idempotent (`IF NOT EXISTS` / DO-checks), which is exactly why
  re-running after a partial failure converges — proven by the
  fingerprint equality above.
- The one irreversible file, `manual/remove-estate-listing-fee.sql`
  (drops 6 estate-fee columns + 2 config keys), is gated outside
  the chain and was not executed; `run-all.sh` only reports its
  registry state. It runs solely via
  `manual/run-gated-estate-drop.sh` with Ahmed's separate explicit
  approval, after `archive-estate-listing-fee.sql` has copied the
  data to RLS archive tables.
- Recovery from any partial chain failure: fix the cause, re-run
  `run-all.sh`. Recorded files skip by checksum; the failed file
  re-runs from its first statement and its idempotent DDL converges;
  invalid indexes are reindexed or block explicitly. No registry
  row is ever written for a file that did not exit 0, and a changed
  already-applied file fails checksum verification instead of
  silently skipping.
- Residual limit: per-file atomicity does not exist (by design,
  CONCURRENTLY). A failure between a data backfill and its index
  leaves backfilled data in place; backfills in the chain are
  written to be re-runnable, and the fingerprint proof covers the
  schema side. Convergent files (`ultimate-db-hardening.sql`,
  `audit-append-only.sql`) re-run every invocation; if one fails
  after a previous success, its old registry row remains — the
  exit code, not the registry, is the evidence (documented in R4
  chain proofs).
