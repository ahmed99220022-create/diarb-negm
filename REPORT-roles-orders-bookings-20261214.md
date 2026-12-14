# Audit: roles / orders / bookings workflow sequence — all sections (2026-12-14)

Base: candidate `63a3840` (`integrate/phase4-d1-d5-20261214`).
Branch: `audit-roles-orders-bookings-20261214` (local only — no push, no prod, no purchase; session cap untouched/unset).

## Scope audited

Roles: guest, customer, vendor owner, vendor team member (per-vendor permissions),
platform employee (custom role + scope), courier, delivery-company owner, platform owner/admin.
Sections (19 slugs in `vendor-titles.ts`): order sections (restaurants, fashion, mobiles,
pharmacies, supermarkets, shops), booking sections (sports, doctors, events, outings,
education, home-services, transport, restaurants tables, cars-rental), no-payment sections
(real-estate viewing, jobs, government, classifieds, news, cars used/new/workshop).
Workflows: order PATCH status, receipt confirm/reject, cancel/reject/refund, partial offer,
delivery pool→accept→picked_up→on_way→code→delivered, group delivery, booking
create→receipt→confirm→reschedule→complete/cancel/expire, viewing, service-requests,
job applications.

Already correct (verified in code, not changed): delivery stages are strictly sequential
with atomic claims; viewing and service-requests have explicit transition maps; booking
complete/cancel/reschedule are state-guarded with conditional claims; cancelled/delivered
orders are terminal; receipt gate blocks forward moves on unpaid online orders; cancel
after preparing is blocked and paid cancels create refunds.

## Defects found and fixed

1. **Order status PATCH had no sequence map** (`setOrderStatusLocked` accepted any known
   status from any status). Vendor/team could move backwards (`on_way→preparing`,
   `confirmed→new`), escape the payment gate (`awaiting_payment_confirmation→new`), or
   skip confirmation (`new→delivered` — COD delivered with no delivery job and no courier
   fee). Fix: pure `backend/src/order-workflow.ts` `ORDER_TRANSITIONS` enforced in the
   service (Arabic 400). Pinned product skips stay legal (`confirmed→delivered` pickup,
   `confirmed→with_courier`, `new→preparing` one-step accept). Platform owner may still
   force with explicit `{force:true}` — DB-role checked and audit-logged
   (`order.sequence_forced`), same contract as the existing receipt/delivered force.
2. **«مع مسؤول التوصيل»/«في الطريق» without a courier** — the frontend gate (QA-fix C06)
   was the only guard; the server accepted `with_courier`/`on_way` for pickup orders or
   pool jobs nobody accepted. Fix: server requires a delivery job with an assigned courier
   in `accepted|picked_up|on_way` for `with_courier`, and `picked_up|on_way` for `on_way`
   (owner-force excepted).
3. **Group delivery resurrected cancelled/unpaid members** — vendor PATCH `delivered` and
   customer delivery-code confirmation flipped *every* `groupOrderIds` member to
   `delivered`, including a cancelled (refunded) or still-awaiting-payment sibling left in
   the group list, erasing its cancellation from reports and notifying it as delivered.
   Fix: only live `confirmed|preparing|with_courier|on_way` members flip/notify
   (`groupOrderDeliveredEligible`).
4. **Booking complete rejected the team member the UI shows it to** — frontend
   «تأكيد الحضور/تم التنفيذ» is gated on `bookings.confirm_payment`, but
   `completeBooking` allowed only vendor owner/admin, so reception staff could confirm
   payment, cancel and reschedule a booking but never close it. Fix: same actor rule as
   booking payment confirmation (`receiptActorKind(..., 'bookings.confirm_payment')` —
   owner, admin, vendor team or scoped platform employee with that explicit permission);
   frozen-activity rule and audit (`viaTeamMember`) preserved.

## Tests

- New unit suite `backend/src/order-workflow.spec.ts` (transition map incl. pinned skips,
  courier-stage gate, group-delivered eligibility).
- `jest src/order-workflow.spec.ts src/booking-capacity.spec.ts src/category-gates.spec.ts
  src/role-permissions.spec.ts` — 4 suites, 76 tests PASS.
- `jest src/commerce/ src/order-chat.spec.ts src/delivery-code.spec.ts
  src/booking-contact.spec.ts` — 7 suites, 78 tests PASS.
- `tsc --noEmit -p tsconfig.build.json` — clean. (`tsconfig.json` has pre-existing
  spec-only errors on the base candidate, untouched.)
- NOT TESTED: live e2e against Postgres (no throwaway PG stood up for this audit;
  existing e2e pins for the preserved skips are `finish-notifs` confirmed→delivered and
  `w1-audit` confirmed→with_courier after courier accept). Recommend running
  `finish-notifs`, `w1-audit`, `audit-finance-deep`, `role-audit-fix-patchcancel` e2e on
  this branch before merge.

## Notes / not changed

- `no_show` booking status has no setter anywhere (dead state; finance buckets treat it
  as cancelled). Left as-is — adding a no-show action is a product decision.
- Job-application status can move accepted↔rejected↔review freely by the employer;
  treated as employer correction, not a sequence defect.
- Frontend direct-change dropdowns still offer backwards options; the server now rejects
  them with a clear Arabic message (toast). Trimming the dropdown is optional UI polish.
