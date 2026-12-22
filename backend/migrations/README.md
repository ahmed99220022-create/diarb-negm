# Database migrations — Diarb Negm

**Production schema is owned by these migrations, not by TypeORM
synchronize** (ultimate-db-hardening, 2026-12-12). `src/db-config.ts`
defaults synchronize OFF in production-like environments (Railway
markers or `NODE_ENV=production`); re-enabling it there needs the
double opt-in `DB_SYNCHRONIZE=true` + `DB_ALLOW_PROD_SYNCHRONIZE=true`.
Local dev/CI still default synchronize ON. The SQL files must
converge with `src/entities.ts`: same columns, same index names.

> **Synchronize drift guard (2026-12-22, `src/synchronize-guard.ts`):**
> the opt-in above is scoped to **empty / synchronize-managed
> databases only** (fresh local dev / CI / e2e). Before any pre-boot
> mutation or TypeORM DDL, the boot probes the target read-only and
> **refuses to start** with synchronize ON against a migrated DB
> (`schema_migrations` present — even empty/interrupted — or an
> FK/CHECK hardening fingerprint far above the entity baseline).
> No environment variable overrides the refusal. Measured reason:
> one synchronize boot on a chain DB silently dropped FK 46→5,
> CHECK 223→17, indexes 435→396, and re-running `run-all.sh` only
> partly restored them (41/46, 216/223, 400/435). Remedy on a
> migrated DB is always `DB_SYNCHRONIZE=false`.
>
> **Multi-instance (2026-12-22):** a synchronize-on boot holds the
> same session advisory lock as `run-all.sh`
> (`dn-run-all-migrations`) across its pre-ORM steps and the
> synchronize DDL, and probes/classifies inside that lock — so
> concurrent replicas serialize instead of racing catalog DDL, a
> replica queued behind a migration run re-probes and is refused
> on the migrated schema, and `run-all.sh` refuses (try-lock)
> while a synchronize boot holds it. Lock wait is bounded
> (15min, fail-closed); a transaction-mode pooler URL is refused
> for synchronize-on because a session lock cannot hold there.
> Do not rename the lock key on one side alone.

> Verified 2026-12-12 on throwaway PG: a synchronize boot **drops**
> any FK, CHECK constraint or index that is not declared in entity
> metadata. That is why `ultimate-db-hardening.sql` (FK/CHECK) is
> *convergent* — `run-all.sh` re-runs it on every invocation instead
> of trusting `schema_migrations` — and why it only sticks once
> synchronize is off. Indexes that must survive synchronize are
> declared with explicit names in `src/entities.ts`.

## ⚠️ Binding launch order — wallet reversal column (money-adv8 P1-3)

The backend writes `wallet_ledger."reversesEntryId"` on **every**
wallet-spend reversal, and `UQ_wallet_ledger_reverses_entry` is the
DB-level double-reversal bar. With `DB_SYNCHRONIZE=false` both exist
only after `semantic2-wallet-reversal-link-20261221.sql` +
`money-adv7-20261221.sql` run. **Publishing the backend before the
migration breaks every reversal** (cancel / package rollback /
expiry — money trapped). Binding order for any release carrying
this code:

1. Run the migration chain (`run-all.sh`) on production first.
2. Verify the column + index exist.
3. Only then publish the backend.
4. Smoke one wallet reversal on the migrated environment.

