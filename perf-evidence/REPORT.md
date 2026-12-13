# DIARB NEGM — Team C: memory/perf soak + vendor endpoint

Branch `blocker-perf` from `40d30f2` (ultimate-integration untouched).
Local/staging only: own throwaway PG 16.4 on 127.0.0.1:5541
(`/var/tmp/pg-perf-data`), local API instances, no push/deploy/prod,
no real notifications/payments.

Staging data: seed + scale fixture (`scale-seed.sql`): 600 vendors
(550 approved clones), 5,594 products, 11,000 paid orders,
2,011 users. This is heavier per vendor-list request than the
current live catalogue (summary context loads orders/bookings/
payments for the 100 listed vendors).

## Vendor endpoint query reduction (commit 991c5f1)

Measured with TypeORM `DB_LOGGING=true` query-line counting, one
request, `GET /vendors?limit=100`, warm heal TTL:

| caller | before | after |
|---|---|---|
| guest (cache miss) | 17 | 13 |
| customer | 31 | 21 |
| admin | 21 | 16 |

Re-verified 2026-12-13 on a rebuilt staging DB (before = parent
40d30f2 built separately, same DB): counts reproduced exactly
(17/31/21 -> 13/21/16). Admin response byte-identical; guest and
customer responses set-identical when sorted by id — raw order
differs from index ~50 because cloned vendors share createdAt and
the list query has no secondary sort key (pre-existing tie
nondeterminism, untouched by 991c5f1; worth a tie-breaker fix). Guest cache-hit = 0 queries (public cache 30s,
bounded 200 entries / 20MB in `http-cache.ts`).

Changes: subscription-summary context shared with enrichVendors
(owners/subs/plans/slugs once, not twice: −4); requester row loaded
once in listVendors (−1 auth, −1 more inside effectivePermissions);
effectivePermissions 4 capacity counts → 1 query (−3);
liveVendorIdsFor one DISTINCT UNION instead of full order/booking
row loads (−1..2); narrow selects (mine vendors, favoriteIds).

Tests: `blocker-perf.spec.ts` (new, combined-count equivalence +
preloaded user), rbac/ultimate-perf/audit-perf/vendor-titles/
vendor-activation specs pass (49+7 tests). `nest build` exit 0.

Remaining per-request cost (customer, 21 queries): vendors page 1,
guard user 1, requester 1, employee 1, capacity counts 1,
role rows 1, favorites 1, mine+live 2, summary context 12
(users/categories/subs/plans-all/payments/refunds/wallet/
price-history-all/orders/bookings/app-config/terms-history).
The summary context is now the dominant cost: it loads ALL orders
+ bookings + payments + wallet entries for the 100 listed vendors
to compute commission/standing, plus all plans + all price
history. Next lever (not done here, behaviour-risk): aggregate
commission in SQL / scope price-history to used plans.

## Multi-instance (same staging DB)

3 instances: 3541 `SCHEDULER_ENABLED=false`, 3542 `false`,
3543 `true`. Logs: two "API-only replica, scheduler not started",
exactly one "subscription scheduler started" + one boot daily-job
report (suspended 0, reminders 39 staging rows, errors 0).
`GET /vendors?limit=50` byte-identical across all three; bench on
3542 zero errors; DB connections 30 idle + 1 active (pool max
10/instance default). Production note: Supabase session pooler
cap is 15 clients, so replicas MUST split via `DB_POOL_MAX`
(e.g. 2×5) — default 10×N will be refused at the pooler.

## Soak / RSS diagnosis

Two runs, same staging shape (600 vendors etc.), one API instance
(scheduler off), monitor preload every 5s (RSS/heap/external/ELD/
CPU/handles), DB sampler every 30s, forced-GC probes at idle ends
(SIGWINCH; SIGUSR2 kills the app via Nest enableShutdownHooks —
found the hard way, do not use it as a diagnostic signal).

Run 1 (full, 2026-12-13 07:58-09:40Z): idle 1m, moderate 30m
(auth conc6 + guest conc6), idle 5m, sustained 60m (auth conc15 +
guest conc10), idle 5m; a VM restart during the repeat phase wiped
the /var/tmp raw logs, so run-1 numbers below are the checkpointed
phase summaries/bench JSON, and run 2 re-measured the plateau with
durable raw evidence in `results/`.

