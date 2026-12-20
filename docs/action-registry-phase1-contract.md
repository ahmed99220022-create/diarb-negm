# Action Registry — Phase-1 Contract (Hassan P0, 2026-12-20)

Local contract only. Nothing here is published, deployed, or enabled
in production; legacy routes are NOT enabled, widened, or migrated by
this change.

## Scope (exactly five actions)

| Action | Risk | Actor | Confirm |
|---|---|---|---|
| `provider.status` | read | owner-only | none |
| `provider.draft.save` | medium | owner-only | click |
| `provider.rollback` | high | owner-only (prepare: `admin.config`) | typed-phrase+preview |
| `provider.activate` | high | owner-only (prepare: `admin.config`) | typed-phrase+preview |
| `backup.restore` | destructive | owner-only (prepare: `admin.backup`) | typed-phrase+preview |

Routes: `GET /admin/actions`, `POST /admin/actions/:id/preview`,
`POST /admin/actions/:id/execute`. Every other admin route stays
explicitly classified in `admin-route-classification.ts`; a new admin
route that is neither registered nor classified fails the inventory
test. The three legacy destructive routes (`POST /admin/reset`,
`DELETE /admin/storage/*path`, `DELETE /admin/users/:id`) remain
legacy, below registry standard, and are NOT touched or enabled here.

## Invariants

- Risk/actor/precautions are server-declared only; the execute
  envelope rejects unknown fields (client cannot lower risk).
- High/destructive execution is owner-only (DB role admin AND owner
  email, re-read per attempt). A permission only prepares (preview,
  `canExecute:false`); `*` is not a prepare grant. Enforced at
  definition time AND runtime (smuggled defs fail closed).
- Step-up, typed phrase, and preview fingerprint (action + exact
  input + live handler state) are checked inside the serialised
  critical section: in-process flag + platform advisory lock
  (`tryPlatformDestructiveLock`, shared with reset/user-delete).
  Loser gets 409 and must re-preview; lock-infra failure fails closed.
- Medium/high/destructive write `started` audit BEFORE the handler;
  audit failure stops execution. Refusals (including unregistered
  action probes) are audited with one retry; a double audit failure
  keeps the refusal, increments `refusalAuditFailures`, and logs a
  redacted structured error — the hole is visible, never silent.
- Secrets are redacted in results, preview data, and every audit row.

## Durable idempotency

- Only actions declared `idempotent` accept a key (phase 1:
  `provider.status`). Key shape: string, 1–128 chars.
- Claim is a DB row in `action_idempotency_records`
  (migration `backend/migrations/action-idempotency.sql`, RLS enabled
  in-file, no policies): `INSERT ... ON CONFLICT DO NOTHING` is the
  cross-replica arbiter; the input fingerprint binds the key to one
  exact input (mismatch = 409).
- Completed rows replay the redacted result for 10 minutes; replay is
  rate-limited and audited (`replayed`). A fresh in-progress row from
  another replica refuses 409; a stale lease (>2 min, crashed
  replica) is taken over by CAS on `updated_at`; expired rows are
  CAS-deleted and re-claimed. Handler failure releases the claim so
  a genuine retry can run. DB failure on claim fails closed —
  the handler never runs unclaimed.
- Records are excluded from backups and preserved-then-cleared on
  restore (like sessions): an old backup must never resurrect a
  stale replay.
- Same-process concurrent retries join the first run's promise.

## Provider store CAS

- The expansion-centre store is one `app_config` JSON row.
  Mutators read via `readStoreCas()` and write via
  `writeStore(store, expected)`: one transaction takes
  `pg_advisory_xact_lock('expansion_center_store')`, locks the row
  `FOR UPDATE`, and refuses 409 if the stored value no longer equals
  the canonical value read. No lost update across tabs/replicas or
  across different services; the caller re-reads/re-previews.

## External-media reconcile (read-only)

- Restore preview reconcile recomputes the declared inventory from
  the backup rows themselves (match/mismatch/unknown; missing
  inventory = unknown, never zero).
- `reconcileExternalMediaReadOnly(doc, actual, expectedMeta?)`
  compares referenced `bucket/path` objects against an
  operator-supplied storage listing and names missing/extra/corrupt.
  It mutates nothing: extra objects are reported, never deleted.
  Size/sha are checked only when expectations are supplied;
  otherwise objects are `unverified`, never invented as corrupt.
  No storage connection is made by preview or by this function.

## Explicitly NOT in phase 1 / NOT RUN here

- No legacy route migration or enablement; no new actions.
- No production migration, deploy, or publish (separate Ahmed
  approval + full gate + CircleCI on the exact SHA).
- Real-Postgres multi-replica proof, full gate, Python, Chromium,
  and four-variant images are NOT RUN in this local change.
