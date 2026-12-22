# Phase7-B capacity / scale plan (local foundations, flags OFF)

Canonical base `f1cac0e`. Live `ee73f38` untouched; no prod, push,
deploy, or purchase in this phase. Session absolute cap **UNSET**,
idle logout **OFF**. **No capacity claim at any stage** — a stage is
proven only by its staging-shaped evidence (gates in
`load/README.md`); localhost numbers are regression signals.

## Current shape (audited on f1cac0e)

- Stateless API: sessions/tokenVersion, business state, OTP counters
  in Postgres; uploads in Supabase Storage (not local disk); mail
  file-outbox is local-dev only. Two full Nest replicas against one
  synthetic PG were booted locally in Phase7-B (token issued on A
  accepted on B; 600 split requests 200; pool conns exactly
  2×10; killing B left A serving).
- Every scale seam defaults OFF: `SCALE_REDIS_ENABLED` (+
  `SCALE_RATE_LIMIT_REDIS`, `SCALE_SSE_REDIS`, `SCALE_CACHE_ENABLED`),
  `SCALE_QUEUE_ENABLED`, `SCALE_CDN_ENABLED`, `DB_POOL_MODE=session`.
  Flag-off = historical single-instance semantics; limiters, public
  cache (200 entries/20 MB), tiers cache (5 min), SSE streams and
  observability counters are per-process and multiply/stale by
  replica count. Production boot refuses an orphan Redis sub-flag
  without the master flag (Phase7-B) instead of silently degrading.
- `SCALE_CACHE_ENABLED` is a tested seam with **no production
  caller** (boot warning says so). Queue ON without Redis is the
  bounded in-process queue: per-replica, jobs lost on restart
  (boot warning, Phase7-B). Redis queue is at-least-once
  (claim/ack/visibility sweep/DLQ cap); every API replica is also a
  queue worker — there is no separate worker deployment yet, and
  `SCHEDULER_ENABLED=false` does not stop queue consumption.
- Scheduler: exactly one replica should run it
  (`SCHEDULER_ENABLED=false` = API-only, typo values fail closed);
  pg advisory lock is the safety net, exclusive tasks fail closed.
  Boot heals are leader-gated only when TypeORM synchronize is off
  (synchronize shape is single-instance by construction).
- SSE: per-process admission 5,000 default / 50,000 hard ceiling,
  5/user, bounded slow-consumer queue. N replicas admit N× ceiling;
  cross-replica fan-out/revoke/cache-invalidation need
  `SCALE_SSE_REDIS` (flag-off revoke lands at the 15 s sweep).

## Pool sizing (the first hard ceiling)

Budget, enforced/logged at boot (`resolveDbPoolConfig`, D1):
`total = DB_REPLICAS × DB_POOL_MAX + per-replica reserves
(boot 1 + raw-client 1, plus scheduler-lock bound 2/replica
outside the pool iff SCHEDULER_LOCK_DATABASE_URL set; pooled
lock holders live inside DB_POOL_MAX)`
must be ≤ `DB_POOL_CEILING`. Ceiling is inferred as 15 for the
Supabase **session** pooler (free tier); a default max auto-sizes
down to fit, an explicit max is kept with a loud exceeded warning,
replicas>1 with unknown ceiling warns "unverifiable".

**Recommended minimum `DB_POOL_MAX>=4` per replica** while the
scheduler lock rides the main pool (`DB_POOL_RECOMMENDED_MIN`):
measured 2026-12-22 (synthetic): pool=3 shed registrations with
retryable 503 + `Retry-After` at boot beside the scheduler
(3 replicas, and 3/10 sequential single-instance); pool=4 shed
none in the 3-replica shape but still 1/10 sequential at boot
single-instance; pool=6 shed 0/10 sequential and 0/8 burst.
So 4 is the floor, and **>=6 is preferred where the ceiling
allows** for boot-time headroom. Boot warns below 4 on the
*final* (post-auto-size) max; the ceiling is never raised
silently to reach the minimum — a shape that cannot fit
replicas × 4 + reserves under its ceiling needs fewer replicas,
a dedicated lock URL, or a deliberately raised pooler ceiling.