`src/wallet-reversal-schema-guard.ts` enforces this at boot:
production-like environments **fail to boot** while the column/index
are missing, so a skipped migration is a visible crash-loop, never
silently broken refunds.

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
| 11 | `archive-estate-listing-fee.sql` | **Archive-first, drops nothing:** copies estate-fee rows + both config keys into RLS archive tables with counts/sha256 manifest; source columns/keys kept-but-ignored. The physical drop is gated outside the chain (see below) | 2026-12-13 (replaces `remove-estate-listing-fee.sql`, 2026-12-09) |
| 11A | `rls-legacy-early-sweep-20261222.sql` | **Early dynamic RLS sweep (adv8-backup P2-3):** ENABLE RLS + REVOKE PUBLIC/anon/authenticated on every public table existing at this point. `coupons` (step 1) + the three r35 backup copies (step 3) were created without in-file RLS in immutable applied files (checksum gate forbids editing them); this shrinks their exposed window on an interrupted fresh chain from step 36/penultimate sweep to step 11A. Idempotent, empty-DB safe, deletes nothing | Adv8-backup (2026-12-22) |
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
| 38 | `audit-finance-wallet-credit-unique.sql` | Partial unique index: one wallet `refund_credit` per refund request (finance audit #12); fails loudly on pre-existing duplicates | Finance audit fix |
| 39 | `audit-auth-pending-credential.sql` | `otp_codes.pendingPasswordHash/pendingFullName/pendingPhone/pendingGender` (pre-hijack credential binding; additive nullable, RLS re-assert, empty-DB guarded) | Team L auth deep audit (2026-12-13) |
| 40 | `phase2-track-c-data-finance.sql` | RLS + REVOKE + deny-all policy on non-entity tables (r35 `*_backup_20261202` copies of receipts/bookings/orders were created without RLS and have no entity for boot `src/rls.ts` to cover; estate-fee archives + `schema_migrations` re-asserted) + partial unique `IDX_sub_receipts_live_photo_hash` on `subscription_payment_receipts.receiptPhotoHash` (dues-receipt image proves one live payment; fails loudly on pre-existing live duplicates); empty-DB safe, idempotent, deletes nothing | Phase2 track C data+finance audit |
| 41 | `auth-continuous-sessions.sql` | `auth_sessions` + `auth_refresh_tokens` (continuous sessions: sid registry + rotating refresh, hash-only; RLS enabled in this same migration, no policies; empty-DB safe, idempotent, deletes nothing). Run before deploying the continuous-session code | Auth continuous sessions |
| 42 | `offline-logout-nonce.sql` | `users."logoutNonceHash"` (sha256 of the JWT `lo` revocation nonce) so POST /auth/logout-pending can complete an offline logout after the client destroyed its bearer token; existing table (RLS already on), empty-DB safe, idempotent, deletes nothing | Team B offline queue |
| 43 | `offline-logout-nonce-registry.sql` | `logout_nonces` per-session revocation-nonce registry (OFF-02: one hash-only row per token mint, bound to `auth_sessions` via `sessionId`, `revokedAt` stamp; completing a pending logout also revokes that auth session; RLS enabled in this same migration, no policies; empty-DB safe, idempotent, deletes nothing). Run before deploying the registry code | OFF-02 offline + final merge |
| 44 | `phase4-d3-ledger-sum-indexes.sql` | Covering indexes for the SQL SUM wallet-balance reads (`IDX_wallet_ledger_user_vendor_amount` (userId, vendorId, amount), `IDX_wallet_ledger_request_amount` (refundRequestId, amount)), CONCURRENTLY, names match `src/entities.ts`; no new table, RLS re-asserted on `wallet_ledger`; empty-DB safe, idempotent | Phase4 D-3 (2026-12-14) |
| 45 | `fk-support-indexes.sql` | FK-support indexes for the 6 FK columns that had none (`recurring_order_drafts.confirmedOrderId`, `platform_costs.categoryId`, `delivery_companies.ownerUserId`, `recurring_orders.addressId`, `recurring_reminder_alerts.categoryId`, `auth_refresh_tokens.replacedById`), CONCURRENTLY, names match `src/entities.ts`; empty-DB safe, idempotent | Task E DB audit (2026-12-14) |
| 46 | `taskd-legacy-tables-rls.sql` | **Explicit RLS for 4 legacy tables** (`coupons`, 3 r35 backup tables) whose creating files predate the AGENTS.md RLS-in-own-migration rule and are checksum-immutable (editing them would fail run-all closed); previously covered only by the deny-all sweep (now file 47, immediately after this file, so the sweep re-asserts the full deny posture incl. policy on these tables) + boot `rls.ts`. ENABLE RLS (no FORCE/policies) + REVOKE PUBLIC/anon/authenticated; empty-DB safe, idempotent, deletes nothing. Regression: `src/migration-rls-own-file.spec.ts` (exact legacy allowlist, must never grow) | Task D migrations audit (2026-12-14) |
| 47 | `fix-d-session-revocation.sql` | **Fix D session revocation:** `auth_sessions."tokenVersion"` (mint-time version, backfilled from `users`; guard+refresh require equality so a login racing a central revoke cannot refresh into the new version) + new `auth_lockout_counters` table (sha256-hashed keys, DB-shared login lockout with scale flags OFF; **RLS enabled in this creating migration**, PUBLIC/anon/authenticated revoked); empty-DB safe, idempotent, deletes nothing | Fix D (2026-12-15) |
| 48 | `vendor-team-permission-windows.sql` | **Vendor employee options with duration:** additive `permissionWindows` jsonb NOT NULL DEFAULT '[]' on `vendor_team_members` + `vendor_team_invitations` (timed allow/deny windows per permission or whole membership code=null; read-time semantics in `src/rbac.ts`, deny wins, legacy '[]' unchanged; invitation windows copy to the team row only on accept); no new table, RLS re-asserted on both tables in this file, empty-DB safe, idempotent, deletes nothing | Vendor options (2026-12-15) |
| 49 | `prio-roles-grant-duration.sql` | مدة منح الصلاحيات (أحمد 2026-12-15): nullable `users."customRoleExpiresAt"` + `users."statusExpiresAt"` + `vendor_team_members."expiresAt"` + `vendor_team_invitations."expiresAt"` (NULL = دائم); no new table (RLS already on), empty-DB safe, idempotent; run before deploying the grant-duration code (guard reads `statusExpiresAt`) | Prio roles/permissions (2026-12-15) |
| 50 | `global-money-wallet-ledger-immutable.sql` | Append-only `wallet_ledger`: BEFORE UPDATE trigger raises (DELETE stays allowed for owner user-deletion/reset flows) + partial unique `UQ_wallet_ledger_wallet_spend`/`UQ_wallet_ledger_spend_reversal` on (orderId, refundRequestId), names match `src/entities.ts`; payout kinds deliberately non-unique (reversal reopen); no new table, RLS re-asserted on `wallet_ledger`; empty-DB safe, idempotent, fails loudly on pre-existing duplicates | Global money (2026-12-15) |
| 51 | `option-toggles.sql` | **Timed option toggles (Ahmed 2026-12-15):** new `option_toggles` table — one row per (optionKey=permission code, scope global/vendor/user/employee, scopeId) with enabled/revertTo/expiresAt for enable/disable-for-a-duration with lazy exact auto-revert at read time; hierarchy global > vendor > employee/user (veto), vendor employee options activity-owner-only + team-grantable codes only; **RLS enabled in this creating migration** (no FORCE/policies), scope CHECK, unique (optionKey,scope,scopeId); empty-DB safe, idempotent, deletes nothing | Slice C toggles (2026-12-15) |
| 52 | `delivery-fee-place-name-en.sql` | Owner delivery from-to zone English name (`placeNameEn`), auto-generated editable, original Arabic preserved, one price; no new table, RLS re-asserted, empty-DB safe, idempotent | Zone i18n (2026-12-15) |
| 53 | `design216-ease-order-extras-policy.sql` | Design216 ease order extras/policy columns; no new table unless stated in file, RLS re-asserted, empty-DB safe, idempotent | Design216 (2026-12-15) |
| 54 | `content-i18n-columns.sql` | **Content auto-translation (Ahmed 2026-12-15):** additive English columns (`nameEn`/`titleEn`/`descriptionEn`/…) on vendors/products/bookable_resources/delivery_companies/subscription_plans/company_tasks/news_items/ad_campaigns/departments/jobs/coupons/seeker_profiles/banners/expense_categories — filled on save by `src/content-i18n.ts` (dictionary + transliteration, no external service) so content shows in the viewer's AR/EN screen language, original preserved, owner-editable; no new table, RLS re-asserted on every touched table in this file, empty-DB safe, idempotent, deletes nothing | Content i18n (2026-12-15) |
| 55 | `split-online-order-balance-paid.sql` | Split-online second receipt: orders `balancePaidMethod`/`balancePaidAt` recorded on vendor confirm of remaining online balance; no new table, RLS re-asserted, empty-DB safe, idempotent | Split-online (2026-12-15) |
| 56 | `points-ledger.sql` | Points ledger foundation hidden owner-only OFF (ADM-030): append-only `points_ledger_entries`, unique idempotency, RLS in creating migration, no customer surface | Points ledger (2026-12-15) |
| 57 | `ai-product-image-variants.sql` | **AI product-image pending variants (Ahmed 2026-12-15):** new table `ai_product_image_variants` (preview/approved/rejected, data-URL preview, published URL, Cairo dayKey quota) — generated images never publish without explicit owner approval; capability OFF by default; RLS enabled in this same file, idempotent, deletes nothing | AI image (2026-12-15) |
| 57A | `ai-product-image-variants-revoke-20261222.sql` | db8-residual P2-1 (2026-12-22): early REVOKE (PUBLIC + anon/authenticated when present) + RLS re-assert for `ai_product_image_variants` immediately after its creating file 57 — 57 is applied/checksum-immutable and carried RLS without REVOKE (the REVOKE previously arrived only at 58V catalog-extra and the 59 sweep; RLS-no-policy denied non-owners meanwhile, so this closes a claim inaccuracy, not an exposure); no new table, idempotent, empty/partial-DB safe (absent table = WARNING), deletes nothing | db8-residual (2026-12-22) |
| 58 | `notification-en-columns.sql` | **Notification English (EN residue 2026-12-15):** additive nullable `titleEn`/`bodyEn` on `notifications`, filled on save by ContentI18nSubscriber so English-screen users see English notifications; old rows null with Arabic fallback; no new table, RLS re-asserted in this file, empty-DB safe, idempotent, deletes nothing | EN residue (2026-12-15) |
| 58A | `content-i18n-ar-columns.sql` | **Stored Arabic twins for English-authored content (Ahmed 2026-12-16):** additive `*Ar` columns so English-written content shows Arabic on Arabic screens, English original preserved verbatim, filled on save by `src/content-i18n.ts` (dictionary only, no external service); no new table, RLS re-asserted on every touched table in this file, empty-DB safe, idempotent, deletes nothing | Content i18n AR (2026-12-16) |
| 58B | `clinic-emergency-scheduling.sql` | **Clinic emergency scheduling (Ahmed 2026-12-16):** additive `bookable_resources.assignedUserId` + `absenceWindows` jsonb (one doctor/resource away without closing the activity) and `resourceScopes` jsonb on team members/invitations (secretary scoped to named doctors or `*`); no new table, RLS re-asserted on every touched table in this file, empty-DB safe, idempotent, deletes nothing | Clinic scheduling (2026-12-16) |
| 58C | `card-gateway-off.sql` | **Card gateway foundation OFF/hidden (Ahmed 2026-12-16):** `card_gateway_checkout_sessions` + `card_gateway_webhook_events`, hosted checkout only, no card number/CVV stored, unique user idempotency + provider event dedupe, RLS enabled in this same file, empty-DB safe, idempotent, deletes nothing; method hidden until owner activation after a real gateway and all-transaction integration | Card gateway (2026-12-16) |
| 58D | `card-gateway-transactions.sql` | Card gateway all-transaction wiring (still OFF/hidden until owner activation): refund + dispute tables, session refunded/disputed/settlement columns, RLS in same file, idempotent, deletes nothing | Card gateway (2026-12-16) |
| 58E | `emergency-recovery.sql` | **Emergency recovery (Ahmed 2026-12-16):** additive `bookings.emergencyRecovery` jsonb (customer-consent options: substitute/earliest/extra/waitlist/full refund) + `bookable_resources.emergencyExtraSlots` jsonb (voluntary extra/insert-between slots); no new table, RLS re-asserted on touched tables, empty-DB safe, idempotent, deletes nothing | Emergency recovery (2026-12-16) |
| 58F | `translation-lifecycle.sql` | Content translation lifecycle (Hassan+Sayed 2026-12-17): `content_translations` with explicit pending/completed/failed/stale state, verbatim source, source/target language, source-version fingerprint, attempt time/failure reason, manual-edit flag; RLS in same file, inserted BEFORE the deny-all sweep (59) so the sweep REVOKE + deny policy covers `content_translations` and default-privileges (60) stays last; idempotent, deletes nothing. Display policy when missing/stale is Ahmed's pending decision (configurable, default current) | Translation lifecycle (2026-12-17) |
| 58G | `emergency-delegation.sql` | Emergency delegation (R6 2026-12-17): nullable `vendor_team_members."emergencyDelegation"` jsonb (owner-granted, named-resource-scoped, max-72h scheduling-management delegation; read-time semantics in `src/emergency-delegation.ts`, NULL = legacy); no new table, RLS re-asserted on `vendor_team_members` in this file, empty-DB safe, idempotent, deletes nothing | R6 emergency delegation |
| 58H | `gap-ops-d-delivery-snapshots.sql` | **Delivery accept-time snapshots (gap-ops D 2026-12-17):** additive nullable `deliveries.companyIdSnapshot/companyNameSnapshot/courierNameSnapshot` so company billing and delivered history stop following the courier's current affiliation/record; no new table, RLS re-asserted, empty-DB safe, idempotent, deletes nothing |
| 58I | `gap-ops-e-past-booking-columns.sql` | Gap-ops E (2026-12-17): additive `bookings.pastDueRemindedAt` + `bookings.pastDueEscalatedAt` timestamptz stamps for the past-confirmed sweep (remind vendor 2h, escalate owner 72h, auto-complete 7d CAS; no-show vendor-marked only); no new table, empty-DB safe, idempotent, deletes nothing | Gap-ops E (2026-12-17) |
| 58J | `gap-ops-f-escalation-stamps.sql` | Gap ops F (2026-12-17): `escalationNotifiedAt` timestamptz on `subscription_payment_receipts` + `ad_campaigns` — the 1-hour dues/ad receipt escalation CAS-claim stamp (pending + stamp IS NULL), same guard as `payment_receipts`; columns only on existing RLS tables, inserted BEFORE the deny-all sweep (59); empty-DB safe, idempotent, deletes nothing | Gap ops F (2026-12-17) |
| 58K | `gap-ops-g-pending-escalation.sql` | **Gap ops G (2026-12-17):** `support_tickets.idempotencyKey` + unique (createdById, idempotencyKey) for complaint-create dedupe, and `pendingEscalatedAt` claim stamps on vendors/ad_campaigns/support_tickets/vendor_team_invitations/company_tasks for the exactly-once pending-escalation sweep; no new table, empty-DB safe, idempotent, deletes nothing | Gap ops G (2026-12-17) |
| 58L | `rc-f1-settlement-recalc.sql` | **RC-F1 server-recomputed settlements (2026-12-18):** nullable `settlements.periodStart/periodEnd/commissionAmt/fingerprint/calcVersion` (no backfill — legacy client-snapshot rows stay valid as-is) + `settlement_lines` signed provenance lines (Σ amount = net), RLS enabled in this same file, inserted BEFORE the deny-all sweep (59); idempotent, empty-DB safe, deletes nothing | RC-F1 settlement recalc (2026-12-18) |
| 58M | `money-adv3-courier-cash-settled.sql` | `orders.courierCashSettledAt` timestamptz (money-adv3 P2-6: courier cash settlement stamp); column only on existing RLS table, inserted BEFORE the deny-all sweep (59); idempotent, empty-DB safe, deletes nothing | Money adv3 (2026-12-21) |
| 58N | `money-medium-receipt-photo-unfetchable.sql` | `receiptPhotoUnfetchable` boolean NOT NULL DEFAULT false on `payment_receipts` + `subscription_payment_receipts` (money-medium item 11: unfetchable receipt photo flagged on the row for the reviewer); columns only on existing RLS tables, inserted BEFORE the deny-all sweep (59); idempotent, empty-DB safe, deletes nothing. Was an orphan file stopping run-all (adv4 P1-1) | Money medium (2026-12-21) |
| 58O | `action-idempotency.sql` | Durable action-registry idempotency records (2026-12-20): `action_idempotency_records` with unique actor+action+key claim, request fingerprint, replay lease/result; RLS enabled in this same file, inserted BEFORE the deny-all sweep (59); idempotent, empty-DB safe, deletes nothing | Action Registry P0 (2026-12-20) |
| 58P | `money-adv4-audit-marker-index.sql` | Money-adv4 P2-5: 4 expression indexes on `audit_log` for atomic crash/dispute markers; no new table, RLS already enabled; idempotent | Money-adv4 (2026-12-21) |
| 58Q | `auth-extra-phone-claims.sql` | Phone-number claims with objection period (auth-extra P1-1, 2026-12-21): `phone_claims` (one pending claim per number, holder notified, detach only after deadline without objection); RLS enabled in this same file, inserted BEFORE the deny-all sweep; idempotent, empty-DB safe, deletes nothing | Auth-extra audit (2026-12-21) |
| 58R | `i18n-extra-columns.sql` | I18n-extra twin columns (2026-12-21): ~27 EN/AR twin columns on 13 tables for quality-gated translation with original+label fallback; RLS re-asserted in-file; idempotent | I18n-extra (2026-12-21) |
| 58S | `reviews-extra-20261221.sql` | Reviews-extra adversarial fixes (2026-12-21): `support_tickets.disputeKind/disputeRefId` financial-dispute marker (legacy backfill from `refund_requests.disputeTicketId` + dispute audit rows; ordinary payment tickets stay NULL) + dispute index; courier-review dedupe (newest kept) + partial unique `(userId, orderId)`; no new table, RLS re-asserted on both tables, inserted BEFORE the deny-all sweep (59); idempotent, empty-DB safe | Reviews-extra P1-1/P1-2/P2-3 |
| 58T | `team-extra-20261221.sql` | Team-extra adversarial cleanup (2026-12-21): strips delegation-planted codes/scopes from `vendor_team_members` rows carrying an emergency-delegation record (the record itself is now the <=72h grant, read-time), deletes orphan employee-scope + vendor-scope-enabled sensitive `option_toggles`, cancels pending team invitations past the 14-day accept window, and creates a unique `lower(email)` index on `users` when no duplicates exist (NOTICE + skip otherwise, never merges accounts); no new table, RLS re-asserted, before the deny-all sweep (59); idempotent, empty-DB safe | Team extra (2026-12-21) |
| 58U | `capacity-extra-prep.sql` (prep) + `capacity-extra-indexes.sql` (indexes, chain position right after prep — listed separately here so no file hides from the inventory, adv8 P2-6) | Capacity-extra indexes (2026-12-21): prep (transactional) creates `pg_trgm` extension + `audit_log.actorName/resourceName`; indexes file is ~25 `CREATE INDEX CONCURRENTLY` only (runner runs it unwrapped) so a failure leaves no partial non-index state (adv5-backup P2-7); no new table; idempotent | Capacity-extra (2026-12-21) |
| 58U2 | `capacity-adv5-search-indexes.sql` | Capacity-adv5 P1-4 (2026-12-21): 6 folded `translate(...)` trigram expression indexes (products nameAr/nameEn/description/descriptionEn/descriptionAr + vendors descriptionAr) matching the search expressions verbatim after the COALESCE wrapper was dropped from the queries; CONCURRENTLY, no new table, idempotent | Capacity-adv5 (2026-12-21) |

| 58V | `catalog-extra-ai-image-states.sql` | Catalog-extra AI-image states (2026-12-21): generating/failed states + constraint + indexes on `ai_product_image_variants`, stale-row UPDATE; RLS re-asserted in-file; idempotent | Catalog-extra (2026-12-21) |
| 58W | `wallet-extra-coupons-points-booking.sql` | Wallet-extra (2026-12-21): coupon cap columns + DIARB10 tombstone in `app_config` + points unique rebuild + `bookings.walletCreditApplied` + `orders.couponType/Value` + `wallet_ledger.bookingId` uniques; existing tables keep RLS; idempotent | Wallet-extra (2026-12-21) |
| 58X | `assistant-extra-20261221.sql` | Assistant-extra (2026-12-21): `products.imageAiGenerated`, AI-image reservation states (generating/failed/expired) + nullable imageData + expiresAt, `deliveries.courierAssignedAt`, order_messages indexes; no new table, RLS re-asserted; idempotent | Assistant-extra (2026-12-21) |
| 58Y | `news-events-extra.sql` | News/events-extra P2-3/P2-5: nullable `news_items` event/expiry columns (`eventDate`/`location`/`expiresAt`) + `sourceEn/sourceAr/catEn/catAr/locationEn/locationAr` translation columns; RLS re-asserted in-file, empty-DB safe, idempotent, deletes nothing | News/events extra (2026-12-21) |
| 58Z | `education-resources-deposit-policy-snapshot.sql` | Education/resources adv-extra (2026-12-21): additive nullable `bookings.depositRefundPolicySnapshot` text — hall deposit refund bands frozen at booking time; no new table, empty-DB safe, idempotent, deletes nothing | Education/resources extra |
| 58AA | `services-extra-20261221.sql` | Services-extra (2026-12-21): `idempotencyKey` columns + partial unique indexes on `service_requests`/`service_request_quotes`; no new table, existing RLS, before deny-all sweep; idempotent, empty-DB safe | Services extra (2026-12-21) |
| 58AB | `food-extra-20261221.sql` | Food-extra (2026-12-21): menuSection/sortOrder/sizePrices/extras/expiryDate/batchCode on products, seats/maxBookingHours on resources, guests on bookings, fractional numeric stock/quantity; columns only, existing RLS, before deny-all sweep; idempotent, empty-DB safe | Food extra (2026-12-21) |
| 58AC | `beauty-salon-booking.sql` | Beauty/salon-extra (2026-12-21): `products.serviceDurationMinutes`/`depositAmount`, `bookings.durationMinutes`/`reminderSentAt`, new `booking_waitlist` table (RLS enabled in-file) + indexes; before deny-all sweep; idempotent, empty-DB safe | Beauty/salon extra (2026-12-21) |
| 58AD | `sec-backup-adv6-20261221.sql` | Sec/backup adv6 (2026-12-21): booking_waitlist dedupe (earliest waiting kept) + ghost-row cancel + partial unique index `UQ_booking_waitlist_waiting_slot` on user+vendor+date+startTime+resource+product+duration `NULLS NOT DISTINCT` (semantic-stage3 P1-1 widening, same duplicate definition as `joinBookingWaitlist`; a narrow/synchronize-built index of that name is replaced, not kept) + varchar(255) convergence for backup signature parity; no new table, RLS re-asserted; before deny-all sweep; idempotent, empty-DB safe. Edited pre-publish (never in a live build); a throwaway DB that already recorded the narrow version must be rebuilt, not checksum-forced | Sec/backup adv6 (2026-12-21) |
| 58AE | `classifieds-admin-adv5-20261221.sql` | Classifieds+admin adv5 (2026-12-21): jobs/applications/seekers/reviewNote long-text columns, `jobs.status/expiresAt/closedAt`, `seeker_profiles.expiresAt` (+90d backfill from updatedAt), NEW `job_application_attempts` ledger (RLS in-file) + indexes, unique `user_reports.no` when no duplicates (NOTICE+skip otherwise), delivery-fee placeName spacing normalization; RLS re-asserted, before the deny-all sweep (59); idempotent, empty-DB safe | Classifieds/admin adv5 (2026-12-21) |
| 58AF | `bookings-catalog-adv6-20261221.sql` | Bookings/catalog adv6 P2-26 (2026-12-21): `products.menuSectionEn` English twin for the menu section; guarded on table existence, no new table, RLS re-asserted in-file, before deny-all sweep; idempotent, empty-DB safe | Bookings/catalog adv6 (2026-12-21) |
| 58AG | `delivery-geo-adv5-20261221.sql` | Delivery/geo adv5 (2026-12-21): address destination pin columns (`addresses.lat/lng`) + indexes for the SQL-filtered delivery lists (CONCURRENTLY in runner); no new table, RLS re-asserted in-file, before deny-all sweep; idempotent, empty-DB safe | Delivery/geo adv5 (2026-12-21) |
| 58AH | `subs-wallet-adv5-20261221.sql` | Subs-wallet adv5 (2026-12-21): wallet_spend/spend_reversal partial uniques (order + booking) dropped to non-unique IDX lookups (second spend after reprice is legitimate; wallet lock + remaining-in-tx is the guard) + coupon value/type CHECK + wallet kind/sign CHECK (both NOT VALID, legacy-safe); no new table, RLS re-asserted, inserted BEFORE the deny-all sweep (59); idempotent, empty-DB safe. | Subs-wallet adv5 (2026-12-21) |
| 58AI | `money-adv5-20261221.sql` | Money-adv5 (2026-12-21): `orders.couponId` + `orders.couponMinSubtotal` snapshot (usage caps count by coupon identity, partial-accept floor); no new table, RLS sweep (59) re-asserts; idempotent | Money-adv5 (2026-12-21) |
| 58AJ | `money-adv6-20261221.sql` | Money-adv6 (2026-12-21): nullable `bookings.originalAppointmentAt` timestamptz — cancel-band anchor stamped at first customer self-reschedule; no new table, RLS sweep (59) re-asserts; idempotent, deletes nothing | Money-adv6 (2026-12-21) |
| 58AK | `card-coverage-fix-20261221.sql` | Coverage-card P2-12 (2026-12-21): card-gateway provider ids unique per provider (composite uniques replace global ones) + NOT VALID FKs so sessions/refunds/disputes/events cannot orphan; no new table, RLS re-asserted, before deny-all sweep; card gateway stays OFF/hidden, activates nothing; idempotent, empty-DB safe | Coverage-card (2026-12-21) |
| 58AL | `coverage1-banners-recurring.sql` | Coverage1 (2026-12-21): banner window/link/idempotency columns (`startsAt/endsAt/linkUrl/idempotencyKey` + partial unique) + recurring-order create idempotency; columns/indexes only, no new table, RLS re-asserted in-file, before deny-all sweep; idempotent, empty-DB safe | Coverage1 (2026-12-21) |
| 58AL2 | `coverage-service-recruiter-uuid-20261222.sql` | Coverage-service recruiter-uuid convergence (2026-12-22): inserted BEFORE 58AM because a synchronize-built (pre-backup7 entity) `vendor_recruiter_history` carries varchar `vendorId`/`employeeId`/`createdById`, which made 58AM's backfill die on `varchar = uuid` (reliability7 proof); converts those columns to uuid fail-closed (any non-uuid value or NULL `vendorId` aborts with a count, nothing rewritten), pre-checks `vendors.recruitedByEmployeeId` values that pass 58AM's loose 36-char filter but are not well-formed uuids, re-asserts RLS + indexes; no new table, no-op on fresh (table absent) and already-uuid DBs, idempotent, empty-DB safe | Coverage-service uuid fix (2026-12-22) |
| 58AM | `coverage-service-20261221.sql` | Coverage-service (2026-12-21): one service request per booking (partial unique, oldest link kept) + job-application idempotency key/partial unique and related service/jobs/ops guards; NEW tables vendor_recruiter_history + scheduler_fencing_tokens (RLS in-file; both RESTORE_OPTIONAL since semantic2 P1-1), before deny-all sweep; idempotent, empty-DB safe | Coverage-service (2026-12-21) |
| 58AN | `coverage-seed-demo-flag.sql` | Coverage-seed (2026-12-21): explicit `isDemo` boolean marker (default false = real data, legacy rows NOT backfilled by name/phone) on users/vendors/products/bookable_resources/orders/bookings/news_items/ad_campaigns/jobs + partial indexes; demo cleanup may only delete flagged rows; no new table, RLS sweep re-asserts, before deny-all sweep; idempotent, empty-DB safe | Coverage-seed (2026-12-21) |
| 58AO | `semantic2-wallet-reversal-link-20261221.sql` | Semantic2 P2-1 (2026-12-21): nullable `wallet_ledger.reversesEntryId` + unique partial index `UQ_wallet_ledger_reverses_entry` (kind=spend_reversal) + kind CHECK (NOT VALID) — DB safety net so one wallet spend can never be reversed twice even without the wallet lock, while N legitimate spends on one parent+request still get N linked reversals; legacy reversals stay NULL-linked; no new table, RLS re-asserted, before deny-all sweep; idempotent, empty-DB safe | Semantic2 (2026-12-21) |
| 58AP | `money-adv7-20261221.sql` | Money-adv7 (2026-12-21): `wallet_ledger.reversesEntryId` + partial unique `UQ_wallet_ledger_reverses_entry` (one reversal per exact wallet_spend; second spend after reprice keeps its own reversal, legacy reversals NULL); no new table, RLS sweep (59) re-asserts; idempotent no-op after 58AO in stage4 union (same column/index; semantic2 uuid+kind CHECK wins), empty-DB safe, deletes nothing | Money-adv7 (2026-12-21) |
| 58AQ | `bookings-adv7-columns.sql` | Bookings7 (adv8 merge 2026-12-22): `bookings.extraProductIds` jsonb + `bookings.paymentReminderSentAt` timestamptz; schema-qualified, column-verified, RLS re-asserted in-file, before deny-all sweep; idempotent, empty-DB warns | Bookings7 (2026-12-21) |
| 58AR | `reliability7-20261221.sql` | Reliability7 (adv8 merge 2026-12-22): partial unique `UQ_notifications_dedupe_window` CONCURRENTLY on notifications(userId,type,dedupeKey,dedupeWindow); legacy NULL-window dedupe rows backfilled from createdAt (weekly formula), later duplicates archived to NEW `notifications_dedupe_archive` (RLS+REVOKE in-file) with NOTICE count before delete, earliest kept; db8-residual P2-3: standalone re-run after a failed CONCURRENTLY build detects the INVALID index, drops+rebuilds it after archiving, and asserts valid+unique or fails loudly (no silent false success); RLS re-asserted, before deny-all sweep; idempotent, empty-DB safe, psql-only guards | Reliability7 (2026-12-21) |
| 58AS | `classifieds8-20261222.sql` | Classifieds adv8 (2026-12-22): ad `receiptNumberNorm` column/index + one-open-report partial unique; no new table, RLS in-file; before deny-all sweep; chained in run-all + verify at stage6 merge | Classifieds8 (2026-12-22), stage6 union |
| 58AT | `sections7-expired-status-20261221.sql` | Sections7 proof (2026-12-21): 'expired' status CHECK union for service_requests/viewing_requests; before deny-all sweep | Sections7-proof, stage6 union |
| 58AU | `sections8-20261222.sql` | Sections8 (2026-12-22): `booking_waitlist.guests` integer column; no new table, RLS sweep re-asserts; shipped unchained on its branch, chained at stage6 merge | Sections8, stage6 union |
| 59 | `rls-deny-all-tables.sql` | **Penultimate chain file — RLS deny-all sweep:** discovers EVERY public table from `pg_tables` (entity, sensitive `coupons`/platform-backup/`auth_sessions`/`auth_refresh_tokens`, non-entity backup/archive, `schema_migrations`, future tables) and applies one posture to all — ENABLE RLS (no FORCE) + REVOKE from PUBLIC/anon/authenticated + `deny_anon_authenticated` policy. Fixes the hardcoded-list drift that omitted the auth tables from REVOKE+deny; boot `src/rls.ts` runs the same discovery sweep every boot. Empty-DB safe, idempotent, deletes nothing | Gate A RLS fix (2026-12-14) |
| 60 | `rls-default-privileges.sql` | **Last chain file — default-privileges revoke (D-4 future-table window):** file 59 revokes grants on tables that exist at sweep time, but Supabase default privileges would hand PUBLIC/anon/authenticated privileges on every public table created afterwards until the next sweep. This file revokes the defaults themselves — `ALTER DEFAULT PRIVILEGES … [IN SCHEMA public] REVOKE ALL ON TABLES/SEQUENCES/FUNCTIONS FROM PUBLIC[, anon][, authenticated]` (both global and schema-public scopes — schema-only cannot suppress built-in PUBLIC EXECUTE on future functions, PG-verified) — for the chain-running role plus `postgres`/`supabase_admin` when they exist (absent roles skipped, unalterable creators NOTICE-named, owner/backend + `service_role` preserved); boot `src/rls.ts` re-asserts it every boot and the production gate refuses if the backend creator's defaults could not be revoked. Does not replace RLS-in-the-creating-migration (AGENTS.md). Empty-DB safe, idempotent, deletes nothing | Phase4 D-4 (2026-12-14) |
| C1 | `ultimate-db-hardening.sql` | **Convergent** (re-runs every time): 35 FKs for uuid-typed relationship columns (+ `FK_platform_backup_chunks_backup` recreated here, the single owner for that column) + 150 domain CHECKs (Phase2 track C money/percent + commission-statement paid≤amount; Task E added the remaining count/duration/size/version columns, leaving only the two signed-by-design numeric columns unchecked), all `NOT VALID` | DB hardening (2026-12-12); Task E (2026-12-14) |
| C2 | `audit-append-only.sql` | **Convergent** (re-runs every time): append-only audit triggers re-asserted so a dropped trigger does not stay dropped | Audit append-only |
| C3 | `audit-hash-chain.sql` | **Convergent** (re-runs every time): hash-chained audit log — `seq`/`prevHash`/`entryHash`/`environment`/`buildSha` columns, `audit_chain_head` (RLS in this file), BEFORE INSERT trigger forcing server `createdAt` and linking each row to the previous hash, AFTER INSERT head advance verified by the head guard (forged advance/TRUNCATE rejected, `service_role` revoked on log/head/sequence), atomic head/sequence init from `max(seq)` failing explicitly on an inconsistent chain, `CK_dbh_audit_log_seq` CHECK (`seq > 0`, legacy NULL rows stay pre-chain); mirror of `src/audit-hash-chain.ts` boot enforcement, idempotent, deletes nothing | Audit hash chain (2026-12-19) |
| C4 | `platform-backup.sql` | **Convergent + chain dual-listed:** backup-storage tables re-asserted every run (excluded from backups, so a restored registry row is not proof they exist) | Platform backup |
| C5 | `coverage-db-convergent.sql` | **Convergent** (re-runs every time, coverage-DB 2026-12-21): 40 status/activation CHECKs + 6 date-format CHECKs (NOT VALID, values mirror `src/entities.ts` unions — adding a status value in code requires adding it here), conditional unique guards (`UQ_settlements_vendor_period`, `UQ_couriers_user_id`, `UQ_users_email_lower`, `UQ_team_invitations_pending`) re-checked every run with a repeating WARNING instead of recorded-applied silence, VALIDATE attempts for every NOT VALID constraint in public, legacy RLS window re-assert (coupons/r35 copies/`schema_migrations`), duplicate-FK drop. Deletes/merges nothing; empty-DB safe | Coverage-DB (2026-12-21) |
| C6 | `rls-deny-all-tables.sql` | **Convergent + chain dual-listed** (penultimate chain file 59): the dynamic deny-all sweep re-runs every run-all so an interrupted chain cannot leave PUBLIC/anon/authenticated grants behind | Coverage-DB (2026-12-21) |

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

- **OFF-19 offline/auth slot collision — RESOLVED at the final
  merge (2026-12-14).** Order fixed once: `auth-continuous-sessions.sql`
  is chain file 41, `offline-logout-nonce.sql` 42 and
  `offline-logout-nonce-registry.sql` 43 (then 43 chain + 1 convergent =
  44 `schema_migrations` rows; file 44 `phase4-d3-ledger-sum-indexes.sql`,
  file 45 `fk-support-indexes.sql`, file 46 `taskd-legacy-tables-rls.sql`,
  file 47 `rls-deny-all-tables.sql` and file 48 `rls-default-privileges.sql`
  (taskd runs BEFORE the sweep so the deny-all sweep stays penultimate and
  the D-4 default-privileges revoke stays last — `src/rls.spec.ts` asserts
  exactly that tail order), all added 2026-12-14, made it
  48 chain + 1 convergent = 49 rows; file 47 is now
  `fix-d-session-revocation.sql` (Fix D, 2026-12-15, inserted before the
  sweep so the tail order is unchanged), making it
  53 chain + 1 convergent = 54 rows, second run-all skips 53;
  files 48 vendor windows + 49 prio grant-duration + 50 global-money
  ledger + 51 option-toggles inserted before the sweep, tail order
  unchanged). Decision:
  keep both mechanisms with `auth_sessions` (sid) PRIMARY —
  `logout_nonces` is absorbed into it via `sessionId`, so completing
  a pending offline logout stamps the nonce row AND revokes that
  auth session (refresh generations burned); the legacy
  `users.logoutNonceHash` slot remains only as the pre-registry
  fallback. No table/column is dropped. `run-all.sh`,
  `verify-chain.sh` FILES + counts and this table were updated
  together; verify-chain must pass on empty and fixture DBs before
  any deploy. All files are idempotent and empty-DB safe.
- **Data-changing migrations exist (coverage P2-2).** The old
  blanket claim "none deletes data" was false. A few chain files
  deliberately mutate/delete rows once, each documented in its
  own header and irreversible after the fact: duplicate-review
  deletion (`reviews-extra-20261221.sql`), orphan
  `option_toggles` deletion + stale-invitation cancellation
  (`team-extra-20261221.sql`), decided AI-image `imageData`
  clearing (`catalog-extra-ai-image-states.sql`), duplicate
  receipt rejection (r35/S4 era), waitlist dedupe/ghost
  cancellation (`sec-backup-adv6-20261221.sql`). Take a backup
  before running the chain on a database that has not seen
  these files; there is no down-migration for them.
- **psql-only execution (coverage P2-3).** 35+ files use psql
  meta-commands (`\gset`/`\if`) and several use
  `CREATE INDEX CONCURRENTLY`, so the chain only runs through
  `run-all.sh`/psql — not a SQL editor or the TypeORM query
  runner. A failed CONCURRENTLY build leaves an INVALID index;
  `run-all.sh` repairs invalid indexes before and after the
  chain and refuses to record success while any remain.
- **FK coverage is staged (coverage P1-7).** 34 uuid-typed
  relationship columns carry real FKs (33 `FK_dbh_` +
  `FK_platform_backup_chunks_backup`); the 108 class-C varchar
  columns cannot FK to a uuid PK until their values are proven
  uuid-shaped/orphan-free (`validation/orphan-scan.sql`, 190
  columns scanned) and the column type is converted — that
  conversion is a deliberate future phase, not silently done.
  NOT VALID constraints are validate-attempted on every
  run-all by `coverage-db-convergent.sql` (warnings name the
  ones still blocked) and by `validation/validate-constraints.sql`
  (hard failure) on demand.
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

## Publish checklist (mandatory, adv5-backup P2-1/P2-3/P2-7)

Schema-changing publishes invalidate every pre-publish backup for
the in-app restore button (exact column-signature compatibility)
until the first post-publish nightly — up to ~24h with no
button-restorable backup. Therefore, immediately after every
publish, before announcing it:

1. Verify production backup env is set (boot gate refuses
   otherwise): `PLATFORM_BACKUP_ENABLED=true`,
   `BACKUP_ENCRYPTION_REQUIRED=true`, valid
   `BACKUP_ENCRYPTION_KEY`/`_KEY_FILE` (key custody confirmed by
   the owner — never send/request the key itself).
2. Take a **manual encrypted backup** from the owner panel and
   **preview it** (restore preview must show compatible). The
   backups list warns (`postDeployBackup`) while no ready backup
   from the current build exists.
3. `checksum-precheck.sh` clean before the migration run;
   convergent files that changed need their
   `ALLOW_CONVERGENT_CHECKSUM_CHANGE="name:sha256"` token each.
   An applied FILES entry must never be edited (checksum STOP).
4. `capacity-extra-prep.sql` creates `pg_trgm`: prove the target
   role can create it on a production-shaped environment first
   (trusted extension; Supabase postgres role can).

## Gated irreversible migration (estate listing fee)

`manual/remove-estate-listing-fee.sql` physically DROPs 6
`ad_campaigns` columns (`listingFee`, `receiptMethod`,
`receiptAmount`, `receiptStatus`, `receiptSubmittedAt`,
`receiptConfirmedAt`) and DELETEs the `estate_listing_fee` +
`owner_payee_details` `app_config` keys. That is irreversible on a
database holding historical fee/receipt data, and it has **no
separate explicit approval** — so it is **not in the default
chain** and a general "run migrations / deploy" approval can never
execute it. The file was moved to `manual/` **byte-identical**
(sha256 `459c0da5d2f46002a62d257e78bc873c1c7fb5226f669482d436daf9bc9c1c91`,
unchanged), so any checksum recorded by an earlier era still
matches; no applied migration file was edited.

Chain step 11 is now `archive-estate-listing-fee.sql`: it creates
`ad_campaigns_estate_fee_archive`, `app_config_archive` and
`estate_fee_archive_manifest` (RLS enabled in-file, PUBLIC +
anon/authenticated revoked, explicit deny policy — the archived
`owner_payee_details` is sensitive, owner/backend-role only),
copies every fee-bearing row and both config rows (first snapshot
wins), records counts + sha256 of the archive contents, and leaves
the source columns/keys in place, ignored by the app.
`tools/schema-drift.js` allowlists exactly those 6 kept columns as
expected deprecation, so the drift gate still exits 0.

Registry handling of the excluded step: `run-all.sh` never runs the
gated file; after the chain it prints a `GATED ... NOT applied`
line, or — if a previous era already applied and recorded it —
checksum-verifies the recorded value against `manual/` and fails
on mismatch. Current chain counts: **50 chain files + 1
convergent = 51 registry rows**, second run skips 50
(`verify-chain.sh` TEST 1 + TEST 5 assert all of this, including
columns/keys/data surviving the full chain on a data-bearing
fixture).

The physical drop runs only via
`manual/run-gated-estate-drop.sh`, which refuses unless
`ESTATE_DROP_APPROVED_BY` names Ahmed's separate explicit approval
for this deletion, re-verifies archive coverage against the source
counts **and exact row contents** (Task E 2026-12-14: a source row
mutated after archiving has the same count but different values,
and the archive is first-snapshot-wins, so counts alone would let
the drop destroy the only copy of the new values; a partial
column set also refuses), and records the file in `schema_migrations` under its
original name + checksum on success. Prerequisites before that
approval is even requested: restore-tested backup, archive
verified, `checksum-precheck.sh` clean. Recovery after the drop =
backup/archive restore only; there is no down-migration.

## Checksum precheck (before any production migration run)

```sh
backend/migrations/checksum-precheck.sh "$DATABASE_URL"   # read-only, writes nothing
```

Run it first and **stop on non-zero exit**. It compares every
recorded `schema_migrations` checksum against the file on disk
(chain parsed from `run-all.sh`, plus the gated manual file) and
prints the estate-gate state (counts only). `MISMATCH` = an applied
file was edited — never edit applied files, write a new one.
`APPLIED-NO-CHECKSUM` = applied by the pre-checksum runner (the
`ee73f38`-era `run-all.sh` recorded names only); `run-all.sh` would
baseline the *current* file content on first sight, which is safe
only after a human confirms that file's effect is already in the
DB — so the precheck treats it as STOP. `NOT-APPLIED` is the normal
pre-first-run state. No `schema_migrations` table at all means the
tracked chain was never recorded on that DB (individual files may
still have been applied by hand — use the estate state + a
schema-drift run to tell).

### The 6 migration files modified between live `ee73f38` and `40d30f2`

`git diff ee73f38 40d30f2 -- backend/migrations/` shows exactly 6
pre-existing SQL files changed (the rest are additions). All 6
changes are empty-DB guards / type casts — none changes the effect
on a database where the tables already exist:

| File | Change | sha256 `ee73f38` → `40d30f2` (first 16) |
|---|---|---|
| `cars-subtypes.sql` | `v."categoryId"::text = c.id::text` cast in backfill | `dd0ac8727423758d` → `e2fa06138fedc102` |
| `idea2-delivery-company-couriers.sql` | unique-index creation guarded on table existing | `3a23733fac4356c7` → `7c10bf89886ac63b` |
| `phasea-product-quantity-type.sql` | `ALTER TABLE IF EXISTS` + constraint guards | `5ef36c942a1f8a05` → `e8451aaefdbc0c19` |
| `stale-order-cancelled-by.sql` | `ALTER TABLE IF EXISTS` | `79415500817a5ffa` → `1175ce1d0c8e199d` |
| `stale-order-reminder-columns.sql` | `ALTER TABLE IF EXISTS` (×2) | `8176d26ce5b44584` → `e787f31bd7e40ce3` |
| `three-changes-booking-capacity.sql` | `b."resourceId"::text = r.id::text` cast in backfill | `64634f0d6050a057` → `1bca5618d16569a9` |

Could any have been applied in production? The deployment-rehearsal
and final-acceptance reports state production was never connected
to or migrated during the ultimate-integration work (live baseline
`ee73f38` preserved; "Backup → run-all.sh on prod" is listed as a
*future* step), so the checksum-era chain has not run on prod.
What cannot be proven from here is whether individual files were
applied by hand in an earlier era, or whether the `ee73f38`-era
name-only runner ever ran against prod — in either case there
would be **no recorded checksum to mismatch** (that runner had no
checksum column), only possible name-only registry rows. That is
exactly what the precheck detects: any `APPLIED-NO-CHECKSUM` row
(including for these 6, or for `remove-estate-listing-fee.sql`,
which would mean the drop already happened in that era) stops the
run for human confirmation that the file's effect is present
before `run-all.sh` baselines current content. If the precheck
shows no registry / all `NOT-APPLIED`, the 6 edits are inert: the
current files simply apply once, with checksums recorded.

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
   `ultimate-db-hardening-rollback.sql`; the synchronize escape
   hatch `DB_SYNCHRONIZE=true` + `DB_ALLOW_PROD_SYNCHRONIZE=true`
   no longer works against a migrated DB at all — the drift guard
   refuses that boot before any DDL (empty/synchronize-managed
   scope only, see top of this file).

`fk-classification.json` classifies all 203 relationship columns
(5 existing FK / 31 uuid-ready — all 31 now have `FK_dbh_*`
constraints in the convergent hardening file / 103
varchar-convert-first / 22 non-FK polymorphic-or-enum / 42
actor-history) with a delete policy each;
`src/fk-classification.spec.ts` fails if a new relationship
column is not classified, and
`src/db-constraints-coverage.spec.ts` fails if a class-B column
has no FK, a scannable column is missing from
`validation/orphan-scan.sql`, or a numeric column has no CHECK
and is not signed-by-design. The 103 class-C and 42 class-E
columns still have **no FK** (varchar type / history semantics):
deleting a parent leaves dangling varchar references there by
design until the type conversion; `orphan-scan.sql` is the
detector, never an auto-delete.

- `i18n-extra-columns.sql` — i18n-extra 2026-12-21: preferredLang, order snapshot EN, content twin columns, dictVersion (no new tables; RLS re-asserted in-file, before the deny-all sweep).

- `money-adv3-courier-cash-settled.sql` — orders.courierCashSettledAt column (chained in run-all + verify-chain).
- `money-medium-receipt-photo-unfetchable.sql` — receiptPhotoUnfetchable flags (chained in run-all + verify-chain).

## adv8 merge rules (2026-12-22, fix/db8-20261222)

- **Order is frozen at the tail:** …58AN coverage-seed →
  58AO semantic2 → 58AP money-adv7 → **58AQ
  bookings-adv7-columns → 58AR reliability7** → 59 sweep →
  60 default-privileges. Never move/reverse 58AO/58AP; both
  files now converge a pre-existing varchar
  `wallet_ledger.reversesEntryId` to uuid (non-uuid values fail
  loudly; sole documented exception, db8-residual P2-2:
  empty/whitespace-only `reversesEntryId` = no link converts
  to NULL, counted in a NOTICE before conversion — never
  silent, and no other value is ever nulled), so a
  branch-trial DB that applied money-adv7 first
  still converges — but the chain order above is the only
  supported one. Chain FILES=107, verify FILES=111,
  CONVERGENT=6 (4 convergent-only): after run-all,
  `schema_migrations`=111 rows; second run SKIPs=107.
  (db8-residual 2026-12-22 added 57A
  `ai-product-image-variants-revoke-20261222.sql` right after
  57: the creating file is applied/immutable with RLS but no
  REVOKE, so the early REVOKE is its own new file; 58V + sweep
  re-assert. The db8 claim "REVOKE in the creating file" was
  inaccurate for this one table and is corrected here.)
- **Gate DB is always brand-new** (adv8 P1-5): several chain
  files were edited after stage3/stage4 trials (they were never
  in a live build). A DB that recorded an older copy refuses
  with checksum mismatch by design — rebuild it, never
  checksum-force it. Production proof is the read-only
  `checksum-precheck.sh` before any publish: post-live files
  must show NOT-APPLIED, convergent changes
  MISMATCH-CONVERGENT with the tokens below.
- **Convergent tokens at this branch's snapshot** (recompute on
  the final merge SHA; any later edit to these files voids
  them — the old coverage-db token `bb768350…` and the stage4
  `287d9de3…` ultimate token are both INVALID now):
  `ALLOW_CONVERGENT_CHECKSUM_CHANGE="ultimate-db-hardening.sql:7fefad9593b47572daab5a73b1fc686d4fec196f7946c52846b3791012f6a6d2,audit-hash-chain.sql:e9a88d9daac3757a448623b68d4374d0df7764bea05d0330f2398cb32f7f26f3"`
  `coverage-db-convergent.sql` (sha256
  `8c101d82df50e1623d266b25a62a2d243e11aaee66228855f405e64fa2aab2b6`,
  now incl. service_requests `'expired'`, adv8 P1-1) is a first
  production apply, so no token — unless the target DB already
  recorded it, in which case precheck prints its token too.
  Per-file name:sha256 only; a bare `=1` is refused. Run
  run-all with tokens BEFORE deploying code that needs the new
  schema (DB_SYNCHRONIZE=false), after a verified backup and
  Ahmed's approval of the exact SHA.
