# Quality baseline remediation — phased (Hassan decision)

Base: frozen candidate `a2f012f2`. Branch: `chore/quality-baseline-remediation`.
No rule weakening, no wholesale reformat. Small reviewable batches, zero-fail
tests per batch. No main merge / production / gate 4085475 contact.

## Lint classification (measured batch 1 of clean build, 60 of 634 files)

Source: clean-build lint log on a2f012f2 (first chunk only; full run OOM-killed
under parallel load, so totals below are the measured chunk, NOT extrapolated
as exact whole-repo counts). 7,075 parsed findings in 60 files
(43 spec, 17 production).

| Rule | Spec | Production | Class |
|---|---:|---:|---|
| prettier/prettier | 2179 | 2062 | formatting |
| no-unsafe-member-access | 847 | 113 | unsafe (mostly test any) |
| no-unsafe-assignment | 415 | 74 | unsafe |
| no-unsafe-call | 426 | 10 | unsafe |
| no-unsafe-argument (warn) | 339 | 14 | unsafe |
| no-unsafe-return | 128 | 2 | unsafe |
| require-await | 289 | 2 | test-mock shape |
| no-unnecessary-type-assertion | 131 | 21 | hygiene |
| no-base-to-string | 2 | 8 | real-risk candidate |
| no-unused-vars | 3 | 7 | hygiene (destructuring omissions) |
| no-control-regex | 0 | 2 | intentional sanitizers |
| no-implied-eval | 1 | 0 | false positive (any-typed fn) |

Interpretation: ~60% formatting; unsafe-* concentrated in spec mocks;
production unsafe is a minority and mostly `unknown` config/JSON handling.
Real-risk first: base-to-string on unknown, control-regex sanitizers,
implied-eval typing, unused-var omissions.

## Batch 1 (this branch)
- tsc full: 22 spec errors fixed (possibly-undefined, mock call typing,
  duplicate status key, nodenext .js dynamic imports, SettlementsService
  ctor args, private notify access in spec, string|undefined).
- Production real-risk (batch-1 files): String(unknown) replaced with
  typeof guards (admin notify ids, CSV cells, storage path, backup key
  material); control-char regexes replaced with /\p{Cc}/u (rejects a
  superset); destructuring omissions voided (semantics preserved).
- Formatting batch (small, reviewable): prettier on account-suspension
  (.ts+.spec) and backup-crypto.ts only.

## Batch 2 (continuation)
- realtime-backpressure re-run quietly (single worker, real local
  node_modules, --experimental-vm-modules for ESM @nestjs/typeorm):
  5/5 PASS, zero fail. Earlier failure was linked-node_modules ESM
  environment, not logic.
- Production unsafe (auth): session-revoke.ts typed SessionRow with
  unknown-row guard (11 unsafe findings -> 0, file lint-clean);
  formatting small batch: session-revoke.ts + logout-nonce.ts prettier.
- Tests: session-revocation-fix-d + realtime-backpressure 24/24,
  logout 13/13, tsc build clean. Zero fail.

## Batch 3 (continuation)
- Production unsafe (auth.module.ts): typed minimal `AuthReq`/`AuthRes`
  (headers/ip + Set-Cookie) replacing `req: any`/`res: any`, and
  `LimiterQuery` annotation on the bound DB limiter query.
  Unsafe findings 28 -> 0; remaining 504 are prettier-only in that
  2,700-line file (formatting later per directory, not wholesale).
  Scanned cors/prod-env/email-domain/input-limits/audit-format:
  zero unsafe, prettier-only.
- Formatting small batch: session-policy.ts, cors.ts, email-domain.ts,
  input-limits.ts, audit-format.ts prettier -> lint-clean.
- Tests: logout + continuous-session + session-proof + input-limits +
  audit-format 64/64 PASS (--experimental-vm-modules, single worker);
  tsc full --noEmit exit 0. Zero fail.

## Remaining phased plan
1. unsafe-* in production by module (admin/auth first), typed guards,
   no `any` widening; spec unsafe later with typed mock helpers.