| Replicas | Session pooler ceiling 15 | PgBouncer transaction (example ceiling 200, dedicated lock) |
|---:|---|---|
| 1 | max 10, total 12, headroom 3 | max 10–20 (total 24 at max 20) |
| 2 | default auto-sizes to max 5, total 14, headroom 1 | max 20, total 48 |
| 3 | auto-sizes to max 3, total 15 — **below recommended minimum 4, 503 shedding measured** | max 20, total 72 |
| 4 | auto-sizes to max 1, total 12 — pool-starved, move to transaction pooling | max 20, total 96 |
| 10 | max 1 — not viable (scheduler lock starves the pool) | max 15, total 190 |
| 20+ | — | size max so total ≤ ceiling; DB primary CPU/waits gate, not connection count |

Transaction pooling requires `SCHEDULER_LOCK_DATABASE_URL`
(direct/session) — and the reset/delete + email-code advisory locks
still ride the main pool, so they need the same session-connection
treatment or a redesign before transaction mode is safe end-to-end.
`DB_POOL_MAX` is clamped 1–50 per replica; statement timeout 30 s,
checkout 5 s (pool-checkout timeout surfaces as 503 + Retry-After).

## Staged plan

Executable locally / on staging-shaped stack (`load/k6/main.js`,
`load/smoke.mjs`, `load/failure.mjs`; all refuse prod hosts):
**1k → 10k → 50k → 100k** concurrent model (API rps ≈ C/15 typical,
×4 burst, SSE held 15% of C — see `load/README.md` table). Per stage,
in order, stop at first failed gate: preflight (LB/TLS/PgBouncer/
Redis/replicas/CDN, synthetic data ≥ stage model, separate
generators) → smoke → ramp/hold + 2–4 h soak (RSS slope) + 5× spike
→ failure matrix at 70% peak (replica kill/reconnect storm, queue
worker kill, Redis loss, DB failover drill, backup+restore under
load, rolling deploy) → gates pass twice, cost/1k recorded.
Prerequisites by stage: 10k = Redis flags on + PgBouncer + CDN
cache-poisoning proof; 50k = trigram search indexes applied +
EXPLAIN proof, vendor-summary p95 gate; 100k = read replicas +
read-your-writes routing, partitioning begins, observability
exporter/dashboards (none exists yet — activation work).

Planned only, **not runnable from one box**: **250k / 500k / 1M**.
Needs distributed generator fleet (25–50 / 50–100 / 100–200 nodes),
provider quota letters, costed windows, legal/ToS clearance;
250k+ separate realtime gateway fleet + worker split + search
cluster; 500k+ multi-AZ N+1 + hot-row proof; 1M primary-write
ceiling measured before any shard decision. Never extrapolate DB
contention, hot rows, or fan-out from 100k. Each stage needs
Ahmed's separate budget/purchase approval; flags-off rollback is
the fastest lever at every stage.

## Horizontal-scaling blockers (ranked)

1. DB single primary + session-pooler ceiling 15 (above); no
   read-replica routing, no partitioning.
2. Redis not provisioned: limiters/SSE/cache coherence/queue are
   per-process until flags flip on real Redis (fake-RESP proof only;
   real Redis/Lua NOT RUN).
3. `SCALE_CACHE_ENABLED` seam unwired; public/tiers caches are
   per-process with bounded staleness.
4. No worker/gateway deployment split; SSE and queue compete with
   REST in the API process.
5. Observability counters per-process, no metrics/trace/log exporter.
6. Search ILIKE (trigram SQL manual, not run); subscribers
   no-param full-list ceiling; vendor summary ~12 queries/call.
7. Media in Supabase free storage/egress + some data-URL photos in
   DB; no CDN/object-storage variants yet.
8. Advisory locks on the main pool (reset/delete/email-code) vs
   transaction pooling (above).
