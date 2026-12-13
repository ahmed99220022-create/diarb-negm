# Scheduler exclusivity, backup integrity & recovery checklist

Final-security audit (base `ultimate-integration` d0f13f1, branch
`final-scheduler-backup`). Local-only work: nothing here was pushed,
deployed, or run against production, and no existing backup was
deleted or modified.

## 1. Every scheduled task, classified

There is exactly one scheduler (`SubscriptionSchedulerService`, plain
timers in `main.ts`; no `@Cron`/`ScheduleModule` anywhere). A task is
**exclusive** when concurrent execution can duplicate a side effect
(check-then-act / notify-then-claim); exclusive tasks now **fail
closed** — if the distributed lock is held, errors, answers
malformed, or is unavailable in production, the tick is skipped and
the next tick retries. A task is **concurrent-safe** only when each
unit of work is claimed by one atomic conditional UPDATE/DELETE
before any side effect; those may run unlocked on lock-infra failure
(never when another instance holds the lock). New tasks default to
exclusive.

| Task | Cadence | Class | Why |
|---|---|---|---|
| `daily-job` (grace expiry, suspension, due reminders, commission settlement/reminders, activation sweep, registered daily tasks) | boot (no suspend) + Cairo midnight + 1h catch-up | **Exclusive** | `sendDueReminder` dedupes by check-then-notify, `expireGrace`/`suspendVendorInternal`/activation transitions are read-then-save. (Commission settlement/reminder sub-steps have their own per-row claims, but the job as a whole does not.) |
| `expire-stale-bookings` (daily, inside daily-job) + `expire-stale-bookings-interval` | daily / 15 min | Concurrent-safe | One atomic `UPDATE … WHERE status='awaiting_payment_confirmation' … RETURNING` claims each booking; a concurrent runner claims nothing and sends no second notification. |
| `escalate-stale-receipts` | 15 min | Concurrent-safe | Conditional UPDATE claims each receipt (`pending` + `escalationNotifiedAt IS NULL`) before notifying; claim released if notify fails. |
| `remind-stale-orders` | 6 h | **Exclusive** | `sweepStaleOrders` notifies customer/vendor/staff/owner *before* stamping `staleRemindedAt` — concurrent runs duplicate reminders. |
| `generate-recurring-drafts` | 15 min | **Exclusive** | Check-for-pending-draft → create draft → advance `nextRunAt` is not atomic — concurrent runs can duplicate drafts/notifications. |
| `platform-backup-nightly` | 1 min tick, 03:00 Cairo | **Exclusive** | Create itself is fenced (one-`running` + nightly-date unique indexes, lease token), but the tick also reaps stale runs, alerts, and applies retention; a lock outage means DB trouble and must not start a backup unlocked. |
| `prune-expired-otps` | 6 h | Concurrent-safe | Single DELETE of rows expired >7 days; no notifications, concurrent runs delete disjoint/already-gone rows. |

The backup heartbeat (`setInterval` in `BackupService.create`) is not
a scheduler task: it only refreshes the running row's
`heartbeatAt`, conditioned on the lease token.

### Lock rules (fail closed)

- Session-level `pg_try_advisory_lock(hashtext('dn-sched:<task>'))`
  on one pooled connection for the run's duration. **Requires
  session-mode pooling** (current Supabase 5432 session pooler). A
  transaction-mode pooler would break exclusivity — do not switch
  pooler mode without replacing this lock.
- Lock held / lock error / malformed answer / no DataSource outside
  explicit local dev/test ⇒ exclusive task does not run; reason is
  logged and, for the daily job, reported as `skippedLocked` +
  `skippedReason`. (D2: "outside local dev/test" is prod-env.ts
  `isLocalDevEnv` — production-like incl. Railway markers with
  NODE_ENV forgotten, and bare NODE_ENV-unset boots, fail closed;
  the old raw `NODE_ENV === 'production'` check missed both.)
