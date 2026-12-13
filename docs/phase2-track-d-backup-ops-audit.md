# Phase2 Track D — backup + ops audit (candidate f4a6579)

Local only. Branch `phase2/track-d-backup-ops` from `f4a6579`.
No production, purchase, push, deploy, or B2/S3 activation.
**Scale flags stay OFF**; every flag-on path below was exercised only
against in-process / fake-RESP doubles and synthetic data.

## Verdict summary

| Area | Verdict |
|---|---|
| In-app backup create/download (lease, quota, sha, audit-strict download) | PASS (existing + synthetic re-proof) |
| Restore tool (empty-DB only, single tx, per-table count+hash) | PASS, hardened (preflight duplicates/stray payloads, no-sha warning) |
| Media/offsite tooling (dry-run default, manifest last, reconcile names missing/corrupt) | PASS, hardened (symlink-escape refusal, atomic local writes); **not activated, no schedule** |
| Monitoring/alerts | PARTIAL (see blockers) |
| External failure (DB/mail/push/storage/WhatsApp) | PASS existing; queue-mode push now degrades to direct send |
| npm audit | BLOCKED online; offline alternatives run (below) |
| Scale flags OFF | PASS verified (defaults + deploy configs) |
| Queue / SSE / pool P0 gaps | Fixed locally with tests (below) |

## P0s fixed on this branch

1. **Pool**: `DB_STATEMENT_TIMEOUT_MS=0` (documented old-PgBouncer
   escape hatch) silently became 30000 — `intIn` treated 0 as unset.
   0 is now honoured where `min=0` (statement timeout, CDN s-maxage,
   idle timeout); defaults unchanged.
2. **In-process queue**: queue-full rejection consumed the dedupe key,
   so the caller's retry was deduped and the job silently lost.
   Full-check now runs first. No-handler dead letters are capped
   (1000) like the retry-exhausted path.
3. **Redis queue**: (a) a job type with no handler never incremented
   `attempts`, so it requeued **forever** instead of DLQing;
   (b) LPUSH failure left the dedupe claim in place (retry lost for
   10 min) — claim is now released; (c) malformed frames were dropped
   silently — now named + DLQ'd; (d) retry-requeue failure silently
   lost the job — now a named in-memory dead letter; (e) `drain()`
   ignored in-flight jobs; dead letters capped.
4. **SSE/Redis**: after a Redis restart/socket drop the subscriber
   never resubscribed — cross-replica SSE died silently until process
   restart (local delivery masked it). `RedisRespClient` now reports
   unexpected close and `RedisEventBus` resubscribes with backoff.
   Also: AUTH/SELECT failure left an unauthenticated socket assigned,
   and later commands reused it; the socket is now destroyed.
5. **Push external failure**: with `SCALE_QUEUE_ENABLED`, an enqueue
   failure (Redis down / queue full) propagated into the order/booking
   transition. It now falls back to the direct send (bell row remains
   the durable record).
6. **Media local stores**: a pre-existing symlink inside the
   destination redirected restore writes outside the root
   (`assertSafeKey` only stops `..`). Both local stores now refuse
   symlink escapes; local writes are atomic (tmp + rename).
7. **Restore tool**: preflight now also refuses duplicate manifest
   tables and row payloads for tables absent from the manifest, and
   warns loudly when `--sha256` is omitted (tamper check skipped).
8. `engines: node 24.x` added (Dockerfile + both CIs already pin 24;
   local drift was unguarded).

## Evidence

- New `backend/src/phase2-track-d-ops.spec.ts`: 10 tests (flags OFF,
  pool-0, queue dedupe/full, DLQ cap, Redis dedupe release, no-handler
  DLQ, SSE resubscribe over fake RESP, push fallback, restore
  preflight, symlink refusal + atomic write).
- Relevant suites: **7 suites / 98 tests PASS** (track-D + scale +
  offsite-media + backup-math + restore-denormalize +
  resilience-external + observability). Baseline before fixes: 85.
