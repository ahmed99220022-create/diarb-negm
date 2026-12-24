// Emergency delegation (R6, rebuilt 2026-12-17 on latest main from
// the unmerged emergency-delegation branch — never merged, it had
// conflicts): the activity owner delegates EMERGENCY SCHEDULING
// management for named bookable resources (doctors/resources) to one
// team member, for at most 72 hours. The delegate may then edit OTHER
// members' scheduling permissions + resource scopes, strictly inside
// (a) the scheduling codes he himself effectively holds, (b) his own
// resource scope, and (c) the delegation's resource list. He can
// never delegate to himself, never grant vendor_team.manage (so he
// cannot mint another delegate), never grant money/admin codes, and
// never widen/wipe owner-set non-scheduling grants. Revocation,
// deactivation, deny windows and expiry are re-read from the DB on
// every request, so they bite immediately on the same token/session.
// Pure helpers only; the service layer persists + audits + notifies.

export const EMERGENCY_DELEGATION_TTL_MS = 72 * 3600000;

/** Scheduling codes a delegate may grant. Money/admin codes and
 *  vendor_team.manage itself are never delegable this way. */
export const DELEGATED_SCHEDULING_PERMISSIONS: readonly string[] = [
  'bookings.view',
  'bookings.reschedule',
  'bookings.cancel',
];

export interface EmergencyDelegation {
  id: string;
  grantedBy: string;
  grantedAt: string; // ISO
  expiresAt: string; // ISO, <= grantedAt + 72h
  /** Bookable resources (doctors/…) the delegation covers. Explicit
   *  ids only — '*' is refused so the scope is always named. */
  resourceIds: string[];
  revokedAt?: string | null;
  revokedBy?: string | null;
}

/** Stored date text: strings pass, numbers stringify, anything
 *  else is unparseable ('' -> NaN -> rejected) instead of
 *  '[object Object]'. */
function scalarDateText(x: unknown): string {
  return typeof x === 'string'
    ? x
    : typeof x === 'number' || typeof x === 'bigint'
      ? String(x)
      : '';
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function normalizeEmergencyDelegation(
  input: unknown,
): EmergencyDelegation | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const d = input as Record<string, unknown>;
  const grantedAt = Date.parse(scalarDateText(d.grantedAt));
  const expiresAt = Date.parse(scalarDateText(d.expiresAt));
  if (!Number.isFinite(grantedAt) || !Number.isFinite(expiresAt)) return null;
  if (expiresAt <= grantedAt) return null;
  // A stored record claiming more than 72h never grants past 72h.
  const cappedExpiry = Math.min(
    expiresAt,
    grantedAt + EMERGENCY_DELEGATION_TTL_MS,
  );
  const resourceIds = Array.isArray(d.resourceIds)
    ? [
        ...new Set(
          d.resourceIds.filter(
            (x): x is string => typeof x === 'string' && UUID_RE.test(x),
          ),
        ),
      ]
    : [];
  if (!resourceIds.length) return null;
  return {
    id: typeof d.id === 'string' && d.id ? d.id : '',
    grantedBy: typeof d.grantedBy === 'string' ? d.grantedBy : '',
    grantedAt: new Date(grantedAt).toISOString(),
    expiresAt: new Date(cappedExpiry).toISOString(),
    resourceIds,
    revokedAt: typeof d.revokedAt === 'string' ? d.revokedAt : null,
    revokedBy: typeof d.revokedBy === 'string' ? d.revokedBy : null,
  };
}

export type DelegationState =
  'none' | 'active' | 'expired' | 'revoked' | 'not_started';

export function emergencyDelegationState(
  input: unknown,
  now: Date | number = Date.now(),
): DelegationState {
  const d = normalizeEmergencyDelegation(input);
  if (!d) return 'none';
  if (d.revokedAt) return 'revoked';
  const t = now instanceof Date ? now.getTime() : now;
  if (t < Date.parse(d.grantedAt)) return 'not_started';
  if (t >= Date.parse(d.expiresAt)) return 'expired';
  return 'active';
}

/**
 * Delegation state against the activity's CURRENT owner.
 * A delegation is the granting owner's act: once ownership moves,
 * a record granted by the PREVIOUS owner is dead immediately —
 * for team management AND for the booking/scheduling codes on its
 * named resources — not only when its 72h run out (the team path
 * checked grantedBy, the booking path did not). Passing
 * `currentOwnerId === undefined` means the caller has no vendor
 * context (pure/presentation helpers); every authorization
 * decision point must pass the vendor's current ownerId (null =
 * vendor gone/unresolvable, fail closed).
 */
export function emergencyDelegationStateForOwner(
  input: unknown,
  now: Date | number,
  currentOwnerId: string | null | undefined,
): DelegationState {
  const state = emergencyDelegationState(input, now);
  if (state === 'none' || currentOwnerId === undefined) return state;
  const d = normalizeEmergencyDelegation(input);
  if (!d || !currentOwnerId || d.grantedBy !== currentOwnerId) return 'revoked';
  return state;
}

export function isEmergencyDelegationActive(
  input: unknown,
  now: Date | number = Date.now(),
): input is EmergencyDelegation {
  return emergencyDelegationState(input, now) === 'active';
}

/** Validate an owner grant request. Returns the record to store.
 *  durationHours defaults to 72 and is capped at 72 — a longer ask
 *  is refused, never silently honoured. Resource ownership (ids
 *  belong to the vendor) is checked by the service layer. */
