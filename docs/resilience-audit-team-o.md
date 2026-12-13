# Team O — external failure / deps / monitoring / cost / disaster audit

Base `40d30f2`, branch `audit-resilience-fix`. Local/staging only: nothing
pushed, deployed, purchased, or run against production. Verdicts use
PASS / FAIL / BLOCKED / NOT TESTED per item; a fix below means the code
defect was confirmed, fixed, and unit-tested on this branch — it is not
live until a separately approved publish.

## 1. External failure matrix

| Dependency | Failure mode | Behaviour after this branch | Verdict |
|---|---|---|---|
| Postgres (Supabase pooler) | down / refused / DNS / starting / session-cap | Pool checkout 5s, statement 30s (existing); connection-class errors now **503 + Retry-After: 5** with an Arabic message instead of generic 500; `/health` stays ok (liveness), `/health/ready` 503s within 2s; pre-boot raw-pg passes now connect-timeout at 5s instead of hanging boot before listen | PASS (fixed) |
| Gmail API (primary mail) | hung / 5xx / bad refresh token | 15s timeout per call (existing), failure → retryable Arabic 503, account survives for resend/manual activation, code never logged or returned | PASS (existing) |
| SMTP (fallback mail) | hung / refused | **Was:** nodemailer defaults (2min connect / 30s greeting / 10min socket) hung registration for minutes. **Now:** 10s/10s/20s bounds, same 503 contract; verified against a closed port | PASS (fixed) |
| Web Push (FCM etc.) | unconfigured / endpoint down / stalled | Unconfigured → 503 `push-not-configured`, every notify caller swallows it, in-app bell row is the durable record. **Was:** sequential sends, no timeout — one stalled endpoint hung the order/booking transition that awaited push, ×10 devices. **Now:** 10s per-send timeout + parallel fan-out, 404/410 pruning unchanged | PASS (fixed) |
| Supabase Storage | unconfigured / HTTP error / network down / stalled | Unconfigured → 503; HTTP error → 502. **Was:** bare `fetch` everywhere — a stall hung on undici's ~300s headers timeout and a network rejection escaped as generic 500; private-photo 5xx was masked as 404 "photo missing". **Now:** every call AbortSignal-bounded at 20s, network failure → 502 `photo-storage-error`, private 5xx → 502 (404 only when actually missing) | PASS (fixed) |
| WhatsApp (Meta) | off / not connected / Meta down | Disabled or unconnected → silent skip, sender never called; send failure → `{ok:false}` returned, never thrown into the caller; 5s send timeout (existing) | PASS (existing) |
| Redis | absent | No Redis dependency at all. Caches, rate limiters, SSE streams are in-process; scheduler exclusivity is a DB lock. Consequence is a scaling limit, not a failure: >1 replica means per-replica rate limits/caches and SSE only reaches users on that replica (see §4) | PASS (by design, single-instance) |
| Railway usage API | down / no token | Hosting panel falls back to the in-process estimate, labelled as an estimate;  bounded fetch (existing) | PASS (existing) |

No-data-loss notes: mail failure never deletes the account; push/WhatsApp
failure never rolls back the transition (bell row first); storage failure
fails the upload before any DB row points at a non-existent object;
backup creation is quota-gated and lease-fenced (existing).

Residual: there is no retry/outbox queue for mail or push — a transient
outage loses that one email/push (user resends the code; bell row remains).
Acceptable at current scale; an outbox table is the fix when volume grows.

## 2. Dependencies (offline)

- `npm audit --offline`: 0 vulnerabilities reported — **but the local
  advisory cache is empty, so this is NOT evidence of safety.** Verdict:
  BLOCKED (needs an online audit / Dependabot alerts on the default
  branch, which exist in `.github/dependabot.yml` but only act there).
- `nodemailer@6.10.1` (+ `@types/nodemailer@6.4.17`) is a major behind
  the current 7.x line; `web-push@4.0.0` with `@types/web-push@3.6.4`
  is a types/runtime major mismatch. Usage surface is small
  (`createTransport`/`sendMail`/`verify`, `sendNotification`), so the
  upgrade is low-risk **but must not be done blind offline**: it needs
  registry access, lockfile regeneration, and the mailer/push spec
  suites green. Verdict: FAIL (outdated major), fix BLOCKED offline.
- Lockfile present (786 packages, 196 prod); Dockerfile `npm ci`,
  Node 24 pinned by image; no `engines` field in `package.json`
  (minor: local Node drift is unguarded).

## 3. Monitoring / alerts / health / logging

- PASS: `/health` (liveness + build commit + since-boot counters +
  memory), `/health/ready` (DB ping, 2s, 503), Docker HEALTHCHECK on
  liveness only, `X-Request-Id` on every response, structured
  `[http-500]`/`[slow-request]` JSON log lines (path only, no query,
  bodies, headers, or codes), owner hosting/quota panel, in-app owner
  alerts for nightly-backup missing/quota.