- **psql-only chain** (adv8 P2-5): several files use psql meta
  commands (`\gset`/`\if`: semantic2, coverage-service,
  delivery-geo, reliability7, …). Any non-psql executor breaks;
  run-all.sh/verify-chain.sh/checksum-precheck.sh (psql) are
  the only supported runners. A new deploy tool must shell out
  to psql or re-prove every file.
- Adding a status value in code REQUIRES adding it to the
  matching `CK_cov_*` CHECK in `coverage-db-convergent.sql` in
  the same change (the `'expired'` lesson, adv8 P1-1), or
  writes fail closed after the first production run-all.

## Early-REVOKE companions (2026-12-22, stage6 DB NOT-RUN closure)

13 creating files carried RLS in-file but no REVOKE and are
applied/checksum-immutable, so they were NOT edited (editing
would fail run-all closed wherever their checksum is recorded);
following the 57A ai-product-image pattern, each now has an
early-REVOKE companion IMMEDIATELY after it in run-all +
verify-chain (PUBLIC + anon/authenticated when present, RLS
re-asserted, absent table = WARNING, idempotent, deletes
nothing). RLS-with-no-policy already denied non-owners from
creation; this closes the in-chain grant window before the
deny-all sweep / boot sweep re-assert. Chain: run-all entries
118 -> 131, unique/verify 116 -> 129.

