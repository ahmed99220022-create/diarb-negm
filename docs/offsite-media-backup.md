# Offsite + media backup — tooling and activation checklist

> **Status (updated 2026-12-21): DB-backup offsite export is
> activated in production** (Backblaze B2 private bucket,
> bucket-restricted key, encrypted `.enc` sets verified in the
> bucket 2026-12-19; service-side upload in
> `backend/src/backup/offsite-upload.ts`). The media-bucket CLI in
> this document remains operator tooling: dry-run by default,
> `--execute` to write, and no media export schedule is claimed.
> Isolated external restore/RTO and failure-alert delivery remain
> NOT proven; backup-key custody is unverified (rotation pending).
>
> **The gap this closes (when activated):** the in-app backup lives
> *inside the same database* it protects and carries only media
> *URLs* — losing the Supabase project loses the backup and every
> photo/receipt with it. This tooling exports (a) the DB backup file
> and (b) both Storage buckets (`photos`, `photos-private`) to a
> destination outside that project, with a per-object manifest
> (`bucket`/`path`/`size_bytes`/`sha256`) and reconciliation that
> **names** every missing or corrupt object.

## What exists now (free, no account needed)

| Piece | Where |
|---|---|
| Core library (S3 SigV4 by hand, no new dependency; manifest; reconcile; bucket backup/restore) | `backend/tools/lib/offsite-media.js` |
| Operator CLI (dry-run default, `--execute` to write, JSON reports, exit 0/1/2) | `backend/tools/media-backup.js` |
| Tests (fake S3/Supabase fetch, memory stores, CLI synthetic end-to-end) | `backend/src/backup/offsite-media.spec.ts` |
| DB-backup manifest tie-in | `ExternalMediaCollector.sortedPaths()` + offsite env names in `env_var_names_expected` |
| Authenticated encryption (AES-256-GCM envelope, Node crypto only) | `backend/tools/lib/backup-crypto.js` + TS mirror `backend/src/backup/backup-crypto.ts` (wire-compatible, interop-tested) |

Destinations, in order of "works today":

1. **Local directory** (`--dest dir:<path>`) — owner laptop, external
   drive, mounted folder. Zero account, zero cost. This alone
   removes the "backup dies with the database" failure mode if the
   export is run on a schedule and the drive is not the DB host.
2. **Any S3-compatible store** (`--dest s3`) — chosen by the owner
   later (object storage from any provider that speaks S3). The
   tool needs only endpoint + bucket + access key pair; path-style
   addressing is the default for maximum compatibility
   (`BACKUP_OFFSITE_FORCE_PATH_STYLE=false` for virtual-hosted).

## Commands

```bash
cd backend

# 0. Prove the tool on synthetic data (temp dirs, no network/env):
node tools/media-backup.js synthetic-test

# 1. Back up both buckets + a downloaded DB backup file.
#    Dry-run first (default): reads + hashes the source, writes nothing.
node tools/media-backup.js backup --source supabase \
  --dest dir:/path/to/offsite --prefix diarb-negm/2026-12-13-nightly \
  --db-backup-file /path/to/diarb-negm-backup-nightly-....json.gz
#    Same command + --execute to actually write.
#    S3 instead of a directory: --dest s3 (env below must be set).

# 2. Reconcile a target against an export's manifest (names
#    missing/corrupt/extra; exit 1 if anything is missing/corrupt):
node tools/media-backup.js reconcile --source dir:/path/to/offsite \
  --target supabase --prefix diarb-negm/2026-12-13-nightly

# 3. Restore buckets (dry-run default; refuses to overwrite a
#    differing object without --force; verifies every object's
#    size+sha256 from the manifest before writing it; reconciles
#    the target afterwards and must come back clean):
node tools/media-backup.js restore --source dir:/path/to/offsite \
  --target supabase --prefix diarb-negm/2026-12-13-nightly [--force] [--execute]

# 4. Export just a DB backup file (+ .sha256 sidecar):
node tools/media-backup.js export-db --file <backup.json.gz> \
  --dest s3 --prefix diarb-negm/2026-12-13-nightly --sha256 <stored sha> [--execute]
```

Export layout under the chosen prefix — the manifest is written
**last**, so a prefix without a manifest is an incomplete export
and restore refuses it:

