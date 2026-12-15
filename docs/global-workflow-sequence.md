# Workflow sequence, state machines & global foundations

Local-only foundations (2026-12-15, Ahmed-approved ChatGPT plan).
Nothing here activates a paid/global feature: every flag defaults
OFF and today's Egypt/EGP/Arabic/Africa-Cairo behaviour is unchanged.

## What already existed (kept, not replaced)

- Order transition map server-enforced (`order-workflow.ts`),
  booking rules, courier stages accept → received → on way →
  delivered, service-request transitions, vendor approval/terms
  activation flow (`vendor-activation.ts`), multi-activity vendors.
- Idempotency: unique `(userId, key)` orders/bookings,
  `payment_confirmations` unique `(kind, key)`, offline queue
  allowlist + persisted keys + encrypted-at-rest queue bodies;
  queued ops show as pending, never completed.
- Arabic per-field validation messages (`validation-ar.ts`),
  input limits, timestamptz UTC storage, Africa/Cairo display,
  Egyptian phone canonicalisation, notifications to everyone
  concerned.

## Added in this slice

1. **Shared status engine** (`backend/src/workflow/status-engine.ts`)
   — one canonical vocabulary (Draft → Pending → Confirmed →
   Assigned → In progress → On hold → Awaiting review →
   Completed/Cancelled/Rejected/Disputed) mapped from every
   domain's stored statuses. Domain maps stay authoritative and
   stricter; unknown statuses map to `null`, never a guess.
2. **Employee lifecycle** — Invited → Pending verification →
   Active → Suspended / On leave / Terminated, derived from the
   invitation/team/employee rows, safety-first precedence, only
   Active carries powers. `on_leave` is a real stored status
   (all existing gates check `=== 'active'`, so it fails closed).
   Terminated is terminal: re-hire is an explicit new
   record/invitation + role assignment; flipping a terminated
   record back to active now returns 409.
3. **Vendor onboarding readiness**
   (`backend/src/workflow/onboarding-readiness.ts`,
   `GET /vendors/:id/readiness`, vendor owner or platform owner
   only) — ordered checklist account → business type → business
   info → configuration → verification → first branch → services
   → operations → invite employees → readiness → activate,
   computed server-side from real rows with Arabic blockers and
   the next step. Advisory only: owner approval, terms and
   powers are untouched; `isLive` reflects, never grants.
4. **Global locale foundations**
   (`backend/src/global/locale-config.ts`) — supported-country
   table (ISO 3166 alpha-2, dial code, currency, IANA zone),
   ISO 4217 minor-unit exponents (EGP 2, KWD 3, JPY 0),
   BCP-47 language validation, IANA timezone validation,
   E.164 phone canonicalisation, UTC-instant display per zone,
   branch-locale inheritance. Flags `GLOBAL_MULTI_COUNTRY_ENABLED`,
   `GLOBAL_MULTI_CURRENCY_ENABLED`, `GLOBAL_MULTI_LANGUAGE_ENABLED`,
   `GLOBAL_MULTI_BRANCH_ENABLED` default OFF; a foreign
   country/currency/language set while its flag is off warns and
   the Egyptian default stands. P2 seams
   (`GLOBAL_AI_FORECASTING_ENABLED`, `GLOBAL_AUTOMATION_ENABLED`,
   `GLOBAL_LOYALTY_ENABLED`) exist with no production caller and
   warn if switched on.
5. **Offline denylist** (frontend queue gate) — refunds, payouts,
   wallet moves, permission/role changes, approvals, terms,
   activation and status flips never queue offline, checked
   before the allowlist so a future allowlist widening cannot
   reintroduce them.

## Priorities

- P0 (auth/onboarding/employees/permissions/branches/services/
  orders/approvals/reports/wallet/notifications/audit/
  localisation/error-prevention): covered by existing systems +
  items 1–5 above. Multi-branch is foundation-only (first branch
  = activity location) until its flag + table land.
- P1 (shifts/attendance, booking calendar, customer app, courier,
  exports): existing booking calendar/courier/exports stay;
  shifts/attendance not built in this slice.
- P2 (AI/forecasting/automation/loyalty): config seams OFF only.

## Residuals

- Offline queue still allows the settled idempotent cash-payment
  recordings (subscription/commission/delivery-company
  mark-cash-paid) — inbound recordings with server dedupe, not
  refunds/payouts; removing them is a product decision.
- Readiness endpoint has no frontend screen yet; the wizard can
  consume `nextStepKey`/`blockersAr` when wired.
- Global config is not yet consumed by money/report paths
  (EGP/piasters and Africa/Cairo remain hard product rules);
  consumption is the separately-approved activation step.
