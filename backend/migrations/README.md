# Database migrations — Diarb Negm

**Production schema is owned by these migrations, not by TypeORM
synchronize** (ultimate-db-hardening, 2026-12-12). `src/db-config.ts`
defaults synchronize OFF in production-like environments (Railway
markers or `NODE_ENV=production`); re-enabling it there needs the
double opt-in `DB_SYNCHRONIZE=true` + `DB_ALLOW_PROD_SYNCHRONIZE=true`.
Local dev/CI still default synchronize ON. The SQL files must
converge with `src/entities.ts`: same columns, same index names.

> Verified 2026-12-12 on throwaway PG: a synchronize boot **drops**
> any FK, CHECK constraint or index that is not declared in entity
> metadata. That is why `ultimate-db-hardening.sql` (FK/CHECK) is
> *convergent* — `run-all.sh` re-runs it on every invocation instead
> of trusting `schema_migrations` — and why it only sticks once
> synchronize is off. Indexes that must survive synchronize are
> declared with explicit names in `src/entities.ts`.

## Canonical order

Run in this order, with `psql -v ON_ERROR_STOP=1` (see `run-all.sh`).
The order is enforced by the runner's tracking table; never run a
later file before an earlier one.

| # | File | What | Since |
|---|------|------|-------|
| 1 | `r2-forms-coupons.sql` | `coupons` table + `DIARB10` seed, `orders.discount` / `couponCode` | Fix round 2 (D7) |
| 2 | `fix-r2-fees-address-zone.sql` | `addresses.zoneId` / `placeName` | Fix round 2 (D6) |
| 3 | `r35-receipt-partial-unique-index.sql` | R15 duplicate-pair cleanup + global live-receipt-number index | R35 |
| 4 | `r56-token-version.sql` | `users.tokenVersion` (logout revokes JWT) | R56 |
| 5 | `r61-order-delivery-phone.sql` | `orders.deliveryPhone` | R61 |
| 6 | `s4-receipt-antifraud.sql` | S4/S4b columns + `receiptNumberNorm` backfill + per-method + photo-hash indexes; **drops the R35 global index** | S4 (2026-12-07) |
| 7 | `perf-report-indexes.sql` | Report/list hot-path indexes (CONCURRENTLY) | Finish-line perf |
| 8 | `r3-new-tables-rls.sql` | RLS على الجداول الـ 16 الجديدة في الجولة (بلا سياسات، بلا FORCE) — يُنفذ بعد أول بوت ينشئ الجداول | Round 3 (2026-12-09) |
| 9 | `r4-delivery-fee-matrix-rls.sql` | RLS على جدول `delivery_fee_matrix` الجديد (مصفوفة رسوم المناطق) — سجل/backstop فقط؛ البوت نفسه يفرض الـ RLS على كل الجداول من `src/rls.ts` | Round 4 (2026-12-09) |
| 10 | `three-changes-booking-capacity.sql` | `bookable_resources.maxBookingsPerHalfHour/PerHour` + `bookings.resourceType` (+backfill) + partial unique double-booking index for fields only | 2026-12-09 |
| 11 | `remove-estate-listing-fee.sql` | Drops the removed estate listing-fee columns + its two `app_config` keys | 2026-12-09 |
| 12 | `cars-subtypes.sql` | `vendors.carsKind` (+seed backfill) + booking commission snapshot columns | 2026-12-09 |
| 13 | `pay-first-first-listing-allowed.sql` | `vendors.firstListingAllowed` | 2026-12-09 |
| 14 | `commission-statements.sql` | `commission_statements` table (unique vendor+period) + RLS in the same file | 2026-12-09 |
| 15 | `r2fix-order-idempotency.sql` | `orders.idempotencyKey` + unique (user, key) index | Round 2 fix |
| 16 | `r3fix-order-idempotency-fingerprint.sql` | `orders.idempotencyFingerprint` varchar(64) (R3-D503 content fingerprint; column only, orders already has RLS) | Round 3 fix F3 |
| 17 | `r3fix-commission-statement-last-reminded.sql` | `commission_statements.lastRemindedOn` varchar(10) (R3-D129 daily reminder claim; column only) | Round 3 fix F1a |
| 18 | `r3fix-settlement-unique.sql` | Unique `UQ_settlements_vendor_period` on `settlements(vendorId, period)` — created ONLY when no legacy duplicates exist; duplicates print a WARNING and skip (never a silent delete; resolve by hand, re-run). Advisory lock in code is the primary guard (R3-D120) | Round 3 fix F1b |
| 19 | `r4-payment-reference-claims-rls.sql` | RLS على جدول `payment_reference_claims` الجديد (مطالبات مرجع الدفع عبر الأنواع) — سجل/backstop فقط؛ البوت نفسه يفرض الـ RLS على كل الجداول من `src/rls.ts` | Round 4 (2026-12-10) |
| 20 | `commission-late-freeze.sql` | `vendors.activityFrozen/frozenAt/frozenById/freezeReason` + `commission_statements.extendedUntil/extendedById` + RLS re-assert | 2026-12-11 |
| 21 | `fix-money-vendor-terms-history-rls.sql` | RLS على `vendor_terms_history` | 2026-12-11 |
| 22 | `audit-arch-indexes.sql` | Hot-path indexes (OTP/order-history/courier-pool/notifications/audit/tickets/tasks/settlements…), CONCURRENTLY, names match `src/entities.ts` | Audit-arch (2026-12-12) |
| 23 | `ultimate-perf-indexes.sql` | Catalog-list indexes (vendors status/category+created, products created/vendor+created), CONCURRENTLY, empty-DB guarded, names match `src/entities.ts` | Ultimate-perf (2026-12-12); chained ultimate-integration |
| 24 | `idea2-delivery-company-couriers.sql` | `delivery_companies.vendorId/ownerUserId` + unique vendor index, `couriers.affiliationSource`, `vendor_team_invitations` table + RLS | Idea 2 (2026-12-10); chained audit-arch2 |
| 25 | `phasea-product-quantity-type.sql` | `products/order_items.quantityType` + check constraints | Phase A (2026-12-10); chained audit-arch2 |
| 26 | `f32-discovery-favorites-stockwatch-rls.sql` | RLS on `favorites`/`stock_watchers`, `products.lastStockoutAt` | F32 discovery; chained audit-arch2 |
| 27 | `f32-delivery-review-prompt.sql` | `orders.reviewSubmittedAt` | F32 delivery; chained audit-arch2 |
| 28 | `stale-order-cancelled-by.sql` | `orders.cancelledBy` | Stale orders (2026-12-09); chained audit-arch2 |
| 29 | `stale-order-reminder-columns.sql` | `orders.staleRemindedAt/staleReminderCount` | Stale orders (2026-12-09); chained audit-arch2 |
| 30 | `recurring-orders.sql` | `recurring_orders` + `recurring_order_drafts` tables, indexes, RLS | Recurring orders; chained audit-arch2 |
| 31 | `platform-backup.sql` | `platform_backups` + `platform_backup_chunks` tables, unique guards, RLS | Platform backup (2026-12-11); chained audit-arch2 |
| 32 | `audit-arch2-indexes.sql` | FK-lookup indexes (users.customRoleId, bookings.resourceId/productId, subscriptions.planId, delivery_fees.zoneId, payment_confirmations.orderId), CONCURRENTLY, table+column guarded, names match `src/entities.ts` | Audit-arch2 (2026-12-12) |
| 33 | `ultimate-db-courier-unique.sql` | Conditional unique index `UQ_couriers_user_id` on `couriers."userId"` (skips + warns if duplicate courier rows exist, deletes nothing), RLS re-assert, empty-DB guarded | Ultimate-db (2026-12-12); chained ultimate-integration |
| 34 | `ultimate-db-hardening-indexes.sql` | FK-lookup indexes (users.scopeVendorId, order_items.productId, favorites target, tickets.bookingId, service_requests.vendorId, drafts.vendorId, generations.costId), CONCURRENTLY, names match `src/entities.ts` | DB hardening (2026-12-12) |
| 35 | `final-prod-gate-rls.sql` | Explicit RLS deny-all policies + REVOKE from PUBLIC/anon/authenticated on `coupons`/`platform_backups`/`platform_backup_chunks` (coupons was created without RLS in file 1); empty-DB safe, idempotent; boot `src/rls.ts` enforces the same | Final prod gate (2026-12-13) |
| 36 | `fresh-schema-convergence.sql` | Fresh-DB convergence (blocker-drift): SQL-created tables aligned to entities (uuid→varchar id columns, named indexes/unique/check now declared in `entities.ts`), synchronize-era auto-named duplicates dropped, full entity baseline (81 tables/189 indexes/5 FKs, IF NOT EXISTS) + SQL-owned conditional uniques/quantity checks + RLS on every table — empty DB → chain → `schema-drift.js` exit 0, production-shaped DB converges to the identical schema; evidence in `evidence/drift-evidence.json` | Blocker-drift (2026-12-13) |
| 37 | `blocker-verification-document-fileurl.sql` | `verification_documents.fileUrl` varchar(255) → text (DTO allows 2048; lossless, existing rows untouched) + RLS re-assert; empty-DB safe, idempotent | Blocker-documents (2026-12-13) |
| C1 | `ultimate-db-hardening.sql` | **Convergent** (re-runs every time): 17 FKs for uuid-typed relationship columns + 55 domain CHECKs, all `NOT VALID` | DB hardening (2026-12-12) |