2. require-await / unnecessary-assertion in spec, per directory.
3. prettier per directory in small commits with affected-suite runs.
4. Re-run full lint chunked on final SHA; full gate on merge SHA.

## Batch 4 (continuation)
- Production unsafe (admin.module.ts): 52 unsafe + 1 base-to-string -> 0.
  Typed getRawMany owner ids, subscription standing unknown-guard,
  grouped stock query cast at source, firstCount() guard for 5 raw
  COUNT(*) notification sites, news_visible boolean guard (no any),
  detailName() unknown-safe audit-name fallback, typed auth_sessions
  rows (ds.query generic), ResolvedReportFilters annotation for
  report narrowing, opts.__scopeVendorId typed field, loyalty audience
  typeof-string check. Remaining in file: prettier + unnecessary-
  assertion only (formatting later per directory).
- Formatting small batch: admin/activation.ts prettier (2 findings).
- Next measured: catalog.module.ts 159 unsafe/base-to-string,
  product-excel.ts 4 — later phased batches.
- Tests: report-filters + priorities-reports-money + activation +
  activation-method 36/36 PASS; tsc full --noEmit exit 0. Zero fail.

## Batch 5 (continuation)
- Production unsafe/base-to-string (catalog/product-excel.ts): 4 -> 0.
  scalarText() guard for normalizeAr/parseArNumber (objects no longer
  stringify to [object Object]); typed xmlDecode replace callbacks.
  Remaining in file: prettier + 1 irregular-whitespace (Arabic regex
  literal, intentional) + 1 unnecessary-assertion.
- Tests: product-excel.spec 26/26 PASS; tsc full --noEmit exit 0.

## Batch 6 (continuation)
- Production unsafe/base-to-string (catalog/catalog.module.ts):
  159 -> 0 (unsafe-assignment 36, member-access 96, return 4,
  argument 12, call 6, base-to-string 5). Typed
  VendorSubscriptionSummary for enrichVendor/enrichVendors/
  summaryFor/summariesFor (was any through PeopleService's
  Record<string, any>); nestedBankAccount() unknown guard for the
  legacy nested bank shape (normalize + strip + audit mask);
  scalarIdText() for notify customer/order/booking ids and the
  payment mask (objects no longer stringify to [object Object]);
  normalizeSizes scalar guard; Record view for enrichVendor's
  dynamic/private base keys; ReturnType annotation on the two
  `let clean` vendor-closed inputs; typed req/res in
  CreateProductGuard + ProductImportMulterFilter; __deduped marker
  typed at create + controller; parseImportOptions JSON as unknown
  with a typed mapping cast; dropped redundant `as any` on
  receiptStatus / category slug / owner phone / dto.isActive.
  Remaining in file: prettier 1076 (was 1083; no wholesale
  reformat), unnecessary-assertion 40 (was 46), unused-vars 7.
- Formatting small batch: review-prompt.ts + team-candidate-match.ts
  prettier (1 finding each) -> lint-clean.
- Next measured: security-headers.ts 17 unsafe (10 member-access +
  7 call) + 2 prettier — later phased batch.
- Tests: payment-details + product-excel + security-audit-2026-12-12
  + product-quantity + phase3-perf 70/70; ultimate-business +
  audit-api-edge + r4-massassign-negative + content-i18n +
  prio-roles-self-dealing + product-rules-audit 110/110;
  review-prompt + team-candidate-match 12/12 (single worker,
  --experimental-vm-modules); tsc full --noEmit exit 0. Zero fail.

## Batch 7 (continuation)
- Production unsafe (security-headers.ts): 17 -> 0 (member-access
  10, call 7) + its 2 prettier. Typed minimal
  SecurityHeadersReq/SecurityHeadersRes (headers string|string[],
  secure?, optional setHeader) instead of req/res any; runtime
  guard and header values unchanged. File lint-clean.
- Production unsafe (single-flight.ts): 29 -> 0 (assignment 4,
  call 11, member-access 14) + its 5 prettier. Root cause was
  Function.call returning any for the query-runner factory; now a
  typed method invocation on ds itself, preserving the factory's
  this binding. File lint-clean.
