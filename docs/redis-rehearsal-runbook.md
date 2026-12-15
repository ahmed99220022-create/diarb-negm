# Local Redis rehearsal runbook (OFF by default)

Local/synthetic only. Nothing here enables Redis in production,
provisions anything, or changes the live version. Every `SCALE_*`
flag defaults OFF; with no new env set the app is exactly the
single-instance candidate (in-process cache/limiters/SSE/queue).
Flipping flags is a rehearsal step on your own machine/ports, and
the rollback is always: flags off (or delete the rehearsal env
files) + restart.

Companion pieces:

- `backend/.env.redis-rehearsal.example` — config example, all OFF.
- `tools/redis-rehearsal.mjs` — `--check-env`, `--check-pair`,
  `--ping` (loopback only), `--print-example`. Exit 1 = fail closed.
- `backend/src/scale/redis-rehearsal.ts` — the same rules as a
  tested module (not wired into `main.ts` or any route).
- `docs/global-scale-activation-checklist.md` — the paid/staging
  activation sequence this rehearsal prepares for; it does not
  replace it.

## Seam audit (what already exists)

| Seam | File | Default | Redis-on behaviour | Redis-down behaviour |
|---|---|---|---|---|
| Flag resolution | `scale/scale-config.ts` | all OFF | sub-flags need master flag + valid `REDIS_URL` | warning + in-process fallback |
| Prod boot gate | `prod-env.ts` | — | orphan sub-flag, missing/invalid URL, or remote plaintext `redis://` **refuse boot** in production-like envs | n/a |
| RESP client | `scale/redis-resp.ts` | unused | raw RESP, AUTH/SELECT, per-command timeout, bounded parser, pending cap | commands reject; callers fall back |
| SSE fan-out + cache invalidation | `scale/pubsub.ts` | local delivery only | publish/subscribe `dn:sse:events`, origin-echo suppression, resubscribe with backoff, bounded frame shape | local delivery continues; cross-replica events lost until resubscribe |
| Precise limiters | `scale/shared-limiter.ts`, `scale/rate-limit-store.ts` | in-process | budgets counted once across replicas; keys sha256-hashed | in-process fallback (looser per-replica, never absent) |
| Push/email queue | `scale/queue.ts` | direct awaited sends (`SCALE_QUEUE_ENABLED` off) | reliable list queue: BLMOVE claim, ack, visibility sweep, DLQ, shed-load cap | enqueue/worker errors surface per queue contract; never queue OTP/activation codes |
| Cache | `scale/cache.ts` | in-process LRU+TTL | Redis-backed store | fail-open to in-process. **Honesty: the Redis cache seam has no production caller yet** — enabling `SCALE_CACHE_ENABLED` changes nothing today (boot warns) |
| Scheduler leader lock | `scale/leader-lock.ts` | Postgres advisory lock | unchanged by Redis; transaction pooling needs `SCHEDULER_LOCK_DATABASE_URL` | see pool-budget warnings in `scale-config.ts` |
| Health | `app.module.ts` | `/health` liveness (minimal), `/health/ready` DB ping only | **neither reports Redis** (deliberate minimal disclosure; dead Redis degrades, never downs the app) | use the rehearsal `--ping` probe to tell "degraded" from "shared" |

Known limits of a local rehearsal: it proves wiring and failure
behaviour, not capacity, not managed-Redis TLS/ACL/eviction
policy, not multi-AZ failover. Queue claim needs Redis ≥ 6.2 for
BLMOVE (older falls back to BRPOPLPUSH). No 1M/concurrent claim
comes out of this.

## permissionsVersion note

There is **no `permissionsVersion` field or claim** in this
codebase. Revocation rides on `users.tokenVersion`, re-read from
the DB on the guard/refresh paths (`auth.module.ts`), and
role/employee permissions resolve from DB rows. Therefore:

- Never cache authz decisions, permission sets, or `tokenVersion`
  in Redis during (or after) a rehearsal — a stale cached
  permission would outlive a revoke that the DB check would catch.
- If a `permissionsVersion` is ever introduced, it must ride in
  the cache key or be invalidated over the `__invalidate` bus
  kind (`scale/pubsub.ts`) before any replica may serve a cached
  permission decision, and the rehearsal must add a
  revoke-on-A / denied-on-B check.

## Two-instance rehearsal procedure (own ports)

