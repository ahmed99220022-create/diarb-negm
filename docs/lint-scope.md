# Lint scope — what "lint PASS" means (2026-12-18)

Measured on candidate `1aaf3cd1c6e520e10108fc94556328ace0717987`.
This file is the record for the Hassan closing package item 5
(lint outside `backend/src`). No rule was relaxed and no new
`eslint-disable` was added to close it.

## Canonical config

- `eslint.config.mjs` at the repo root is the only config definition.
  It must live at the root: with the config inside `backend/`, every
  file outside `backend/` was silently ignored as "outside of base
  path" (ESLint rc=2 for `../tools`, `../load`, `../perf-evidence`;
  `frontend/sw.js` reported ignored). `backend/eslint.config.mjs`
  re-exports the root config for backend-only runs.
- The repo has no root `package.json`/`node_modules`; the config
  resolves `@eslint/js`, `globals`, `typescript-eslint` and
  `eslint-plugin-prettier` through `backend/package.json`
  (`createRequire`) instead of duplicating devDependencies.
- Type-checked rules (`recommendedTypeChecked`) are scoped to
  `**/*.ts`. Before, they applied to plain JS too, so all 9
  `backend/tools` files were fatal parsing errors
  ("not found by the project service") — i.e. NOT RUN, not PASS.
- Plain JS gets `@eslint/js` recommended + `prettier/prettier`
  (error, same options as TS), with per-runtime globals:
  Node/CommonJS for `backend/tools/*.js` and `perf-evidence/*.cjs`,
  Node/ESM for `**/*.mjs`, k6 injected globals (`__ENV`, `__VU`,
  `__ITER`, ESM) for `load/k6/*.js`, and serviceworker globals for
  `frontend/sw.js`. Root `.prettierrc` mirrors `backend/.prettierrc`
  (`singleQuote`, `trailingComma: all`) so non-backend files are
  formatted to the same style.
- Ignores are generated output only: `**/dist/**`,
  `**/node_modules/**`, `**/coverage/**`. The eslint configs
  themselves are linted (previously `eslint.config.mjs` was ignored).

## Commands (from `backend/`)

- `npm run lint` — full scope, no `--fix`:
  `backend/src/**/*.ts`, `backend/test/**/*.ts`,
  `backend/tools/**/*.{js,mjs}`, both eslint configs,
  `frontend/sw.js`, `tools/**/*.mjs`, `load/**/*.{js,mjs}`,
  `perf-evidence/*.{mjs,cjs}`. It `cd ..` first because the
  flat-config base path follows the cwd.
- `npm run lint:fix` — same scope with `--fix`.
- `npm run lint:js` — the JS/MJS/CJS subset only (25 files).

Memory note: a single ESLint invocation over all of
`backend/src` (508 type-checked files) or all of `backend/test`
(154) was OOM-killed (rc=137) in the 8 GB worker VM while other
teams were running. The gate numbers below were produced chunked
(src: 34 files/chunk, test: 22 files/chunk,
`NODE_OPTIONS=--max-old-space-size=2048`, JSON aggregated). A
chunked PASS and a single-invocation PASS are the same rule set;
only the process layout differs. Do not report a single-invocation
full lint as PASS unless it actually completed.

## Numbers before -> after

Before = `1aaf3cd1` with the old `backend/eslint.config.mjs`.
After = this branch. TS rules are unchanged, so `backend/test`
numbers are identical before/after (no test file was edited).

| Scope | Files | Before | After |
| --- | ---: | --- | --- |
| `backend/src/**/*.ts` | 508 | 0 err / 0 warn (gate) | 0 / 0 (chunked recount, 15 chunks rc=0) |
| `backend/test/**/*.ts` | 154 | FAIL (see below) | FAIL, unchanged |
| `backend/tools/*.{js,mjs}` (+`lib/`) | 9 | NOT RUN: 9 fatal parsing errors | 0 / 0 |
| `frontend/sw.js` | 1 | NOT RUN: ignored (outside base path) | 0 / 0 |
| `tools/*.mjs` | 5 | NOT RUN: all ignored, rc=2 | 0 / 0 |
| `load/**/*.{js,mjs}` (incl. k6) | 5 | NOT RUN: all ignored, rc=2 | 0 / 0 |
| `perf-evidence/*.{mjs,cjs}` | 3 | NOT RUN: all ignored, rc=2 | 0 / 0 |
| eslint configs | 2 (1 before) | NOT RUN: ignored by pattern | 0 / 0 |
| inline JS in HTML | 20 html files | NOT RUN | NOT RUN (see below) |
| `backend/dist` | generated | out of scope | out of scope (ignored) |

