# Backup automation foundations — Phase 5 Team A

Status (updated 2026-12-21): **activated in production.** Encrypted
backups are created nightly/manual and uploaded offsite to Backblaze
B2 (private bucket, bucket-restricted key, Railway variables set,
`DB_SYNCHRONIZE=false`); manual + nightly encrypted `.enc` sets were
verified inside B2 on 2026-12-19. What is still NOT proven: an
isolated external restore from B2 with measured RTO, and
failure-alert delivery. Key custody: the owner confirmed saving his
password-manager copy on 2026-12-19 but on 2026-12-20 could not
recall where it is — custody is therefore UNVERIFIED, old `.enc`
backups still need that old key, and a key rotation + fresh backup
must happen before relying on external restore. Never send or
request either key itself.
The alert webhook remains unset/unproven unless separately enabled.
Companion docs: `docs/backup-encryption-operations.md` (key custody,
rotation, RPO/RTO), `docs/offsite-media-backup.md` (media + DB export
CLI), `docs/restore-procedure.md`.

Code: `backend/src/backup/backup-automation.ts` (pure config/plan/
dispatch logic, jest-covered) wired into `backup.service.ts`
(nightly tick, retention, offsite plan hook, alert hook, admin list
status). Defaults reproduce pre-Phase-5 behaviour exactly.

## Schedule

- Existing scheduler task `platform-backup-nightly` ticks every
  minute (exclusive, one runner); decision is Cairo-time based and
  self-healing within the same Cairo day, max 3 attempts 15 min
  apart, quota refusals don't consume attempts.
- `BACKUP_NIGHTLY_HOUR_CAIRO` (default `3`) and
  `BACKUP_NIGHTLY_ALERT_HOUR_CAIRO` (default schedule+1, i.e. `4`)
  are now configurable, validated 0–23 with alert strictly after
  schedule. Invalid values are config errors (below), never a
  silently shifted schedule.

## Retention tiers (GFS), OFF by default

- Default: legacy rule — newest 7 usable (ready or local-only)
  nightlies kept, rest deleted after each backup creation.
  Adv3 caps: manual keep newest 20, restore-safety keep newest 3
  (kind=`safety`); failed rows keep their separate 30-day cleanup.
- `BACKUP_RETENTION_TIERS_ENABLED=true` switches to
  grandfather-father-son: newest `BACKUP_RETENTION_DAILY_KEEP`
  (default 7, 1–31) **plus** the newest backup of each of the most
  recent `BACKUP_RETENTION_WEEKLY_KEEP` ISO weeks (default 4, 0–12)
  and `BACKUP_RETENTION_MONTHLY_KEEP` calendar months (default 3,
  0–24); union wins. Manual/running/failed rows and rows with an
  unparseable nightly date are never victims; the newest ready
  nightly always survives.
- Cost warning: tiers keep up to ~14 in-DB backups instead of 7.
  In-DB storage counts against the DB quota — the existing quota
  guard still refuses creation before endangering the app, and
  refusal never deletes older backups. Prefer enabling tiers only
  together with offsite export (then in-DB retention can stay short
  and tiers live offsite; that split is an activation decision).

## Encrypted backup

Unchanged envelope (AES-256-GCM, `backup-crypto.ts`):
`BACKUP_ENCRYPTION_REQUIRED=true` + exactly one of
`BACKUP_ENCRYPTION_KEY` (platform secret store) or
`BACKUP_ENCRYPTION_KEY_FILE` (`0600` file). Required-without-key and
both-vars-set are now also surfaced as automation config errors
before any creation attempt. Key custody/rotation: see
`docs/backup-encryption-operations.md` — owner-generated
`openssl rand -base64 32`, password manager + secret store, sealed
second custodian, forward-only rotation, old key kept until the last
backup with its `key_id` ages out of retention (with 7/4/3 tiers:
≥ ~3 months after rotation).

## Offsite export interface/config, OFF

- Switches: `BACKUP_OFFSITE_ENABLED`, `BACKUP_OFFSITE_REQUIRED`,
  destination names `BACKUP_OFFSITE_ENDPOINT/BUCKET/REGION/
  ACCESS_KEY_ID/SECRET_ACCESS_KEY/PREFIX/FORCE_PATH_STYLE`.
- Fail-closed validation: required-but-not-enabled,
  enabled-but-incomplete, enabled-without-encryption-required, and
  traversal-shaped prefix are all config errors.