- `SCHEDULER_LOCK=off` is honoured only in explicit local dev/test;
  elsewhere it is ignored (logged) and the lock is still taken.
- Failed unlock terminates the lock session instead of returning a
  lock-holding connection to the pool.
- Residual risk: if the lock connection dies mid-run, the task
  cannot be fenced retroactively. Mitigation is operational — run
  exactly one scheduler instance (below); the lock is the safety
  net, not the primary design. The backup create path additionally
  fences every write with its lease token.

### Multi-instance / API-only replicas

- Exactly one instance runs the scheduler. Every additional replica
  sets `SCHEDULER_ENABLED=false` (also `0`/`no`/`off`, any case):
  no timers are created at all, the API serves normally.
- Boot work is leader-gated separately (D2, `backend/src/boot-leader.ts`):
  seed, RLS enforcement, owner-password upsert and all boot
  heals/backfills run on one replica per boot wave
  (`pg_try_advisory_lock(hashtext('dn-boot:heals'))`, released before
  listen; log `[boot-leader]`). Non-leaders skip to serving; the
  read-only duplicate-receipt detector still runs everywhere. Lock
  infra failure fails OPEN to the historical ungated boot (the steps
  are idempotent), as does `DB_POOL_MODE=transaction` without
  `SCHEDULER_LOCK_DATABASE_URL`. `BOOT_LEADER_GATE=off` restores the
  ungated boot. Synchronize-on boots (local dev / prod escape hatch)
  are ungated by design.
- An unrecognised `SCHEDULER_ENABLED` value (typo) also starts **no**
  scheduler — fail closed instead of silently timing on a replica
  meant to be API-only. Unset/`true` = scheduler on (single-instance
  default, unchanged).
- Manual owner triggers (run-daily-job, stale-order sweep, recurring
  sweep, receipt escalation, booking expiry, manual backup) remain
  callable on an API-only replica. Run-daily-job goes through the
  same exclusive lock; booking expiry/receipt escalation are
  atomic-claim safe; backup create is unique-index/lease fenced.
  Residual: manually triggering the stale-order or recurring sweep
  while the scheduler instance is mid-sweep can still duplicate
  reminders/drafts — trigger those only when needed and accept that
  window, or make their claims atomic in a future round.

## 2. Backup integrity — what is and is not inside

- Format `diarb-negm-backup` v1, gzip JSON, stored as ~1 MB chunks
  in `platform_backup_chunks` (RLS on, owner/`admin.backup`-granted
  download only, strict audit before first byte, rate-limited).
- One `REPEATABLE READ` snapshot; manifest first (schema, per-table
  row count + `content_sha256`, sequences, RLS/policies/triggers,
  views/functions/enums/domains/grants), then rows streamed with a
  second count/hash verification pass — a mismatch aborts creation,
  no partial file is ever presented as a backup.
- File `sha256` + size stored on the row and re-verified byte-for-byte
  during download; chunk gaps abort the download.
- Quota: hard pre-check + mid-write abort; refusal never deletes an
  older backup. Retention keeps the last 7 nightly `ready` backups;
  manual backups are never auto-deleted. One `running` row maximum
  (partial unique index) + lease fencing + stale-run reaper.
- **Media/photos: NOT included as files.** Uploaded photos live in
  Supabase Storage buckets `photos` (public) and `photos-private`
  (receipts/prescriptions); the backup carries only their URLs in
  rows. Images stored as data URLs in columns *are* inside the
  backup. Every manifest now inventories the external references
  (`external_media`: distinct/total refs, per-bucket counts,
  `paths_sha256` over the sorted `bucket/path` list, data-URL count)
  so a restore can prove the buckets match before opening traffic.
  Offsite export + per-object media manifest + bucket
  backup/restore/reconcile tooling exists in
  `backend/tools/media-backup.js` — **implemented, not activated**
  (disabled/dry-run by default); activation checklist in
  `docs/offsite-media-backup.md`. Until it is activated and
  scheduled, the in-DB-only / media-not-backed-up gap remains open.
