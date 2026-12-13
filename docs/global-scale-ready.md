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
| Job queue (push; email-ready) | `scale/queue.ts`, wired in `PushService.sendToUser` | `SCALE_QUEUE_ENABLED` | direct awaited sends; in-process queue if no Redis |
| PgBouncer-ready pool | `scale/scale-config.ts` `resolveDbPoolConfig`, wired in `app.module.ts` | `DB_POOL_MODE=transaction`, `DB_POOL_MAX`, `DB_POOL_CEILING`/`DB_REPLICAS` | session defaults = candidate values |
| Scheduler leader lock on direct conn | `scale/leader-lock.ts`, wired in scheduler | `SCHEDULER_LOCK_DATABASE_URL` | pooled advisory lock (existing) |
| CDN cache headers | `http-cache.ts` (`s-maxage`, `CDN-Cache-Control`, `Surrogate-Control`) | `SCALE_CDN_ENABLED` (+ `SCALE_CDN_S_MAXAGE_SEC`, `SCALE_CDN_SWR_SEC`) | today's headers exactly |
| Vendor-summary narrowing | `people.module.ts` `loadSubscriptionContext` | always on (safe) | — |
| Pagination caps | subscribers `?limit/offset` (≤500 rows/page, totals over full set); ledger payments capped 1000/page, scoped users/vendors | always on | no-param = full subscribers list; ledger newest 1000 |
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
