# R24 Y1 — Frontend follow-up spec (owner half of the 7-day window fix)

Owner: round coordinator → frontend agent. Backend half is DONE in this
worktree (branch `r24-backend`, backend only): `bookingsCounts.windows`
now buckets bookings by CREATION day and `revenueReport.acc.week` now uses
the same 7-Cairo-calendar-days rule. This spec is the remaining frontend
half. Do NOT deploy Y1 as fixed until BOTH halves are live.

## Live symptom (2026-12-01, verified twice)

Admin stats tab («الإحصاءات», `adminStats()` / `statsAgg()`):
owner cards `0/5/0/5/0/0`, accountant `0/4/0/4/0/0`
(طلبات اليوم / طلبات آخر 7 أيام / حجوزات اليوم / حجوزات آخر 7 أيام /
استردادات اليوم / استردادات كل الفترة). The per-section table total also
read 5 (owner) vs 4 (accountant). Live lists at the time: 5 bookings,
5 orders of which 1 cancelled.

## Root causes (decoded from the live numbers, not guessed)

Numbering is base36 `Date.now()`: `DN-MX22B4JM-BM0R` was created
2026-11-29 18:37 Cairo, `BK-MX24JDYP-7ZVQ` 2026-11-29 19:39 Cairo
(slot 2026-12-09 17:00, ملعب النجوم الخماسي — a field booking).

1. **Bookings — bucketing key.** The server `windows` bucketed bookings by
   SLOT date (`b.date`); the owner dashboard buckets by CREATION instant
   (`recMs` from `x.ts`). BK was made 29 Nov for a 9 Dec slot: the owner
   counted it in the week, the accountant did not. → Bookings 5 vs 4.
   **Backend fix (done):** `windows` now buckets bookings by creation day
   (`dayStr(createdAt)`). No frontend change needed for this half.
2. **Orders — cancelled handling.** The owner path counts cancelled orders:
   `w19Agg.week.orders = count(S.orders, isWeek)` and
   `w19Agg.month.orders = S.orders.length` have NO cancelled exclusion,
   while the server excludes cancelled everywhere. The cancelled
   `DN-MX22B4JM-BM0R` (created 29 Nov, in-window) made the owner read 5
   orders where the accountant read 4. → Orders 5 vs 4.
   **Frontend fix (this spec):** the owner must stop counting cancelled
   orders.
3. **Window shape.** The server had TWO week rules: `windows.week` = 7 Cairo
   calendar days, `revenueReport.acc.week` = rolling now−7d instant.
   **Backend fix (done):** both are now 7 Cairo calendar days incl. today.
   The owner path still uses a rolling 168h window (`weekStartMs =
   nowMs - 7*24*60*60*1000` in `statsAgg()`). It must move to the same
   rule, or (better) stop computing locally — see below.

## Agreed definition (the contract both dashboards must implement)

- `today` = current Cairo calendar day.
- `week` = the last 7 Cairo calendar days including today.
- `all` = everything.
- Bucket by CREATION day for both orders and bookings.
- Cancelled rows excluded everywhere (orders AND bookings, all windows).

## Required frontend change (file: `frontend/index.html`, function `statsAgg()`)

Preferred implementation — **one computation, server-side.** Extend the
existing R23 non-owner override to the owner as well: when `W4.reports`
(`GET /admin/reports/bookings-counts`) is loaded and has `windows`, use
`windows.today / week / all` for `orders`, `bookings`, `sections` and
`refunds` for EVERY role, not only when `!w4IsOwner()`. The revenue cards
already prefer `W4.reportsRevenue` the same way, so this mirrors an
existing pattern. Concretely:

- Change the guard `if (typeof w4IsOwner === 'function' && !w4IsOwner())`
  around the `w23Win` override so the override applies whenever windows
  exist (owner included). Keep the `'…'` fallback while the report has
  not loaded yet (`W4.reportsLoaded` false) or windows are absent (old
  server) — do NOT fall back to local-mirror numbers for the week/today
  columns once the server data is available.
- While the report is loading, the local-mirror fallback must ALSO stop
  counting cancelled orders: exclude cancelled from `count(S.orders, …)`
  and from `S.orders.length` (month). Local order mirrors carry
  `status` via `W3_ORDER_STATUS[o.status]` — check what that maps
  server `'cancelled'` to and exclude that value plus `'cancelled'` /
  `'ملغاة'` / `'rejected'`, mirroring the `secCount` exclusion used for
  bookings. Do the same for the local week window if the fallback is
  kept: bucket by Cairo calendar day, not the rolling 168h instant
  (the footnote in `adminStats` already documents the columns as
  «من الآن ناقص 7 أيام حتى الآن» — update that footnote to the agreed
  calendar-day rule so the UI stops documenting the wrong window).
- The per-section table total row reads `a.week.bookings` — it follows
  automatically once the override applies. No separate change there.
- Do NOT change the revenue cards' data source (`rev` =
  `W4.reportsRevenue`): they already read the server `acc` windows,
  whose week rule the backend just unified.

## Verification (live, after BOTH halves deploy)

1. Owner session → admin stats tab; accountant session → same tab.
   Every cell of the «الطلبات والحجوزات» cards and of the
   «حجوزات كل قسم على حدة» table (today / last-7-days / all columns,
   all five section rows + total row) must be IDENTICAL between the two
   roles, across two loads.
2. Cross-check against the live lists at check time (orders/bookings
   lists, NOT seed figures): with the 2026-12-01 live shape the week
   must read orders 4 (the cancelled order excluded) and bookings 5
   (BK, created 29 Nov, now inside the creation-day week); today 0/0;
   all orders 4, all bookings 5. If live data has changed since, derive
   the expectations from the lists at check time — do not hard-code
   these numbers.
3. The R23 `windows.today == from=to=today filtered windows.all`
   invariant is RETIRED (it encoded slot-date bucketing). The live
   check must not expect it: a from=to=today report now counts «slots
   today», the today column counts «made today».

## Out of scope / known remaining divergence

- `GET /admin/reports/bookings-counts.csv` («اليوم» summary) still uses a
  from=to=today filtered call's `totals` — i.e. slot-date «scheduled
  today», not creation-day «made today». It is internally consistent
  (an export of the slot-date report), but it is a second «today»
  definition. Left untouched deliberately; flag to the coordinator if
  the CSV summary should move to `windows.today`.
- Lesson-type bookings never enter the owner's local mirrors
  (`w3MirrorBooking` returns null for `lesson`) — irrelevant once the
  owner reads server windows, but the local fallback (if kept) still
  undercounts lessons. Another reason to prefer the server-windows
  override over patching the fallback.