- `commission-statements-revoke-20261222.sql` — after `commission-statements.sql` (commission_statements).
- `idea2-delivery-company-couriers-revoke-20261222.sql` — after `idea2-delivery-company-couriers.sql` (vendor_team_invitations).
- `recurring-orders-revoke-20261222.sql` — after `recurring-orders.sql` (recurring_orders, recurring_order_drafts).
- `platform-backup-revoke-20261222.sql` — after `platform-backup.sql` (platform_backups, platform_backup_chunks).
- `auth-continuous-sessions-revoke-20261222.sql` — after `auth-continuous-sessions.sql` (auth_sessions, auth_refresh_tokens).
- `offline-logout-nonce-registry-revoke-20261222.sql` — after `offline-logout-nonce-registry.sql` (logout_nonces).
- `option-toggles-revoke-20261222.sql` — after `option-toggles.sql` (option_toggles).
- `points-ledger-revoke-20261222.sql` — after `points-ledger.sql` (points_ledger_entries).
- `card-gateway-off-revoke-20261222.sql` — after `card-gateway-off.sql` (card_gateway_checkout_sessions, card_gateway_webhook_events).
- `card-gateway-transactions-revoke-20261222.sql` — after `card-gateway-transactions.sql` (card_gateway_refunds, card_gateway_disputes).
- `translation-lifecycle-revoke-20261222.sql` — after `translation-lifecycle.sql` (content_translations).
- `rc-f1-settlement-recalc-revoke-20261222.sql` — after `rc-f1-settlement-recalc.sql` (settlement_lines).
- `action-idempotency-revoke-20261222.sql` — after `action-idempotency.sql` (action_idempotency_records).
