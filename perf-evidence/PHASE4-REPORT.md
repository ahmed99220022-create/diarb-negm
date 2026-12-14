# Phase 4 — Performance + load evidence (candidate 872c6a3)

LOCAL ONLY. Base `872c6a3cddbd95811b0ce239251d6926c1dc6bec` verified
read-only in `~/workspace/diarb-negm-audit-unified-63a3840`; all work in
own worktree `~/workspace/diarb-negm-phase4-perf-872c6a3`, branch
`phase4/perf-load-872c6a3-20261214`. Own throwaway PG 16 on
127.0.0.1:5591 (`/var/tmp/pg-phase4perf-data`, DB `diarb_phase4perf`),
API :3591, scheduler off, synthetic data only. No prod/push/deploy/
purchase/backup activation. Session cap UNSET / idle OFF untouched.
Live `ee73f38` untouched. **No 1M-concurrent claim** — shared VM
(load avg 6–18 on 4 cores during runs; API got ~20% of one core),
generator and server on the same box. Latency/rps below are
regression signals under contention, NOT capacity.

Fixture: fresh seed + `perf-evidence/scale-seed.sql` = 600 vendors,
5,594 products, 11,000 paid orders, 2,011 users. Query counts =
TypeORM `query:` lines per warm request (`DB_LOGGING=true`); benches
run with logging OFF. Local rate limits raised for the bench only
(IP 120000/min, user 60000/min; prod ceilings untouched).

## Defect found & fixed (severity: medium — hot-path waste)

**Vendor list loaded every historical Order/Booking/Refund/Wallet row
for the page to accrue commission it then throws away.**
`loadSubscriptionContext` always ran those 4 loads; `enrichVendor`
never emits `commissionAccrued/Owed` or `pendingRefundDeductions` on
the list shape (money stripped for non-private readers, fields absent
even for admin), and standing/status/pattern derive from
subs+payments+terms only. Fix: `commission:false` opt threaded
`listVendors → summariesFor → subscriptionSummariesWithContextFor →
loadSubscriptionContext`; default stays full math for
subscribers/dues/single-vendor/finance. Regression:
`backend/src/phase4-perf.spec.ts` (2 tests: list mode touches no
Order/Booking/Refund/Wallet repo; default still loads all four).

Equivalence: guest/customer/admin `/vendors?limit=100` and customer
`limit=20` bodies **byte-identical** before/after (same order).

## Query counts (before → after, deterministic, reproduced ×2)

| request | before | after |
|---|---|---|
| guest GET /vendors?limit=100 (cache MISS) | 13 | **9** |
| guest same (HIT) | 0 | 0 |
| customer GET /vendors?limit=100 | 21 | **17** |
| customer GET /vendors?limit=20 | 21 | 17 (by construction, −4) |
| admin GET /vendors?limit=100 | 16 | **12** |
| GET /auth/me | 6 | 6 |
| GET /auth/permissions | 10 | not re-run |
| guest GET /categories (MISS) | 1 | not re-run |
| GET /health | 0 | 0 |

Auth guard = 1 join query (user+session+nonce) — verified in code +
phase3-perf spec; `/auth/me` total 6. Public cache: single-flight
verified live after fix — 10 concurrent guest misses on a fresh key =
1 MISS + 9 HIT, **9 queries total** (not 10×9). Authenticated
`/vendors` = `Cache-Control: private, no-cache`, never public-cached;
guest = HIT with `public, max-age=30, stale-while-revalidate=60`.

## Load smoke (logging OFF, contended VM — indicative only)

Before fix (valid token): guest cached vendors20 c10 369 rps
p50 10/p95 81/p99 97ms; customer vendors20 c1 7.3 rps p50 114ms,
c10 11.3 rps p50 834/p95 1310ms; customer vendors100 c10 4.8 rps
p50 2013ms; auth/me c10 47.9 rps p50 97/p95 261ms; mixed c25
33.8 rps p50 645/p95 1359ms. All 0% errors. API RSS ≤409MB.

After fix: guest cached c10 337 rps p50 12/p95 83ms; customer
vendors20 c1 6.9 rps p50 119ms, c10 13.3 rps p50 709/p95 1007ms;
customer vendors100 c10 4.2 rps p50 2202ms; auth/me c10 38.3 rps
p50 216/p95 397ms; mixed c25 32.0 rps p50 706/p95 1377ms. All 0%
errors, API CPU ~19–24% of one core (starved by neighbours),
RSS ≤511MB. **Latency delta is within VM-contention noise — the
proven gain is −4 queries and ~2,000 order rows (limit=100 page)
not loaded per list request; do not read rps as capacity.**

auth/me c50 attempt collapsed (67s p95, 49×408/reset) while VM load
avg hit 18.5 — NOT RUN as a valid measurement; needs a quiet box.

## SSE cap shed — PASS

`REALTIME_SSE_MAX_CONNECTIONS=25` (local), 6 users × 5 streams
(per-user max 5): first 25 held 200, next 5 = **503 +
Retry-After 20–30s** (jittered), slots freed on close (new stream
200 after). Default cap 5,000/process, ceiling 50,000 (code-checked).

## Tests

- PASS `phase4-perf` (2), `phase3-perf` + `blocker-perf` (14 total
  with phase4), `http-cache` + `audit-perf` + `final-gate-perf` +
  `ultimate-perf` (28). `--maxWorkers=1`.
- PASS `nest build`.
- NOT RUN: full jest / python e2e / chromium (integration gate owns),
  k6 stages, soak, staging-shaped load.

## Residual risks

- Authenticated `/vendors` still 17 queries and loads subs/payments/
  terms for the whole page; summary aggregation in SQL remains the
  next lever (finance-math equivalence harness required first).
- No quiet-box or staging-shaped numbers exist; p95 gates in
  `load/README.md` are unproven at any stage. Rate-limit defaults
  (1200/min/IP) will shed real load long before these rps — by design.
- RSS grew 254→511MB across bench sequence (cache + heap); no soak
  run, leak neither proven nor excluded.
- Query-count windows can include background timer queries (one
  guest-miss window read 17 vs true 13); counts above reproduced ×2.
