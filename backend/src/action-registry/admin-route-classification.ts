// Explicit classification of EVERY admin route (Phase 1 gate).
//
// Rule (Hassan, architecture §3.1): no admin route without a registered
// action. Phase 1 migrates five actions; the remaining pre-registry
// admin routes are listed here one by one with their risk class and a
// written justification, so the inventory test can fail on any NEW
// admin route that is neither a registry route nor classified here.
// Adding a route means either registering an action (preferred) or
// adding a justified legacy entry in the same commit — silently
// unclassified admin surface is impossible.
//
// "Admin route" = path under /admin/* OR carrying an admin.* permission.
import type { ActionRisk } from './action-registry';

export interface AdminRouteClassification {
  method: string;
  path: string;
  kind: 'registry' | 'legacy';
  /** Legacy only: risk class the future ActionDef must carry. */
  risk?: ActionRisk;
  justification: string;
}

export const ADMIN_ROUTE_CLASSIFICATION: AdminRouteClassification[] = [
  {
    method: 'GET',
    path: '/admin/actions',
    kind: 'registry',
    justification:
      'Unified registry infrastructure route; the action id in the path resolves to a registered ActionDef and the executor enforces its contract.',
  },
  {
    method: 'POST',
    path: '/admin/actions/:id/execute',
    kind: 'registry',
    justification:
      'Unified registry infrastructure route; the action id in the path resolves to a registered ActionDef and the executor enforces its contract.',
  },
  {
    method: 'POST',
    path: '/admin/actions/:id/preview',
    kind: 'registry',
    justification:
      'Unified registry infrastructure route; the action id in the path resolves to a registered ActionDef and the executor enforces its contract.',
  },
  {
    method: 'GET',
    path: '/admin/audit-log',
    kind: 'legacy',
    risk: 'read',
    justification:
      'Legacy read route predating the registry; existing guard/permission checks unchanged. Migrate as a read action in phase 6 (or earlier if its tab is touched).',
  },
  {
    method: 'GET',
    path: '/admin/backups',
    kind: 'legacy',
    risk: 'read',
    justification:
      'Legacy read route predating the registry; existing guard/permission checks unchanged. Migrate as a read action in phase 6 (or earlier if its tab is touched).',
  },
  {
    method: 'POST',
    path: '/admin/backups',
    kind: 'legacy',
    risk: 'high',
    justification:
      'Legacy high-risk route predating the registry; existing permission + service-layer step-up/audit unchanged. Migrate as a high ActionDef in phase 6 by risk order; no new caller may be added outside the registry.',
  },
  {
    method: 'DELETE',
    path: '/admin/backups/:id',
    kind: 'legacy',
    risk: 'high',
    justification:
      'Legacy high-risk route predating the registry; existing permission + service-layer step-up/audit unchanged. Migrate as a high ActionDef in phase 6 by risk order; no new caller may be added outside the registry.',
  },
  {
    method: 'GET',
    path: '/admin/backups/:id/download',
    kind: 'legacy',
    risk: 'high',
    justification:
      'Legacy high-risk route predating the registry; existing permission + service-layer step-up/audit unchanged. Migrate as a high ActionDef in phase 6 by risk order; no new caller may be added outside the registry.',
  },
  {
    method: 'GET',
    path: '/admin/backups/restore-history',
    kind: 'legacy',
    risk: 'read',
    justification:
      'Legacy read route predating the registry; existing guard/permission checks unchanged. Migrate as a read action in phase 6 (or earlier if its tab is touched).',
  },
  {
    method: 'GET',
    path: '/admin/backups/status',
    kind: 'legacy',
    risk: 'read',
    justification:
      'Legacy read route predating the registry; existing guard/permission checks unchanged. Migrate as a read action in phase 6 (or earlier if its tab is touched).',
  },
  {
    method: 'POST',
    path: '/admin/broadcast',
    kind: 'legacy',
    risk: 'high',
    justification:
      'Legacy high-risk route predating the registry; existing permission + service-layer step-up/audit unchanged. Migrate as a high ActionDef in phase 6 by risk order; no new caller may be added outside the registry.',
  },
  {
    method: 'GET',
    path: '/admin/broadcast/audience',
    kind: 'legacy',
    risk: 'read',
    justification:
      'Legacy read route predating the registry; existing guard/permission checks unchanged. Migrate as a read action in phase 6 (or earlier if its tab is touched).',
  },
  {
    method: 'POST',
    path: '/admin/card-gateway/checkout/:id/reconcile',
    kind: 'legacy',
    risk: 'high',
    justification:
      'Legacy high-risk route predating the registry; existing permission + service-layer step-up/audit unchanged. Migrate as a high ActionDef in phase 6 by risk order; no new caller may be added outside the registry.',
  },
  {
    method: 'POST',
    path: '/admin/card-gateway/checkout/:id/refunds',
    kind: 'legacy',
    risk: 'high',
    justification:
      'Legacy high-risk route predating the registry; existing permission + service-layer step-up/audit unchanged. Migrate as a high ActionDef in phase 6 by risk order; no new caller may be added outside the registry.',
  },
  {
    method: 'POST',
    path: '/admin/card-gateway/credentials',
    kind: 'legacy',
    risk: 'high',
    justification:
      'Legacy high-risk route predating the registry; existing permission + service-layer step-up/audit unchanged. Migrate as a high ActionDef in phase 6 by risk order; no new caller may be added outside the registry.',
  },
  {
    method: 'POST',
    path: '/admin/card-gateway/disable',
    kind: 'legacy',
    risk: 'medium',
    justification:
      'Legacy write route predating the registry; existing permission/audit checks unchanged. Migrate as a medium ActionDef in phase 6; no new caller may be added outside the registry.',
  },
  {
    method: 'POST',
    path: '/admin/card-gateway/enable',
    kind: 'legacy',
    risk: 'high',
    justification:
      'Legacy high-risk route predating the registry; existing permission + service-layer step-up/audit unchanged. Migrate as a high ActionDef in phase 6 by risk order; no new caller may be added outside the registry.',
  },
  {
    method: 'GET',
    path: '/admin/card-gateway/reconciliation',
    kind: 'legacy',
    risk: 'read',
    justification:
      'Legacy read route predating the registry; existing guard/permission checks unchanged. Migrate as a read action in phase 6 (or earlier if its tab is touched).',
  },
  {
    method: 'GET',
    path: '/admin/card-gateway/status',
    kind: 'legacy',
    risk: 'read',
    justification:
      'Legacy read route predating the registry; existing guard/permission checks unchanged. Migrate as a read action in phase 6 (or earlier if its tab is touched).',
  },
  {
    method: 'POST',
    path: '/admin/card-gateway/test-connection',
    kind: 'legacy',
    risk: 'medium',
    justification:
      'Legacy write route predating the registry; existing permission/audit checks unchanged. Migrate as a medium ActionDef in phase 6; no new caller may be added outside the registry.',
  },
  {
    method: 'DELETE',
    path: '/admin/company-tasks/:id',
    kind: 'legacy',
    risk: 'high',
    justification:
      'Legacy high-risk route predating the registry; existing permission + service-layer step-up/audit unchanged. Migrate as a high ActionDef in phase 6 by risk order; no new caller may be added outside the registry.',
  },
  {
    method: 'GET',
    path: '/admin/config',
    kind: 'legacy',
    risk: 'read',
    justification:
      'Legacy read route predating the registry; existing guard/permission checks unchanged. Migrate as a read action in phase 6 (or earlier if its tab is touched).',
  },
  {
    method: 'POST',
    path: '/admin/config',
    kind: 'legacy',
    risk: 'high',
    justification:
      'Legacy high-risk route predating the registry; existing permission + service-layer step-up/audit unchanged. Migrate as a high ActionDef in phase 6 by risk order; no new caller may be added outside the registry.',
  },
  {
    method: 'DELETE',
    path: '/admin/courier-companies/:company',
    kind: 'legacy',
    risk: 'high',
    justification:
      'Legacy high-risk route predating the registry; existing permission + service-layer step-up/audit unchanged. Migrate as a high ActionDef in phase 6 by risk order; no new caller may be added outside the registry.',
  },
  {
    method: 'GET',
    path: '/admin/delivery-companies',
    kind: 'legacy',
    risk: 'read',
    justification:
      'Legacy read route predating the registry; existing guard/permission checks unchanged. Migrate as a read action in phase 6 (or earlier if its tab is touched).',
  },
  {
    method: 'POST',
    path: '/admin/delivery-companies',
    kind: 'legacy',
    risk: 'medium',
    justification:
      'Legacy write route predating the registry; existing permission/audit checks unchanged. Migrate as a medium ActionDef in phase 6; no new caller may be added outside the registry.',
  },
  {
    method: 'DELETE',
    path: '/admin/delivery-companies/:id',
    kind: 'legacy',
    risk: 'high',
    justification:
      'Legacy high-risk route predating the registry; existing permission + service-layer step-up/audit unchanged. Migrate as a high ActionDef in phase 6 by risk order; no new caller may be added outside the registry.',
  },
  {
    method: 'PATCH',
    path: '/admin/delivery-companies/:id',
    kind: 'legacy',
    risk: 'medium',
    justification:
      'Legacy write route predating the registry; existing permission/audit checks unchanged. Migrate as a medium ActionDef in phase 6; no new caller may be added outside the registry.',
  },
  {
    method: 'GET',
    path: '/admin/delivery-companies/:id/billing',
    kind: 'legacy',
    risk: 'read',
    justification:
      'Legacy read route predating the registry; existing guard/permission checks unchanged. Migrate as a read action in phase 6 (or earlier if its tab is touched).',
  },
  {
    method: 'POST',
    path: '/admin/delivery-companies/:id/payments',
    kind: 'legacy',
    risk: 'high',
    justification:
      'Legacy high-risk route predating the registry; existing permission + service-layer step-up/audit unchanged. Migrate as a high ActionDef in phase 6 by risk order; no new caller may be added outside the registry.',
  },
  {
    method: 'GET',
    path: '/admin/delivery-fee-matrix',
    kind: 'legacy',
    risk: 'read',
    justification:
      'Legacy read route predating the registry; existing guard/permission checks unchanged. Migrate as a read action in phase 6 (or earlier if its tab is touched).',
  },
  {
    method: 'POST',
    path: '/admin/delivery-fee-matrix',
    kind: 'legacy',
    risk: 'medium',
    justification:
      'Legacy write route predating the registry; existing permission/audit checks unchanged. Migrate as a medium ActionDef in phase 6; no new caller may be added outside the registry.',
  },
  {
    method: 'DELETE',
    path: '/admin/delivery-fee-matrix/:id',
    kind: 'legacy',
    risk: 'high',
    justification:
      'Legacy high-risk route predating the registry; existing permission + service-layer step-up/audit unchanged. Migrate as a high ActionDef in phase 6 by risk order; no new caller may be added outside the registry.',
  },
  {
    method: 'GET',
    path: '/admin/delivery-fees',
    kind: 'legacy',
    risk: 'read',
    justification:
      'Legacy read route predating the registry; existing guard/permission checks unchanged. Migrate as a read action in phase 6 (or earlier if its tab is touched).',
  },
  {
    method: 'POST',
    path: '/admin/delivery-fees',
    kind: 'legacy',
    risk: 'medium',
    justification:
      'Legacy write route predating the registry; existing permission/audit checks unchanged. Migrate as a medium ActionDef in phase 6; no new caller may be added outside the registry.',
  },
  {
    method: 'DELETE',
    path: '/admin/delivery-fees/:id',
    kind: 'legacy',
    risk: 'high',
    justification:
      'Legacy high-risk route predating the registry; existing permission + service-layer step-up/audit unchanged. Migrate as a high ActionDef in phase 6 by risk order; no new caller may be added outside the registry.',
  },
  {
    method: 'PATCH',
    path: '/admin/delivery-fees/:id',
    kind: 'legacy',
    risk: 'medium',
    justification:
      'Legacy write route predating the registry; existing permission/audit checks unchanged. Migrate as a medium ActionDef in phase 6; no new caller may be added outside the registry.',
  },
  {
    method: 'GET',
    path: '/admin/departments',
    kind: 'legacy',
    risk: 'read',
    justification:
      'Legacy read route predating the registry; existing guard/permission checks unchanged. Migrate as a read action in phase 6 (or earlier if its tab is touched).',
  },
  {
    method: 'POST',
    path: '/admin/departments',
    kind: 'legacy',
    risk: 'medium',
    justification:
      'Legacy write route predating the registry; existing permission/audit checks unchanged. Migrate as a medium ActionDef in phase 6; no new caller may be added outside the registry.',
  },
  {
    method: 'DELETE',
    path: '/admin/departments/:id',
    kind: 'legacy',
    risk: 'high',
    justification:
      'Legacy high-risk route predating the registry; existing permission + service-layer step-up/audit unchanged. Migrate as a high ActionDef in phase 6 by risk order; no new caller may be added outside the registry.',
  },
  {
    method: 'PATCH',
    path: '/admin/departments/:id',
    kind: 'legacy',
    risk: 'medium',
    justification:
      'Legacy write route predating the registry; existing permission/audit checks unchanged. Migrate as a medium ActionDef in phase 6; no new caller may be added outside the registry.',
  },
  {
    method: 'GET',
    path: '/admin/employee-commissions',
    kind: 'legacy',
    risk: 'read',
    justification:
      'Legacy read route predating the registry; existing guard/permission checks unchanged. Migrate as a read action in phase 6 (or earlier if its tab is touched).',
  },
  {
    method: 'POST',
    path: '/admin/employee-commissions/:employeeId/mark-paid',
    kind: 'legacy',
    risk: 'high',
    justification:
      'Legacy high-risk route predating the registry; existing permission + service-layer step-up/audit unchanged. Migrate as a high ActionDef in phase 6 by risk order; no new caller may be added outside the registry.',
  },
  {
    method: 'GET',
    path: '/admin/employees',
    kind: 'legacy',
    risk: 'read',
    justification:
      'Legacy read route predating the registry; existing guard/permission checks unchanged. Migrate as a read action in phase 6 (or earlier if its tab is touched).',
  },
  {
    method: 'POST',
    path: '/admin/employees',
    kind: 'legacy',
    risk: 'medium',
    justification:
      'Legacy write route predating the registry; existing permission/audit checks unchanged. Migrate as a medium ActionDef in phase 6; no new caller may be added outside the registry.',
  },
  {
    method: 'DELETE',
    path: '/admin/employees/:id',
    kind: 'legacy',
    risk: 'high',
    justification:
      'Legacy high-risk route predating the registry; existing permission + service-layer step-up/audit unchanged. Migrate as a high ActionDef in phase 6 by risk order; no new caller may be added outside the registry.',
  },
  {
    method: 'GET',
    path: '/admin/employees/:id',
    kind: 'legacy',
    risk: 'read',
    justification:
      'Legacy read route predating the registry; existing guard/permission checks unchanged. Migrate as a read action in phase 6 (or earlier if its tab is touched).',
  },
  {
    method: 'PATCH',
    path: '/admin/employees/:id',
    kind: 'legacy',
    risk: 'medium',
    justification:
      'Legacy write route predating the registry; existing permission/audit checks unchanged. Migrate as a medium ActionDef in phase 6; no new caller may be added outside the registry.',
  },
  {
    method: 'GET',
    path: '/admin/employees/:id/activity',
    kind: 'legacy',
    risk: 'read',
    justification:
      'Legacy read route predating the registry; existing guard/permission checks unchanged. Migrate as a read action in phase 6 (or earlier if its tab is touched).',
  },
  {
    method: 'GET',
    path: '/admin/employees/:id/commission-rate',
    kind: 'legacy',
    risk: 'read',
    justification:
      'Legacy read route predating the registry; existing guard/permission checks unchanged. Migrate as a read action in phase 6 (or earlier if its tab is touched).',
  },
  {
    method: 'PATCH',
    path: '/admin/employees/:id/commission-rate',
    kind: 'legacy',
    risk: 'medium',
    justification:
      'Legacy write route predating the registry; existing permission/audit checks unchanged. Migrate as a medium ActionDef in phase 6; no new caller may be added outside the registry.',
  },
  {
    method: 'POST',
    path: '/admin/employees/:id/reset-password',
    kind: 'legacy',
    risk: 'high',
    justification:
      'Legacy high-risk route predating the registry; existing permission + service-layer step-up/audit unchanged. Migrate as a high ActionDef in phase 6 by risk order; no new caller may be added outside the registry.',
  },
  {
    method: 'POST',
    path: '/admin/employees/:id/temp-password',
    kind: 'legacy',
    risk: 'high',
    justification:
      'Legacy high-risk route predating the registry; existing permission + service-layer step-up/audit unchanged. Migrate as a high ActionDef in phase 6 by risk order; no new caller may be added outside the registry.',
  },
  {
    method: 'POST',
    path: '/admin/employees/with-user',
    kind: 'legacy',
    risk: 'medium',
    justification:
      'Legacy write route predating the registry; existing permission/audit checks unchanged. Migrate as a medium ActionDef in phase 6; no new caller may be added outside the registry.',
  },
  {
    method: 'POST',
    path: '/admin/expansion-center/account',
    kind: 'legacy',
    risk: 'medium',
    justification:
      'Legacy write route predating the registry; existing permission/audit checks unchanged. Migrate as a medium ActionDef in phase 6; no new caller may be added outside the registry.',
  },
  {
    method: 'POST',
    path: '/admin/expansion-center/freeze',
    kind: 'legacy',
    risk: 'medium',
    justification:
      'Legacy write route predating the registry; existing permission/audit checks unchanged. Migrate as a medium ActionDef in phase 6; no new caller may be added outside the registry.',
  },
  {
    method: 'POST',
    path: '/admin/expansion-center/test',
    kind: 'legacy',
    risk: 'medium',
    justification:
      'Legacy write route predating the registry; existing permission/audit checks unchanged. Migrate as a medium ActionDef in phase 6; no new caller may be added outside the registry.',
  },
  {
    method: 'POST',
    path: '/admin/hosting/payment/initiate',
    kind: 'legacy',
    risk: 'high',
    justification:
      'Legacy high-risk route predating the registry; existing permission + service-layer step-up/audit unchanged. Migrate as a high ActionDef in phase 6 by risk order; no new caller may be added outside the registry.',
  },
  {
    method: 'GET',
    path: '/admin/hosting/providers',
    kind: 'legacy',
    risk: 'read',
    justification:
      'Legacy read route predating the registry; existing guard/permission checks unchanged. Migrate as a read action in phase 6 (or earlier if its tab is touched).',
  },
  {
    method: 'GET',
    path: '/admin/hosting/status',
    kind: 'legacy',
    risk: 'read',
    justification:
      'Legacy read route predating the registry; existing guard/permission checks unchanged. Migrate as a read action in phase 6 (or earlier if its tab is touched).',
  },
  {
    method: 'POST',
    path: '/admin/hosting/switch/request',
    kind: 'legacy',
    risk: 'high',
    justification:
      'Legacy high-risk route predating the registry; existing permission + service-layer step-up/audit unchanged. Migrate as a high ActionDef in phase 6 by risk order; no new caller may be added outside the registry.',
  },
  {
    method: 'GET',
    path: '/admin/hosting/switch/status',
    kind: 'legacy',
    risk: 'read',
    justification:
      'Legacy read route predating the registry; existing guard/permission checks unchanged. Migrate as a read action in phase 6 (or earlier if its tab is touched).',
  },
  {
    method: 'GET',
    path: '/admin/mail-status',
    kind: 'legacy',
    risk: 'read',
    justification:
      'Legacy read route predating the registry; existing guard/permission checks unchanged. Migrate as a read action in phase 6 (or earlier if its tab is touched).',
  },
  {
    method: 'DELETE',
    path: '/admin/option-toggles',
    kind: 'legacy',
    risk: 'high',
    justification:
      'Legacy high-risk route predating the registry; existing permission + service-layer step-up/audit unchanged. Migrate as a high ActionDef in phase 6 by risk order; no new caller may be added outside the registry.',
  },
  {
    method: 'GET',
    path: '/admin/option-toggles',
    kind: 'legacy',
    risk: 'read',
    justification:
      'Legacy read route predating the registry; existing guard/permission checks unchanged. Migrate as a read action in phase 6 (or earlier if its tab is touched).',
  },
  {
    method: 'PUT',
    path: '/admin/option-toggles',
    kind: 'legacy',
    risk: 'medium',
    justification:
      'Legacy write route predating the registry; existing permission/audit checks unchanged. Migrate as a medium ActionDef in phase 6; no new caller may be added outside the registry.',
  },
  {
    method: 'GET',
    path: '/admin/owner-options',
    kind: 'legacy',
    risk: 'read',
    justification:
      'Legacy read route predating the registry; existing guard/permission checks unchanged. Migrate as a read action in phase 6 (or earlier if its tab is touched).',
  },
  {
    method: 'POST',
    path: '/admin/owner-options/:key',
    kind: 'legacy',
    risk: 'medium',
    justification:
      'Legacy write route predating the registry; existing permission/audit checks unchanged. Migrate as a medium ActionDef in phase 6; no new caller may be added outside the registry.',
  },
  {
    method: 'GET',
    path: '/admin/reports/bookings-counts',
    kind: 'legacy',
    risk: 'read',
    justification:
      'Legacy read route predating the registry; existing guard/permission checks unchanged. Migrate as a read action in phase 6 (or earlier if its tab is touched).',
  },
  {
    method: 'GET',
    path: '/admin/reports/bookings-counts.csv',
    kind: 'legacy',
    risk: 'read',
    justification:
      'Legacy read route predating the registry; existing guard/permission checks unchanged. Migrate as a read action in phase 6 (or earlier if its tab is touched).',
  },
  {
    method: 'GET',
    path: '/admin/reports/bookings-counts.xlsx',
    kind: 'legacy',
    risk: 'read',
    justification:
      'Legacy read route predating the registry; existing guard/permission checks unchanged. Migrate as a read action in phase 6 (or earlier if its tab is touched).',
  },
  {
    method: 'GET',
    path: '/admin/reports/dashboard-counters',
    kind: 'legacy',
    risk: 'read',
    justification:
      'Legacy read route predating the registry; existing guard/permission checks unchanged. Migrate as a read action in phase 6 (or earlier if its tab is touched).',
  },
  {
    method: 'GET',
    path: '/admin/reports/dues',
    kind: 'legacy',
    risk: 'read',
    justification:
      'Legacy read route predating the registry; existing guard/permission checks unchanged. Migrate as a read action in phase 6 (or earlier if its tab is touched).',
  },
  {
    method: 'GET',
    path: '/admin/reports/revenue',
    kind: 'legacy',
    risk: 'read',
    justification:
      'Legacy read route predating the registry; existing guard/permission checks unchanged. Migrate as a read action in phase 6 (or earlier if its tab is touched).',
  },
  {
    method: 'GET',
    path: '/admin/reports/revenue.csv',
    kind: 'legacy',
    risk: 'read',
    justification:
      'Legacy read route predating the registry; existing guard/permission checks unchanged. Migrate as a read action in phase 6 (or earlier if its tab is touched).',
  },
  {
    method: 'GET',
    path: '/admin/reports/revenue.xlsx',
    kind: 'legacy',
    risk: 'read',
    justification:
      'Legacy read route predating the registry; existing guard/permission checks unchanged. Migrate as a read action in phase 6 (or earlier if its tab is touched).',
  },
  {
    method: 'POST',
    path: '/admin/reset',
    kind: 'legacy',
    risk: 'destructive',
    justification:
      'Legacy destructive route predating the registry; existing service-layer step-up/phrase/audit protections unchanged and NOT weakened. First migration priority after phase 1: must become a destructive ActionDef (owner-only+step-up+phrase+preview+protection) before any UI change touches it.',
  },
  {
    method: 'GET',
    path: '/admin/reset-preview',
    kind: 'legacy',
    risk: 'read',
    justification:
      'Legacy read route predating the registry; existing guard/permission checks unchanged. Migrate as a read action in phase 6 (or earlier if its tab is touched).',
  },
  {
    method: 'GET',
    path: '/admin/role-templates',
    kind: 'legacy',
    risk: 'read',
    justification:
      'Legacy read route predating the registry; existing guard/permission checks unchanged. Migrate as a read action in phase 6 (or earlier if its tab is touched).',
  },
  {
    method: 'GET',
    path: '/admin/roles',
    kind: 'legacy',
    risk: 'read',
    justification:
      'Legacy read route predating the registry; existing guard/permission checks unchanged. Migrate as a read action in phase 6 (or earlier if its tab is touched).',
  },
  {
    method: 'POST',
    path: '/admin/roles',
    kind: 'legacy',
    risk: 'medium',
    justification:
      'Legacy write route predating the registry; existing permission/audit checks unchanged. Migrate as a medium ActionDef in phase 6; no new caller may be added outside the registry.',
  },
  {
    method: 'DELETE',
    path: '/admin/roles/:id',
    kind: 'legacy',
    risk: 'high',
    justification:
      'Legacy high-risk route predating the registry; existing permission + service-layer step-up/audit unchanged. Migrate as a high ActionDef in phase 6 by risk order; no new caller may be added outside the registry.',
  },
  {
    method: 'PATCH',
    path: '/admin/roles/:id',
    kind: 'legacy',
    risk: 'medium',
    justification:
      'Legacy write route predating the registry; existing permission/audit checks unchanged. Migrate as a medium ActionDef in phase 6; no new caller may be added outside the registry.',
  },
  {
    method: 'POST',
    path: '/admin/seed-demo',
    kind: 'legacy',
    risk: 'high',
    justification:
      'Legacy high-risk route predating the registry; existing permission + service-layer step-up/audit unchanged. Migrate as a high ActionDef in phase 6 by risk order; no new caller may be added outside the registry.',
  },
  {
    method: 'GET',
    path: '/admin/session-policy',
    kind: 'legacy',
    risk: 'read',
    justification:
      'Legacy read route predating the registry; existing guard/permission checks unchanged. Migrate as a read action in phase 6 (or earlier if its tab is touched).',
  },
  {
    method: 'DELETE',
    path: '/admin/storage/*path',
    kind: 'legacy',
    risk: 'destructive',
    justification:
      'Legacy destructive route predating the registry; existing service-layer step-up/phrase/audit protections unchanged and NOT weakened. First migration priority after phase 1: must become a destructive ActionDef (owner-only+step-up+phrase+preview+protection) before any UI change touches it.',
  },
  {
    method: 'DELETE',
    path: '/admin/user-reports/:id',
    kind: 'legacy',
    risk: 'high',
    justification:
      'Legacy high-risk route predating the registry; existing permission + service-layer step-up/audit unchanged. Migrate as a high ActionDef in phase 6 by risk order; no new caller may be added outside the registry.',
  },
  {
    method: 'GET',
    path: '/admin/users',
    kind: 'legacy',
    risk: 'read',
    justification:
      'Legacy read route predating the registry; existing guard/permission checks unchanged. Migrate as a read action in phase 6 (or earlier if its tab is touched).',
  },
  {
    method: 'DELETE',
    path: '/admin/users/:id',
    kind: 'legacy',
    risk: 'destructive',
    justification:
      'Legacy destructive route predating the registry; existing service-layer step-up/phrase/audit protections unchanged and NOT weakened. First migration priority after phase 1: must become a destructive ActionDef (owner-only+step-up+phrase+preview+protection) before any UI change touches it.',
  },
  {
    method: 'PATCH',
    path: '/admin/users/:id',
    kind: 'legacy',
    risk: 'medium',
    justification:
      'Legacy write route predating the registry; existing permission/audit checks unchanged. Migrate as a medium ActionDef in phase 6; no new caller may be added outside the registry.',
  },
  {
    method: 'POST',
    path: '/admin/users/:id/activate',
    kind: 'legacy',
    risk: 'medium',
    justification:
      'Legacy write route predating the registry; existing permission/audit checks unchanged. Migrate as a medium ActionDef in phase 6; no new caller may be added outside the registry.',
  },
  {
    method: 'POST',
    path: '/admin/users/:id/assign-role',
    kind: 'legacy',
    risk: 'high',
    justification:
      'Legacy high-risk route predating the registry; existing permission + service-layer step-up/audit unchanged. Migrate as a high ActionDef in phase 6 by risk order; no new caller may be added outside the registry.',
  },
  {
    method: 'PATCH',
    path: '/admin/users/:id/can-ads',
    kind: 'legacy',
    risk: 'medium',
    justification:
      'Legacy write route predating the registry; existing permission/audit checks unchanged. Migrate as a medium ActionDef in phase 6; no new caller may be added outside the registry.',
  },
  {
    method: 'PATCH',
    path: '/admin/users/:id/can-review',
    kind: 'legacy',
    risk: 'medium',
    justification:
      'Legacy write route predating the registry; existing permission/audit checks unchanged. Migrate as a medium ActionDef in phase 6; no new caller may be added outside the registry.',
  },
  {
    method: 'GET',
    path: '/admin/users/:id/details',
    kind: 'legacy',
    risk: 'read',
    justification:
      'Legacy read route predating the registry; existing guard/permission checks unchanged. Migrate as a read action in phase 6 (or earlier if its tab is touched).',
  },
  {
    method: 'POST',
    path: '/admin/users/:id/grant',
    kind: 'legacy',
    risk: 'high',
    justification:
      'Legacy high-risk route predating the registry; existing permission + service-layer step-up/audit unchanged. Migrate as a high ActionDef in phase 6 by risk order; no new caller may be added outside the registry.',
  },
  {
    method: 'POST',
    path: '/admin/users/:id/reset-password',
    kind: 'legacy',
    risk: 'high',
    justification:
      'Legacy high-risk route predating the registry; existing permission + service-layer step-up/audit unchanged. Migrate as a high ActionDef in phase 6 by risk order; no new caller may be added outside the registry.',
  },
  {
    method: 'POST',
    path: '/admin/users/:id/revoke',
    kind: 'legacy',
    risk: 'medium',
    justification:
      'Legacy write route predating the registry; existing permission/audit checks unchanged. Migrate as a medium ActionDef in phase 6; no new caller may be added outside the registry.',
  },
  {
    method: 'GET',
    path: '/admin/users/:id/sessions',
    kind: 'legacy',
    risk: 'read',
    justification:
      'Legacy read route predating the registry; existing guard/permission checks unchanged. Migrate as a read action in phase 6 (or earlier if its tab is touched).',
  },
  {
    method: 'DELETE',
    path: '/admin/users/:id/sessions/:sessionId',
    kind: 'legacy',
    risk: 'high',
    justification:
      'Legacy high-risk route predating the registry; existing permission + service-layer step-up/audit unchanged. Migrate as a high ActionDef in phase 6 by risk order; no new caller may be added outside the registry.',
  },
  {
    method: 'POST',
    path: '/admin/users/:id/sessions/revoke-all',
    kind: 'legacy',
    risk: 'medium',
    justification:
      'Legacy write route predating the registry; existing permission/audit checks unchanged. Migrate as a medium ActionDef in phase 6; no new caller may be added outside the registry.',
  },
  {
    method: 'PATCH',
    path: '/admin/users/:id/status',
    kind: 'legacy',
    risk: 'medium',
    justification:
      'Legacy write route predating the registry; existing permission/audit checks unchanged. Migrate as a medium ActionDef in phase 6; no new caller may be added outside the registry.',
  },
  {
    method: 'POST',
    path: '/admin/users/:id/unlock-online-pay',
    kind: 'legacy',
    risk: 'high',
    justification:
      'Legacy high-risk route predating the registry; existing permission + service-layer step-up/audit unchanged. Migrate as a high ActionDef in phase 6 by risk order; no new caller may be added outside the registry.',
  },
  {
    method: 'GET',
    path: '/admin/users/search',
    kind: 'legacy',
    risk: 'read',
    justification:
      'Legacy read route predating the registry; existing guard/permission checks unchanged. Migrate as a read action in phase 6 (or earlier if its tab is touched).',
  },
  {
    method: 'PATCH',
    path: '/admin/vendors/:id/recruiter',
    kind: 'legacy',
    risk: 'medium',
    justification:
      'Legacy write route predating the registry; existing permission/audit checks unchanged. Migrate as a medium ActionDef in phase 6; no new caller may be added outside the registry.',
  },
  {
    method: 'POST',
    path: '/admin/whatsapp/check-connection',
    kind: 'legacy',
    risk: 'medium',
    justification:
      'Legacy write route predating the registry; existing permission/audit checks unchanged. Migrate as a medium ActionDef in phase 6; no new caller may be added outside the registry.',
  },
  {
    method: 'POST',
    path: '/admin/whatsapp/disable',
    kind: 'legacy',
    risk: 'medium',
    justification:
      'Legacy write route predating the registry; existing permission/audit checks unchanged. Migrate as a medium ActionDef in phase 6; no new caller may be added outside the registry.',
  },
  {
    method: 'POST',
    path: '/admin/whatsapp/enable',
    kind: 'legacy',
    risk: 'high',
    justification:
      'Legacy high-risk route predating the registry; existing permission + service-layer step-up/audit unchanged. Migrate as a high ActionDef in phase 6 by risk order; no new caller may be added outside the registry.',
  },
  {
    method: 'POST',
    path: '/admin/whatsapp/sender-number',
    kind: 'legacy',
    risk: 'high',
    justification:
      'Legacy high-risk route predating the registry; existing permission + service-layer step-up/audit unchanged. Migrate as a high ActionDef in phase 6 by risk order; no new caller may be added outside the registry.',
  },
  {
    method: 'GET',
    path: '/admin/whatsapp/status',
    kind: 'legacy',
    risk: 'read',
    justification:
      'Legacy read route predating the registry; existing guard/permission checks unchanged. Migrate as a read action in phase 6 (or earlier if its tab is touched).',
  },
  {
    method: 'GET',
    path: '/orders/receipt-reject-review',
    kind: 'legacy',
    risk: 'read',
    justification:
      'Legacy read route predating the registry; existing guard/permission checks unchanged. Migrate as a read action in phase 6 (or earlier if its tab is touched).',
  },
];