Prerequisites: a throwaway local Postgres on **your own port and
data dir** (never rebuild a shared cluster other workers use) and,
if available, a local Redis/Valkey on its own port (e.g. `16379`).
No real Redis is required to validate the checks themselves —
`redis-rehearsal.spec.ts` covers them with fakes — but the
cross-instance steps below need one; without it, mark them NOT RUN,
do not fake a pass.

1. **Env files (OFF first).** Copy
   `backend/.env.redis-rehearsal.example` to `.env.rehearsal-a` and
   `.env.rehearsal-b` (never commit filled copies). Set distinct
   `PORT` (e.g. `3101`/`3102`) and `INSTANCE_ID`
   (`rehearsal-a`/`rehearsal-b`), the throwaway DB target, and the
   pool budget for two instances (`DB_REPLICAS=2`, `DB_POOL_MAX`
   sized so `2 × max + boot reserve(1) + lock reserve ≤
   DB_POOL_CEILING`).
2. **Fail-closed check before flipping anything:**
   `node tools/redis-rehearsal.mjs --check-env .env.rehearsal-a`
   → OK with everything off. Then deliberately try an orphan
   (`SCALE_SSE_REDIS=true` alone) → must FAIL; that is the exact
   misconfiguration production boot refuses.
3. **Flip flags in both files, identically:**
   `SCALE_REDIS_ENABLED=true`, `REDIS_URL=redis://127.0.0.1:16379/0`
   (loopback only — the checker refuses remote targets),
   `SCALE_SSE_REDIS=true`, `SCALE_RATE_LIMIT_REDIS=true`,
   `SCALE_QUEUE_ENABLED=true`. Leave `SCALE_CACHE_ENABLED=false`
   unless you specifically want the no-caller warning demonstrated.
4. **Pair check + health probe:**
   `node tools/redis-rehearsal.mjs --check-pair .env.rehearsal-a .env.rehearsal-b`
   and `node tools/redis-rehearsal.mjs --ping .env.rehearsal-a`
   (PING + SET/GET/DEL on a `dn:rehearsal:health:*` key, cleaned
   up). Both must pass before boot; a `--ping` FAIL with flags on
   means boot would silently degrade per-replica.
5. **Boot both instances** on their own ports against the
   throwaway DB. Confirm boot logs show no `[scale]` fallback
   warnings, `GET /health` and `GET /health/ready` pass on both,
   and the pool-budget line matches the env you set.
6. **Cross-instance checks** (synthetic data only):
   - SSE: connect a tab/stream to B, trigger a notification on A →
     arrives on B exactly once (no origin-echo duplicate).
   - Cache invalidation: mutate a public list / tier price on A →
     B stops serving the stale copy without waiting out its TTL.
   - Rate limit: exhaust a precise limiter (e.g. login failures)
     split across A and B → the budget is counted once, not per
     replica.
   - Queue: enqueue push/email jobs on A → drained by either
     worker; kill a worker mid-handler → visibility sweeper
     redelivers (≤ 5 min); DLQ visible, `:claimed`/`:processing`/
     `:dlq` lengths sane.
   - Scheduler: exactly one instance runs each daily job; kill
     the leader → the other takes over.
   - Revoke: bump `tokenVersion` (logout-all / password change)
     via A → the old token is denied on B immediately (DB check,
     not Redis — see the permissionsVersion note).
7. **Failure checks:** stop Redis → both instances stay up
   (`/health` + `/health/ready` still pass), limiters fall back
   in-process, SSE local delivery continues, `--ping` now FAILs
   (that contrast is the point: health endpoints do not report
   Redis). Restart Redis → SSE resubscribes without an app
   restart; queue drains.
8. **Rollback / teardown:** flags back to `false` (or delete the
   rehearsal env files), restart, confirm `[scale]` warnings are
   gone and single-instance behaviour is back. Stop the throwaway
   Redis/PG you started; verify no rehearsal processes remain.
   Record PASS/FAIL/NOT RUN per step with the commit SHA — a step
   you could not run (e.g. no local Redis) is NOT RUN, never PASS.

## What this does not authorize

No production flag flip, no managed Redis purchase/provisioning,
no deploy. Those stay behind Ahmed's separate explicit approval
per step in `docs/global-scale-activation-checklist.md`, gradual
and gated by load evidence.