- Secrets/env values are not copied (names only,
  `env_var_names_expected`); `auth`/`storage` schemas are out of
  scope; backup-storage tables are excluded from content.

## 3. Recovery checklist (in order — do not skip ahead)

1. **Stop the bleeding.** If deletion/compromise is ongoing, stop
   the app service / rotate the DB password first. Never restore
   over a live database.
2. **Pick the backup.** Newest `ready` nightly (or manual) whose
   stored `sha256` you have from the panel/DB row — not from the
   file itself. Download it (owner/granted only) and keep a second
   copy off the DB host: a backup stored only inside the database
   it protects does not survive losing that database/project, so
   download nightly backups off-site regularly.
3. **Prepare an empty target.** New isolated Postgres/Supabase
   project. The restore tool refuses any target with existing
   `public` tables.
4. **Restore DB:** `RESTORE_DATABASE_URL=<target> node
   backend/tools/restore-backup.js <file> --sha256 <stored sha>`.
   It verifies file sha, manifest internal consistency, restores in
   one transaction (any failure rolls back to empty), then compares
   every table's count + content hash to the manifest and prints
   the `external_media` inventory. `RESTORE OK` or stop.
5. **Restore Storage buckets before opening traffic** (broken-
   reference prevention): recreate buckets `photos` (public) and
   `photos-private` (private) with the **same names**, upload the
   saved bucket copies with the **same object paths**, then compare
   against `external_media` (distinct count per bucket; recompute
   the sorted-path sha256 from the bucket listing). Any missing
   object = broken product/receipt/prescription images — resolve
   before launch. If the Supabase project changed, stored URLs
   still point at the old project host: either keep the old project
   serving Storage or rewrite the host in rows and re-verify.
6. **Re-apply what restore does not**: grants are not blindly
   replayed — verify RLS is enabled on every public table
   (restore prints `tables=… rls_on=…`; they must match) and run
   the Security Advisor to 0 errors before enabling
   `PLATFORM_BACKUP_ENABLED` again. Re-enter env secrets from the
   password manager (names in the manifest), `SEED=false`,
   `DB_SYNCHRONIZE=false`.
7. **Scheduler topology:** start exactly one instance with the
   scheduler on; every other replica `SCHEDULER_ENABLED=false`.
   Confirm the log line (`scheduler started` on one,
   `API-only replica` on the rest) and that the first daily-job
   report is not `skippedLocked`.
8. **Verify as users:** `/health` ok with the right commit; owner,
   customer, vendor, courier logins; counts match the manifest;
   product/receipt photos actually render (public + private);
   one full order→payment→delivery cycle; push + email checks.
9. **Record:** incident date/cause, backup used, data lost between
   backup and incident (real RPO), downtime, media verification
   result.
10. **Drill quarterly:** restore the newest nightly into a throwaway
    database and run steps 4–5 comparisons. An untested backup is
    not a backup.

## 4. Drill evidence (this round, throwaway PG 16.4 on :5517)

- Multi-instance: two scheduler instances racing one exclusive task
  on one PG — exactly one ran, loser `lock-held`, lock reusable
  after; simulated lock-infra failure in production — exclusive
  task did not run.
- Backup: created via `BackupService.createManual` on a seeded
  throwaway DB (6 tables/6 rows incl. FK, bytea, jsonb, date,
  storage-photo + private-receipt URLs + one data-URL image);
  manifest `external_media` = 2 distinct refs (`photos`:1,
  `photos-private`:1), 1 data-URL; download bytes matched stored
  sha256/size.
- Restoration: `restore-backup.js --sha256 …` into an empty DB —
  `RESTORE OK`, all tables count+hash matched, RLS 6/6, FK join and
  row values verified. Tampered file (1 byte flipped) refused on
  sha mismatch; restore into the now-non-empty DB refused.
- API-only: full app boot with `SCHEDULER_ENABLED=FALSE` (uppercase
  previously started timers) — `/health` ok, log
  `API-only replica, scheduler not started`.