Run 1 results: baseline RSS 215.4MB, heap-after-GC 48.8MB.
Moderate 30m: 288,983 requests, 0 errors (auth 19.6 rps, guest
140.9 rps mostly public-cache hits); RSS 292->678MB (max 681),
heapUsed max 224.8MB, CPU mean 56% of one core (VM shared with
other workers; ELD p95 max 595ms reflects that contention), handles
25-26 flat; idle-after heapUsed 49.7MB (== baseline live heap),
RSS stayed 678MB. Sustained 60m: 903,514 requests, 0 errors (auth
29.3 rps, guest 221.7 rps; auth /vendors p50 623ms p95 1289ms);
RSS samples 652MB (6m in) -> 700MB (31m) -> 712MB at end.

Run 2 (confirmation, raw in results/): idle RSS 200.9MB heap-GC
50.2MB; warm5 at sustained conc: RSS 382->673MB (max 683.5);
sustained20: RSS 673->698MB, least-squares slope +16.1MB/h,
heapUsed sawtooth 57-260MB (slope +26.9MB/h, end below start),
CPU mean 88.5% one core, ELD p95 max 92.7ms, handles 38-39 flat,
356,129 requests 0 errors; idle 5m: RSS fell to 373.6MB,
heap-after-GC 47.6MB; repeat-moderate5: RSS back to 661MB max,
83,857 requests 0 errors; final idle 5m: RSS 370.9MB,
heap-after-GC 47.8MB. DB: max 11 conns (pool 10 + sampler),
max 5 active at sample instants, idle-in-transaction always 0.

Diagnosis: NOT a live-heap leak. Heap-after-GC is 47.6-50.2MB at
every idle checkpoint across both runs and ~1.19M+0.44M requests;
handles flat per concurrency level; external/arrayBuffers return
to ~4.8/1.0MB idle; public cache is bounded (200 entries/20MB);
SSE stream map and email-code locks delete on close; the only
unbounded structures are per-key rate-limit maps whose keys are
never deleted when windows empty (loginFailures, inboxCodeSends,
adBumpHits, uploadHits, backup rate) — bytes per key, a slow
multi-million-key concern, not this. The 962MB-class RSS is a
working-set/allocator plateau: RSS jumps ~470MB within minutes of
load while heapTotal peaks ~250-320MB, i.e. roughly half the RSS
sits outside the V8 heap (glibc arenas across 11 threads, zlib
gzip buffers, pg/socket buffers, JIT/code). It plateaus
(~680-712MB at conc 12-25 on this catalogue), does not grow
materially over 60m sustained, and partially returns on idle
(698->374MB in 5m run 2; run 1 idle stayed 678MB — page return is
allocator/timing dependent). Idle RSS does not return to the
201MB cold baseline (371MB after GC): ~170MB retained
code/cache/arenas. Higher concurrency or a bigger summary context
(more orders per listed vendor) plausibly reaches the observed
962MB; heap caps alone will not bound it. Levers, in order:
(1) shrink per-request working set — SQL-aggregate the vendor
summary context (dominant cost, above) and/or lower default list
limit; (2) test MALLOC_ARENA_MAX=2 / jemalloc-style tuning on
staging before adopting; (3) size instance memory for a ~0.7-1.0GB
plateau per replica at this catalogue scale, or cap concurrency.
No code change made for memory in this branch: no leak to fix,
and allocator tuning needs its own A/B.

## Capacity model (30k users/day)

Not a claim — an arithmetic model from the measurements above,
single instance, this catalogue shape, shared/contended VM.
Measured: auth-heavy mix saturates ~1 core at ~29-35 rps
(/vendors?limit=100 auth p50 326-623ms); guest public-cache mix
runs 141-262 rps alongside at near-zero DB cost. Assume 30k DAU
x 20 API requests/day = 600k/day = ~7 rps average; a 5x peak
factor = ~35 rps peak. If >=80% of peak is guest/cacheable, one
instance of this size is roughly at its CPU edge; if most peak
traffic is authenticated vendor-list-class requests, one instance
is NOT enough (auth vendors alone ~10 rps at conc15) and 2-4
replicas + the summary-context aggregation are needed. DB pool:
split DB_POOL_MAX across replicas (Supabase session pooler cap
15). Memory: budget ~1GB RSS per replica until the working-set
levers above are measured. Validate with a production-shaped
catalogue and uncontended CPU before committing to 30k DAU.
