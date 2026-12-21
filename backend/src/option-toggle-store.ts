// Persistence for timed option toggles (Ahmed 2026-12-15) — the
// ONE write path shared by the platform owner's API
// (AdminService /admin/option-toggles) and the vendor's own
// employee-options API (OpsService
// /vendors/:vendorId/employee-options), so duration capture,
// auto-revert bookkeeping and audit can never diverge between
// them. Pure resolution/hierarchy lives in option-toggles.ts;
// guard enforcement in rbac.ts. Authorization (who may write
// which scope) is the callers' job and is enforced there before
// this store is touched; target existence is re-validated here
// so no caller can store a toggle pointing at nothing.
import type { DataSource, EntityManager } from 'typeorm';
import { teamRowEffectiveActive, teamMembershipActive } from './rbac';
import { SENSITIVE_TEAM_PERMISSIONS } from './role-permissions';
import {
  AuditLog,
  OptionToggle,
  User,
  Vendor,
  VendorTeamMember,
} from './entities';
import {
  effectiveToggleValue,
  planToggleWrite,
  presentToggle,
  toggleScopeId,
  OPTION_TOGGLE_SCOPES,
  type OptionToggleScope,
  type ToggleWriteInput,
} from './option-toggles';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface SetToggleArgs extends ToggleWriteInput {
  optionKey: unknown;
  scope: unknown;
  vendorId?: string | null;
  userId?: string | null;
  actorId: string;
  now?: Date;
}

function cleanKey(optionKey: unknown): string {
  const key = typeof optionKey === 'string' ? optionKey.trim() : '';
  if (!key || key.length > 128)
    throw new Error('مفتاح الخيار لازم يكون كود صلاحية صحيح');
  return key;
}

function cleanScope(scope: unknown): OptionToggleScope {
  if (!OPTION_TOGGLE_SCOPES.includes(scope as OptionToggleScope)) {
    throw new Error(
      'نطاق الخيار لازم يكون: المنصة كلها، نشاط، مستخدم، أو موظف نشاط',
    );
  }
  return scope as OptionToggleScope;
}

/** Validate the scope target exists and return the canonical ids.
 *  Employee scope additionally requires an ACTIVE team row at that
 *  vendor — a vendor's option over an employee exists only while
 *  the employee is his (scoped to his own work only). */
async function resolveTarget(
  ds: DataSource | EntityManager,
  scope: OptionToggleScope,
  vendorId?: string | null,
  userId?: string | null,
): Promise<{
  vendorId: string | null;
  userId: string | null;
  scopeId: string;
}> {
  const needVendor = scope === 'vendor' || scope === 'employee';
  const needUser = scope === 'user' || scope === 'employee';
  if (needVendor && (!vendorId || !UUID_RE.test(vendorId))) {
    throw new Error('حدّد النشاط صاحب الخيار');
  }
  if (needUser && (!userId || !UUID_RE.test(userId))) {
    throw new Error('حدّد المستخدم/الموظف صاحب الخيار');
  }
  if (!needVendor && vendorId) throw new Error('النطاق ده ما بياخدش نشاط');
  if (!needUser && userId) throw new Error('النطاق ده ما بياخدش مستخدم');
  if (needVendor) {
    const v = await ds
      .getRepository(Vendor)
      .findOne({ where: { id: vendorId! } });
    if (!v) throw new Error('النشاط غير موجود');
  }
  if (needUser) {
    const u = await ds.getRepository(User).findOne({ where: { id: userId! } });
    if (!u) throw new Error('المستخدم غير موجود');
  }
  if (scope === 'employee') {
    const row = await ds.getRepository(VendorTeamMember).findOne({
      where: { vendorId: vendorId!, userId: userId! },
    });
    // Windows + grant-duration decide membership, not raw status.
    if (!row || !teamMembershipActive(row) || !teamRowEffectiveActive(row)) {
      throw new Error('الموظف ده مش عضو نشط في فريق النشاط ده');
    }
  }
  const vId = needVendor ? vendorId! : null;
  const uId = needUser ? userId! : null;
  return {
    vendorId: vId,
    userId: uId,
    scopeId: toggleScopeId(scope, { vendorId: vId, userId: uId }),
  };
}

async function audit(
  ds: DataSource | EntityManager,
  actorId: string,
  action: string,
  row: { id: string; optionKey: string; scope: string; scopeId: string },
  details: Record<string, unknown>,
): Promise<void> {
  const actor = actorId
    ? await ds
        .getRepository(User)
        .findOne({ where: { id: actorId } })
        .catch(() => null)
    : null;
  await ds.getRepository(AuditLog).save(
    ds.getRepository(AuditLog).create({
      actorId,
      actorName: actor?.fullName ?? null,
      action,
      resourceType: 'option_toggle',
      resourceId: row.id,
      resourceName: row.optionKey,
      details: {
        optionKey: row.optionKey,
        scope: row.scope,
        scopeId: row.scopeId,
        ...details,
      },
    }),
  );
}

