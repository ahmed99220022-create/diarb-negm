# Global-scale-ready — what this branch does

Branch `global-scale-ready` from candidate `e3d8303`. Local only:
no purchase, deploy, production access, push, or secrets.
**Every scale feature defaults OFF** — with no new env vars the
app is behaviourally the e3d8303 candidate. Activation is
provisioning + flipping flags (see
`global-scale-activation-checklist.md`).

## Implemented (code, flag-gated)

| Slice | Where | Flag | Fallback |
|---|---|---|---|
| Redis client (raw RESP, no new dep) | `backend/src/scale/redis-resp.ts` | `SCALE_REDIS_ENABLED` + `REDIS_URL` | — |
| Cache-aside + single-flight | `scale/cache.ts` (`sharedCache()`) | `SCALE_CACHE_ENABLED` | bounded in-process LRU+TTL |
| Distributed rate limit | `scale/rate-limit-store.ts`, wired in `main.ts` | `SCALE_RATE_LIMIT_REDIS` | existing in-process middleware |
| SSE fan-out bus | `scale/pubsub.ts`, wired in `RealtimeService` | `SCALE_SSE_REDIS` | local streams only |
| Job queue (push; email-ready) | `scale/queue.ts`, wired in `PushService.sendToUser` | `SCALE_QUEUE_ENABLED` (+`SCALE_QUEUE_MAX_PENDING`) | direct awaited sends; in-process queue if no Redis |
| PgBouncer-ready pool | `scale/scale-config.ts` `resolveDbPoolConfig`, wired in `app.module.ts` | `DB_POOL_MODE=transaction`, `DB_POOL_MAX`, `DB_POOL_CEILING`/`DB_REPLICAS` | session defaults = candidate values |
| Scheduler leader lock on direct conn | `scale/leader-lock.ts`, wired in scheduler | `SCHEDULER_LOCK_DATABASE_URL` | pooled advisory lock (existing) |
| CDN cache headers | `http-cache.ts` (`s-maxage`, `CDN-Cache-Control`, `Surrogate-Control`) | `SCALE_CDN_ENABLED` (+ `SCALE_CDN_S_MAXAGE_SEC`, `SCALE_CDN_SWR_SEC`) | today's headers exactly |
| Vendor-summary narrowing | `people.module.ts` `loadSubscriptionContext` | always on (safe) | — |
| Pagination caps | subscribers `?limit/offset` (≤500 rows/page, totals over full set); ledger payments capped 1000/page, scoped users/vendors | always on | no-param = full subscribers list; ledger newest 1000 **with page metadata** (`X-Total-Count`/`X-Ledger-*` headers, `?meta=1` body — never silent truncation) |
| Search trigram indexes | `backend/migrations/manual/scale-search-trigram.sql` | manual at activation | **not** in `run-all.sh`, not run |
| IaC templates | `infra/terraform/` (placeholders), `infra/compose/` staging stack | — | — |
| Load suite | `load/k6/` 1k–100k + `load/README.md` 250k/500k/1M plan | — | refuses prod hosts |

### Vendor summary: narrowing, not SQL aggregation (honest note)

The summary is the ONE money truth (commission snapshots, trial
windows, refund ledgers, price history). Rewriting it as SQL
aggregation risks silent money drift, so this branch takes the
allowed alternative — narrow + cap:

- Plans and plan-price-history were loaded **whole-table on every
  call**; now scoped to the planIds the loaded subscriptions
  reference (skipped entirely when none).
- Owners/categories/refunds/wallet/orders/bookings select only
  the columns the summary/enrich/commission-math read (order and
  booking rows no longer drag notes, addresses, photos).
- Query count stays ~12 for a batch (was ~12–13) but row width
  and table-scan size drop sharply; per-vendor cost is unchanged
  in count, much smaller in bytes. A true ≤6-query SQL
  aggregation remains a future, separately-audited project —
  do it only with a byte-identical differential test against
  `buildSubscriptionSummary` on production-shaped data.

### Queue reliability (Phase3 Team C, candidate 8b01643)

The Redis queue is a reliable queue, not a destructive pop:
claim = `BLMOVE` pending→`:processing` (`BRPOPLPUSH` fallback on
Redis < 6.2), a `:claimed` wrapper `{job, claimedAt, owner}` is
listed before the handler runs, ack removes it after the outcome
is persisted (success / retry requeue / DLQ). A sweeper (60s)
requeues claimed wrappers older than the 5-minute visibility
timeout and raw processing entries that persist across sweeps —
a worker crash no longer loses the job. Enqueue is one Lua
script (dedupe + shed-load cap `SCALE_QUEUE_MAX_PENDING`,
default 10000 + LPUSH) so replicas cannot race past the cap.
Delivery stays at-least-once; handlers must be idempotent.
Monitor list lengths: pending = lag, claimed/processing growth
= crashing workers, `:dlq` = poison/exhausted jobs.
`drain()` throws on timeout instead of silently returning.

### Stateless audit (Phase3 Team C, updated Phase6 Team C on 1b27387)

