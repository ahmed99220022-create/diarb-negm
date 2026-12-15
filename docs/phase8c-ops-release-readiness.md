# Phase 8-C — Ops / release readiness prep (NO activation)

Base: canonical `f1cac0e`, branch `phase8c/ops-release-f1cac0e`, local only.
Nothing here was pushed, deployed, purchased, or activated. Backup
automation, WhatsApp, `/metrics`, scale flags and paid infra stay OFF.
Session absolute cap + idle logout stay **UNSET** (opt-in env only,
`backend/src/auth/session-policy.ts`; absent from `render.yaml`,
`infra/`, `.github/` — verified by grep, Phase8-C).
Synthetic data only; drills ran on a private throwaway PG 16.4
(port 5518, own data dir), never the shared cluster, never production.

## 1) Backup / restore drill evidence (synthetic, 2026-12-15)

| Drill | Result |
|---|---|
| App backup unit suites (`src/backup/`, 8 suites) + prod-env/whatsapp/observability/db-config | 279/279 passed, 15 suites, plus `npm run build` exit 0 |
| Media CLI `node backend/tools/media-backup.js synthetic-test` | exit 0; encrypted `.enc` objects + encrypted manifest last, wrong key refused with nothing written, correct key reconciles clean |
| pg_dump/pg_restore: 500 synthetic Arabic orders (sum 156562.50) + full migration chain in source | dump 337,107 B, sha256 OK, restore exit 0, row hash identical `500\|156562.50\|9d3494f8…`, `schema_migrations`=50 both sides, 0 public tables with RLS off, sequence continues at 501 |
| Tamper: 1 byte flipped in dump copy | `sha256sum -c` FAILED, exit 1 (detected before restore) |
| App-format restore (`tools/restore-backup.js`) | Refuses non-empty target DB, plaintext refused without `--allow-plaintext`, encrypted needs separately-held key, per-table count+content-hash compared to manifest, single transaction (all-or-nothing). Covered by `backup-encryption.spec.ts` / `restore-policy-roles.spec.ts` / `partial-restore.spec.ts` |

Still NOT activated / gaps (unchanged, owner decisions):
`PLATFORM_BACKUP_ENABLED` unset ⇒ production RPO is unbounded until
activation + first verified nightly + quarterly restore drill
(`docs/backup-automation.md` checklist). No real encryption key, no
offsite destination, service-side offsite is plan-only (no upload;
operator CLI exports), in-DB backup chunks count against DB quota,
Storage media is not inside the DB backup, whole-file-in-memory
restore. Key custody: `docs/backup-encryption-operations.md`.

## 2) Migration / rollback evidence

- `backend/migrations/verify-chain.sh` on the private PG: **212 PASS,
  0 FAIL** (empty DB chain ×2, fixture backfills, duplicate-receipt
  loud failure, estate-fee gate intact, checksum-precheck tamper
  stops, gated drop refused without approval). Re-run after the
  Phase8-C `run-all.sh` change: same 212/0.
- Fresh plain-Postgres drill (no Supabase extensions, no harness
  shim): before Phase8-C the chain died on file 1
  (`function uuid_generate_v4() does not exist`) — a real
  Aiven/self-hosted restore-target defect. `run-all.sh` now creates
  the `gen_random_uuid()` shim **only** when `uuid_generate_v4()` is
  not resolvable, never shadowing a provider function. After: run
  #1 exit 0 (49 chain + 1 convergent), run #2 exit 0 with 49 SKIP,
  `schema_migrations`=50, 0 RLS-off public tables.
- Checksum tamper: recorded checksum mutated ⇒ `run-all.sh` exit 1
  "file changed after it was applied"; value restored after drill.
  Residual trust note: pre-checksum-era rows are baselined on first
  sight — run `checksum-precheck.sh` (read-only) before any prod run.
- Constraint rollback drill: 144 `FK_dbh_*`/`CK_dbh_*` constraints →
  `ultimate-db-hardening-rollback.sql` → 0, data rows preserved
  (500) → `run-all.sh` re-converge → 144. Code rollback = previous
  build on additive schema; destructive schema change has no
  automatic rollback (backup + written reverse plan required,
  `docs/ops-runbook.md` §4). Gated estate-fee drop never runs in
  the chain (separate explicit approval only).

## 3) Production config checklist — gaps found & fixed