- After each ready backup (manual and nightly) the service computes
  an export **plan** (`offsiteExportPlan`): deterministic object key
  `<prefix>/database/<file>.enc` + `.sha256` + `.manifest.json`
  sidecars, verify-after-PUT, never delete the local copy. Plaintext,
  missing-sha256, empty, or path-bearing file names are refused.
- The service **performs the upload itself** (wired 2026-12-18,
  `backend/src/backup/offsite-upload.ts`): SigV4 S3 PUT of the
  encrypted backup + sidecars, then HEAD verification of size and
  sha256 metadata. Success is audited `backup.offsite_uploaded`
  only after verification; refusal is audited
  `backup.offsite_refused`, upload failure `backup.offsite_failed`,
  and both alert the owner. Before this wiring the hook only
  audited a plan and the first production activation attempt left
  the bucket at 0 files — enabling the flag alone never was, and
  still is not, proof of an offsite copy; the audit row plus a
  bucket listing are. The operator CLI
  (`backend/tools/media-backup.js export-db`) remains available
  for drills/reconcile.

## Alerting hooks

- Owner in-app notification remains the always-on sink (existing
  quota / nightly-missing alerts, deduped per Cairo day).
- New events: `backup_config_invalid` (once per Cairo day) and
  `backup_offsite_refused` (per backup), through the same sink.
- Optional second sink, OFF by default:
  `BACKUP_ALERT_WEBHOOK_ENABLED=true` + `BACKUP_ALERT_WEBHOOK_URL`
  (https only, no embedded credentials). Payload is an allowlist —
  `type`, `dedupeKey`, `backupId`, `reasonCode`, `at` — no file
  names, sizes, hashes, env values, or raw error text. 5 s timeout,
  redirects refused, failure never throws into the backup path.
- Config errors while `PLATFORM_BACKUP_ENABLED=true` fail closed:
  the nightly tick creates nothing, logs error **codes** only, and
  alerts the owner. The admin backup list exposes a safe
  `automation` status (booleans/counts/error codes — no URLs,
  bucket, prefix, or key data).

## Production boot gate + required-offsite enforcement (2026-12-21)

- Production-like boot refuses (`assertProductionConfig`) unless
  `PLATFORM_BACKUP_ENABLED=true`, `BACKUP_ENCRYPTION_REQUIRED=true`
  and a valid key (exactly one of `BACKUP_ENCRYPTION_KEY` /
  `BACKUP_ENCRYPTION_KEY_FILE`) are set; boolean switches must be
  exactly `true`/`false`. Verify in Railway before publishing.
- `BACKUP_OFFSITE_REQUIRED=true` + refused/failed/skipped upload =
  explicit failure to the caller, but the valid local copy is KEPT
  as status `local-only` (adv3 P1-4): downloadable and restorable
  by explicit owner action, clearly labelled «محلية فقط — بلا نسخة
  خارجية», alerted, and the upload is retried (15-min gap; after
  12 attempts daily — never stranded, adv4 P2-2) instead of
  rebuilding. A deferred safety copy also lands `local-only`
  until its required upload verifies (adv4 P1-5), and the
  15-minute watchdog sweeps re-uploads for every local-only
  kind (nightly/manual/safety). Not required:
  local copy stays ready, failure audited + alerted.
- Restore preview approval is one-time (actor+action+input bound,
  10-minute TTL); writes during the safety backup abort the
  restore before any wipe (watermark hash check under lock).
- Audit hash chain is verified FULL at boot (async after listen,
  adv4 P2-3) and every 6 h (incremental, full weekly); verdict
  recorded on `audit_chain_head.verify_*`
  and exposed as `auditChain` in the admin backup list. Legacy
  rows report `incomplete-legacy`, never verified.

## Activation checklist (done 2026-12-18/19; kept as the record)

Activation was approved by the owner and executed: B2 destination,
encryption key in Railway variables, nightly + manual encrypted sets
verified in the bucket. Remaining open items are the isolated B2
restore/RTO proof, failure-alert delivery proof, and key rotation
(custody unverified — see status note above).

1. Owner generates the encryption key; custody per
   `docs/backup-encryption-operations.md`; set
   `BACKUP_ENCRYPTION_REQUIRED=true` + key in the secret store.
2. Choose/create the offsite destination (least-privilege,
   prefix-scoped keys, separate account from the key copy); set the
   `BACKUP_OFFSITE_*` names; run one CLI export + reconcile drill.
