# Observability foundations — Phase6 Team D (local prep, OFF)

> Status: **foundations only, nothing activated.** No paid monitoring,
> no card, no external exporter, no production change. Candidate base
> `1b27387`. Everything below was tested locally with synthetic data.
> Live behaviour with no new env vars: identical, except 5xx/unhandled
> log stacks and slow-request paths are now redacted (privacy fix).

## What exists now

| Surface | State | Where |
|---|---|---|
| `X-Request-Id` every response (sane inbound honoured) | ON (pre-existing) | `backend/src/observability.ts` |
| Structured JSON slow-request log (`[slow-request]`, path only, ids collapsed to `:id`) | ON (pre-existing, hardened) | `observability.ts: logSafePath/structuredLogLine` |
| Redaction choke point (secrets, URL credentials, Bearer/JWT, kv secrets, query secrets, emails, EG mobiles; deep key redaction, bounded) | ON for slow-request, `[http-500]` stack, unhandled rejection/exception, queue dead-letter | `redactLogString/redactForLog` |
| Counters + latency histogram (fixed buckets, p50/p95/p99 bucket estimates, error rate) | ON in-process, owner-visible via hosting panel | `observabilitySnapshot()` |
| Gauges: DB pool (total/idle/waiting/max), SSE (active/cap/users/shed/evicted/peak), queue (enabled/pending/running/dead letters), backup (enabled/last-ready age/failed 24h/running) | Registered in `main.ts`, read only via gated `/metrics` | `registerGaugeProvider/collectGauges` |
| `GET /health` liveness (status+commit only), `GET /health/ready` DB ping 2s → 503 | ON (pre-existing) | `app.module.ts HealthController` |
| `GET /metrics` Prometheus text | **OFF**: 404 unless `OBSERVABILITY_METRICS_ENABLED=true` **and** `x-metrics-token` matches `OBSERVABILITY_METRICS_TOKEN` (≥32 chars, timing-safe). Prod boot refuses flag-on with a weak/missing token | `metricsAccessAllowed`, `prod-env.ts` |
| W3C `traceparent` parse/propagate hook | **OFF**: only with `OBSERVABILITY_TRACING_ENABLED=true`; no exporter, no network | `parseTraceparent` |
| Alert rules / dashboard / quota-cost config | **Config-as-code, NOT ACTIVATED** | `infra/observability/{alerts.yml,dashboard.json,quota-cost.json}` |

Unmeasured is never faked as zero: null gauges are omitted from the
Prometheus output (e.g. backup age while `PLATFORM_BACKUP_ENABLED`
is off, queue depth while `SCALE_QUEUE_ENABLED` is off, Redis queue
depth on a Redis error). Counters/histogram are per-instance and
reset on restart — they answer "healthy right now", not history.
No per-route/per-user labels anywhere (cardinality + privacy).

## Privacy rules (binding)

- Never log bodies, headers, cookies, query strings, IPs, user ids,
  OTPs, passwords, tokens, connection strings, or receipt data.
  New log lines go through `structuredLogLine`/`redactForLog`.
- Public `/health` stays minimal; counters stay owner-gated
  (`hosting.view`) or behind the metrics token.
- The metrics token is a secret: env only, never in repo/logs/chat.
- No session replay, no PII scrubbing exceptions, no third-party
  error SaaS without Ahmed's explicit approval + privacy review
  (Sentry note in `docs/ops-runbook.md` §2 still applies).

## Activation checklist (future, separate approval)

1. Staging first: set `OBSERVABILITY_METRICS_ENABLED=true` +
   a fresh ≥32-char `OBSERVABILITY_METRICS_TOKEN` (secret store only).
2. Free/self-hosted Prometheus scrape with the token header; import
   `infra/observability/alerts.yml` + `dashboard.json`; route alerts
   to email only (no paid paging).
3. Tune thresholds on staging load evidence; the shipped numbers
   are starting points, not proven SLOs.
4. Optionally `OBSERVABILITY_TRACING_ENABLED=true` behind the proxy
   once a free collector exists; until then it only propagates ids.
5. Quota/cost: re-verify free-tier ceilings on provider pages, then
   wire `quota-cost.json` thresholds to the owner hosting panel
   numbers; never auto-purchase on a threshold.

## Alert runbooks

### DiarbHigh5xxRate
Check `[http-500]` lines by `requestId`/`traceId`; `/health/ready`;
recent deploy (`/health` commit) → rollback per ops-runbook §4.
DB-shaped errors → pool/backup alerts below.

### DiarbInstanceDown
Confirm `/health` + `/health/ready` directly; distinguish "instance
down" from "/metrics flag/token rotated" (scrape 404 by design).
Railway sleep/credit exhaustion → ops-runbook §2/§5.

### DiarbP95LatencyHigh
Slow-request lines show the route shape (`:id` collapsed). Check DB
pool waiting, Supabase pooler latency, and recent deploys before
raising any limit. Do not raise `SLOW_REQUEST_MS` to silence it.

### DiarbDbPoolWaiting
Pool budget line at boot (`[db-pool] budget: …`) vs ceiling;
replicas × `DB_POOL_MAX` + reserves. Long transactions / pooler
limits first; raising `DB_POOL_MAX` past the pooler ceiling makes
it worse (see scale-config D1 notes).

### DiarbSseOrQueuePressure
SSE: active vs cap, shed rate; reconnect storms usually follow a
deploy or DB outage. Queue (only when `SCALE_QUEUE_ENABLED`):
pending = lag, dead letters = poison jobs — inspect job *types*
only, never payloads (OTP/activation are never queued by design).

### DiarbBackupStale
Only fires when backup is enabled. Check nightly tick result,
quota verdict, and `docs/restore-procedure.md`; a manual backup
from the owner panel is the immediate mitigation. Backup
encryption activation remains a separate gate.

## Explicitly NOT done / NOT TESTED

- No Prometheus/Grafana/Alertmanager running; alert expressions
  were validated for metric-name sync by unit test, **not** executed
  against a live Prometheus.
- No log aggregation, trace exporter/collector, or frontend error
  reporting (frontend errors remain invisible — known gap).
- No multi-instance aggregation: per-instance counters need the
  scrape layer to sum; not proven at replica scale.
- DB pool gauge reads TypeORM's pg pool counters defensively;
  verified by unit fakes, **not** against a live pool under load.
- Quota numbers are documented free-tier ceilings, not live reads.