Boot gate: `assertProductionConfig` (`prod-env.ts`) fails closed on
missing/placeholder `JWT_SECRET` (≥32), DB target, mail transport,
partial Gmail/Supabase sets, weak `sslmode`, `NODE_TLS_REJECT_UNAUTHORIZED=0`,
non-https CORS/Supabase origins, test switches, above-ceiling rate/SSE
caps, Redis-without-TLS, metrics-without-strong-token. Names only in
errors, never values.

Fixed in Phase8-C:
1. **Render was not production-like.** Only Railway markers counted;
   a Render deploy that forgot `NODE_ENV` got synchronize ON by
   default and skipped the boot gate. `RENDER*` platform markers now
   count (`RENDER`, `RENDER_SERVICE_ID`, `RENDER_EXTERNAL_URL`,
   `RENDER_INSTANCE_ID`), and Render's proxy hop is trusted by
   default in `trust-proxy.ts` (else per-IP guards collapse to one
   bucket on the fallback host).
2. **`render.yaml` omitted** `OWNER_PASSWORD`, `SUPABASE_URL/KEY`,
   `VAPID_*`, `PUBLIC_BACKEND_URL`, `PUBLIC_API_URL`, `CORS_ORIGINS`
   (silent loss of owner upsert / photo storage / push / public URL
   on fallback) and carried a stale "synchronize defaults on"
   comment. Blueprint now lists them (`sync:false`, dashboard only)
   plus explicit safe defaults: `DB_SYNCHRONIZE=false`,
   `SCHEDULER_ENABLED=true` (single instance), backup OFF, metrics OFF.
3. **WhatsApp enable gate** (see §5) and **backup-absent alert** (§6).

Operator checklist for any new host (names only; values in the
platform secret store + owner's password manager, never git/chat):
required `NODE_ENV=production`, `TZ=Africa/Cairo`, `DATABASE_URL`
(session-mode pooler; `sslmode=verify-full` or `DATABASE_SSL_CA`),
`JWT_SECRET`, mail (Gmail trio or `MAIL_HOST…`), `SEED=false` on any
already-seeded/migrated DB; expected `OWNER_PASSWORD`,
`SUPABASE_URL/KEY`, `VAPID_*`, `PUBLIC_BACKEND_URL`, `PUBLIC_API_URL`,
`CORS_ORIGINS` (custom domain); OFF unless separately approved:
`PLATFORM_BACKUP_ENABLED`, `BACKUP_*`, `WHATSAPP_*`,
`OBSERVABILITY_METRICS_ENABLED`, `SCALE_*`, session-cap/idle vars
(leave UNSET). Rotating `JWT_SECRET` logs everyone out. CI does not
run on `main` pushes (manual/`ci-*` branches only) — the release
gate is a deliberate dispatch, not automatic. Render blueprint has
`autoDeploy: true` on `main`: decide explicitly whether the fallback
should auto-follow `main` or be pinned during a release window.

## 4) Domain / DB migration steps (prep only, none executed)

Domain cutover, in order: (1) DNS + TLS in Ahmed's name, TTL lowered
≥24 h ahead; (2) add `https://<domain>` to `CORS_ORIGINS` and deploy
backend first (old origins keep working — additive); (3) set
`PUBLIC_BACKEND_URL`/`PUBLIC_API_URL` to the new API origin;
(4) frontend `API_BASE` is a hardcoded line
(`frontend/index.html`, currently the Railway URL) — change via
`tools/stamp-version.sh`, publish to the Cloudflare mirror first,
verify `version.json` + service-worker update, then GitHub Pages;
(5) refresh-cookie check cross-site (`AUTH_COOKIE_SAMESITE`, Secure,
custom-header+Origin CSRF check) with a real login/refresh/logout;
(6) WhatsApp webhook URL + VAPID subject updated only if/when those
activate; (7) keep old origin alive ≥1 release for rollback
(DNS/API_BASE revert is the rollback; no data moves).

DB migration (e.g. Supabase → Aiven), in order: (1) trial restore
into the target from a verified backup/dump **without** switching
live; run `run-all.sh` (Phase8-C shim covers plain PG), schema-drift
exit 0, RLS-off count 0, row counts/hashes on money tables;
(2) confirm target pooler is **session mode** (scheduler advisory
lock breaks under transaction pooling) or set
`SCHEDULER_LOCK_DATABASE_URL` to a direct/session URL; size
`DB_POOL_MAX`/`DB_POOL_CEILING`/`DB_REPLICAS` to the target's
connection cap; `DATABASE_SSL_CA` if the provider CA is private;
(3) roles/grants: plain PG has no Supabase `anon`/`authenticated` —
verify nothing depends on them and PUBLIC has no grants
(default-privileges migration covers future objects);
(4) Storage buckets migrate separately (media-backup CLI +
reconcile) — DB dump does not carry files; (5) cutover in a quiet
window: brief write freeze or accept the dump-to-switch gap
explicitly (no dual-write exists), switch `DATABASE_URL` only,
watch `/health/ready`, login, one order end-to-end, scheduler
single-runner logs; (6) rollback = point `DATABASE_URL` back
**only** if no writes landed on the new DB — after writes, rollback
is a restore/forward-fix project, so the freeze decision is the
real gate. Keep the old DB untouched until the new one survives a
full daily cycle + backup.

## 5) WhatsApp OFF wiring check

Default OFF end-to-end: settings default `enabled:false`, no env in
any config-as-code, `sendNotification` returns `skipped:disabled`
with zero sender calls (test-pinned), push/bell unaffected.
Defects fixed: whitespace-only token/phone/secret read as
"connected"; enable succeeded without `WHATSAPP_APP_SECRET` while
the webhook then 403'd Meta (looks enabled, receipts bounce, Meta
may disable the webhook). Now: values are trimmed, enable requires
token + phone id + app secret, the activation checklist shows a
`webhook-secret` item, and the frontend renders checklist items
generically (no frontend change needed). Webhook stays fail-closed:
unsigned POSTs rejected when enabled/secret set; verify-token
compare is timing-safe; embedded-signup return never logs/echoes
the code. Activation remains Ahmed's Meta steps + possible payment
method at Meta — not done, not attempted. Utility templates only.