DB-backed (replica-safe): auth sessions + tokenVersion (checked per
request; absolute cap UNSET and idle OFF by default for every role),
all business state, scheduler/boot leader election (pg advisory
locks, fail-closed for exclusive tasks), push subscriptions, OTP
attempt counters, receipt/payment conditional DB claims (the
in-process receipt mutex is only a same-process fast path).

Phase6 Team C closed the Phase3 "known blockers for >1 replica"
list, all flag-gated OFF by default:

- **Precise limiters shared** (`backend/src/scale/shared-limiter.ts`,
  same `SCALE_RATE_LIMIT_REDIS` switch as the global flood cap):
  login lockout (identifier+IP 5/15min, identifier 20/15min,
  step-up/change-password/reset-password share it), refresh failure
  budget, inbox flood (1/min recency + 5/hour), auth flood
  middleware (300/min/IP, 60 code-sends/min/IP), catalog import
  20/h, ad bump 30/min, ad create 30/h, uploads 120/h, backup
  create/download, reports 10/h, reviews 30/h. Redis keys are
  sha256-hashed (no phone/email/IP in cleartext); Redis outage
  falls back to the in-process limiter (looser, never absent).
  Flag off = historical per-process semantics exactly. Redis mode
  uses fixed windows anchored at first hit where the in-process
  originals for some surfaces were sliding — same limits.
- **Email-code serialisation** is now a pg advisory lock per
  email+purpose behind the in-process gate (no flag needed; DB is
  already shared). Lock wait bounded 30s, then cooldown 429.
- **Cache coherence**: with `SCALE_SSE_REDIS`, mutations broadcast
  `__invalidate` on the SSE bus; other replicas clear their
  public-response cache immediately (was ≤30–300s stale) and an
  owner tier-price update drops other replicas' 5-min tiers cache.
  Flag off = local-only clear, bounded staleness as before.
- **Platform-destructive lock**: reset + demo-seed + user-delete
  serialise across replicas on one pg advisory lock (fail-closed
  409), and a reset replayed to another replica/after restart is
  answered from the completion audit row's stored result body
  instead of re-executing the wipe.
- **Queue**: sweeper reads claimed/processing oldest-first (tail —
  orphans were unreachable beyond 1000 listed claims); Redis DLQ
  capped at newest 1000 (was unbounded).

Per-process by design, bounded: SSE streams (fan-out + revoke via
`SCALE_SSE_REDIS`; without it a revoked stream on another replica
dies at the 15s revalidation sweep, and events during a Redis
outage are lost — tabs revalidate/poll), SSE admission ceilings
(per-process FD/memory bound; N replicas admit N× ceiling),
public-response cache entries themselves, observability counters
(reset on restart; **no external metrics/trace exporter or flag
exists yet** — activation work), backup denied-audit dedupe
(1/min/actor/process; multiplies audit rows only), in-process
queue/cache/rate-limit fallbacks when their flags are off.
`SCALE_CACHE_ENABLED` remains a tested seam with **no production
caller**; enabling it logs a boot warning saying so.
Production boot refuses `SCALE_REDIS_ENABLED=true` with a
missing/invalid `REDIS_URL` or plaintext `redis://` to a remote
host (AUTH + payloads in cleartext); flags off = no requirement.

Residual multi-instance notes (not blockers, documented):
- Queue delivery is at-least-once; handlers must stay idempotent.
  Visibility timeout (5 min) must stay above worst handler time.
- Redis cache `del` failure leaves the key until TTL (bounded);
  `getOrLoad` single-flight is per-process (cross-replica stampede
  possible on a hot-key expiry, loader is a DB read).
- Advisory locks assume session-mode pooling or
  `SCHEDULER_LOCK_DATABASE_URL` for the scheduler; the reset/delete
  and email-code locks ride the main pool, so transaction-mode
  pooling without a session connection is unsafe for them too —
  activation checklist must keep that constraint.

### Queue contract change (queue mode only)

`PushService.sendToUser` returns `{queued: true, sent: 0, …}`
instead of per-endpoint results; the SSE instant signal still
fires immediately, web-push fan-out rides the queue with retry
(3 attempts, backoff), DLQ, and idempotency-key dedupe
(`userId+tag+payload-hash`, 10 min). Delivery is at-least-once;
push is idempotent by tag. **Activation codes/OTP are never
queued** — payload would sit in Redis and the user is waiting.
Email jobs use the same queue for non-urgent mail only; no
generic mail sender exists yet to wire, so email is
abstraction-ready, not wired.

### Failure contracts

- Redis down ⇒ cache/rate/pubsub degrade to in-process
  (looser per-replica limits, local-only SSE), never an outage.
- Queue full (in-process, 10k pending) ⇒ enqueue throws; shed,
  don't buffer unboundedly. Redis queue jobs wait in the list.
- Leader lock: fail-closed for exclusive tasks, same as the
  existing pooled lock. Transaction pooling without
  `SCHEDULER_LOCK_DATABASE_URL` warns at boot.
