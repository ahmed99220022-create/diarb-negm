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
// Field semantics (honest inventory, not enablement):
// - status: 'registry-enabled' only for the unified registry routes;
//   every legacy route is 'legacy-pending-migration'.
// - enabled: enabled THROUGH the Action Registry. Legacy routes are
//   false even though their pre-registry handler may still be mounted;
//   listing a route here never enables it, and a button/API existing
//   is not enablement (Hassan gate matrix).
// - permission: the exact permission decorator inventoried on the
//   route, or null when authorization is a service/guard check with
//   no decorator (the justification names that check). A grantable
//   permission is never owner-only execution for high/destructive.
//
// "Admin route" = path under /admin/* OR carrying an admin.* permission.
// Plus explicitly inventoried destructive legacy routes outside
// /admin/* (DELETE /vendors/:id): a destructive handler must not
// escape classification merely because its path is not /admin/*. The
// classification gate includes those named routes in its inventory.
import type { ActionRisk } from './action-registry';

export type AdminRouteStatus = 'registry-enabled' | 'legacy-pending-migration';

export interface AdminRouteClassification {
  method: string;
  path: string;
  kind: 'registry' | 'legacy';
  /** Legacy only: risk class the future ActionDef must carry. */
  risk?: ActionRisk;
  status: AdminRouteStatus;
  /** Enabled through the Action Registry (legacy is always false). */
  enabled: boolean;
  /** Inventoried permission decorator, or null for service/guard checks. */
  permission: string | null;
  justification: string;
}