/** Set (enable/disable, permanent or timed) one option at one
 *  scope. A timed write captures the scope's current effective
 *  value as revertTo, so expiry auto-reverts to exactly what was
 *  there before — including a previous timer's still-live value
 *  (its own revert chain is superseded by the new write, which is
 *  the latest explicit decision). */
export async function setOptionToggle(
  ds: DataSource | EntityManager,
  args: SetToggleArgs,
) {
  const now = args.now ?? new Date();
  const optionKey = cleanKey(args.optionKey);
  const scope = cleanScope(args.scope);
  // Team-extra P1-2 (single write path): a vendor-scope enable of
  // a sensitive code would silently reach every future team joiner
  // — sensitive enables are per-employee only, whoever writes.
  if (
    scope === 'vendor' &&
    args.enabled === true &&
    SENSITIVE_TEAM_PERMISSIONS.has(optionKey)
  ) {
    throw new Error(
      `«${optionKey}» صلاحية حساسة — تفعيلها لكل موظف لوحده بتأكيد صريح، مش للفريق كله مرة واحدة`,
    );
  }
  const target = await resolveTarget(ds, scope, args.vendorId, args.userId);
  const repo = ds.getRepository(OptionToggle);
  const existing = await repo.findOne({
    where: { optionKey, scope, scopeId: target.scopeId },
  });
  const plan = planToggleWrite(
    args,
    existing ? effectiveToggleValue(existing, now) : null,
    now,
  );
  const saved = await repo.save(
    repo.create({
      ...(existing ?? {}),
      optionKey,
      scope,
      scopeId: target.scopeId,
      vendorId: target.vendorId,
      userId: target.userId,
      enabled: plan.enabled,
      revertTo: plan.revertTo,
      expiresAt: plan.expiresAt,
      updatedBy: args.actorId,
    }),
  );
  await audit(ds, args.actorId, 'option_toggle.set', saved, {
    enabled: plan.enabled,
    expiresAt: plan.expiresAt?.toISOString() ?? null,
    revertTo: plan.revertTo,
    vendorId: target.vendorId,
    userId: target.userId,
  });
  return presentToggle(saved, now);
}

/** Clear one scope's toggle — back to inherit/default. Clearing a
 *  scope that has no row is a no-op success (idempotent), reported
 *  as cleared:false so panels can tell. */
export async function clearOptionToggle(
  ds: DataSource | EntityManager,
  args: {
    optionKey: unknown;
    scope: unknown;
    vendorId?: string | null;
    userId?: string | null;
    actorId: string;
    now?: Date;
  },
) {
  const optionKey = cleanKey(args.optionKey);
  const scope = cleanScope(args.scope);
  const target = await resolveTarget(ds, scope, args.vendorId, args.userId);
  const repo = ds.getRepository(OptionToggle);
  const existing = await repo.findOne({
    where: { optionKey, scope, scopeId: target.scopeId },
  });
  if (!existing)
    return { cleared: false, optionKey, scope, scopeId: target.scopeId };
  await repo.remove(existing);
  await audit(ds, args.actorId, 'option_toggle.clear', existing, {
    vendorId: target.vendorId,
    userId: target.userId,
  });
  return { cleared: true, optionKey, scope, scopeId: target.scopeId };
}

/** List toggles (optionally filtered), each with its effective
 *  value at `now` — expired rows show effectiveEnabled=revertTo
 *  (or null=inherit) and expired:true, never the stale timer. */
export async function listOptionToggles(
  ds: DataSource | EntityManager,
  filter: {
    scope?: string;
    vendorId?: string;
    userId?: string;
    optionKey?: string;
  } = {},
  now: Date = new Date(),
) {
  const where: Record<string, unknown> = {};
  if (filter.scope) where.scope = cleanScope(filter.scope);
  if (filter.vendorId) where.vendorId = filter.vendorId;
  if (filter.userId) where.userId = filter.userId;
  if (filter.optionKey) where.optionKey = cleanKey(filter.optionKey);
  const rows = await ds.getRepository(OptionToggle).find({
    where,
    order: { optionKey: 'ASC', scope: 'ASC', scopeId: 'ASC' },
  });
  return rows.map((r) => presentToggle(r, now));
}
