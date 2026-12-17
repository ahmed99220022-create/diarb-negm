# Release Candidate reconciliation — 2026-12-17

- Base (frozen main): `328209e3e5f38dd33c32abc64fd92b77344f9763`
- Live frontend: `408547539983edcafe8d358e098b1773e788ad17`
- Branch: `integration/release-candidate-20261217` (not merged to main, not published, production untouched)

## Merge map (in order)
1. fix/verify-chain-counts-20261217 (4d9136c) → 16eb6ee0
2. fix/r4-partial-migration-failure-20261217 (aaf386e) → b8b35826
3. test/translation-lifecycle-integration-20261217 (057fd76c) → 9697a8e6
4. fix/translation-r2-no-updatedat-worker-20261217 (6d027fd) → 8b11e184
5. fix/i18n-gaps235-20261217 (c968a345) → 047facba
6. fix/f32-courier-rejected-20261217 (443f4ea) → 35ba6b51
7. fix/r6-emergency-delegation-20261217 (dd42f492) → 154bf8bc
8. fix/p4-ops-integration-20261217 (170d037) → 79cdf2b3
9. test/gap-data-20261217 (d203507) → 423de561
10. test/gap-money-20261217 (472cf33) → 77c0b4f2
11. test/a2-0506-fix-20261217 (a104ec5) → bddc225d
12. test/gap-ops-20261217 (9809dcfc) → 2de7ca0c — conflicts: migrations union (emergency-delegation + gap-ops d/e/f/g before RLS sweep, chain 71 + 2 convergent = 73 recorded), derived verify counts kept, commerce cancel-first + audit kept, README union, audit-arch2 count 73.
13. chore/quality-baseline-remediation (1a7dd919 at merge time) → 0b037ba6 — spec conflicts resolved to quality typing, display-audit status kept.
14. fix/svc-cancel-paid-pending-20261217 (772fb41) → cf49cfe2 — svc guards + confirmed-money messaging union.
15. test/gap-security-20261217 (c149aed) → 2c565e7e — dnMinePayBtnHTML kept, esc→escJs.
16. fix/r1-payment-display-unified-20261217 (a2d3ab68) → b789b12d — ops fields union (paymentProof + split fields), R1 spec/label kept.
17. fix/p1-security-money-20261217 tip (0f7b019) → 15591633 — R1 central proof supersedes older display hunks (42 html conflicts resolved to R1 side); P1 spec updated to R1 rule.
18. Integration fixes → 64ed1faf, fbe07c6f (gap-security spec typing, SQL allowlist insertGuard/updateOrderGuard reviewed literal-only, svc/p1 harnesses, R6 delegation i18n DICT entries).

## Live vs candidate
- `git diff 4085475 HEAD`: 137 files, +17,918 / −1,240. Candidate is a superset direction (live is ancestor-side); no live-only file content identified outside candidate history — live frontend changes are in main history up to 328209e. Full file list: `git diff --name-status 408547539983edcafe8d358e098b1773e788ad17 HEAD`.
- Migrations: 74 SQL files on disk = 71 chain + 2 convergent (ultimate-db-hardening, audit-append-only) + 1 rollback (outside chain). New since live (schema_migrations 67): translation-lifecycle, emergency-delegation, gap-ops-d/e/f/g, then rls-deny-all + rls-default-privileges (already in chain order before sweep). Expected recorded rows after run-all: 73, second-run skips 71. Gated estate-fee drop remains outside chain, unapproved, not executed.
- Production migration NOT RUN. Publish NOT RUN.

## Tests on candidate (affected)
- `npx tsc --noEmit` full: PASS zero errors.
- Jest affected (audit-arch2, display-audit*, r1-payment, p1-pending, gap-security, gap-money*, gap-data, gap-ops b/c/e/f/g, i18n-coverage, translation-lifecycle, svc-cancel): 19 suites, 373/373 PASS zero FAIL.
- NOT RUN: full gate (unit+e2e+Python+Chromium) on candidate SHA, verify-chain on candidate, e2e suites, lint full, production.