- CDN headers only on the existing public allowlist with no
  credentials; private responses stay `private, no-cache` /
  `no-store` — verify no private data is ever CDN-cacheable
  before enabling (activation checklist).

## Not done here (activation / future)

Real cloud resources, CDN/WAF account, managed Postgres +
replicas, Redis cluster, separate realtime gateway + worker
deployments, object storage for images, search cluster,
observability stack, SQL-aggregation summary, read-replica
routing, partitioning. All are checklist items with the code
seams above ready to receive them.

## Expansion-ready tuning (final consolidation, Ahmed: tune
## everything assuming future expansion someday)

All defaults below are the flag-off / free-tier-safe values that
ship in the consolidation candidate. Nothing here is enabled,
provisioned, or purchased; each knob is flipped only at its
trigger, under separate approval, per the activation checklist.

| Surface | Tuned default now (flags off) | Expansion knob | Flip trigger / metric |
|---|---|---|---|
| DB pool | session mode, max 10, 5s checkout, 30s idle, 30s statement timeout (= candidate, 1 replica) | `DB_POOL_MODE=transaction` (PgBouncer), `DB_POOL_MAX`, `DB_POOL_CEILING`+`DB_REPLICAS`, `DB_POOL_MAX_USES` | D1: budget = replicas x max + boot reserve(1) + scheduler-lock reserve(0/1); ceiling inferred 15 on Supabase session pooler, default max auto-sized to fit, boot logs budget/headroom; pool wait / checkout timeouts at stage load test |
| Scheduler | pooled advisory lock, fail-closed exclusive tasks | `SCHEDULER_LOCK_DATABASE_URL` direct/session conn for leader election under transaction pooling | before PgBouncer transaction mode; boot warns if missing |
| Global rate limit | 1200/min/IP, 600/min/IP+user; env-raisable only to hard ceilings 12000/6000, prod refuses above-ceiling | `SCALE_RATE_LIMIT_REDIS` shared counting across replicas (same sanitised limits) | >1 replica (per-replica budgets would multiply); CGNAT crowd metrics |
| Cache | in-process bounded LRU (5000 entries) + single-flight seam; **not yet wired to a caller** — seam only | `SCALE_CACHE_ENABLED` Redis cache-aside | measured hot-read DB load; wire caller-by-caller with invalidation proof |
| SSE realtime | local streams only | `SCALE_SSE_REDIS` fan-out bus (origin-echo dropped) | >1 replica; reconnect-storm stage gate |
| Push queue | direct awaited sends | `SCALE_QUEUE_ENABLED` (concurrency 8 default, `SCALE_QUEUE_CONCURRENCY` 1-128, 3 attempts, DLQ, `SCALE_QUEUE_MAX_PENDING` shed cap (10k default, both modes), reliable claim/ack + visibility sweep) | push fan-out latency; queue depth-as-time alert. OTP/activation never queued |
| CDN headers | today's headers exactly; private = `private, no-cache`/`no-store` | `SCALE_CDN_ENABLED`, `SCALE_CDN_S_MAXAGE_SEC` (60), `SCALE_CDN_SWR_SEC` (300) | CDN provisioned + cache-poisoning proof (two users, Vary honoured) |
| Vendor summary | narrow selects + scoped plan/price-history loads, linear wallet grouping (always on, money-identical) | SQL aggregation only as separately-audited project with differential test | summary p95 / row counts at stage gate |
| Pagination | subscribers page cap 500 (totals full-set), ledger 1000/page + metadata headers/`?meta=1` | UI paging for subscribers when row count grows (no-param full list is the known ceiling) | owner-panel payload / subscriber count |
| Search | ILIKE + Arabic fold, seq-scan acceptable at town scale | manual `scale-search-trigram.sql` CONCURRENTLY indexes (not in run-all) | search p95 / table size; EXPLAIN proof on staging |
| Backup / media | platform backup as before; offsite export + media manifest tooling disabled | `BACKUP_OFFSITE_ENABLED` + endpoint/bucket/keys, then `BACKUP_OFFSITE_REQUIRED=true` fail-closed once proven | offsite account approved; restore rehearsal on staging first |
| Observability | owner-visible counters (hosting.view) + scheduler-failure owner notifications, public /health minimal | metrics/traces/log aggregation, SLO + cost alerts | staging stage; error-rate/p95 dashboards before prod replicas |
| Frontend boot | guest catalog guaranteed on enter, deferred first render, dues fetch permission-gated | CDN static hosting + image variants at edge stage | guest LCP / catalog payload |
| Load evidence | k6 suite 1k-100k executable, refuses prod hosts | 250k/500k/1M planned stages, distributed generators, costed windows | never claim a stage without its evidence; budget per stage approved first |

Guardrails that stay at every stage: flags off = candidate
behaviour (fastest rollback), expand->backfill->contract schema
changes, no destructive migration in a general run, money math
never rewritten without a differential proof, and each stage
gated by backup + rollback readiness.