- Production base-to-string (dues-context.ts): 1 -> 0 + its 8
  prettier. dayOf scalar guard (Date/string/number/bigint);
  objects never matched the YYYY-MM-DD regex anyway. File
  lint-clean.
- Formatting small batch: booking-contact.ts (1) + stale-orders.ts
  (2) prettier -> both lint-clean.
- Next measured: rate-limit-window.ts 18 unsafe, owner-options
  .module.ts 15 unsafe, commission-freeze.ts 2 base-to-string,
  report-filters/payment-reference/order-idempotency/commission/
  boot-leader 1 each — later phased batches.
- Tests: ultimate-security + audit-api-edge + batchgaps-20261215
  + booking-contact + stale-orders + scale/shared-limiter 93/93
  (single worker, --experimental-vm-modules); tsc full --noEmit
  exit 0. Zero fail.

## Batch 8 (continuation)
- Production unsafe (rate-limit-window.ts): 18 -> 0. JWT payload
  decoded as unknown with sub guard; minimal RateLimitReq/Res
  instead of req/res any. File lint-clean (incl. its 6 prettier).
- Production unsafe (owner-options.module.ts): 15 -> 0. Typed
  mgr.query generics (advisory lock + locked rows) and
  ReturnType annotation on `applied`. Remaining: prettier 58.
- Production base-to-string (commission-freeze.ts): 2 -> 0 +
  unused import removed + redundant assertion dropped;
  scalarIdText guard for vendor/customer ids. File lint-clean.
- Singles: report-filters normName scalar guard (base-to-string
  1 -> 0, prettier 63 left); order-idempotency productId scalar
  guard (1 -> 0, prettier 20 left); payment-reference
  manager.queryRunner typed access (unsafe 1 -> 0, prettier 29
  left); commission.ts percent unknown guard + redundant
  RevenueModel|string unions narrowed to string (5 -> 0, file
  lint-clean incl. prettier); boot-leader.ts pg Client pinned
  to a typed constructor at the import boundary (pg ships no
  types here) + local BootLockClientConfig + noopRelease
  require-await fix (3 -> 0, file lint-clean incl. prettier).
- Next candidates (grep `as any`/`: any`, unmeasured): common.ts,
  rbac.ts, http-cache.ts, observability.ts, ssrf-guard.ts,
  scale/leader-lock.ts, scale/pubsub.ts, scale/rate-limit-store.ts
  and the large modules — later phased batches.
- Tests: rate-limit-window + owner-options + commission-freeze +
  boot-leader + report-filters + payment-reference +
  order-idempotency + commission-eligibility 106/106 (single
  worker, --experimental-vm-modules); tsc full --noEmit exit 0.
  Zero fail.