- `tsc -p tsconfig.build.json` clean.
- **Synthetic restore drill** (throwaway PG 16.4, own port 5544, own
  data dir, stopped after): seeded users/orders(FK)/app_config/
  audit_log/notifications + storage URL → `BackupService.createManual`
  + download (3,011 bytes, sha256 match) → `tools/restore-backup.js
  --sha256 …` into empty DB: `RESTORE OK`, tables=5 rls_on=5, counts
  and FK value verified, `external_media` = 1 distinct ref (photos).
  Tampered file refused (sha mismatch, exit 1); restore into the
  now-non-empty DB refused (exit 1).
- **Media synthetic**: `node tools/media-backup.js synthetic-test`
  ok (dry-run writes nothing, damage named by reconcile, `--force`
  repair, DB-export sidecar).

## Scale-flags-OFF verification

- `resolveScaleConfig({})`: redis/cache/rate/SSE/queue/CDN all false;
  pool defaults max10/5s/30s/30s (existing + new tests).
- No `SCALE_*`, `PLATFORM_BACKUP_ENABLED`, or `BACKUP_OFFSITE_*` in
  `render.yaml`, `backend/Dockerfile`, `.github/`, `.circleci/`
  (CI test stack sets `PLATFORM_BACKUP_ENABLED=true` for tests only).
  `infra/` staging compose + terraform templates set `SCALE_*=true`
  by design — templates, not production; do not apply without the
  activation checklist + Ahmed's approval.

## npm audit — blocked, alternatives run

- `npm audit --offline`: 0 vulnerabilities, **not evidence** (empty
  local advisory cache — same caveat as Team O). Online audit /
  Dependabot alerts need the default branch or registry egress.
- Lockfile analysis (785 packages, 196 prod): every package has an
  integrity hash; every `resolved` URL is registry.npmjs.org; install
  scripts only `@parcel/watcher` + `bcrypt` (expected); deprecated:
  `eslint` (dev), `node-abort-controller`, old `glob` under
  `test-exclude` (dev) — dev-only, track via Dependabot.
- `nodemailer` is now 10.6.6 (Team O's outdated-major finding closed
  by an earlier branch); `web-push@4` + `@types/web-push@3` mismatch
  remains (types-only).

## Blockers / NOT TESTED (for ChatGPT)

1. **Offsite is tooling, not a running backup**: no destination chosen,
   no schedule, no encryption-at-rest decision, `PLATFORM_BACKUP_ENABLED`
   still gated. Until Ahmed approves destination + schedule, RPO =
   since last manual export and the in-DB backup dies with the DB.
   B2/S3 activation was explicitly out of scope here.
2. **Monitoring**: uptime workflow only runs from default branch
   (≤~31 min detection, wakes Railway); no error aggregation (Sentry
   free tier documented, needs Ahmed signup + DSN); 5xx/quota alerts
   are in-app only (need DB up); counters reset per deploy; frontend
   errors invisible. No code fix attempted — needs owner decisions.
3. **Restore at production data size NOT TESTED** (whole file in
   memory, single transaction — documented limit); bucket-content
   restore against real Supabase NOT TESTED; env-secret re-entry drill
   NOT TESTED.
4. **Queue/SSE/pool flag-on paths NOT TESTED against real Redis /
   PgBouncer / multi-replica** — fake-RESP and in-process only, per
   flags-OFF constraint. Activation rehearsal list is in
   `docs/global-scale-activation-checklist.md` §1.
5. Redis queue has no producer-side backpressure cap (list can grow
   unbounded if consumers die) and delivery is at-least-once —
   handlers must stay idempotent. Producer cap needs a product
   decision (shed vs block) at activation time.
6. `/health/ready` timeout leaves the ping query occupying a pool
   slot until statement timeout; acceptable at 30-min probe cadence,
   revisit if an LB probes every few seconds.
