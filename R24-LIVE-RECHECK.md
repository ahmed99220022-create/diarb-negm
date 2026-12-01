# Round 24 — clean live re-check procedures (Y1 + Y5)

For the round coordinator. Run AFTER the R24 backend deploys (Y1 also
needs the frontend half from `R24-Y1-FRONTEND-SPEC.md` — do not run the
Y1 procedure on the backend alone: the owner half of the fix is the
frontend owner path, and the owner numbers will still read 5 until it
lands). Baseline first, every time: users 11, activities 41, orders 5,
bookings 5 (2026-12-01 shape) — re-derive from the live lists at check
time; NEVER import local-seed figures as live expectations. Ahmed's live
data is never touched: account «ششش ششش» (aaa@aaa.com), order
DN-MX22B4JM-BM0R, booking BK-MX24JDYP-7ZVQ, ticket TK-MX23QMRU-PWRN,
business «عربيات», account «مسؤول توصيل».

## Y1 — 7-day window (owner vs accountant must agree exactly)

Agreed definition: today = current Cairo calendar day; week = last 7
Cairo calendar days incl. today; bucket by CREATION day for orders AND
bookings; cancelled excluded everywhere.

1. Owner session → لوحة التحكم → تبويب الإحصاءات/التقارير
   (`adminStats`). Record: the «الطلبات والحجوزات» cards (today/week)
   and the «حجوزات كل قسم على حدة» table — ALL cells (today / last-7-days
   / all × ملاعب / طاولات / خدمات / أطباء / صيدلية + total row).
2. Accountant session → same tab. Record the same cells.
3. Assert: every cell IDENTICAL between owner and accountant, across
   TWO loads (reload the tab between loads; numbers must not drift).
4. Cross-check against the live lists at check time (orders list +
   bookings list, and `GET /admin/reports/bookings-counts` windows as
   owner): with the 2026-12-01 live shape the week must read orders 4
   (the cancelled DN-MX22B4JM-BM0R excluded) and bookings 5 (BK-MX24JDYP-
   7ZVQ, created 29 Nov, now inside the creation-day week); today 0/0;
   all orders 4, all bookings 5. If live data changed since, derive the
   expectations from the lists — do not hard-code these numbers.
5. Revenue cards: owner vs accountant «إيرادات آخر 7 أيام» must also
   match (backend unified `acc.week` to the same calendar-day rule).
6. Do NOT expect the retired R23 invariant: a from=to=today report now
   counts «slots today», the today column counts «made today» — they
   differ whenever a booking made today has a non-today slot.

## Y5 — delete-merchant product purge (pure in-app navigation, no reload)

Goal: prove a deleted merchant's product disappears from home
«الأكثر طلبًا» with NO page reload and NO browser back/forward — the
R23 proof was weakened by accidental back/forward navigation. One guest
tab is the observation tab; a second tab does the owner work. Never
touch the observation tab except by in-app clicks.

1. OBSERVATION TAB (guest/logged-out session): open the home page.
   Record the «الأكثر طلبًا» count and item names (baseline, e.g. 8
   items). Open a section page (e.g. the supermarket/restaurant section)
   via its in-app link; record its count. Use the in-app search box for
   a term you will reuse later; record the result count.
2. OWNER TAB (separate tab, owner login): register a fresh test merchant
   (fresh @test.example account, on-screen activation code), create ONE
   product with a unique name (e.g. «منتج اختبار جولة 24 — <HHMM>»,
   price 25 EGP, stock 10), approve it as owner (100 EGP/mo, 10% —
   same terms as the R23 check). Do NOT touch the observation tab.
3. OBSERVATION TAB — pure in-app navigation only: click the logo/home
   link (in-app). The new product MUST appear in «الأكثر طلبًا»
   (count baseline+1, unique name visible). Click into its section page
   (in-app link) — count baseline+1. In-app search for the unique name
   — finds it. This proves the product is served. (If it does not
   appear, stop: the setup is wrong, not the purge.)
4. OWNER TAB: delete the merchant (owner → businesses → delete the test
   merchant, confirm). Do NOT touch the observation tab.
5. OBSERVATION TAB — pure in-app navigation only, same as step 3: click
   the logo/home link → «الأكثر طلبًا» must NOT contain the product
   (count back to baseline, unique name absent). Click into the section
   page (in-app link) → count back to baseline. In-app search for the
   unique name → no result.
6. INVALIDATION RULE: if at any point the observation tab is reloaded,
   the browser back/forward buttons are used, or the URL bar is used to
   navigate, the proof is VOID — restart from step 1 with a fresh test
   merchant. A reload re-boots the app and re-fetches everything, which
   proves nothing about the no-reload purge.
7. Server-side complement (owner tab, devtools network tab or a direct
   API check): `GET /vendors/:id/products` for the deleted merchant
   returns `[]`; `GET /products/:id` for its product returns 404;
   `GET /products?vendorId=<deleted>` returns no row with that product.
8. Cleanup: confirm live counts are back to baseline (users 11,
   activities 41, orders 5, bookings 5) and that Ahmed's data is
   untouched. The test merchant, its product, and the test account may
   be left deleted; do not delete anything else.