## 6) Monitoring / alerts config-as-code (not activated)

Existing: uptime workflow (30 min, 4 public surfaces, retries,
GitHub email on failure — only runs from `main`, pauses after 60
days repo inactivity), `/health` minimal, `/health/ready` DB ping,
owner hosting panel, structured redacted logs + `X-Request-Id`.
`infra/observability/{alerts.yml,dashboard.json,quota-cost.json}`
are config-as-code only (`activated:false`, `/metrics` OFF +
≥32-char token gate, metric-name sync test in
`phase6-observability.spec.ts`).
Fixed: `DiarbBackupStale` could never fire when backup is enabled
but no ready backup exists (age series absent, not large) — added
`DiarbBackupNoReadyBackup` (`enabled == 1 unless on() age`, 30 m,
page). Activation sequence when approved: free/self-hosted
Prometheus+Alertmanager only, scrape with token over https/private
network, import dashboard, route page→owner email, fire a synthetic
alert end-to-end, tune thresholds on staging load evidence (current
thresholds are starting points, not proven SLOs), add quota checks
(Railway credit, Supabase egress — grace to 2027-01-11, Gmail
500/day) which today are manual/panel-only. No paid monitoring, no
keep-alive pinging (burns Railway credit).

## 7) Gradual rollout / rollback plan

Reality: single backend instance + static frontend ⇒ no true
percentage canary exists today. Gradual = staged surfaces + flags,
never all-at-once:
1. **Pre-gate:** full gate on the exact SHA (unit+e2e+python,
   `security-finish` last, fresh DB per suite), migration chain +
   drift 0 on a prod-shaped copy, verified restorable backup,
   rollback build identified, env diff reviewed (names only).
2. **Schema first (additive only):** `checksum-precheck.sh` →
   `run-all.sh` → drift/orphan scan; old code must run on new schema.
3. **Backend:** deploy, verify `/health` commit = candidate SHA,
   `/health/ready`, error rate + p95 + pool wait for ≥30 min,
   scheduler exactly one runner, one synthetic order/refund path.
   Abort/rollback triggers: 5xx >2% for 5 m, ready failing,
   money-path errors, duplicate scheduler runs ⇒ redeploy previous
   build (minutes; schema stays, additive).
4. **Frontend:** Cloudflare mirror first, verify `version.json`,
   SW update, login/order on a real phone; then GitHub Pages.
   Rollback = previous `gh-pages` commit on both.
5. **Flags last, one at a time** (backup, metrics, WhatsApp, scale):
   each is its own approval + watch window; flag-off is the fastest
   rollback lever, before image rollback, before DNS/DB moves.
6. **Soak:** one full Cairo daily cycle (03:00 backup window if
   activated, midnight daily job, peak evening) before calling the
   release done; keep previous build + pre-release backup until then.
DB/domain moves follow §4 and never ride along with a code release.
