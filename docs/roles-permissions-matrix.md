# Roles & Permissions Matrix — Diarb Negm

ChatGPT roles plan, approved by Ahmed 2026-12-15. This file is the
human-readable matrix; the server truth is `backend/src/rbac.ts`
(guard + `effectivePermissions`, resolved from the DB per request),
`backend/src/role-permissions.ts` (templates + grantable whitelist)
and `backend/src/option-toggles.ts` (the ONE timed enable/disable
registry; platform feature switches live in `owner-options.ts`).

## The 8 principal roles

| Role | How it exists today | Template |
|---|---|---|
| Platform Super Admin (مالك المنصة) | `users.role='admin'` → `*` | — |
| Platform Operations Manager | owner-assigned custom role | `role-operations-manager` |
| Platform Finance Manager | owner-assigned custom role | `role-finance-manager` |
| Vendor Owner (صاحب النشاط) | owns ≥1 approved activity (multi-activity, one section each) | vendor base |
| Vendor Manager (مدير النشاط) | vendor team row `role=manager` | `manager` |
| Employee (موظف) | platform custom role **or** vendor/company team row | see templates |
| Customer (عميل) | base capacity of every account | customer base |
| Courier (مسؤول توصيل) | approved courier record, company or حر | courier base |

Capacities are non-exclusive: one account (one email = one account)
can be customer + vendor + courier at once; a custom staff role
replaces the customer base but earned vendor/courier capacities union.

## Platform presets (separation of duties)

- **Operations Manager**: approve/manage vendors & couriers, categories,
  tickets/tasks/ops, ads, badges, user reports, read orders/bookings.
  No money: no `admin.reports`, `refunds.execute`, budget, expenses,
  wallet, or subscription management.
- **Finance Manager**: `admin.reports`, subscriptions, refunds
  (incl. execute), wallet/payments read, budget, expenses, settlements
  and receipts read, employee-commission read. No vendor/courier
  approval, no categories/employees/tickets management.
- Existing presets stay: `role-content`, `role-accountant` (read-only
  finance), `role-support`, `vendor_receptionist` (read-only).
- No preset holds `admin.users/roles/config/reset/backup`, any
  `*.delete`, or a permission-granting power.

## Employee templates (vendor/company team)

`manager`, `supervisor`, `sales`, `receptionist`, `cashier`,
`accountant`, `staff` — defined in `EMPLOYEE_ROLE_TEMPLATES`.
Inviting with a role and **no** `permissions` field applies the
template; an explicit list (including `[]`) is the owner's exact
choice. Every template code is inside the team-grantable set
(vendor/courier base minus admin-only); none carries
`vendor_team.manage` or `vendors.update_own`. Cashier confirms
receipts; the activity accountant only reads money (separation).

## Hard rules (enforced server-side)

1. **No cross-vendor access** — scoped staff (`scopeVendorId`) are
   confined to their activity by the guard (row-vendor resolution,
   platform-only codes denied); team grants are per-activity rows.
2. **No self-approval of sensitive financial requests** —
   `assertNotSelfDealing`: a delegate never decides his own refund,
   commission, subscription/commission receipt, cash-paid marking,
   settlement (creator four-eyes + vendor owner), vendor terms,
   courier status, report, or password reset. The platform owner is
   the principal and is exempt. Nobody confirms his own order/booking
   receipt either.
3. **No changing own permissions** — granting/editing/revoking
   permissions is activity-owner-only (vendor/company) or
   platform-owner-only (platform staff), whatever codes the employee
   holds. Hierarchy protection (`assertCanActOnUser`/`isManagerOf`)
   also blocks acting on a manager or a higher-privilege account.
4. **No deleting/editing completed financial transactions** — paid
   settlements, wallet-ledger and audit rows are never deleted by
   delegated paths; corrections are new reversing/settlement entries
   (refund ledger debits, cash-payout entries), not edits.
5. **Suspending a user revokes sessions** — account suspend/ban and
   employee suspend/terminate revoke all sessions + bump
   `tokenVersion` immediately; reactivation never resurrects them.
   Removing/deactivating a team member only ends that activity's
   grant (the person stays a customer) and forces stream resync.

## Timed enable/disable (Ahmed: every option, for a duration too)

ONE registry: `option_toggles` (`backend/src/option-toggles.ts`),
one row per (permission code, scope global|vendor|user|employee,
scopeId) with lazy exact auto-revert at `expiresAt`. Hierarchy
global > vendor > employee/user with veto semantics: any explicit
disable vetoes; a vendor/employee enable is a timed team grant
(team-grantable codes only, activity-owner-only); a global/user
enable never manufactures a permission. Enforced in
`effectivePermissions` (global/user/vendor veto), the guard's team
path and service-direct team checks (`teamOptionEnabled`), layered
under team permission windows and grant-duration expiry (a window
deny or expired membership wins over a toggle enable). The owner's
`*` is never vetoed. Routes: `GET/PUT/DELETE /admin/option-toggles`
(owner-only) and `/vendors/:vendorId/employee-options` (activity
owner, own employees only). The earlier AppConfig timed-options
registry and the prio feature_toggles table were dropped in
unification as duplicate registries; platform feature switches
(orders/bookings/payment methods/news/registration) stay in
owner-options with their own keys and admin screen.
- `GET /admin/role-templates` returns the 8 principal roles and all
  templates for the panel to render from server truth.

## Settled product rules preserved

19 sections (18 guest-visible), payment methods cash/wallet/InstaPay/
bank only (never Fawry), vendor decides payment terms, refunds only
of amounts actually paid, profession+gender titles, no
account-deletion button, one email = one account, session cap unset
and idle logout off.
