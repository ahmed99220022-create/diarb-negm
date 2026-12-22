# Paid activation checklist — global scale

Everything below needs Ahmed's separate explicit approval per
step (purchase / deploy / production change). Code seams are
ready on branch `global-scale-ready`; this is the spend +
operations sequence. **Gradual, never all-at-once**: each stage
gated by the load evidence in `load/README.md`, with backup +
rollback ready before every production change.

## 0. Before any spend
- [ ] Candidate release gate closed (drift 0, media restore
      proof, memory soak, no unapproved irreversible deletion,
      regression + adversarial audit) — scale work does not
      bypass the launch gate.
- [ ] Budget approved per stage (10k → 50k → 100k → …); cost
      per 1k concurrent measured at each stage.
- [ ] Domain + TLS + cloud account ownership in Ahmed's name;
      secrets only in the cloud secret manager.

## 1. Staging first (first spend, small)
- [ ] Provision staging from `infra/` templates (replace
      Terraform placeholders with the chosen cloud's resources).
- [ ] Managed Postgres + PgBouncer (transaction mode,
      `track_extra_parameters=statement_timeout,lock_timeout,idle_in_transaction_session_timeout`,
      bounded `query_wait_timeout` — proven required 2026-12-22:
      a vanilla transaction pooler rejects the app's startup
      parameters) + Redis.
- [ ] Set env: `DB_POOL_MODE=transaction`, `DB_POOL_MAX` sized
      so replicas × max + boot reserve(1) + scheduler-lock
      reserve(1 when its URL is set) ≤ pooler ceiling
      (`DB_POOL_CEILING` + `DB_REPLICAS` set; boot logs the budget
      and warns/auto-sizes a default max — D1), `SCHEDULER_LOCK_DATABASE_URL`
      = direct/session URL, `REDIS_URL`, all `SCALE_*` flags on.
- [ ] Run migrations on staging (`run-all.sh`), then manually
      `backend/migrations/manual/scale-search-trigram.sql`
      (CONCURRENTLY, off-peak); verify EXPLAIN uses trigram
      indexes for vendor/product search.
- [ ] Rehearse: 2+ API replicas — SSE event created on replica A
      reaches a tab on B; rate limit counted once; scheduler
      runs on exactly one replica (kill the leader, watch
      takeover); push queue drains, DLQ visible; Redis kill ⇒
      app degrades, does not die. Queue specifically: kill a
      worker mid-handler and watch the visibility sweeper
      redeliver (≤5 min); Redis ≥6.2 for BLMOVE (older falls
      back to BRPOPLPUSH); alert on `:claimed`/`:processing`/
      `:dlq` list lengths, not just pending.
- [ ] Precise limiters are shared only with
      `SCALE_RATE_LIMIT_REDIS` on (Phase6: login/inbox/flood,
      import, ad-bump/create, uploads, backup, reports, reviews;
      hashed keys, in-process fallback on Redis outage). With the
      flag off they multiply by replica count — accept that
      explicitly or flip the flag before >1 production replica.
      Production boot now refuses an orphan sub-flag
      (`SCALE_SSE_REDIS`/`SCALE_RATE_LIMIT_REDIS`/
      `SCALE_CACHE_ENABLED` without `SCALE_REDIS_ENABLED`,
      Phase7-B) instead of silently degrading per-replica.
- [ ] Load stages 1k → 10k on staging; gates in `load/README.md`.

## 2. CDN / edge
- [ ] CDN in front of static frontend + images; API public
      lists cacheable only via `SCALE_CDN_ENABLED` headers.
- [ ] **Security gate:** prove no credentialed/private response
      is ever shared-cacheable (cache-poisoning test with two
      users); `Vary: Authorization, Cookie` honoured by the CDN.
- [ ] WAF + edge rate limits (CGNAT-aware: never IP-only);
      origin shielding; image variants (WebP/AVIF) + object
      storage migration for product/vendor photos.

## 3. Production cutover (gradual)
- [ ] Backup (DB + media) verified restorable; rollback plan
      written (previous image + env flags off = candidate
      behaviour; flags are the fastest rollback lever).
- [ ] Deploy API replicas behind LB (health `/health`,
      readiness `/health/ready`); flip flags one at a time:
      cache → rate → SSE → queue → CDN, watching error rate,
      p95/p99, pool wait, queue lag after each.
- [ ] Scheduler leader election verified in production logs;
      exactly one daily-job runner.
- [ ] Observability: metrics/traces/log aggregation, SLO burn
      alerts, DB replica lag, Redis memory/evictions, queue
      depth-as-time, cost alerts.

## 4. Stage gates 50k → 100k → 250k → 500k → 1M
- [ ] Each stage: load evidence at that stage (distributed
      generators; 250k+ per `load/README.md` plan incl. provider
      quota letters + costed windows), soak + spike + reconnect
      storm + chaos + deploy-under-load all passing.
- [ ] 100k+: read replicas + read-routing policy per endpoint
      (read-your-writes pinned for wallet/order-after-payment);
      partitioning of orders/events/notifications begins.
- [ ] 250k+: separate realtime gateway fleet (L4 LB, 50k
      conn/node), worker deployment split from API, search
      cluster (Arabic analyzer) fed by outbox/CDC.
- [ ] 500k+: multi-AZ N+1 everywhere; hot-row audit proven
      (stock, booking capacity, wallet, commission ledger).
- [ ] 1M: primary write ceiling measured; shard decision only
      on that evidence. Never claim 1M before the 1M-stage
      evidence exists.

## Rollback levers (fastest first)
1. Flip `SCALE_*` flags off → in-process candidate behaviour.
2. `DB_POOL_MODE=session` + direct DATABASE_URL.
3. Previous container image / LB weight shift.
4. CDN bypass (DNS to origin).
Schema changes stay expand→backfill→contract so rollback never
needs a destructive migration.