3. Decide retention split (in-DB vs offsite tiers) against quota;
   only then consider `BACKUP_RETENTION_TIERS_ENABLED`.
4. Optionally set the alert webhook (https) and send a test alert.
5. Set `PLATFORM_BACKUP_ENABLED=true`; watch the first nightly,
   its audit rows (`backup.created`, `backup.offsite_uploaded`), and
   run the quarterly restore drill before calling RPO ≤ 24 h.
   Until then production RPO remains unbounded.

## Offsite lifecycle / retention (owner-adjustable, OFF by default)

- Partial-upload orphans: `OffsiteUploader.uploadBackup` rolls back
  (best-effort DELETE, reverse order) every object it already PUT
  when a later PUT or the HEAD verify fails, then rethrows the
  original error — a failed upload leaves no partial set behind.
- Retention policy: `BACKUP_OFFSITE_RETENTION_ENABLED` (default
  `false` — nothing offsite is ever deleted while OFF) and
  `BACKUP_OFFSITE_RETENTION_KEEP` (default `14`, owner-adjustable
  1..365 complete sets). When the owner enables it, after each
  verified upload the service lists `<prefix>/database/`, keeps the
  newest KEEP complete sets (object + `.sha256` + `.manifest.json`),
  and deletes older complete sets plus orphaned partial sets —
  except the single newest partial set, which may be an upload
  still in flight. Keys outside the database-backup shape are never
  touched. Every run audits `backup.offsite_retention` (counts
  only); failure audits `backup.offsite_retention_failed` and
  alerts, without un-readying the local backup.
- Enabling retention in production is an owner decision (it deletes
  real offsite objects); it was NOT enabled by the code change that
  added it. Retain every encryption key at least as long as the
  backups made with it.
- **Offsite deletion decision (adv8-backup P1-2, 2026-12-22) —
  UNAPPROVED EXCEPTION, safe by default.** Deleting a local backup
  deleting its B2 copy has NOT been approved by Hassan/Ahmed for
  production. Recorded decision: `BACKUP_OFFSITE_DELETE_ENABLED`
  defaults `false` and must stay false until that explicit
  approval; while false, NO local delete, retention prune, or
  quota-emergency prune deletes any B2 object (audited
  `backup.offsite_delete_skipped` with the pending-approval
  status, and the owner UI says the external copy survives).
  Even after approval + flag, only an explicit MANUAL owner
  delete removes the offsite set — automatic retention/quota
  paths never do — and the retention sweep above requires BOTH
  `BACKUP_OFFSITE_RETENTION_ENABLED` and
  `BACKUP_OFFSITE_DELETE_ENABLED`. Manual deletes HEAD-verify
  each key present before and absent after; already-absent keys
  (possible prefix/destination drift) are audit-named, never
  counted as deleted. Any real B2 object deletion still needs
  its own specific approval at execution time.

## Adversarial audit 2 fixes (2026-12-21)

- **Env normalization unified**: every backup/ops boolean parses
  through `env-bool.ts` — `TRUE`/`True`/`true` accepted identically
  by the boot gate and runtime; any other value refuses boot (prod)
  or fails the backup/tick loudly naming the variable. No silent
  disabled backups from a case mismatch.
- **Decrypt-only old key**: `BACKUP_ENCRYPTION_KEY_OLD` (or
  `_OLD_FILE`, 0600) decrypts pre-rotation backups in-app and in
  the operator tools; new backups always encrypt with the current
  key. OLD must differ from current and requires a current key;
  the boot gate validates it when set. Rotation procedure in
  `docs/backup-encryption-operations.md` now sets OLD before
  swapping the current key, and removes OLD only after the last
  backup with its `key_id` ages out.
- **Audit-chain anchor**: successful verifications append to the
  insert-only `audit_chain_anchor` table (RLS, guard triggers,
  preserved on restore, included in backups so offsite copies
  carry it). Verification re-reads the live head after the walk
  and refuses a head/tail behind the newest anchor — rewinding
  head + tail together no longer verifies clean. Boot
  verification runs **after listen** (healthcheck-safe); until it
  lands the recorded verdict carries `stale`/`ageSeconds` in the
  admin backup list, which alerts on stale/unknown as well as
  broken.
- **Restore under load**: the owner restore raises a per-process
  write gate before the safety backup — HTTP writes get an
  explicit retryable 503, reads continue — and retries once with
  a fresh safety backup if a write bypassed the gate
  (scheduler/internal/other replica). The watermark abort before
  any wipe is unchanged; multi-replica deploys should still
  restore from one replica / a quiet window.