JS scope first real run: 25 files, 1,026 errors / 0 warnings —
1,002 `prettier/prettier` (all autofixed) + 24 real findings fixed
by hand: 12 `no-empty` (reason comments in best-effort catches),
9 `no-unused-vars` (unused catch bindings -> optional catch
binding; dead `EXAMPLE_PATH`; dead `clickContaining`/`fill`
harness helpers removed; `manifest` omitted via `delete`),
2 `no-control-regex` (intentional control-char rejection rewritten
as an explicit codepoint check, equivalence unit-checked),
1 `no-useless-escape` (`\/` inside a character class).
After: `npm run lint:js` rc=0, 25 files, 0 errors, 0 warnings,
0 fatal. String/template/regex token streams are unchanged except
for the manual fixes above (verified per file); the rest of the
diff is prettier formatting (trailing commas, arrow parens,
wrapping).

## `backend/test` — FAIL, staged plan (not closed here)

Fresh chunked count: 154 files, **30,709 errors + 2,374 warnings**,
every file has messages, 11,191 errors autofixable.
By rule (errors unless noted): `no-unsafe-member-access` 14,032,
`prettier/prettier` 10,410, `no-unsafe-assignment` 4,567,
`no-unnecessary-type-assertion` 771, `no-unsafe-call` 439,
`no-unsafe-return` 406, `no-unused-vars` 28, `prefer-const` 23,
`restrict-template-expressions` 18, `no-base-to-string` 5,
`no-require-imports` 5, `require-await` 2,
`no-misleading-character-class` 2, `no-redundant-type-constituents` 1;
warnings: `no-unsafe-argument` 2,373 + 1 unused
`eslint-disable` directive (`no-console` in
`finish-32-notifs.e2e-spec.ts`, a rule that is not enabled).
Worst files: `app.e2e-spec.ts` 2,067 errors,
`a2-0347-money-matrix` 676, `fix-refund-loop` 659.

Why not autofix everything here: only the prettier/prefer-const/
unnecessary-assertion subset (~11.2k) is mechanical. A prettier
sample on 3 suites (`app`, `security-finish`,
`translation-r2-no-updatedat-worker`) kept every string literal
identical but grew the files by ~42% lines (4,702 -> 6,707) —
applying that blind to 154 files (51,956 lines) while parallel
teams edit the same suites guarantees merge conflicts, and it
still leaves ~19.5k unsafe-type errors, so the blocker would
remain FAIL with maximum churn. The unsafe-* bulk comes from
untyped supertest/`any` response bodies; closing it properly
means typed response helpers, not per-line casts.

Staged closure plan (each stage its own branch + chunked recount
recorded here; security-finish suite always last in e2e batches):

1. Mechanical stage, per directory batch of ~25 files:
   `eslint --fix` limited to `prettier/prettier`, `prefer-const`,
   `no-unnecessary-type-assertion` (autofixable subset), then run
   the touched e2e suites on a fresh DB. Expected: -11,191 errors.
2. Typed-helper stage: add typed supertest response helpers in
   `backend/test` (shared `letters-name.ts`-style support module)
   and migrate suites batch by batch; this is what removes
   `no-unsafe-member-access`/`assignment`/`call`/`return` and the
   `no-unsafe-argument` warnings at the source. No `as any`
   sprinkling, no rule downgrade for test files.
3. Residue stage: `no-unused-vars`, `restrict-template-expressions`,
   `no-require-imports`, `require-await`,
   `no-misleading-character-class`, the unused disable directive.
4. Final: full chunked recount 0/0, then `npm run lint` is a real
   full-scope PASS. Until then any "lint PASS" claim must name its
   scope (e.g. "src + JS scope PASS, backend/test FAIL 30,709/2,374").

## Inline frontend JS — NOT RUN

`frontend/index.html` carries 45 inline `<script>` blocks
(~65,598 lines, ~4.94M chars); `frontend/privacy.html` 2 small
blocks; 17 harness files under `frontend/tests/` ~94k chars.
There is no HTML ESLint plugin in the installed dependencies, so
this code has no official lint coverage and is **NOT RUN**, not
PASS. Mitigations today: substring pins in `backend/src/*.spec.ts`
and the Chromium harness. Closing it needs either an
`eslint-plugin-html`-style dependency (new devDependency +
lockfile change, owner decision) or extracting the inline JS to
real files (large refactor against the pin specs). Neither is
done here; do not claim frontend lint coverage beyond
`frontend/sw.js`.

## Exact PASS wording allowed after this branch

- "`backend/src` lint PASS (508 files, 0/0, chunked recount)".
- "JS scope lint PASS (25 files: backend/tools, frontend/sw.js,
  tools, load incl. k6, perf-evidence, both eslint configs)".
- "`backend/test` lint FAIL (30,709 errors / 2,374 warnings,
  staged plan in docs/lint-scope.md)".
- "Inline HTML JS lint NOT RUN".
- Never an unscoped "lint PASS" while `backend/test` fails.