```
<prefix>/database/<backup file>.json.gz (+ .sha256 sidecar)
<prefix>/media/photos/<original object paths>
<prefix>/media/photos-private/<original object paths>
<prefix>/media-manifest.json   { objects: [{bucket,path,size_bytes,sha256,content_type}], manifest_sha256, … }
```

Encrypted layout (`--encrypt` / `BACKUP_ENCRYPTION_REQUIRED=true`):
every object, the manifest and the DB export are AES-256-GCM
envelopes with a `.enc` suffix; object paths stay visible in the
key names, contents and the manifest (paths/hashes) do not:

```
<prefix>/database/<backup file>.json.gz.enc (+ .sha256 sidecar of the ciphertext)
<prefix>/media/photos/<original object paths>.enc
<prefix>/media/photos-private/<original object paths>.enc
<prefix>/media-manifest.json.enc
```

## Encryption (activated for DB backups; see status above)

- **Envelope:** AES-256-GCM, random 12-byte nonce per file/object,
  header (format/version/alg/key_id/context) bound as AAD, 16-byte
  tag trailing. `context` binds each envelope to its purpose
  (`db-backup`, `media-object:<bucket>/<path>`, `media-manifest`) —
  replaying an envelope under another purpose is refused even with
  the key. Wrong key / tamper / truncation are indistinguishable
  and fail closed with **no partial plaintext and no writes**
  (DB restore decrypts before connecting; media restore decrypts
  the manifest before any target write, and a tampered object is
  named corrupt and never written).
- **Where it applies:** `BackupService` encrypts the gzip stream
  before chunking when a key is configured (file name gains `.enc`;
  stored size/sha256 cover the ciphertext; the manifest records
  `encryption:{enabled,alg,key_id}` — never the key). The media CLI
  encrypts objects + manifest + DB export with `--encrypt`;
  an already-encrypted DB file passes through byte-identical.
- **Key custody (separate from the backup files):** 32-byte key as
  base64/hex in `BACKUP_ENCRYPTION_KEY` (platform secret store) or
  a `0600` file named by `BACKUP_ENCRYPTION_KEY_FILE`. Generate with
  `openssl rand -base64 32`. Passphrases are refused. The key must
  live in the owner's password manager (plus the platform secret
  store for the running service) — **never** in the repo, the DB,
  chat, the offsite bucket, or beside the backup files. Losing the
  key = losing every encrypted backup; that is the point, and the
  risk to manage (two custodians / sealed copy recommended).
  `key_id` (truncated sha256 fingerprint) identifies which key a
  backup needs after rotation; old keys must be retained as long
  as backups encrypted with them are retained.
- **Fail-closed modes:** `BACKUP_ENCRYPTION_REQUIRED=true` makes
  backup creation, media backup/export and restore refuse to run
  without a valid key, and refuses plaintext exports/backups.
  A configured-but-invalid key also stops creation — there is no
  silent plaintext fallback.
- **Backward compatibility (explicit decision):** legacy plaintext
  backups/exports still restore, but only as a deliberate operator
  act: DB restore needs `--allow-plaintext` (refused outright in
  required mode), media restore of a plaintext export is refused
  in required mode. New backups are encrypted whenever a key is
  configured; plaintext creation remains possible only when no key
  is configured and required mode is off (local/dev).
- **Not covered:** object *paths* in offsite key names, file sizes
  and timing still leak metadata; the in-DB chunks are ciphertext
  only when the service has a key (key in the platform secret store
  is separate from the DB, but a full platform-account compromise
  could reach both — the offsite copy + password-manager key copy
  are the second line). No KMS/HSM (paid) — env/file key only.

Safety properties (all covered by tests):

- Restore never writes bytes that fail the manifest size/sha256
  check; corrupt/missing **source** objects are named and skipped.
- Restore never overwrites a differing target object without
  `--force`, and never deletes extra target objects.
- Secret values never appear in reports/errors/manifests — env var
  **names** only. Endpoints with embedded credentials are rejected;
  non-localhost endpoints must be https.
- `BACKUP_OFFSITE_REQUIRED=true` while disabled fails closed, so a
  typo cannot silently turn a required offsite copy into no copy.

## ⚠️ Egress warning (read before first real run)

