# Phase3 Team A — auth /vendors performance (candidate 8b01643)

Branch `phase3/perf-auth-vendors-20261214` from `8b01643`, in worktree
`~/workspace/diarb-negm-backup-integrated`. Local only: own throwaway
PG 16.4 on 127.0.0.1:5557 (`/var/tmp/pg-phase3a-data`, DB
`diarb_phase3a`), API on :3557, `DB_LOGGING=true`, pool max 10,
scheduler off. No prod/push/purchase. Session cap/idle policy
untouched (UNSET defaults preserved). **No 1M-concurrent claim** —
numbers below are this fixture, this shared VM only.

Fixture: fresh seed + `perf-evidence/scale-seed.sql` = 600 vendors,
5,594 products, 11,000 paid orders, 2,011 users (same shape as the
2026-12-13 blocker-perf evidence). Query counts = TypeORM `query:`
log lines for one warm request; bench = local fetch loop, conc 10.
The VM is shared with other workers, so absolute rps/latency are
contended; query counts are deterministic and reproduced exactly
across two AFTER runs.

## Defects found & fixed

1. **Guard = 3 sequential point lookups per request** (user, auth
   session, logout nonce) in both JwtAuthGuard and OptionalJwtGuard.
   Now one LEFT JOIN (`loadGuardAuthRows`, src/common.ts) returning
   the same gate columns; checks keep order/messages; session/nonce
   joins are PK/unique-hash so no fan-out; non-UUID sub/sid resolves
   to no-row instead of a uuid cast. Fake-DS unit specs (stub `.query`
   returning [] for unknown SQL) keep the repository path — real-DS
   detection via `driver`+`options` markers (two auth specs caught
   this during the run and now pass).
2. **listVendors ran effectivePermissions twice** (maySeeNonApproved
   + scoped-employee append: employee + capacity counts + role rows,
   ×2) and loaded the requester full row (passwordHash included).
   Now resolved once, narrow gate-column select. getVendor likewise:
   requester loaded once, maySee resolved at most once across its
   two gates, shared with fullVendorIdsFor.
3. **Pagination tie nondeterminism**: vendor list ordered by
   createdAt DESC only; tie batches (seed/clones) could repeat/vanish
   across limit/offset pages (noted as open in REPORT.md). All three
   list paths now `(createdAt DESC, id DESC)` total order.
4. **auth/me + login/refresh duplicate loads**: me() reloaded the
   user inside sessionBinding; token() re-resolved the whole binding
   (4 queries) that login/refresh already had for the response.
   Preloaded user/binding now passed through; sessionBinding selects
   only read columns (vendors id/status, courier view fields, etc.);
   /auth/permissions resolves eff+binding in parallel.
5. **Public cache**: (a) no single-flight — every concurrent guest
   miss at TTL expiry ran full controller+DB (thundering herd);
   now leader/waiter coalescing (10s cap, failure wakes waiters).
   (b) raw query-string key fragmented entries by param order —
   canonical sorted key. (c) FIFO eviction could drop the hot
   /vendors entry — true LRU on hit. (d) gzip copies unaccounted in
   the 20MB bound — counted.
6. **Pool monopolisation**: loadSubscriptionContext fired all 12
   loads at once; one /vendors request could check out the whole
   pool (max 10, less per replica under D1 budget). Bounded to 4 in
   flight, same queries/results/order.

## Measured (same DB/data, before → after ×2)

| request | queries before | after |
|---|---|---|
| guest GET /vendors?limit=100 (miss) | 13 | 13 |
| guest same (hit) | 0 | 0 |
| customer GET /vendors?limit=100 | **26** | **21** |
| admin GET /vendors?limit=100 | 18 | 16 |
| customer GET /vendors?limit=20 | 26 | 21 |
| customer search limit=20 | 21 | 19 |
| GET /auth/me | 9 | 6 |
| GET /auth/permissions | 12 | 10 |

Customer −5 = guard join (−2) + effectivePermissions dedupe (−3).
Guest miss unchanged (no auth path) — but see single-flight:

- **10 concurrent guest misses (unique key): 13 queries total,
  1 MISS + 9 HIT** (before: 10 full misses ≈130 queries).
- Bench conc10 (contended VM, indicative only): customer
  /vendors?limit=100 3.0 → 6.6 / 7.1 rps, p50 4324 → 1643 / 1469ms;
  customer limit=20 10.9 → 22.2 / 22.0 rps; guest cached
  81.8 → 199 / 240 rps. Zero errors throughout.
- Pool during customer bench: 10 conns total (pool max), sampled
  active ≤2 — Node CPU (enrich/JSON of 100 rows + summary math over
  ~2,000 order rows for the page) is the bottleneck at this shape,
  not DB connections.
- Equivalence: guest/customer/admin limit=100 bodies sorted-by-id
  byte-identical before/after; raw order differs only by the new
  deterministic tie-break. Pages offset 0/100/200 disjoint, repeat
  page identical order.
- Auth negatives live: garbage token 401, logout → me 401,
  revoked token on /vendors = guest 200.

## Tests

- New `src/phase3-perf.spec.ts` (9 tests): guard join mapping /
  sid-bound nonce / revoked / non-UUID / hash-only param,
  listVendors eff-once counts, cache key/LRU/gzip-bound,
  single-flight success + leader-failure wake.
- Passing suites: phase3-perf, http-cache, blocker-perf,
  final-gate-perf, pagination (38 tests); offline-off02-off03, rbac,
  security-audit-2026-12-12, ultimate-security, audit-perf,
  ultimate-perf, vendor-titles, vendor-activation (88);
  src/auth/* (13 suites) + d1-pool-budget + scale — 222/226 first
  run, the 4 failures were the fake-DS `.query` detection above,
  fixed; phase2-auth-hardening + session-proof + phase3-perf
  re-run 41/41 pass.
- `nest build` exit 0. Full jest/python/chromium NOT run (scoped
  team; integration gate owns those).

## Remaining / next levers (not done, behaviour/finance risk)

- Summary context still loads ALL orders/bookings/payments/refunds/
  wallet rows for the listed vendors (dominant per-request cost,
  ~12 of 21 customer queries and most CPU). SQL aggregation of
  commission must reproduce orderMoney/bookingMoney + terms-history
  + refund netting exactly — finance-math change, needs its own
  equivalence harness before touching.
- `(status, createdAt, id)` index would make the tie-broken page
  order index-only; current `(status, createdAt)` + top-N sort is
  2.6ms at 600 vendors (EXPLAIN ANALYZE). Adding it = migration +
  migration-count test updates; defer to integration.
- Authenticated /vendors is uncacheable by design (per-user phone/
  favorites/money visibility); guest path is the cacheable one and
  now stampede-proof. Default limit 100 remains the big lever for
  auth latency if product accepts a smaller page.