export const ADMIN_ROUTE_CLASSIFICATION: AdminRouteClassification[] = [
  {
    method: 'GET',
    path: '/admin/actions',
    kind: 'registry',
    status: 'registry-enabled',
    enabled: true,
    permission: null,
    justification:
      'GET /admin/actions is registry infrastructure only: the action id must resolve to a registered ActionDef and the executor enforces risk, actor, preview, audit and idempotency; this inventory entry enables no legacy handler.',
  },
  {
    method: 'POST',
    path: '/admin/actions/:id/execute',
    kind: 'registry',
    status: 'registry-enabled',
    enabled: true,
    permission: null,
    justification:
      'POST /admin/actions/:id/execute is registry infrastructure only: the action id must resolve to a registered ActionDef and the executor enforces risk, actor, preview, audit and idempotency; this inventory entry enables no legacy handler.',
  },
  {
    method: 'POST',
    path: '/admin/actions/:id/preview',
    kind: 'registry',
    status: 'registry-enabled',
    enabled: true,
    permission: null,
    justification:
      'POST /admin/actions/:id/preview is registry infrastructure only: the action id must resolve to a registered ActionDef and the executor enforces risk, actor, preview, audit and idempotency; this inventory entry enables no legacy handler.',
  },
  {
    method: 'GET',
    path: '/admin/audit-log',
    kind: 'legacy',
    risk: 'read',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.audit',
    justification:
      'GET /admin/audit-log is a pre-registry read guarded by grantable permission admin.audit. It may expose admin data, so migration must preserve that permission and response filtering as a read ActionDef; until then it is pending migration and not enabled through the registry.',
  },
  {
    method: 'GET',
    path: '/admin/backups',
    kind: 'legacy',
    risk: 'read',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: null,
    justification:
      'GET /admin/backups is behind BackupGuard (owner or explicitly granted backup access) with no permission decorator, hence permission=null. It is inventoried as read pending migration; list/status/history do not get the step-up applied to create/download/delete, and no registry enablement is claimed.',
  },
  {
    method: 'POST',
    path: '/admin/backups',
    kind: 'legacy',
    risk: 'high',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: null,
    justification:
      'POST /admin/backups is a legacy high route whose EXECUTION is now true owner-only in the backend (LegacyHighOwnerInterceptor, derived from this inventory: DB admin + owner email re-read per call, refusal audited as legacy.high_risk_refused; a granted permission, the wildcard, or another admin is refused before the handler and may only prepare/read through non-high routes). Password step-up also applies in the handler. The granted admin.backup may only list/read status/history (preparation), never create/download/delete. It still lacks the registry high-risk contract (bound preview, typed phrase, unified idempotency/audit), so it stays pending migration and disabled in the registry; listing it here does not enable it.',
  },
  {
    method: 'DELETE',
    path: '/admin/backups/:id',
    kind: 'legacy',
    risk: 'high',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: null,
    justification:
      'DELETE /admin/backups/:id is a legacy high route whose EXECUTION is now true owner-only in the backend (LegacyHighOwnerInterceptor, derived from this inventory: DB admin + owner email re-read per call, refusal audited as legacy.high_risk_refused; a granted permission, the wildcard, or another admin is refused before the handler and may only prepare/read through non-high routes). Password step-up also applies in the handler. The granted admin.backup may only list/read status/history (preparation), never create/download/delete. It still lacks the registry high-risk contract (bound preview, typed phrase, unified idempotency/audit), so it stays pending migration and disabled in the registry; listing it here does not enable it.',
  },
  {
    method: 'GET',
    path: '/admin/backups/:id/download',
    kind: 'legacy',
    risk: 'high',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: null,
    justification:
      'GET /admin/backups/:id/download is a legacy high route whose EXECUTION is now true owner-only in the backend (LegacyHighOwnerInterceptor, derived from this inventory: DB admin + owner email re-read per call, refusal audited as legacy.high_risk_refused; a granted permission, the wildcard, or another admin is refused before the handler and may only prepare/read through non-high routes). Password step-up also applies in the handler. The granted admin.backup may only list/read status/history (preparation), never create/download/delete. It still lacks the registry high-risk contract (bound preview, typed phrase, unified idempotency/audit), so it stays pending migration and disabled in the registry; listing it here does not enable it.',
  },
  {
    method: 'POST',
    path: '/admin/backups/restore-cancel',
    kind: 'legacy',
    risk: 'high',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: null,
    justification:
      'POST /admin/backups/restore-cancel is a legacy high route whose EXECUTION is now true owner-only in the backend (LegacyHighOwnerInterceptor, derived from this inventory: DB admin + owner email re-read per call, refusal audited as legacy.high_risk_refused; a granted permission, the wildcard, or another admin is refused before the handler and may only prepare/read through non-high routes). BackupGuard also treats it as a full (owner-only) action and password step-up applies in the handler; it only requests cancellation of an in-flight restore at the next pre-wipe checkpoint. It still lacks the registry high-risk contract (bound preview, typed phrase, unified idempotency/audit), so it stays pending migration and disabled in the registry; listing it here does not enable it.',
  },
  {
    method: 'GET',
    path: '/admin/backups/restore-history',
    kind: 'legacy',
    risk: 'read',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: null,
    justification:
      'GET /admin/backups/restore-history is behind BackupGuard (owner or explicitly granted backup access) with no permission decorator, hence permission=null. It is inventoried as read pending migration; list/status/history do not get the step-up applied to create/download/delete, and no registry enablement is claimed.',
  },
  {
    method: 'GET',
    path: '/admin/backups/status',
    kind: 'legacy',
    risk: 'read',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: null,
    justification:
      'GET /admin/backups/status is behind BackupGuard (owner or explicitly granted backup access) with no permission decorator, hence permission=null. It is inventoried as read pending migration; list/status/history do not get the step-up applied to create/download/delete, and no registry enablement is claimed.',
  },
  {
    method: 'POST',
    path: '/admin/broadcast',
    kind: 'legacy',
    risk: 'high',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.config',
    justification:
      'POST /admin/broadcast is a legacy high route whose EXECUTION is now true owner-only in the backend (LegacyHighOwnerInterceptor, derived from this inventory: DB admin + owner email re-read per call, refusal audited as legacy.high_risk_refused; a granted permission, the wildcard, or another admin is refused before the handler and may only prepare/read through non-high routes). It still lacks the registry high-risk contract (bound preview, typed phrase, unified idempotency/audit), so it stays pending migration and disabled in the registry; listing it here does not enable it.',
  },
  {
    method: 'GET',
    path: '/admin/broadcast/audience',
    kind: 'legacy',
    risk: 'read',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.config',
    justification:
      'GET /admin/broadcast/audience is a pre-registry read guarded by grantable permission admin.config. It may expose admin data, so migration must preserve that permission and response filtering as a read ActionDef; until then it is pending migration and not enabled through the registry.',
  },
  {
    method: 'POST',
    path: '/admin/card-gateway/checkout/:id/reconcile',
    kind: 'legacy',
    risk: 'high',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.config',
    justification:
      'POST /admin/card-gateway/checkout/:id/reconcile is a legacy high route whose EXECUTION is now true owner-only in the backend (LegacyHighOwnerInterceptor, derived from this inventory: DB admin + owner email re-read per call, refusal audited as legacy.high_risk_refused; a granted permission, the wildcard, or another admin is refused before the handler and may only prepare/read through non-high routes). It still lacks the registry high-risk contract (bound preview, typed phrase, unified idempotency/audit), so it stays pending migration and disabled in the registry; listing it here does not enable it.',
  },
  {
    method: 'POST',
    path: '/admin/card-gateway/checkout/:id/refunds',
    kind: 'legacy',
    risk: 'high',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.config',
    justification:
      'POST /admin/card-gateway/checkout/:id/refunds is a legacy high route whose EXECUTION is now true owner-only in the backend (LegacyHighOwnerInterceptor, derived from this inventory: DB admin + owner email re-read per call, refusal audited as legacy.high_risk_refused; a granted permission, the wildcard, or another admin is refused before the handler and may only prepare/read through non-high routes). It still lacks the registry high-risk contract (bound preview, typed phrase, unified idempotency/audit), so it stays pending migration and disabled in the registry; listing it here does not enable it.',
  },
  {
    method: 'POST',
    path: '/admin/card-gateway/credentials',
    kind: 'legacy',
    risk: 'high',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.config',
    justification:
      'POST /admin/card-gateway/credentials is a legacy high route whose EXECUTION is now true owner-only in the backend (LegacyHighOwnerInterceptor, derived from this inventory: DB admin + owner email re-read per call, refusal audited as legacy.high_risk_refused; a granted permission, the wildcard, or another admin is refused before the handler and may only prepare/read through non-high routes). It still lacks the registry high-risk contract (bound preview, typed phrase, unified idempotency/audit), so it stays pending migration and disabled in the registry; listing it here does not enable it.',
  },
  {
    method: 'POST',
    path: '/admin/card-gateway/disable',
    kind: 'legacy',
    risk: 'medium',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.config',
    justification:
      'POST /admin/card-gateway/disable carries the admin.config decorator, but EXECUTION is platform-owner-only in the service (DB admin + owner email + step-up; a granted admin.config or another admin is refused) — it is NOT grantable-medium in effect. It still lacks the registry contract (bound preview/idempotency/audit), so it stays pending migration and disabled in the registry; listing it here does not enable it.',
  },
  {
    method: 'POST',
    path: '/admin/card-gateway/enable',
    kind: 'legacy',
    risk: 'high',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.config',
    justification:
      'POST /admin/card-gateway/enable is a legacy high route whose EXECUTION is now true owner-only in the backend (LegacyHighOwnerInterceptor, derived from this inventory: DB admin + owner email re-read per call, refusal audited as legacy.high_risk_refused; a granted permission, the wildcard, or another admin is refused before the handler and may only prepare/read through non-high routes). It still lacks the registry high-risk contract (bound preview, typed phrase, unified idempotency/audit), so it stays pending migration and disabled in the registry; listing it here does not enable it.',
  },
  {
    method: 'GET',
    path: '/admin/card-gateway/reconciliation',
    kind: 'legacy',
    risk: 'read',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.config',
    justification:
      'GET /admin/card-gateway/reconciliation carries the admin.config decorator, but EXECUTION is platform-owner-only in the service (DB admin + owner email + step-up; a granted admin.config or another admin is refused) — it is NOT grantable-medium in effect. It still lacks the registry contract (bound preview/idempotency/audit), so it stays pending migration and disabled in the registry; listing it here does not enable it.',
  },
  {
    method: 'GET',
    path: '/admin/card-gateway/status',
    kind: 'legacy',
    risk: 'read',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.config',
    justification:
      'GET /admin/card-gateway/status carries the admin.config decorator, but EXECUTION is platform-owner-only in the service (DB admin + owner email + step-up; a granted admin.config or another admin is refused) — it is NOT grantable-medium in effect. It still lacks the registry contract (bound preview/idempotency/audit), so it stays pending migration and disabled in the registry; listing it here does not enable it.',
  },
  {
    method: 'POST',
    path: '/admin/card-gateway/test-connection',
    kind: 'legacy',
    risk: 'medium',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.config',
    justification:
      'POST /admin/card-gateway/test-connection carries the admin.config decorator, but EXECUTION is platform-owner-only in the service (DB admin + owner email + step-up; a granted admin.config or another admin is refused) — it is NOT grantable-medium in effect. It still lacks the registry contract (bound preview/idempotency/audit), so it stays pending migration and disabled in the registry; listing it here does not enable it.',
  },
  {
    method: 'DELETE',
    path: '/admin/company-tasks/:id',
    kind: 'legacy',
    risk: 'high',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'company_tasks.delete',
    justification:
      'DELETE /admin/company-tasks/:id is a legacy high route whose EXECUTION is now true owner-only in the backend (LegacyHighOwnerInterceptor, derived from this inventory: DB admin + owner email re-read per call, refusal audited as legacy.high_risk_refused; a granted permission, the wildcard, or another admin is refused before the handler and may only prepare/read through non-high routes). It still lacks the registry high-risk contract (bound preview, typed phrase, unified idempotency/audit), so it stays pending migration and disabled in the registry; listing it here does not enable it.',
  },
  {
    method: 'GET',
    path: '/admin/config',
    kind: 'legacy',
    risk: 'read',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.config',
    justification:
      'GET /admin/config is a pre-registry read guarded by grantable permission admin.config. It may expose admin data, so migration must preserve that permission and response filtering as a read ActionDef; until then it is pending migration and not enabled through the registry.',
  },
  {
    method: 'POST',
    path: '/admin/config',
    kind: 'legacy',
    risk: 'high',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.config',
    justification:
      'POST /admin/config is a legacy high route whose EXECUTION is now true owner-only in the backend (LegacyHighOwnerInterceptor, derived from this inventory: DB admin + owner email re-read per call, refusal audited as legacy.high_risk_refused; a granted permission, the wildcard, or another admin is refused before the handler and may only prepare/read through non-high routes). It still lacks the registry high-risk contract (bound preview, typed phrase, unified idempotency/audit), so it stays pending migration and disabled in the registry; listing it here does not enable it.',
  },
  {
    method: 'DELETE',
    path: '/admin/courier-companies/:company',
    kind: 'legacy',
    risk: 'high',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'couriers.delete',
    justification:
      'DELETE /admin/courier-companies/:company is a legacy high route whose EXECUTION is now true owner-only in the backend (LegacyHighOwnerInterceptor, derived from this inventory: DB admin + owner email re-read per call, refusal audited as legacy.high_risk_refused; a granted permission, the wildcard, or another admin is refused before the handler and may only prepare/read through non-high routes). It still lacks the registry high-risk contract (bound preview, typed phrase, unified idempotency/audit), so it stays pending migration and disabled in the registry; listing it here does not enable it.',
  },
  {
    method: 'GET',
    path: '/admin/delivery-companies',
    kind: 'legacy',
    risk: 'read',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: null,
    justification:
      'GET /admin/delivery-companies has no permission decorator (permission=null); the service performs a DB-role owner check for delivery-company management/billing. That service check is not the registry contract, so this read route stays pending migration and disabled in the registry.',
  },
  {
    method: 'POST',
    path: '/admin/delivery-companies',
    kind: 'legacy',
    risk: 'medium',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: null,
    justification:
      'POST /admin/delivery-companies has no permission decorator (permission=null); the service performs a DB-role owner check for delivery-company management/billing. That service check is not the registry contract, so this medium route stays pending migration and disabled in the registry.',
  },
  {
    method: 'DELETE',
    path: '/admin/delivery-companies/:id',
    kind: 'legacy',
    risk: 'high',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: null,
    justification:
      'DELETE /admin/delivery-companies/:id is a legacy high route whose EXECUTION is now true owner-only in the backend (LegacyHighOwnerInterceptor, derived from this inventory: DB admin + owner email re-read per call, refusal audited as legacy.high_risk_refused; a granted permission, the wildcard, or another admin is refused before the handler and may only prepare/read through non-high routes). No permission decorator is declared; the service/guard check named before remains, but execution no longer depends on it. It still lacks the registry high-risk contract (bound preview, typed phrase, unified idempotency/audit), so it stays pending migration and disabled in the registry; listing it here does not enable it.',
  },
  {
    method: 'PATCH',
    path: '/admin/delivery-companies/:id',
    kind: 'legacy',
    risk: 'medium',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: null,
    justification:
      'PATCH /admin/delivery-companies/:id has no permission decorator (permission=null); the service performs a DB-role owner check for delivery-company management/billing. That service check is not the registry contract, so this medium route stays pending migration and disabled in the registry.',
  },
  {
    method: 'GET',
    path: '/admin/delivery-companies/:id/billing',
    kind: 'legacy',
    risk: 'read',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: null,
    justification:
      'GET /admin/delivery-companies/:id/billing has no permission decorator (permission=null); the service performs a DB-role owner check for delivery-company management/billing. That service check is not the registry contract, so this read route stays pending migration and disabled in the registry.',
  },
  {
    method: 'POST',
    path: '/admin/delivery-companies/:id/payments',
    kind: 'legacy',
    risk: 'high',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: null,
    justification:
      'POST /admin/delivery-companies/:id/payments is a legacy high route whose EXECUTION is now true owner-only in the backend (LegacyHighOwnerInterceptor, derived from this inventory: DB admin + owner email re-read per call, refusal audited as legacy.high_risk_refused; a granted permission, the wildcard, or another admin is refused before the handler and may only prepare/read through non-high routes). No permission decorator is declared; the service/guard check named before remains, but execution no longer depends on it. It still lacks the registry high-risk contract (bound preview, typed phrase, unified idempotency/audit), so it stays pending migration and disabled in the registry; listing it here does not enable it.',
  },
  {
    method: 'GET',
    path: '/admin/delivery-fee-matrix',
    kind: 'legacy',
    risk: 'read',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.delivery_fees',
    justification:
      'GET /admin/delivery-fee-matrix is a pre-registry read guarded by grantable permission admin.delivery_fees. It may expose admin data, so migration must preserve that permission and response filtering as a read ActionDef; until then it is pending migration and not enabled through the registry.',
  },
  {
    method: 'POST',
    path: '/admin/delivery-fee-matrix',
    kind: 'legacy',
    risk: 'medium',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.delivery_fees',
    justification:
      'POST /admin/delivery-fee-matrix is a pre-registry write guarded by grantable permission admin.delivery_fees. No registry preview/idempotency/audit contract is claimed for it; migrate as a medium ActionDef with permission, audit and replay rules before any registry enablement.',
  },
  {
    method: 'DELETE',
    path: '/admin/delivery-fee-matrix/:id',
    kind: 'legacy',
    risk: 'high',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.delivery_fees',
    justification:
      'DELETE /admin/delivery-fee-matrix/:id is a legacy high route whose EXECUTION is now true owner-only in the backend (LegacyHighOwnerInterceptor, derived from this inventory: DB admin + owner email re-read per call, refusal audited as legacy.high_risk_refused; a granted permission, the wildcard, or another admin is refused before the handler and may only prepare/read through non-high routes). It still lacks the registry high-risk contract (bound preview, typed phrase, unified idempotency/audit), so it stays pending migration and disabled in the registry; listing it here does not enable it.',
  },
  {
    method: 'GET',
    path: '/admin/delivery-fees',
    kind: 'legacy',
    risk: 'read',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.delivery_fees',
    justification:
      'GET /admin/delivery-fees is a pre-registry read guarded by grantable permission admin.delivery_fees. It may expose admin data, so migration must preserve that permission and response filtering as a read ActionDef; until then it is pending migration and not enabled through the registry.',
  },
  {
    method: 'POST',
    path: '/admin/delivery-fees',
    kind: 'legacy',
    risk: 'medium',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.delivery_fees',
    justification:
      'POST /admin/delivery-fees is a pre-registry write guarded by grantable permission admin.delivery_fees. No registry preview/idempotency/audit contract is claimed for it; migrate as a medium ActionDef with permission, audit and replay rules before any registry enablement.',
  },
  {
    method: 'DELETE',
    path: '/admin/delivery-fees/:id',
    kind: 'legacy',
    risk: 'high',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.delivery_fees',
    justification:
      'DELETE /admin/delivery-fees/:id is a legacy high route whose EXECUTION is now true owner-only in the backend (LegacyHighOwnerInterceptor, derived from this inventory: DB admin + owner email re-read per call, refusal audited as legacy.high_risk_refused; a granted permission, the wildcard, or another admin is refused before the handler and may only prepare/read through non-high routes). It still lacks the registry high-risk contract (bound preview, typed phrase, unified idempotency/audit), so it stays pending migration and disabled in the registry; listing it here does not enable it.',
  },
  {
    method: 'PATCH',
    path: '/admin/delivery-fees/:id',
    kind: 'legacy',
    risk: 'medium',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.delivery_fees',
    justification:
      'PATCH /admin/delivery-fees/:id is a pre-registry write guarded by grantable permission admin.delivery_fees. No registry preview/idempotency/audit contract is claimed for it; migrate as a medium ActionDef with permission, audit and replay rules before any registry enablement.',
  },
  {
    method: 'GET',
    path: '/admin/departments',
    kind: 'legacy',
    risk: 'read',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'departments.manage',
    justification:
      'GET /admin/departments is a pre-registry read guarded by grantable permission departments.manage. It may expose admin data, so migration must preserve that permission and response filtering as a read ActionDef; until then it is pending migration and not enabled through the registry.',
  },
  {
    method: 'POST',
    path: '/admin/departments',
    kind: 'legacy',
    risk: 'medium',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'departments.manage',
    justification:
      'POST /admin/departments is a pre-registry write guarded by grantable permission departments.manage. No registry preview/idempotency/audit contract is claimed for it; migrate as a medium ActionDef with permission, audit and replay rules before any registry enablement.',
  },
  {
    method: 'DELETE',
    path: '/admin/departments/:id',
    kind: 'legacy',
    risk: 'high',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'departments.manage',
    justification:
      'DELETE /admin/departments/:id is a legacy high route whose EXECUTION is now true owner-only in the backend (LegacyHighOwnerInterceptor, derived from this inventory: DB admin + owner email re-read per call, refusal audited as legacy.high_risk_refused; a granted permission, the wildcard, or another admin is refused before the handler and may only prepare/read through non-high routes). It still lacks the registry high-risk contract (bound preview, typed phrase, unified idempotency/audit), so it stays pending migration and disabled in the registry; listing it here does not enable it.',
  },
  {
    method: 'PATCH',
    path: '/admin/departments/:id',
    kind: 'legacy',
    risk: 'medium',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'departments.manage',
    justification:
      'PATCH /admin/departments/:id is a pre-registry write guarded by grantable permission departments.manage. No registry preview/idempotency/audit contract is claimed for it; migrate as a medium ActionDef with permission, audit and replay rules before any registry enablement.',
  },
  {
    method: 'GET',
    path: '/admin/employee-commissions',
    kind: 'legacy',
    risk: 'read',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'employee_commissions.view',
    justification:
      'GET /admin/employee-commissions is a pre-registry read guarded by grantable permission employee_commissions.view. It may expose admin data, so migration must preserve that permission and response filtering as a read ActionDef; until then it is pending migration and not enabled through the registry.',
  },
  {
    method: 'POST',
    path: '/admin/employee-commissions/:employeeId/mark-paid',
    kind: 'legacy',
    risk: 'high',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'employee_commissions.manage',
    justification:
      'POST /admin/employee-commissions/:employeeId/mark-paid is a legacy high route whose EXECUTION is now true owner-only in the backend (LegacyHighOwnerInterceptor, derived from this inventory: DB admin + owner email re-read per call, refusal audited as legacy.high_risk_refused; a granted permission, the wildcard, or another admin is refused before the handler and may only prepare/read through non-high routes). It still lacks the registry high-risk contract (bound preview, typed phrase, unified idempotency/audit), so it stays pending migration and disabled in the registry; listing it here does not enable it.',
  },
  {
    method: 'GET',
    path: '/admin/employees',
    kind: 'legacy',
    risk: 'read',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'employees.manage',
    justification:
      'GET /admin/employees is a pre-registry read guarded by grantable permission employees.manage. It may expose admin data, so migration must preserve that permission and response filtering as a read ActionDef; until then it is pending migration and not enabled through the registry.',
  },
  {
    method: 'POST',
    path: '/admin/employees',
    kind: 'legacy',
    risk: 'medium',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'employees.manage',
    justification:
      'POST /admin/employees is a pre-registry write guarded by grantable permission employees.manage. No registry preview/idempotency/audit contract is claimed for it; migrate as a medium ActionDef with permission, audit and replay rules before any registry enablement.',
  },
  {
    method: 'DELETE',
    path: '/admin/employees/:id',
    kind: 'legacy',
    risk: 'high',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'employees.manage',
    justification:
      'DELETE /admin/employees/:id is a legacy high route whose EXECUTION is now true owner-only in the backend (LegacyHighOwnerInterceptor, derived from this inventory: DB admin + owner email re-read per call, refusal audited as legacy.high_risk_refused; a granted permission, the wildcard, or another admin is refused before the handler and may only prepare/read through non-high routes). It still lacks the registry high-risk contract (bound preview, typed phrase, unified idempotency/audit), so it stays pending migration and disabled in the registry; listing it here does not enable it.',
  },
  {
    method: 'GET',
    path: '/admin/employees/:id',
    kind: 'legacy',
    risk: 'read',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'employees.manage',
    justification:
      'GET /admin/employees/:id is a pre-registry read guarded by grantable permission employees.manage. It may expose admin data, so migration must preserve that permission and response filtering as a read ActionDef; until then it is pending migration and not enabled through the registry.',
  },
  {
    method: 'PATCH',
    path: '/admin/employees/:id',
    kind: 'legacy',
    risk: 'medium',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'employees.manage',
    justification:
      'PATCH /admin/employees/:id is a pre-registry write guarded by grantable permission employees.manage. No registry preview/idempotency/audit contract is claimed for it; migrate as a medium ActionDef with permission, audit and replay rules before any registry enablement.',
  },
  {
    method: 'GET',
    path: '/admin/employees/:id/activity',
    kind: 'legacy',
    risk: 'read',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'employees.manage',
    justification:
      'GET /admin/employees/:id/activity is a pre-registry read guarded by grantable permission employees.manage. It may expose admin data, so migration must preserve that permission and response filtering as a read ActionDef; until then it is pending migration and not enabled through the registry.',
  },
  {
    method: 'GET',
    path: '/admin/employees/:id/commission-rate',
    kind: 'legacy',
    risk: 'read',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'employee_commissions.view',
    justification:
      'GET /admin/employees/:id/commission-rate is a pre-registry read guarded by grantable permission employee_commissions.view. It may expose admin data, so migration must preserve that permission and response filtering as a read ActionDef; until then it is pending migration and not enabled through the registry.',
  },
  {
    method: 'PATCH',
    path: '/admin/employees/:id/commission-rate',
    kind: 'legacy',
    risk: 'medium',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'employee_commissions.manage',
    justification:
      'PATCH /admin/employees/:id/commission-rate is a pre-registry write guarded by grantable permission employee_commissions.manage. No registry preview/idempotency/audit contract is claimed for it; migrate as a medium ActionDef with permission, audit and replay rules before any registry enablement.',
  },
  {
    method: 'POST',
    path: '/admin/employees/:id/reset-password',
    kind: 'legacy',
    risk: 'high',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'employees.manage',
    justification:
      'POST /admin/employees/:id/reset-password is a legacy high route whose EXECUTION is now true owner-only in the backend (LegacyHighOwnerInterceptor, derived from this inventory: DB admin + owner email re-read per call, refusal audited as legacy.high_risk_refused; a granted permission, the wildcard, or another admin is refused before the handler and may only prepare/read through non-high routes). It still lacks the registry high-risk contract (bound preview, typed phrase, unified idempotency/audit), so it stays pending migration and disabled in the registry; listing it here does not enable it.',
  },
  {
    method: 'POST',
    path: '/admin/employees/:id/temp-password',
    kind: 'legacy',
    risk: 'high',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'employees.manage',
    justification:
      'POST /admin/employees/:id/temp-password is a legacy high route whose EXECUTION is now true owner-only in the backend (LegacyHighOwnerInterceptor, derived from this inventory: DB admin + owner email re-read per call, refusal audited as legacy.high_risk_refused; a granted permission, the wildcard, or another admin is refused before the handler and may only prepare/read through non-high routes). It still lacks the registry high-risk contract (bound preview, typed phrase, unified idempotency/audit), so it stays pending migration and disabled in the registry; listing it here does not enable it.',
  },
  {
    method: 'POST',
    path: '/admin/employees/with-user',
    kind: 'legacy',
    risk: 'medium',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'employees.manage',
    justification:
      'POST /admin/employees/with-user is a pre-registry write guarded by grantable permission employees.manage. No registry preview/idempotency/audit contract is claimed for it; migrate as a medium ActionDef with permission, audit and replay rules before any registry enablement.',
  },
  {
    method: 'POST',
    path: '/admin/expansion-center/account',
    kind: 'legacy',
    risk: 'medium',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.config',
    justification:
      'POST /admin/expansion-center/account carries the admin.config decorator, but EXECUTION is platform-owner-only in the service (DB admin + owner email + step-up; a granted admin.config or another admin is refused) — it is NOT grantable-medium in effect. It still lacks the registry contract (bound preview/idempotency/audit), so it stays pending migration and disabled in the registry; listing it here does not enable it.',
  },
  {
    method: 'POST',
    path: '/admin/expansion-center/freeze',
    kind: 'legacy',
    risk: 'medium',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.config',
    justification:
      'POST /admin/expansion-center/freeze carries the admin.config decorator, but EXECUTION is platform-owner-only in the service (DB admin + owner email + step-up; a granted admin.config or another admin is refused) — it is NOT grantable-medium in effect. It still lacks the registry contract (bound preview/idempotency/audit), so it stays pending migration and disabled in the registry; listing it here does not enable it.',
  },
  {
    method: 'POST',
    path: '/admin/expansion-center/test',
    kind: 'legacy',
    risk: 'medium',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.config',
    justification:
      'POST /admin/expansion-center/test carries the admin.config decorator, but EXECUTION is platform-owner-only in the service (DB admin + owner email + step-up; a granted admin.config or another admin is refused) — it is NOT grantable-medium in effect. It still lacks the registry contract (bound preview/idempotency/audit), so it stays pending migration and disabled in the registry; listing it here does not enable it.',
  },
  {
    method: 'POST',
    path: '/admin/hosting/payment/initiate',
    kind: 'legacy',
    risk: 'high',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: null,
    justification:
      'POST /admin/hosting/payment/initiate is a legacy high route whose EXECUTION is now true owner-only in the backend (LegacyHighOwnerInterceptor, derived from this inventory: DB admin + owner email re-read per call, refusal audited as legacy.high_risk_refused; a granted permission, the wildcard, or another admin is refused before the handler and may only prepare/read through non-high routes). No permission decorator is declared; the service/guard check named before remains, but execution no longer depends on it. It still lacks the registry high-risk contract (bound preview, typed phrase, unified idempotency/audit), so it stays pending migration and disabled in the registry; listing it here does not enable it.',
  },
  {
    method: 'GET',
    path: '/admin/hosting/providers',
    kind: 'legacy',
    risk: 'read',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: null,
    justification:
      'GET /admin/hosting/providers has no permission decorator (permission=null); the service accepts hosting.view OR hosting.pay for reads because the decorator guard is AND-only. Migrate as a read action preserving that OR rule; no registry enablement is claimed.',
  },
  {
    method: 'GET',
    path: '/admin/hosting/status',
    kind: 'legacy',
    risk: 'read',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: null,
    justification:
      'GET /admin/hosting/status has no permission decorator (permission=null); the service accepts hosting.view OR hosting.pay for reads because the decorator guard is AND-only. Migrate as a read action preserving that OR rule; no registry enablement is claimed.',
  },
  {
    method: 'POST',
    path: '/admin/hosting/switch/request',
    kind: 'legacy',
    risk: 'high',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: null,
    justification:
      'POST /admin/hosting/switch/request is a legacy high route whose EXECUTION is now true owner-only in the backend (LegacyHighOwnerInterceptor, derived from this inventory: DB admin + owner email re-read per call, refusal audited as legacy.high_risk_refused; a granted permission, the wildcard, or another admin is refused before the handler and may only prepare/read through non-high routes). No permission decorator is declared; the service/guard check named before remains, but execution no longer depends on it. It still lacks the registry high-risk contract (bound preview, typed phrase, unified idempotency/audit), so it stays pending migration and disabled in the registry; listing it here does not enable it.',
  },
  {
    method: 'GET',
    path: '/admin/hosting/switch/status',
    kind: 'legacy',
    risk: 'read',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: null,
    justification:
      'GET /admin/hosting/switch/status has no permission decorator (permission=null); the service accepts hosting.view OR hosting.pay for reads because the decorator guard is AND-only. Migrate as a read action preserving that OR rule; no registry enablement is claimed.',
  },
  {
    method: 'GET',
    path: '/admin/mail-status',
    kind: 'legacy',
    risk: 'read',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.config',
    justification:
      'GET /admin/mail-status is a pre-registry read guarded by grantable permission admin.config. It may expose admin data, so migration must preserve that permission and response filtering as a read ActionDef; until then it is pending migration and not enabled through the registry.',
  },
  {
    method: 'DELETE',
    path: '/admin/option-toggles',
    kind: 'legacy',
    risk: 'high',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.config',
    justification:
      'DELETE /admin/option-toggles is a legacy high route whose EXECUTION is now true owner-only in the backend (LegacyHighOwnerInterceptor, derived from this inventory: DB admin + owner email re-read per call, refusal audited as legacy.high_risk_refused; a granted permission, the wildcard, or another admin is refused before the handler and may only prepare/read through non-high routes). It still lacks the registry high-risk contract (bound preview, typed phrase, unified idempotency/audit), so it stays pending migration and disabled in the registry; listing it here does not enable it.',
  },
  {
    method: 'GET',
    path: '/admin/option-toggles',
    kind: 'legacy',
    risk: 'read',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.config',
    justification:
      'GET /admin/option-toggles is a pre-registry read guarded by grantable permission admin.config. It may expose admin data, so migration must preserve that permission and response filtering as a read ActionDef; until then it is pending migration and not enabled through the registry.',
  },
  {
    method: 'PUT',
    path: '/admin/option-toggles',
    kind: 'legacy',
    risk: 'medium',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.config',
    justification:
      'PUT /admin/option-toggles is a pre-registry write guarded by grantable permission admin.config. No registry preview/idempotency/audit contract is claimed for it; migrate as a medium ActionDef with permission, audit and replay rules before any registry enablement.',
  },
  {
    method: 'GET',
    path: '/admin/owner-options',
    kind: 'legacy',
    risk: 'read',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.config',
    justification:
      'GET /admin/owner-options is a pre-registry read guarded by grantable permission admin.config. It may expose admin data, so migration must preserve that permission and response filtering as a read ActionDef; until then it is pending migration and not enabled through the registry.',
  },
  {
    method: 'POST',
    path: '/admin/owner-options/:key',
    kind: 'legacy',
    risk: 'medium',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.config',
    justification:
      'POST /admin/owner-options/:key is a pre-registry write guarded by grantable permission admin.config. No registry preview/idempotency/audit contract is claimed for it; migrate as a medium ActionDef with permission, audit and replay rules before any registry enablement.',
  },
  {
    method: 'GET',
    path: '/admin/reports/bookings-counts',
    kind: 'legacy',
    risk: 'read',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.reports',
    justification:
      'GET /admin/reports/bookings-counts is a pre-registry read guarded by grantable permission admin.reports. It may expose admin data, so migration must preserve that permission and response filtering as a read ActionDef; until then it is pending migration and not enabled through the registry.',
  },
  {
    method: 'GET',
    path: '/admin/reports/bookings-counts.csv',
    kind: 'legacy',
    risk: 'read',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.reports',
    justification:
      'GET /admin/reports/bookings-counts.csv is a pre-registry read guarded by grantable permission admin.reports. It may expose admin data, so migration must preserve that permission and response filtering as a read ActionDef; until then it is pending migration and not enabled through the registry.',
  },
  {
    method: 'GET',
    path: '/admin/reports/bookings-counts.xlsx',
    kind: 'legacy',
    risk: 'read',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.reports',
    justification:
      'GET /admin/reports/bookings-counts.xlsx is a pre-registry read guarded by grantable permission admin.reports. It may expose admin data, so migration must preserve that permission and response filtering as a read ActionDef; until then it is pending migration and not enabled through the registry.',
  },
  {
    method: 'GET',
    path: '/admin/reports/dashboard-counters',
    kind: 'legacy',
    risk: 'read',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: null,
    justification:
      'GET /admin/reports/dashboard-counters intentionally has no permission decorator: any signed-in caller reaches the service, which returns only aggregate counters that caller may see and nulls the rest. Permission is therefore null; migrate as a read action with that per-counter filtering preserved.',
  },
  {
    method: 'GET',
    path: '/admin/reports/dues',
    kind: 'legacy',
    risk: 'read',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.reports',
    justification:
      'GET /admin/reports/dues is a pre-registry read guarded by grantable permission admin.reports. It may expose admin data, so migration must preserve that permission and response filtering as a read ActionDef; until then it is pending migration and not enabled through the registry.',
  },
  {
    method: 'GET',
    path: '/admin/reports/revenue',
    kind: 'legacy',
    risk: 'read',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.reports',
    justification:
      'GET /admin/reports/revenue is a pre-registry read guarded by grantable permission admin.reports. It may expose admin data, so migration must preserve that permission and response filtering as a read ActionDef; until then it is pending migration and not enabled through the registry.',
  },
  {
    method: 'GET',
    path: '/admin/reports/revenue.csv',
    kind: 'legacy',
    risk: 'read',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.reports',
    justification:
      'GET /admin/reports/revenue.csv is a pre-registry read guarded by grantable permission admin.reports. It may expose admin data, so migration must preserve that permission and response filtering as a read ActionDef; until then it is pending migration and not enabled through the registry.',
  },
  {
    method: 'GET',
    path: '/admin/reports/revenue.xlsx',
    kind: 'legacy',
    risk: 'read',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.reports',
    justification:
      'GET /admin/reports/revenue.xlsx is a pre-registry read guarded by grantable permission admin.reports. It may expose admin data, so migration must preserve that permission and response filtering as a read ActionDef; until then it is pending migration and not enabled through the registry.',
  },
  {
    method: 'POST',
    path: '/admin/reset',
    kind: 'legacy',
    risk: 'destructive',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.reset',
    justification:
      'POST /admin/reset remains a legacy destructive route below the registry standard: execution is now true owner-only in the backend (DB admin + owner email; granted admin.reset or the wildcard may only preview/prepare, and replay is refused for non-owners), with a password check re-proven before replay, replay bound to actor+mode+keepIds, a typed phrase, and an actor-bound expiring fingerprint-bound reset-preview with keepIds inside the token and ID-level plan state (drift/expiry/other-actor 409). It is disabled in the registry pending migration; this entry does not enable it.',
  },
  {
    method: 'GET',
    path: '/admin/reset-preview',
    kind: 'legacy',
    risk: 'read',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.reset',
    justification:
      'GET /admin/reset-preview is the bound-preview preparation read for the legacy reset, guarded by explicit admin.reset (or the owner; wildcard/other-admin refused in the service); keepIds are bound inside its actor-bound expiring token. It does not enable execution through the registry.',
  },
  {
    method: 'GET',
    path: '/admin/role-templates',
    kind: 'legacy',
    risk: 'read',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.roles',
    justification:
      'GET /admin/role-templates is a pre-registry read guarded by grantable permission admin.roles. It may expose admin data, so migration must preserve that permission and response filtering as a read ActionDef; until then it is pending migration and not enabled through the registry.',
  },
  {
    method: 'GET',
    path: '/admin/roles',
    kind: 'legacy',
    risk: 'read',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.roles',
    justification:
      'GET /admin/roles is a pre-registry read guarded by grantable permission admin.roles. It may expose admin data, so migration must preserve that permission and response filtering as a read ActionDef; until then it is pending migration and not enabled through the registry.',
  },
  {
    method: 'POST',
    path: '/admin/roles',
    kind: 'legacy',
    risk: 'medium',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.roles',
    justification:
      'POST /admin/roles is a pre-registry write guarded by grantable permission admin.roles. No registry preview/idempotency/audit contract is claimed for it; migrate as a medium ActionDef with permission, audit and replay rules before any registry enablement.',
  },
  {
    method: 'DELETE',
    path: '/admin/roles/:id',
    kind: 'legacy',
    risk: 'high',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.roles',
    justification:
      'DELETE /admin/roles/:id is a legacy high route whose EXECUTION is now true owner-only in the backend (LegacyHighOwnerInterceptor, derived from this inventory: DB admin + owner email re-read per call, refusal audited as legacy.high_risk_refused; a granted permission, the wildcard, or another admin is refused before the handler and may only prepare/read through non-high routes). It still lacks the registry high-risk contract (bound preview, typed phrase, unified idempotency/audit), so it stays pending migration and disabled in the registry; listing it here does not enable it.',
  },
  {
    method: 'PATCH',
    path: '/admin/roles/:id',
    kind: 'legacy',
    risk: 'medium',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.roles',
    justification:
      'PATCH /admin/roles/:id is a pre-registry write guarded by grantable permission admin.roles. No registry preview/idempotency/audit contract is claimed for it; migrate as a medium ActionDef with permission, audit and replay rules before any registry enablement.',
  },
  {
    method: 'POST',
    path: '/admin/seed-demo',
    kind: 'legacy',
    risk: 'high',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.seed_demo',
    justification:
      'POST /admin/seed-demo is a legacy high route whose EXECUTION is now true owner-only in the backend (LegacyHighOwnerInterceptor, derived from this inventory: DB admin + owner email re-read per call, refusal audited as legacy.high_risk_refused; a granted permission, the wildcard, or another admin is refused before the handler and may only prepare/read through non-high routes). It still lacks the registry high-risk contract (bound preview, typed phrase, unified idempotency/audit), so it stays pending migration and disabled in the registry; listing it here does not enable it.',
  },
  {
    method: 'GET',
    path: '/admin/session-policy',
    kind: 'legacy',
    risk: 'read',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.config',
    justification:
      'GET /admin/session-policy is a pre-registry read guarded by grantable permission admin.config. It may expose admin data, so migration must preserve that permission and response filtering as a read ActionDef; until then it is pending migration and not enabled through the registry.',
  },
  {
    method: 'GET',
    path: '/admin/storage-preview',
    kind: 'legacy',
    risk: 'read',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.storage',
    justification:
      'GET /admin/storage-preview is the bound-preview preparation read for the legacy storage delete, guarded by explicit admin.storage (or the owner; wildcard/other-admin refused in the service); it reports bucket copies with size/etag/mimetype/lastModified where available and an actor-bound expiring fingerprint, and does not enable execution through the registry.',
  },
  {
    method: 'DELETE',
    path: '/admin/storage/*path',
    kind: 'legacy',
    risk: 'destructive',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.storage',
    justification:
      'DELETE /admin/storage/*path remains legacy destructive below the registry standard: execution is now true owner-only in the backend (DB admin + owner email; granted admin.storage or the wildcard refused), with step-up, a typed phrase, an actor-bound expiring fingerprint-bound storage-preview over size/etag state re-verified under the platform destructive lock (drift/expiry/other-actor 409), and a fail-closed pre-audit before deletion. It is disabled in the registry pending migration; this entry does not enable it.',
  },
  {
    method: 'DELETE',
    path: '/admin/user-reports/:id',
    kind: 'legacy',
    risk: 'high',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'user_reports.delete',
    justification:
      'DELETE /admin/user-reports/:id is a legacy high route whose EXECUTION is now true owner-only in the backend (LegacyHighOwnerInterceptor, derived from this inventory: DB admin + owner email re-read per call, refusal audited as legacy.high_risk_refused; a granted permission, the wildcard, or another admin is refused before the handler and may only prepare/read through non-high routes). It still lacks the registry high-risk contract (bound preview, typed phrase, unified idempotency/audit), so it stays pending migration and disabled in the registry; listing it here does not enable it.',
  },
  {
    method: 'GET',
    path: '/admin/users',
    kind: 'legacy',
    risk: 'read',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.users',
    justification:
      'GET /admin/users is a pre-registry read guarded by grantable permission admin.users. It may expose admin data, so migration must preserve that permission and response filtering as a read ActionDef; until then it is pending migration and not enabled through the registry.',
  },
  {
    method: 'GET',
    path: '/admin/users/:id/delete-preview',
    kind: 'legacy',
    risk: 'read',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.users',
    justification:
      'GET /admin/users/:id/delete-preview is the bound-preview preparation read for the legacy user hard-delete, guarded by explicit admin.users (or the owner; wildcard/other-admin refused in the service); it only reports identity, cascade counts and an actor-bound expiring fingerprint, and does not enable execution through the registry.',
  },
  {
    method: 'DELETE',
    path: '/admin/users/:id',
    kind: 'legacy',
    risk: 'destructive',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.users',
    justification:
      'DELETE /admin/users/:id remains legacy destructive below the registry standard: execution is now true owner-only in the backend (DB admin + owner email; granted admin.users or the wildcard refused), with step-up, account protections, a typed phrase, an actor-bound expiring fingerprint-bound delete-preview re-verified under the platform lock (drift/expiry/other-actor 409), and a fail-closed pre-audit (admin.user_delete_started) before any deletion. It is disabled in the registry pending migration; this entry does not enable it.',
  },
  {
    method: 'PATCH',
    path: '/admin/users/:id',
    kind: 'legacy',
    risk: 'medium',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.users',
    justification:
      'PATCH /admin/users/:id is a pre-registry write guarded by grantable permission admin.users. No registry preview/idempotency/audit contract is claimed for it; migrate as a medium ActionDef with permission, audit and replay rules before any registry enablement.',
  },
  {
    method: 'POST',
    path: '/admin/users/:id/activate',
    kind: 'legacy',
    risk: 'medium',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.users',
    justification:
      'POST /admin/users/:id/activate is a pre-registry write guarded by grantable permission admin.users. No registry preview/idempotency/audit contract is claimed for it; migrate as a medium ActionDef with permission, audit and replay rules before any registry enablement.',
  },
  {
    method: 'POST',
    path: '/admin/users/:id/assign-role',
    kind: 'legacy',
    risk: 'high',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.roles',
    justification:
      'POST /admin/users/:id/assign-role is a legacy high route whose EXECUTION is now true owner-only in the backend (LegacyHighOwnerInterceptor, derived from this inventory: DB admin + owner email re-read per call, refusal audited as legacy.high_risk_refused; a granted permission, the wildcard, or another admin is refused before the handler and may only prepare/read through non-high routes). It still lacks the registry high-risk contract (bound preview, typed phrase, unified idempotency/audit), so it stays pending migration and disabled in the registry; listing it here does not enable it.',
  },
  {
    method: 'PATCH',
    path: '/admin/users/:id/can-ads',
    kind: 'legacy',
    risk: 'medium',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.users',
    justification:
      'PATCH /admin/users/:id/can-ads is a pre-registry write guarded by grantable permission admin.users. No registry preview/idempotency/audit contract is claimed for it; migrate as a medium ActionDef with permission, audit and replay rules before any registry enablement.',
  },
  {
    method: 'PATCH',
    path: '/admin/users/:id/can-review',
    kind: 'legacy',
    risk: 'medium',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.users',
    justification:
      'PATCH /admin/users/:id/can-review is a pre-registry write guarded by grantable permission admin.users. No registry preview/idempotency/audit contract is claimed for it; migrate as a medium ActionDef with permission, audit and replay rules before any registry enablement.',
  },
  {
    method: 'GET',
    path: '/admin/users/:id/details',
    kind: 'legacy',
    risk: 'read',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.users',
    justification:
      'GET /admin/users/:id/details is a pre-registry read guarded by grantable permission admin.users. It may expose admin data, so migration must preserve that permission and response filtering as a read ActionDef; until then it is pending migration and not enabled through the registry.',
  },
  {
    method: 'POST',
    path: '/admin/users/:id/grant',
    kind: 'legacy',
    risk: 'high',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.users',
    justification:
      'POST /admin/users/:id/grant is a legacy high route whose EXECUTION is now true owner-only in the backend (LegacyHighOwnerInterceptor, derived from this inventory: DB admin + owner email re-read per call, refusal audited as legacy.high_risk_refused; a granted permission, the wildcard, or another admin is refused before the handler and may only prepare/read through non-high routes). It still lacks the registry high-risk contract (bound preview, typed phrase, unified idempotency/audit), so it stays pending migration and disabled in the registry; listing it here does not enable it.',
  },
  {
    method: 'POST',
    path: '/admin/users/:id/reset-password',
    kind: 'legacy',
    risk: 'high',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.users',
    justification:
      'POST /admin/users/:id/reset-password is a legacy high route whose EXECUTION is now true owner-only in the backend (LegacyHighOwnerInterceptor, derived from this inventory: DB admin + owner email re-read per call, refusal audited as legacy.high_risk_refused; a granted permission, the wildcard, or another admin is refused before the handler and may only prepare/read through non-high routes). It still lacks the registry high-risk contract (bound preview, typed phrase, unified idempotency/audit), so it stays pending migration and disabled in the registry; listing it here does not enable it.',
  },
  {
    method: 'POST',
    path: '/admin/users/:id/revoke',
    kind: 'legacy',
    risk: 'medium',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.users',
    justification:
      'POST /admin/users/:id/revoke is a pre-registry write guarded by grantable permission admin.users. No registry preview/idempotency/audit contract is claimed for it; migrate as a medium ActionDef with permission, audit and replay rules before any registry enablement.',
  },
  {
    method: 'GET',
    path: '/admin/users/:id/sessions',
    kind: 'legacy',
    risk: 'read',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.users',
    justification:
      'GET /admin/users/:id/sessions is a pre-registry read guarded by grantable permission admin.users. It may expose admin data, so migration must preserve that permission and response filtering as a read ActionDef; until then it is pending migration and not enabled through the registry.',
  },
  {
    method: 'DELETE',
    path: '/admin/users/:id/sessions/:sessionId',
    kind: 'legacy',
    risk: 'high',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.users',
    justification:
      'DELETE /admin/users/:id/sessions/:sessionId is a legacy high route whose EXECUTION is now true owner-only in the backend (LegacyHighOwnerInterceptor, derived from this inventory: DB admin + owner email re-read per call, refusal audited as legacy.high_risk_refused; a granted permission, the wildcard, or another admin is refused before the handler and may only prepare/read through non-high routes). It still lacks the registry high-risk contract (bound preview, typed phrase, unified idempotency/audit), so it stays pending migration and disabled in the registry; listing it here does not enable it.',
  },
  {
    method: 'POST',
    path: '/admin/users/:id/sessions/revoke-all',
    kind: 'legacy',
    risk: 'medium',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.users',
    justification:
      'POST /admin/users/:id/sessions/revoke-all is a pre-registry write guarded by grantable permission admin.users. No registry preview/idempotency/audit contract is claimed for it; migrate as a medium ActionDef with permission, audit and replay rules before any registry enablement.',
  },
  {
    method: 'PATCH',
    path: '/admin/users/:id/status',
    kind: 'legacy',
    risk: 'medium',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.users',
    justification:
      'PATCH /admin/users/:id/status is a pre-registry write guarded by grantable permission admin.users. No registry preview/idempotency/audit contract is claimed for it; migrate as a medium ActionDef with permission, audit and replay rules before any registry enablement.',
  },
  {
    method: 'POST',
    path: '/admin/users/:id/unlock-online-pay',
    kind: 'legacy',
    risk: 'high',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.users',
    justification:
      'POST /admin/users/:id/unlock-online-pay is a legacy high route whose EXECUTION is now true owner-only in the backend (LegacyHighOwnerInterceptor, derived from this inventory: DB admin + owner email re-read per call, refusal audited as legacy.high_risk_refused; a granted permission, the wildcard, or another admin is refused before the handler and may only prepare/read through non-high routes). It still lacks the registry high-risk contract (bound preview, typed phrase, unified idempotency/audit), so it stays pending migration and disabled in the registry; listing it here does not enable it.',
  },
  {
    method: 'GET',
    path: '/admin/users/search',
    kind: 'legacy',
    risk: 'read',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.users',
    justification:
      'GET /admin/users/search is a pre-registry read guarded by grantable permission admin.users. It may expose admin data, so migration must preserve that permission and response filtering as a read ActionDef; until then it is pending migration and not enabled through the registry.',
  },
  {
    method: 'PATCH',
    path: '/admin/vendors/:id/recruiter',
    kind: 'legacy',
    risk: 'medium',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'employee_commissions.manage',
    justification:
      'PATCH /admin/vendors/:id/recruiter is a pre-registry write guarded by grantable permission employee_commissions.manage. No registry preview/idempotency/audit contract is claimed for it; migrate as a medium ActionDef with permission, audit and replay rules before any registry enablement.',
  },
  {
    method: 'POST',
    path: '/admin/whatsapp/check-connection',
    kind: 'legacy',
    risk: 'medium',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: null,
    justification:
      'POST /admin/whatsapp/check-connection has no permission decorator (permission=null); the service calls assertOwnerOrGranted with admin.config. That grantable legacy check is not the registry medium contract, so it stays pending migration and disabled in the registry.',
  },
  {
    method: 'POST',
    path: '/admin/whatsapp/disable',
    kind: 'legacy',
    risk: 'high',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: null,
    justification:
      'POST /admin/whatsapp/disable is a legacy high route whose EXECUTION is now true owner-only in the backend (LegacyHighOwnerInterceptor, derived from this inventory: DB admin + owner email re-read per call, refusal audited as legacy.high_risk_refused; a granted permission, the wildcard, or another admin is refused before the handler and may only prepare/read through non-high routes). Dynamic-API audit P1-3 (2026-12-21): disable was medium while enable was high, so a delegate could switch the owner channel off but never back on, and the response disclosed the webhook verifyToken. No permission decorator is declared; the service/guard check named before remains, but execution no longer depends on it. It still lacks the registry high-risk contract (bound preview, typed phrase, unified idempotency/audit), so it stays pending migration and disabled in the registry; listing it here does not enable it.',
  },
  {
    method: 'POST',
    path: '/admin/whatsapp/enable',
    kind: 'legacy',
    risk: 'high',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: null,
    justification:
      'POST /admin/whatsapp/enable is a legacy high route whose EXECUTION is now true owner-only in the backend (LegacyHighOwnerInterceptor, derived from this inventory: DB admin + owner email re-read per call, refusal audited as legacy.high_risk_refused; a granted permission, the wildcard, or another admin is refused before the handler and may only prepare/read through non-high routes). No permission decorator is declared; the service/guard check named before remains, but execution no longer depends on it. It still lacks the registry high-risk contract (bound preview, typed phrase, unified idempotency/audit), so it stays pending migration and disabled in the registry; listing it here does not enable it.',
  },
  {
    method: 'POST',
    path: '/admin/whatsapp/sender-number',
    kind: 'legacy',
    risk: 'high',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: null,
    justification:
      'POST /admin/whatsapp/sender-number is a legacy high route whose EXECUTION is now true owner-only in the backend (LegacyHighOwnerInterceptor, derived from this inventory: DB admin + owner email re-read per call, refusal audited as legacy.high_risk_refused; a granted permission, the wildcard, or another admin is refused before the handler and may only prepare/read through non-high routes). No permission decorator is declared; the service/guard check named before remains, but execution no longer depends on it. It still lacks the registry high-risk contract (bound preview, typed phrase, unified idempotency/audit), so it stays pending migration and disabled in the registry; listing it here does not enable it.',
  },
  {
    method: 'GET',
    path: '/admin/whatsapp/status',
    kind: 'legacy',
    risk: 'read',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: null,
    justification:
      'GET /admin/whatsapp/status has no permission decorator (permission=null); the service calls assertOwnerOrGranted with admin.config. That grantable legacy check is not the registry read contract, so it stays pending migration and disabled in the registry.',
  },
  {
    method: 'GET',
    path: '/orders/receipt-reject-review',
    kind: 'legacy',
    risk: 'read',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'admin.reports',
    justification:
      'GET /orders/receipt-reject-review is a pre-registry read guarded by grantable permission admin.reports. It may expose admin data, so migration must preserve that permission and response filtering as a read ActionDef; until then it is pending migration and not enabled through the registry.',
  },
  {
    method: 'GET',
    path: '/vendors/:id/delete-preview',
    kind: 'legacy',
    risk: 'read',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: 'vendors.manage',
    justification:
      'GET /vendors/:id/delete-preview is the bound-preview preparation read for the legacy vendor hard-delete, guarded by explicit vendors.manage (or the owner; wildcard/other-admin refused in the service); it only reports identity, cascade counts and an actor-bound expiring fingerprint, and does not enable execution through the registry.',
  },
  {
    method: 'DELETE',
    path: '/vendors/:id',
    kind: 'legacy',
    risk: 'destructive',
    status: 'legacy-pending-migration',
    enabled: false,
    permission: null,
    justification:
      'DELETE /vendors/:id hard-deletes a business and its cascade outside /admin/*, so it is inventoried here explicitly rather than escaping classification by path. Execution is true owner-only in the backend (assertDestructiveOwnerOnly: DB admin + owner email, re-read every call, before step-up or any effect, plus the legacy owner-only interceptor); no grantable permission decorator is declared, hence permission=null, and a granted vendors.manage, wildcard, another admin or the vendor owner never executes it. It now also carries the typed phrase and an actor-bound expiring bound previewHash (GET /vendors/:id/delete-preview, explicit vendors.manage preparation) re-verified under the platform destructive lock with a fail-closed pre-audit (vendor.delete_started). It remains legacy pending migration and disabled in the registry; listing it here does not enable it',
  },
];