Hashing every media object means **downloading every object once**,
dry-run included. Supabase egress already exceeded its free quota
(2026-12-11). Before the first production run: estimate total media
size, run once off-peak, and schedule subsequent runs (nightly is
plenty; the objects are immutable uploads, so a future incremental
mode can skip objects whose manifest entry is unchanged — not
implemented yet, deliberately: correctness first).

## Activation checklist (owner approval required for each step)

Nothing below is done. In order:

- [ ] **Choose the destination.** Local directory on owner hardware
      (free today) and/or an S3-compatible bucket in a **separate
      account** from Supabase/Railway (a backup in the same account
      does not survive losing that account). Bucket must be
      **private**; enable versioning / object-lock if the provider
      offers it free. No purchase without Ahmed's explicit approval.
- [ ] **Create least-privilege keys** for the offsite bucket
      (write+read on that bucket/prefix only; a separate read-only
      key for restore drills if the provider supports it). Store
      values in the password manager — never in files or chat.
- [ ] **Set env vars** where the tool will run (names only here):
      `BACKUP_OFFSITE_ENABLED=true`, `BACKUP_OFFSITE_ENDPOINT`,
      `BACKUP_OFFSITE_BUCKET`, `BACKUP_OFFSITE_REGION` (`auto` for
      some providers), `BACKUP_OFFSITE_ACCESS_KEY_ID`,
      `BACKUP_OFFSITE_SECRET_ACCESS_KEY`, `BACKUP_OFFSITE_PREFIX`,
      optionally `BACKUP_OFFSITE_FORCE_PATH_STYLE=false`,
      `BACKUP_OFFSITE_REQUIRED=true` once it is proven.
      Supabase source/target additionally needs the existing
      `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY`.
- [ ] **Dry-run against production** (`backup` without `--execute`),
      eyeball object counts per bucket against the DB backup
      manifest's `external_media` inventory (`by_bucket`,
      `paths_sha256` must match the sorted manifest paths).
- [ ] **First real export** (`--execute`), then `reconcile` the
      export against the live buckets — must be clean.
- [ ] **Restore drill** into a throwaway target (local dir or a
      scratch Supabase project): `restore --execute`, reconcile
      clean, spot-open a product photo and a receipt. A backup that
      has never been restored is not a backup. Repeat quarterly.
- [ ] **Schedule it** (the missing automation): nightly after the
      in-app nightly backup, export the newest DB backup file +
      buckets under a dated prefix; alert the owner on non-zero
      exit. Until this exists, offsite freshness depends on a human
      running the CLI — say so plainly in any readiness claim.
      Wiring the export into `BackupService.create()` (automatic,
      env-gated, fail-closed when `BACKUP_OFFSITE_REQUIRED=true`)
      is the follow-up code change; it is **not** in this branch
      because it changes production backup behaviour and needs its
      own review + approval.
- [x] **Retention (code)**: owner-adjustable offsite lifecycle in
      the service — `BACKUP_OFFSITE_RETENTION_ENABLED` (default
      OFF; enabling it is the owner's production decision) +
      `BACKUP_OFFSITE_RETENTION_KEEP` (default 14 complete sets);
      partial-upload rollback leaves no orphans. See
      `docs/backup-automation.md`. Retain every encryption key at
      least as long as the backups made with it (key_id in each
      manifest says which); deleting a key is deleting those
      backups.
- [x] **Encryption activation**: done 2026-12-18/19 (key in Railway
      variables, encrypted sets verified in B2). Still open:
      isolated restore drill/RTO and key rotation (owner custody
      copy unverified since 2026-12-20).
- [ ] **Update the recovery runbook** once active:
      `docs/scheduler-backup-recovery-checklist.md` step 5 becomes
      "restore buckets with `tools/media-backup.js restore`, then
      `reconcile` must exit 0 before opening traffic".

## Honest limits

- Sequential, one object at a time (bounded memory/egress). Fine at
  current scale; a 1M-user media set will want the incremental mode
  + bounded concurrency.
- A backup taken while uploads are in flight can include an object
  whose DB row is not yet in the paired DB backup (or vice versa).
  Reconciliation names the difference (`extra` / `missing`); pair
  the media export with the DB backup from the same night and treat
  `extra` as expected noise, `missing`/`corrupt` as blockers.
- The tool proves bytes match the manifest; it cannot prove the
  manifest itself is the newest one — prefix naming + the DB
  backup's `external_media.paths_sha256` cross-check cover that.