`RUNBOOK-r35-receipt-cleanup.md` is the operator runbook for file 3
(read it before running that file on a live DB).

### Order hazards (finish-32 audit)

- **R35 is superseded by S4.** File 3 skips itself entirely when the
  S4 per-method index already exists: its cleanup groups by the RAW
  receipt number, so on an S4 database it would wrongly reject a
  legal cross-method pair, and its step 3 would resurrect the global
  index S4 dropped. Never run file 3 after file 6.
- **S4 has no cleanup step.** If two live rows normalise to the same
  `(method, receiptNumberNorm)`, file 6's `CREATE UNIQUE INDEX`
  fails loudly (exit != 0) and changes nothing after the failed
  statement. Receipts are financial evidence: a human resolves the
  pair first (see the pre-boot detector in `src/main.ts`, which prints
  the offending rows). Do not "fix" this by auto-rejecting rows.
- **Duplicate names:** every index name is unique across the chain
  (checked by `verify-chain.sh`). `IDX_coupons_code_unique` and
  `IDX_coupons_vendorId` are also the explicit names on the `Coupon`
  entity (`src/entities.ts`) — the names must match in both places,
  or synchronize creates a second index on the same column (verified
  on a seeded DB: before the fix, the SQL-named
  `IDX_coupons_vendorId` sat beside synchronize's auto-named
  `IDX_f204fd3f2e1f0ea4772d613877` on `vendorId`).