export function buildEmergencyDelegation(args: {
  id: string;
  grantedBy: string;
  resourceIds: unknown;
  durationHours?: unknown;
  now?: Date;
}): EmergencyDelegation {
  if (
    !Array.isArray(args.resourceIds) ||
    !args.resourceIds.length ||
    args.resourceIds.length > 200
  ) {
    throw new Error(
      'حدد موردًا واحدًا على الأقل لنطاق التفويض (طبيب/مورد قابل للحجز)',
    );
  }
  const ids: string[] = [];
  for (const x of args.resourceIds) {
    if (x === '*') {
      throw new Error(
        'نطاق التفويض لازم يسمّي الموارد صراحة — «كل الموارد» مش مسموحة في تفويض الطوارئ',
      );
    }
    if (typeof x !== 'string' || !UUID_RE.test(x)) {
      throw new Error('معرّف مورد غير صحيح في نطاق التفويض');
    }
    if (!ids.includes(x)) ids.push(x);
  }
  const hours =
    args.durationHours === undefined || args.durationHours === null
      ? 72
      : Number(args.durationHours);
  if (!Number.isFinite(hours) || hours <= 0 || hours > 72) {
    throw new Error('مدة تفويض الطوارئ أقصاها 72 ساعة');
  }
  const now = args.now ?? new Date();
  return {
    id: args.id,
    grantedBy: args.grantedBy,
    grantedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + hours * 3600000).toISOString(),
    resourceIds: ids,
    revokedAt: null,
    revokedBy: null,
  };
}

function scopeEntry(scopes: unknown, code: string): string[] | undefined {
  if (!scopes || typeof scopes !== 'object' || Array.isArray(scopes))
    return undefined;
  const entry = (scopes as Record<string, unknown>)[code];
  return Array.isArray(entry)
    ? entry.filter((x): x is string => typeof x === 'string')
    : undefined;
}
const scopeIsAll = (entry: string[] | undefined): boolean =>
  entry === undefined || entry.includes('*');

/** Anti-escalation check for a delegated grant. Returns an Arabic
 *  error string, or null when the RESULTING target grant is inside
 *  the delegate's own effective permissions, his own resource scope
 *  AND the delegation's named resources. Pre-existing owner-set
 *  non-scheduling permissions/scopes on the target must pass through
 *  unchanged — a delegate may neither widen nor wipe them. */
export function delegatedSchedulingGrantError(args: {
  actorPermissions: readonly string[];
  actorScopes: unknown;
  delegationResourceIds: readonly string[];
  targetPermissions: readonly string[];
  targetScopes: unknown;
  existingTargetPermissions?: readonly string[];
  existingTargetScopes?: unknown;
}): string | null {
  const existingPerms = new Set(args.existingTargetPermissions ?? []);
  const resulting = new Set(args.targetPermissions);
  for (const code of resulting) {
    if (DELEGATED_SCHEDULING_PERMISSIONS.includes(code)) {
      if (!args.actorPermissions.includes(code)) {
        return 'ماينفعش تمنح صلاحية مش معاك أنت أصلًا';
      }
      const actorEntry = scopeEntry(args.actorScopes, code);
      const targetEntry = scopeEntry(args.targetScopes, code);
      if (scopeIsAll(targetEntry)) {
        // Activity-wide scheduling grant is wider than any named
        // delegation scope — refused even if the delegate is '*'.
        return 'المفوَّض يمنح نطاق موارد مسمّاة بس — مش كل الموارد';
      }
      for (const rid of targetEntry!) {
        if (!args.delegationResourceIds.includes(rid)) {
          return 'ماينفعش تمنح مورد بره نطاق تفويضك';
        }
        if (!scopeIsAll(actorEntry) && !actorEntry!.includes(rid)) {
          return 'ماينفعش تمنح مورد بره نطاق مواردك أنت';
        }
      }
    } else if (!existingPerms.has(code)) {
      return 'المفوَّض بإدارة جدولة الطوارئ يمنح صلاحيات الجدولة بس، مش مالية أو إدارية ولا تفويض لغيره';
    }
  }
  for (const code of existingPerms) {
    if (
      !DELEGATED_SCHEDULING_PERMISSIONS.includes(code) &&
      !resulting.has(code)
    ) {
      return 'التفويض ده لصلاحيات الجدولة ونطاق مواردها بس — باقي صلاحيات العضو لصاحب النشاط';
    }
  }
  const targetScopes =
    args.targetScopes &&
    typeof args.targetScopes === 'object' &&
    !Array.isArray(args.targetScopes)
      ? (args.targetScopes as Record<string, unknown>)
      : {};
  const existing =
    args.existingTargetScopes &&
    typeof args.existingTargetScopes === 'object' &&
    !Array.isArray(args.existingTargetScopes)
      ? (args.existingTargetScopes as Record<string, unknown>)
      : {};
  for (const code of new Set([
    ...Object.keys(targetScopes),
    ...Object.keys(existing),
  ])) {
    if (DELEGATED_SCHEDULING_PERMISSIONS.includes(code)) {
      // A scheduling scope entry for a code the target does not hold
      // is inert, but widening it past the delegation is still a
      // stored grant waiting for the code — bound it too.
      const entry = scopeEntry(targetScopes, code);
      if (entry && !scopeIsAll(entry)) {
        for (const rid of entry) {
          if (!args.delegationResourceIds.includes(rid)) {
            return 'ماينفعش تمنح مورد بره نطاق تفويضك';
          }
        }
      } else if (entry && scopeIsAll(entry) && resulting.has(code)) {
        return 'المفوَّض يمنح نطاق موارد مسمّاة بس — مش كل الموارد';
      }
      continue;
    }
    if (
      JSON.stringify(targetScopes[code] ?? null) !==
      JSON.stringify(existing[code] ?? null)
    ) {
      return 'التفويض ده لصلاحيات الجدولة ونطاق مواردها بس — باقي النطاقات لصاحب النشاط';
    }
  }
  return null;
}