- **Failed-row chunks**: marking a backup failed deletes its
  chunks in the same transaction and `reapStale` clears chunks on
  every failed row. A required-offsite failure is NOT a failed
  backup (see local-only above) and never deletes local chunks.
- **Restore write gate deadline/cancel (adv3 P1-3)**: the gate has
  a deadline (`RESTORE_GATE_MAX_MINUTES`, default 45, range 5–180)
  checked before each attempt and before the wipe; past it (or on
  owner `POST /admin/backups/restore-cancel`) the restore aborts
  explicitly before any wipe and releases the gate. The safety
  backup is kind=`safety`, skips the manual rate limit, may
  emergency-prune oldest safety/manual (never nightly, never the
  restore target) under quota pressure, and its offsite upload is
  deferred until after the gate releases — B2 never stretches the
  write freeze. Restore statement timeout is finite, bounded by
  the remaining gate time.
- **Watchdog + health (adv3 P1-1/P2-4)**: `/health` reports
  `scheduler: enabled|disabled|invalid` for external keyword
  monitoring; an independent 15-minute watchdog (runs even on
  API-only replicas, advisory-locked, deduped) alerts on a missing
  nightly after the alert hour, local-only copies, and a
  stale/broken audit chain. A typo'd `SCHEDULER_ENABLED`/`SEED`/
  `MAIL_SECURE` refuses production boot; accepted spellings are
  true/false/1/0/yes/no/on/off, any case.
- **B2 bucket lifecycle — OFF, owner decision pending**: the app
  deliberately does NOT manage provider-side bucket lifecycle
  (the bucket-restricted key must not hold bucket-admin rights),
  and app-side offsite retention stays OFF by default. Status is
  explicit (`offsiteBucketLifecycle:
  unmanaged-owner-decision-pending` in the automation status).
  Owner decision needed in the B2 console: lifecycle rules for
  (a) incomplete multipart uploads (cancel after 1 day) and
  (b) old/hidden file versions — note B2 versioning means an
  app-side DELETE only hides a version; without a lifecycle rule
  deleted sets keep consuming storage and remain recoverable,
  which may be desired (ransomware/accident protection) or not
  (cost/retention compliance). Until the owner decides, nothing
  provider-side is changed by code. Recommended owner steps in the
  B2 console (bucket → Lifecycle Settings): «Keep only the last
  version of the file» OR delete hidden versions after 7 days,
  plus cancel incomplete large-file uploads after 1 day; then
  verify in the console that the rule shows as active and note
  the date here. This remains an external owner action — code
  cannot set it with the bucket-restricted key, and no lifecycle
  rule is claimed active until the owner confirms it.

## Adversarial audit 4 fixes (2026-12-21)

- **Restore gate deadline bounds the freeze (P1-3)**: the safety
  build is capped to 60% of the remaining gate time and owner
  cancel interrupts it; inside the restore transaction
  `statement_timeout` is reset to the time REMAINING (no floor)
  and deadline/cancel are checked between tables and insert/
  verify batches — aborting rolls back, so cancel is honourable
  until COMMIT, after which `restore-cancel` answers honestly
  `tooLate:true` instead of a fake accepted cancel.
- **Safety copy never fake-ready (P1-5)**: with required offsite,
  the deferred safety backup is `local-only` until its upload
  verifies; the watchdog re-upload sweep covers every kind, so
  process death between restore and upload no longer strands it.
- **Convergent checksum approval is per file (P1-4)**:
  `ALLOW_CONVERGENT_CHECKSUM_CHANGE="audit-hash-chain.sql:<sha256>"`
  (comma-separated pairs; `checksum-precheck.sh` prints the exact
  token). Bare `=1` blanket approval is refused. Deploy order:
  run-all with the per-file token BEFORE deploying new code.
- **Watchdog signals (P2-1)**: config-invalid and
  production-disabled backup switches alert the owner (deduped
  daily) instead of silence.
- **Transport pinning (P2-7)**: offsite S3 and the alert webhook
  resolve once, require public answers, and connect to the
  pinned IP (Host/SNI preserved); the backup object streams
  from chunks (P2-10) — never assembled whole in memory.
- **run-all lock (P2-9)**: transaction-pooler URLs (port 6543 /
  `pgbouncer=true`) are refused, the lock answer waits up to
  60s, holder death mid-run stops the chain, and files with
  their own BEGIN/COMMIT run without the wrapper transaction.