## Running

```sh
# Whole chain, in order, tracked (safe to re-run; skips applied files):
backend/migrations/run-all.sh "$DATABASE_URL"

# One file:
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f backend/migrations/s4-receipt-antifraud.sql
```

`ON_ERROR_STOP=1` matters: without it psql continues past an abort
(e.g. the R35 cleanup abort) and builds indexes over uncleaned data.

The runner records each applied file in the `schema_migrations`
table (`name` = filename, `applied_at`). It never re-applies a
recorded file. If a file fails mid-run, fix the cause and re-run —
every file is idempotent (see below).

## Empty database

Every file exits 0 on a database with **no schema yet** (fresh
deploy): table-touching sections are guarded on the table existing
(psql `\if` / `to_regclass`). Since file 36
(`fresh-schema-convergence.sql`) the chain alone builds the complete
entity schema on an empty DB — no synchronize boot needed — and
`tools/schema-drift.js` exits 0 there; the same chain on a
production-shaped (synchronize-created) DB converges to the identical
schema (indexes/constraints/columns/RLS/grants compared in
`evidence/drift-evidence.json`, regenerated by
`evidence/run-evidence.sh`). The `uuid_generate_v4()` default needs
pgcrypto/uuid-ossp or the uuid shim the harness creates per database
— the same function the app needs for every uuid PK.