## Batch 9 (continuation)
- Production unsafe/base-to-string/restrict-template/require-await
  (common.ts 85, rbac.ts 62, http-cache.ts 144, observability.ts 22,
  ssrf-guard.ts 23, scale/* 35) -> 0 in all targeted files. Typed
  structural req/res interfaces, ds.query generics, unknown guards,
  typed DNS lookup callback, settled<T> require-await helper preserving
  sync body + rejected-promise throw semantics in scale.
- Formatting small batch: scale/cache.ts + scale/leader-lock.ts
  prettier -> both lint-clean. Remaining in targets: prettier 768 +
  6 unnecessary-assertion + 1 misleading-character-class + 1
  unused-vars + 1 prefer-const (all pre-existing, later phases).
- Tests: rbac + http-cache + observability + phase6-observability +
  scale + shared-limiter + audit-api-edge + phase3-team-b-security
  98/98 PASS (single worker, --experimental-vm-modules); tsc full
  --noEmit exit 0. Zero fail.

## Batch 10 (continuation)
- Production unsafe/base-to-string in the large remaining modules
  -> 0, three parallel sub-branches merged: people.module.ts
  690 -> 0 (c3f3cdab), card-gateway/* 348 -> 0 (1153712d),
  commerce/ops/uploads 259 -> 0 (0a31d037). Typed entities/
  generics + unknown guards; malformed JSON shapes fail safe
  instead of producing "[object Object]".
- Small-module singles typed: entities legacy nested bankAccount,
  finance delivery sections + resolved-vendor map, main req/res/
  pool, push manager, company-notify stage/customer rows,
  owner-options repo, expansion health body, scheduler timers/
  trial/settlement, seed heal Promise<unknown>. No production
  `any` remains outside comments (grep-verified).
- Formatting small batch: company-notify.ts + owner-options.ts
  prettier.
- Tests: children people 251, card 16/16, commerce/ops/uploads
  201 (one pre-existing split-online failure identical at base,
  untouched frontend text); merged tree company-notify +
  owner-options + scheduler-lock 55/55; tsc full --noEmit exit 0.
- Remaining: prettier in large modules + unnecessary-assertion/
  unused-vars phases; full lint + gate on final merged SHA.

## Batch 11 (continuation)
- Production unnecessary-assertion + unused-vars -> 0 across all
  non-spec src (measured 279 + 64 in 36 files; targeted two-rule
  eslint run, exit 0 after). Assertions removed by autofix; the 14
  generic-call assertions became explicit query<T> type arguments
  (admin/commerce/finance/reset/audit-append-only); service-booking
  status/paymentStatus literal unions pinned per-branch `as const`
  after autofix widened them to string (tsc caught it).
- Unused: dead imports removed; dead helpers/constants removed
  (clampPickupWindowMinutes duplicate, DATE_RE/HHMM_RE, adReport
  paid helper, bookingWhere/vendorById/missing/found/teamRow/t);
  omission destructuring and compatibility params kept with
  explicit `void` + reason; side-effecting calls kept as bare
  statements (requireConfigured, paymentMethod trim assert);
  expansion decryptSecret exported instead of deleted (stored
  secrets stay decryptable for activation). No rule relaxed, no
  eslint-disable added (one stale disable directive removed by
  autofix in http-exception-filter).
- Formatting small batch: audit-append-only.ts +
  content-i18n.subscriber.ts prettier -> clean.
- Tests: content-i18n + delivery-math + receipt-antifraud + rbac +
  report-filters + employee-commission + recurring-schedule +
  company-notify 155/155; audit-arch2 + product-excel +
  expansion-center + priorities-reports-money + reset no-caller/
  spare 63/63 (single worker, --experimental-vm-modules); tsc full
  --noEmit exit 0. Zero fail.
- Remaining: prettier in large modules; full lint + gate on final
  merged SHA.

## Batch 12 (continuation)
- Prettier phased formatting, small/medium production files:
  measured 451 src files differing from prettier (125 non-spec);
  formatted all 85 non-spec files <=400 lines (34 <=150 +
  51 151-400). Prettier --check on the 85: clean. No rule
  relaxed, no wholesale reformat of the large modules.
- The 85 then measured 73 non-prettier findings in 12 files
  (newer files the unsafe batches had not reached) -> 0:
  scalarText/scalarDateText guards (clinic-scheduling,
  vendor-activation, translation-lifecycle, notification-copy,
  reports, hosting-metrics; objects never '[object Object]',
  Dates ISO in vendor-activation), typed structural req/res +
  unknown body in http-exception-filter, locale-config guards
  boolean instead of `code is string` (negative branch was
  narrowed to never), JSON.parse cast in hosting.module,
  redundant union constituent in vendor-terms-math, useless
  escape in xlsx sheet-name regex, disabled ai-image provider
  returns Promise.reject instead of async-without-await.
  ESLint on all 85 files (4 chunks): exit 0, zero findings.
- Tests: notification-copy + translation-lifecycle +
  vendor-activation + vendor-terms-math + clinic-scheduling +
  locale-config + hosting-metrics 112/112; product-excel +
  ai-image-cloudflare + en-residue-notif-error +
  r4fix-arabic-rejections + report-filters +
  priorities-reports-money + company-notify 102/102; money +
  commission-eligibility + delivery-math + employee-commission
  + free-listings + grant-duration + order-idempotency +
  points-ledger 123/123 (single worker,
  --experimental-vm-modules); tsc full --noEmit exit 0.
  Zero fail.
- Remaining: prettier in 40 large production modules (>400
  lines, up to commerce 17k) + spec files; full lint + gate
  on final merged SHA.

## Batches 13-15 (continuation)
- Prettier phased formatting of large production modules, two
  files per batch, smallest first (40 files >400 lines remained
  after batch 12): batch 13 expansion-center.module.ts (409) +
  people/subscription-math.ts (410); batch 14
  finance/budget-export.ts (411) + coupons/coupons.module.ts
  (414); batch 15 receipt-antifraud.ts (424) +
  whatsapp/whatsapp.module.ts (427). Prettier --check clean on
  all six; eslint exit 0 zero findings on all six. No rule
  relaxed, no eslint-disable, no wholesale reformat.
- Non-prettier findings in the six -> 0: scalar guards in
  expansion-center clean() and budget-export csvCell/xlsx cells
  (objects never '[object Object]'; string/number/bigint/
  boolean preserved), whatsapp embeddedSignupReturn async
  without await -> sync handler.
- Tests: expansion-center + subscription-math 61/61;
  budget-export + coupons 23/23; receipt-antifraud +
  whatsapp-toggle-frontend 39/39; whatsapp.service +
  whatsapp-metrics 28/28 (single worker,
  --experimental-vm-modules); tsc full --noEmit exit 0.
  Zero fail.
- Remaining: prettier in 34 large production modules
  (>400 lines, refund-rules 435 up to commerce 17k) + spec
  files; full lint + gate on final merged SHA.

## Batches 16-18 (continuation)
- Prettier phased formatting of large production modules, two
  files per batch, smallest first (34 files >400 lines remained
  after batch 15): batch 16 refund-rules.ts (435) +
  recurring/recurring.service.ts (438); batch 17
  reviews/reviews.module.ts (488) + scale/queue.ts (494);
  batch 18 backup/backup-math.ts (503) +
  finance/finance-buckets.ts (523). Prettier --check clean on
  all six; eslint exit 0 zero findings on all six. No rule
  relaxed, no eslint-disable, no wholesale reformat.
- Non-prettier findings in the six -> 0: reviews notify()
  customerId/orderId/bookingId String(unknown) replaced with
  scalarIdText guard (same as catalog; objects never
  '[object Object]' in a comparison or push tag).
- Tests: refund-rules + recurring.service + recurring-schedule
  75/75; reviews-recompute + phase3-team-c-scale 25/25;
  backup-math + finance-buckets 72/72 (single worker,
  --experimental-vm-modules); tsc full --noEmit exit 0.
  Zero fail.
- Remaining: prettier in 28 large production modules
  (>400 lines, mail/mailer.service 536 up to commerce 17k) +
  spec files; full lint + gate on final merged SHA.

## Batches 19-21 (continuation)
- Prettier phased formatting of large production modules, two
  files per batch, smallest first (28 files >400 lines remained
  after batch 18): batch 19 mail/mailer.service.ts (536) +
  finance/budget-receivables.ts (538); batch 20 http-cache.ts
  (595) + observability.ts (614); batch 21 delivery-math.ts
  (618) + role-permissions.ts (618). All six were pure
  prettier findings (28/91/29/111/46/142), zero non-prettier
  findings before or after; prettier --check clean and eslint
  exit 0 zero findings on all six. No rule relaxed, no
  eslint-disable, no wholesale reformat.
- Tests: mailer.service + budget-receivables +
  budget-receivables-notifications 48/48; http-cache +
  observability + phase6-observability 33/33; delivery-math +
  role-permissions + global-roles-permissions 107/107 (single
  worker, --experimental-vm-modules); tsc full --noEmit exit 0.
  Zero fail.
- Remaining: 22 unformatted non-spec production files
  (subscription-scheduler.service, content-i18n, common, rbac,
  main, seed, entities, product-excel + large modules up to
  commerce) + spec files; full lint + gate on final merged SHA.

## Batches 22-24 (continuation)
- Prettier phased formatting, two files per batch, smallest first
  (22 unformatted non-spec production files remained after batch
  21): batch 22 people/subscription-scheduler.service.ts (627) +
  content-i18n.ts (692); batch 23 common.ts (731) +
  jobs/jobs.module.ts (756); batch 24 catalog/product-excel.ts
  (770) + service-requests/service-requests.module.ts (844).
  Prettier --check clean and eslint exit 0 zero findings on all
  six. No rule relaxed, no eslint-disable, no wholesale reformat.
- Non-prettier findings in the six -> 0: subscription-scheduler
  ds.query/runner.query typed rows (owners/dup/advisory lock);
  content-i18n slot sentinels built via String.fromCharCode +
  RegExp (no control-char regex literals, same semantics) and
  scalarText guard for old-row values; common Arabic-letter check
  as exact codepoint ranges (no misleading character class, same
  ranges incl. diacritics); jobs + service-requests scalarIdText
  for customer/order/booking ids and typed ds.query rows;
  product-excel BOM as \uFEFF escape (no irregular whitespace).
- Pre-existing failure fixed: content-i18n.spec string assertions
  on banners/jobs source broke when those modules were formatted
  in earlier batches; assertions now whitespace-insensitive
  regex, same fields verified.
- Tests: content-i18n + subscription-scheduler 26/26;
  r61-register-phone + notification-copy + content-i18n 80/80;
  product-excel + notification-copy + content-i18n 62/62 (single
  worker, --experimental-vm-modules); tsc full --noEmit exit 0.
  Zero fail.
- Remaining: 16 unformatted non-spec production files (main,
  backup.service, uploads, seed, card-gateway, push, reset,
  rbac, auth, entities, admin, ops, catalog, finance, people,
  commerce) + spec files; full lint + gate on final merged SHA.

## Batches 25-27 (continuation)
- Prettier phased formatting, two files per batch, smallest first
  (16 unformatted non-spec production files remained after batch
  24): batch 25 main.ts + backup/backup.service.ts; batch 26
  uploads/uploads.module.ts + seed.ts; batch 27
  card-gateway/card-gateway.module.ts + push/push.module.ts.
  Prettier --check clean (main/uploads needed a second pass to
  stabilise around Arabic string width) and eslint exit 0 zero
  findings on all six. No rule relaxed, no eslint-disable, no
  wholesale reformat.
- Non-prettier findings in batch 25 -> 0: main 80 (pg Client
  typed via BootClient interfaces on the boot-leader pattern,
  NestExpressApplication typing for express set/disable + server
  timeouts, require-await release); backup.service 121 (typed
  query<T> rows for ds/em/runner queries, unknown guards).
  Batches 26-27 were pure prettier findings.
- Tests: backup-math + backup-encryption + backup-automation
  60/60; uploads.service 49/49; card-gateway.service +
  push.service + realtime-backpressure 58/58 (single worker,
  --experimental-vm-modules); tsc full --noEmit exit 0.
  Zero fail.
- Remaining: 10 unformatted non-spec production files (reset,
  rbac, auth, entities, admin, ops, catalog, finance, people,
  commerce) + spec files; full lint + gate on final merged SHA.

## Batches 28-30 (continuation)
- Prettier phased formatting, two files per batch, smallest first
  (10 unformatted non-spec production files remained after batch
  27): batch 28 reset/reset.module.ts + rbac.ts; batch 29
  auth/auth.module.ts + entities.ts; batch 30
  admin/admin.module.ts + ops/ops.module.ts. Prettier --check
  clean (second pass needed around Arabic string width) and
  eslint exit 0 zero findings on all six. No rule relaxed, no
  eslint-disable, no wholesale reformat.
- Non-prettier findings -> 0: reset replay status typed
  HttpStatus and getStatus compared via Number(HttpStatus...);
  rbac scopeVendorId let -> const; entities unknown payment
  mode stringified via scalar typeof guard (no [object Object]);
  ops bannedSiblingIds let -> const. Auth/admin were pure
  prettier findings.
- Tests: rbac + reset-modes + reset/no-caller 26/26;
  logout + continuous-session 27/27; vendor-payment-methods
  19/19; admin activation + activation-method +
  display-audit-server 18/18 (single worker,
  --experimental-vm-modules); tsc full --noEmit exit 0.
  Zero fail.
- Remaining: 4 unformatted non-spec production files (catalog,
  finance, people, commerce) + spec files; full lint + gate on
  final merged SHA.

## Batches 31-32 (continuation, last production files)
- Prettier phased formatting, two files per batch, smallest first
  (4 unformatted non-spec production files remained after batch
  30): batch 31 catalog/catalog.module.ts +
  finance/finance.module.ts; batch 32 people/people.module.ts +
  commerce/commerce.module.ts. Prettier --check clean (second
  pass needed around Arabic string width) and eslint exit 0 zero
  findings on all four. No rule relaxed, no eslint-disable, no
  wholesale reformat.
- Non-prettier findings -> 0: finance var bookingList -> typed
  let declared before the branches, expenseId scalar typeof
  guard (no [object Object]), query stub returns
  Promise.resolve instead of async-without-await, typed
  information_schema query rows; commerce await removed from
  synchronous presentOrder/presentBooking spreads,
  legacyOpenMatch synchronous with legacyMatch typed
  boolean | Promise<boolean>, checkReceiptPayee synchronous
  (await removed at both callers); people let s -> const.
- Source pins made whitespace-insensitive in
  priorities-reports-money.spec (admin/finance formatting broke
  3 pins, same fields verified).
- Tests: catalog/finance affected 88/88 (payment-details,
  product-excel, expenses, budget-receivables,
  money-reports-fix, priorities-reports-money, report-filters);
  people/commerce affected 205/205 (money-refund-wallet,
  vendor-payment-policy, order-idempotency, receipt-antifraud,
  subscription-math, vendor-dues-payment, vendor-activation,
  display-audit-orders) (single worker,
  --experimental-vm-modules); tsc full --noEmit exit 0.
  Zero fail.
- Remaining: 0 unformatted non-spec production files (prettier
  --check over all of src excluding *.spec.ts: clean) + spec
  files; full lint + gate on final merged SHA.

## Batches 33-35 (spec files, continuation)
- Spec phased formatting, smallest first, 30 files per batch
  (326 unformatted spec files measured after batch 32):
  batch 33 smallest 30 (<=52 lines), batch 34 next 30
  (52-73 lines), batch 35 next 30 (74-86 lines). Prettier
  --check clean and eslint exit 0 zero findings on all 90.
  No rule relaxed, no eslint-disable added, no any.
- Non-prettier findings -> 0: batch 33 85 (typed vm sandboxes,
  restore-tool require casts, scalar esc guard, observability
  req/res, offline Function constructor typed, full
  OptionToggleRow); batch 34 108 (typed mocks/repos/sandboxes,
  Promise.resolve instead of async-without-await, courier
  statement input type, redundant assertions dropped);
  batch 35 190 (expansion-center 98 typed mocks/AuthedUser/
  StatusView, offline-finance/perm-owner-only/rbac typed,
  counts-audit/i18n/perf-pagination typed sandboxes).
- Source pins made whitespace-insensitive where production
  formatting (batches 28-32) broke them, same fields/guards
  verified (display-audit-server, prio-reports,
  reports-money-wallet-verify, global-gap-p0,
  product-quantity, place-name-en, counts-audit-redaction,
  offline-finance-idem-scope); F32 pin narrowed to the dead
  rejected filter/tab (cancelled/rejected fee label stays).
- Tests: batch 33 133/133, batch 34 158/158, batch 35
  227/227 (single worker, --experimental-vm-modules);
  tsc full --noEmit exit 0. Zero fail.
- Remaining: 236 unformatted spec files; full lint + gate
  on final merged SHA.

## Batches 36-38 (spec files, continuation)
- Spec phased formatting, smallest first, 30 files per batch
  (236 unformatted spec files measured after batch 35):
  batch 36 next 30 (87-109 lines), batch 37 next 30
  (109-131 lines), batch 38 next 30 (131-162 lines),
  run in parallel on separate branches and merged.
  Prettier --check clean and eslint exit 0 zero findings
  on all 90. No rule relaxed, no eslint-disable, no any
  (pre-existing disables removed via typed vm sandboxes).
- Non-prettier findings -> 0: batch 36 280, batch 37 410,
  batch 38 854 (typed mocks/guards/sandboxes,
  Promise.resolve instead of async-without-await,
  redundant assertions dropped).
- Stale source pins broken by earlier production
  formatting updated whitespace-insensitively, same
  fields/guards verified (product-rules-audit,
  clinic-emergency-wiring, split-online, phase2,
  commerce/main/catalog pins).
- Tests: batch 36 302/302, batch 37 295/295,
  batch 38 291/291 (single worker,
  --experimental-vm-modules); tsc full --noEmit exit 0
  after merge. Zero fail.
- Remaining: 146 unformatted spec files; full lint +
  gate on final merged SHA.

## Batches 39-41 (spec files, continuation)
- Spec phased formatting, smallest first, 30 files per batch
  (146 unformatted spec files measured after batch 38):
  batch 39 next 30 (162-188 lines), batch 40 next 30
  (191-229 lines), batch 41 next 30 (230-279 lines),
  run in parallel on separate branches and merged.
  Prettier --check clean and eslint exit 0 zero findings
  on all 90. No rule relaxed, no eslint-disable added,
  no any (pre-existing disables removed via typed vm
  sandboxes / createRequire).
- Non-prettier findings -> 0: batch 39 2028 total
  findings, batch 40 2367, batch 41 3672 (typed
  mocks/guards/sandboxes, Promise.resolve/reject instead
  of async-without-await, redundant assertions dropped).
- Stale source pins broken by earlier production
  formatting updated whitespace-insensitively, same
  fields/guards verified.
- Pre-existing rtl-i18n Fusha failure fixed in the UI
  text itself (Egyptian wording, no rule relaxed):
  subscription-suspended notice and cash-payment
  advance-payment lines; display-audit-money pin
  updated to the new wording. rtl-i18n +
  display-audit-money + design216-tracking 45/45,
  i18n-gap-audit + en-residue-allscreens 26/26.
- Tests: batch 39 324 pass + 7 todo (1 pre-existing
  rtl-i18n fail, fixed above), batch 40 424/424,
  batch 41 419/419 (single worker,
  --experimental-vm-modules); tsc full --noEmit exit 0
  after merge. Zero fail remaining.
- Remaining: 56 unformatted spec files; full lint +
  gate on final merged SHA.

## Batches 42-43 (spec files, final)
- Spec phased formatting, smallest first (56 unformatted spec
  files remained after batch 41): batch 42 next 30 (281-383
  lines), batch 43 final 26 (386-810 lines), run in parallel
  on separate branches from ea27427 and merged. Prettier
  --check clean over ALL src/**/*.spec.ts and eslint exit 0
  zero findings on all 56. No rule relaxed, no eslint-disable
  added (2 pre-existing removed via typed solutions), no any.
- Non-prettier findings -> 0: batch 42 4810 total findings,
  batch 43 5835 (typed mocks/guards/sandboxes, vm instead of
  new Function, createRequire typed interfaces,
  Promise.resolve/reject instead of async-without-await,
  redundant assertions dropped).
- Three pre-existing failures on ea27427 fixed without
  weakening: r4-frontend-arabic audit-code extraction now
  catches multi-line ternaries split by production formatting
  (10 real codes; recount 272, all Arabic-labelled, pin was
  270); vendor-team-windows accepts teamMembershipActive
  (the rbac helper commission-freeze decides with, delegating
  to teamRowEffectiveActive); r4fix-arabic-rejections log-line
  exemption tracks multi-line console calls by paren depth
  (raw .message in responses still an offender).
- Tests: merged 56/56 suites, 1493/1493 (single worker,
  --experimental-vm-modules); tsc full --noEmit exit 0.
  Zero fail.
- Remaining: 0 unformatted spec files; full lint + gate on
  final merged SHA.