- PARTIAL: `.github/workflows/uptime.yml` probes frontend + mirror +
  health + ready every 30 min with retries and emails the owner on
  failure — **but scheduled workflows only run from the default
  branch**, so on this base it is NOT TESTED live, and worst-case
  detection latency is ~31 minutes. It also wakes Railway (credit).
- FAIL/BLOCKED (needs Ahmed, no purchase): no error aggregation
  (Sentry free tier documented in `docs/ops-runbook.md`, not enabled —
  needs his signup + DSN secret), no 5xx-rate or quota alert outside
  the app itself (backup alerts are in-app and need the DB up), log
  retention is days on the free plan, counters reset on every deploy.
  Frontend errors are invisible today.

## 4. Cost / consumption model (no 30k claim without this)

Rates already encoded in `backend/src/hosting/hosting-metrics.ts`:
Railway $20/vCPU-month, $10/GB-RAM-month, $0.05/GB egress, $5/month
free credit. Supabase free: 500MB DB, 1GB storage, ~5.5GB egress
(already exceeded once; grace to 2027-01-11 per ops runbook),
pooler session cap 15 (app pool 10). Frontend `index.html` is 3.8MB,
served by GitHub Pages / Cloudflare mirror (not Railway), SW-cached.

Assumptions (explicit, adjust before quoting): 20–40 API requests per
daily-active user, 30–50KB average gzipped response, 30-day month.

| DAU | req/day | avg rps | peak rps (5×) | API egress/month |
|---|---|---|---|---|
| 100 | 2k–4k | 0.02–0.05 | 0.1–0.2 | 1.8–6.1 GB |
| 1,000 | 20k–40k | 0.23–0.46 | 1.2–2.3 | 18–61 GB |
| 5,000 | 100k–200k | 1.2–2.3 | 5.8–11.6 | 92–307 GB |
| 30,000 | 600k–1.2M | 6.9–13.9 | 35–69 | 553–1,843 GB |

What binds first, in order:

1. **Supabase egress** (~5.5GB free): at 30KB/response that is only
   ~6,000 requests/day — i.e. a few hundred DAU. This already bit
   once. DB traffic Railway↔Supabase counts here too, not just
   client responses. Polling is the lever: a 20KB poll every 2 min
   over a 20-min session is 6.1GB/month per 1,000 DAU (184GB at 30k).
2. **Railway $5 credit**: egress alone at 100GB = $5. Always-awake
   compute is modelled at ~$5/month in the hosting panel, so real
   traffic exhausts the credit mid-month → service stops until reset.
3. **DB pool**: 10 connections; at 50ms/query ≈200 qps ceiling,
   200ms ≈50 qps, 1s ≈10 qps. 30k DAU peak (35–69 rps, several
   queries each) saturates this before CPU. Raising the pool needs
   the pooler cap raised first (paid / transaction mode / Aiven).
4. **Storage**: 1GB ≈ 5,200 photos at 200KB; DB 500MB also holds
   in-DB backup chunks (quota-gated at 60/80/90%).
5. **Gmail**: 500 recipients/day caps registrations before any of
   the above at growth.

Conclusion: the free stack is a **hundreds-of-DAU** stack, not a
30,000-user/day stack. 30k DAU needs, at minimum, paid egress +
always-on compute + a bigger DB/pool + transactional email — the
ops runbook's ~$10/month first step (Railway Hobby + Aiven) covers
the low thousands, not 30k; budget from the table above, not hope.
No purchase was made or is authorised by this audit.

## 5. Backup / disaster recovery

- In-app nightly backup (03:00 Cairo, last 7, sha256 + per-table
  count/content-hash manifest, external-media inventory) exists but
  is **gated off** until `PLATFORM_BACKUP_ENABLED=true` after the RLS
  gates — until Ahmed flips it, RPO is "since last manual export"
  (`docs/restore-procedure.md`). Verdict: FAIL until enabled +
  first nightly verified + one copy downloaded **off** the platform
  (chunks live in the same DB they protect).
- Media is separate by design: the backup carries storage URLs +
  an `external_media` inventory (distinct refs per bucket,
  sorted-path sha256, data-URL count), never bucket contents.
  Buckets must be restored under the same names/paths and checked
  against the inventory before opening traffic
  (`docs/scheduler-backup-recovery-checklist.md` §3).
- **Restore drill re-run this round** (throwaway PG 16 on :5519,
  isolated DBs, nothing live touched): seeded source (users/orders
  FK, public + private storage URLs, one data-URL image) →
  `BackupService.createManual` + download (3,084 bytes, sha256
  verified) → `tools/restore-backup.js --sha256 …` into an empty DB:
  `RESTORE OK`, tables=3 rls_on=3, counts + FK join + values verified,
  `external_media` = 2 distinct refs (photos:1, photos-private:1) +
  1 data-URL. Tampered file (1 byte flipped) refused on sha mismatch;
  restore into the now-non-empty DB refused. PASS.
- Still NOT TESTED: restore at production data size, bucket-content
  restore, env-secret re-entry from the password manager, and the
  quarterly drill cadence. Account loss (Supabase/Railway/GitHub)
  has no technical remedy — 2FA + recovery email on each is on Ahmed.