`perf-report-indexes.sql` must run on its own psql invocation, never
inside a transaction block (`psql -1`) and never concatenated with
other files under one transaction — `CREATE INDEX CONCURRENTLY`
cannot run in a transaction.

## Idempotency

- `ADD COLUMN IF NOT EXISTS`, `CREATE [UNIQUE] INDEX IF NOT EXISTS`,
  `CREATE TABLE IF NOT EXISTS`, `DROP INDEX IF EXISTS`, guarded
  `INSERT ... WHERE NOT EXISTS` (DIARB10).
- The S4 backfill recomputes `receiptNumberNorm` only where the
  stored value differs from the helper's result (`IS DISTINCT
  FROM`), and clears a stale norm when the number is NULL — so a
  re-run corrects a stale norm instead of keeping it forever.
- The R35 cleanup is a no-op once no duplicate group remains; its
  backup tables are `IF NOT EXISTS` + dedupe-inserted.

## §3 — S4 backfill contract

`receiptNumberNorm` must equal `normalizeReceiptRef(receiptNumber)`
in `src/receipt-antifraud.ts`: trim, strip spaces / dashes / dots /
underscores (`[\s\-–—_.]`), Arabic-Indic digits → Western,
uppercase — and **NULL when the result is empty** (a number that
strips to nothing, e.g. `' - . '`, normalises to NULL, not `''`).
The SQL backfill uses `NULLIF(..., '')` for exactly that. An empty
string is NOT NULL, so without the NULLIF two such rows under one
method would collide on `(method, '')` and the index build would
fail. `verify-chain.sh` checks the SQL expression against the
helper's cases (including the degenerate ones).

## Verification

`backend/migrations/verify-chain.sh` (needs `psql` + a throwaway
database; it creates and drops its own scratch DBs, never touches
live data):

1. Empty DB (no tables): every file exits 0, twice in a row.
2. Fixture-schema DB: minimal `payment_receipts` /
   `subscription_payment_receipts` tables with adversarial rows
   (spaced/dashed/Arabic-Indic variants, degenerate `' - . '`,
   cross-method pair, same-method pair after normalisation) —
   backfill values match `normalizeReceiptRef`, index build fails
   loudly on the same-method pair and succeeds after it is resolved.
3. Live-chain mode (`--db <name>`): runs the chain against an
   existing seeded DB and asserts row counts are unchanged
   before/after.

## Synchronize-off workflow (release gate)

1. Write the migration file (idempotent, empty-DB safe, RLS in-file
   for any new table) and add it to `run-all.sh` + this table.
   Applied files are immutable — the runner stores a sha256 checksum
   and fails if an applied file changed.
2. Test on a throwaway PG: `verify-chain.sh`, then boot the app with
   `NODE_ENV=production` (synchronize off) against the migrated DB.
3. Before deploying: verified backup → `run-all.sh "$DATABASE_URL"`
   → `node tools/schema-drift.js` must exit 0 (it lists what
   synchronize *would* change; expected hardening drops are reported
   separately) → deploy.
4. After deploy: `/health` + `/health/ready`, then
   `validation/orphan-scan.sql` (read-only) and, once clean,
   `validation/validate-constraints.sql` to VALIDATE the NOT VALID
   FK/CHECK constraints.
5. Rollback: code rollback is a redeploy of the previous build (it
   boots synchronize-off against the migrated schema as long as the
   migration was additive); constraint rollback is
   `ultimate-db-hardening-rollback.sql`; synchronize escape hatch is
   `DB_SYNCHRONIZE=true` + `DB_ALLOW_PROD_SYNCHRONIZE=true` (temporary
   only — it drops FK/CHECK hardening on boot).

`fk-classification.json` classifies all 172 relationship columns
(5 existing FK / 17 uuid-ready / 101 varchar-convert-first /
12 non-FK polymorphic-or-enum / 37 actor-history) with a delete
policy each; `src/fk-classification.spec.ts` fails if a new
relationship column is not classified.
