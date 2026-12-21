// Timed option toggles (Ahmed 2026-12-15): every option is the
// owner's to enable, disable, enable FOR A DURATION, or disable FOR
// A DURATION — and each vendor has his own options over his own
// employees, scoped to his own activity only.
//
// Audit at 7cde92f: the platform had only scattered permanent
// booleans (app_config news_visible / vendor_visibility /
// loyalty.visible / whatsapp.enabled, per-user canReview/canAds,
// vendor active, team-member status/permissions). Nothing could be
// switched for a duration and auto-revert, and there was no
// hierarchy between a platform-wide switch, a vendor switch and a
// per-user/per-employee switch. This module is the ONE engine for
// that; it is pure (no Nest/TypeORM imports, same rule as
// delivery-math.ts) so the unit suite covers it directly.
//
// Model: one row per (optionKey, scope, scopeId) in option_toggles.
//   scope 'global'   scopeId ''                  (platform owner)
//   scope 'vendor'   scopeId vendorId            (platform owner, or
//                                                 the activity owner
//                                                 for his own vendor)
//   scope 'user'     scopeId userId              (platform owner)
//   scope 'employee' scopeId '<vendorId>:<userId>' (platform owner,
//                                                 or the activity owner
//                                                 for his own team)
// optionKey is a permission code ('orders.view', 'ads.create', …):
// the toggles switch real, guard-enforced options, never inert
// labels. Vendor/employee scopes are further restricted at write
// time to TEAM_GRANTABLE_PERMISSIONS (rbac.ts).
//
// Duration / auto-revert: a timed row carries expiresAt + revertTo.
// revertTo is the scope's OWN previous explicit value captured at
// write time (null = there was none, so expiry returns the scope to
// "inherit"). Reversion is LAZY and exact: every read resolves the
// effective value against `now`, so the switch flips back at
// expiresAt with no cron, no scheduler lag and no missed sweep —
// a background job could only ever be later than the read-time
// truth. An expired row stays stored (audit/history, and a later
// timed write re-captures revertTo from the then-effective value)
// until explicitly cleared or overwritten.
//
// Hierarchy global > vendor > employee/user (veto semantics):
//   - Any scope whose EFFECTIVE value is an explicit `false` vetoes
//     the option, whatever a lower scope says. The highest vetoing
//     scope is reported as the source. So a global disable beats a
//     vendor/employee enable, and a vendor disable beats an
//     employee enable — while a vendor enable-all still lets the
//     same vendor disable ONE employee (his employee-scope false
//     vetoes), which is the only reading under which both vendor
//     controls stay usable.
//   - With no veto, an explicit `true` at any scope enables; the
//     most specific enabling scope is reported.
//   - With no explicit value anywhere, the caller's default stands
//     (for permissions: whatever the role/team row already grants).
// Enabling never manufactures a platform permission: at global/user
// scope `true` only lifts/declares, the guard still requires the
// permission from role/team. The one granting surface is the team
// context (vendor/employee scope, team-grantable codes only), where
// `true` is a timed team grant exactly like a team-row permission —
// that is the vendor's option over his employees. The platform
// owner (DB role admin, '*') is exempt from vetoes in the guard so
// a global kill-switch can never lock Ahmed out of his own panel.

export type OptionToggleScope = 'global' | 'vendor' | 'user' | 'employee';

export const OPTION_TOGGLE_SCOPES: readonly OptionToggleScope[] = [
  'global',
  'vendor',
  'user',
  'employee',
];

/** Highest scope first — the veto-reporting order. */
export const OPTION_SCOPE_PRECEDENCE: readonly OptionToggleScope[] = [
  'global',
  'vendor',
  'employee',
  'user',
];

export interface OptionToggleRow {
  optionKey: string;
  scope: OptionToggleScope;
  scopeId: string;
  vendorId?: string | null;
  userId?: string | null;
  enabled: boolean;
  revertTo?: boolean | null;
  expiresAt?: Date | string | null;
}

export interface ResolvedOption {
  /** Effective value; `defaultEnabled` when no scope speaks. */
  enabled: boolean;
  /** Scope that decided, or 'default'. */
  source: OptionToggleScope | 'default';
  /** True when a veto (explicit false) decided. */
  vetoed: boolean;
}

/** Longest timed toggle: one year. Longer intent = set it permanent
 *  (no duration) so it is a deliberate standing decision, not a
 *  forgotten timer. */
export const MAX_TOGGLE_DURATION_MINUTES = 365 * 24 * 60;

export function toggleScopeId(
  scope: OptionToggleScope,
  ids: { vendorId?: string | null; userId?: string | null } = {},
): string {
  switch (scope) {
    case 'global':
      return '';
    case 'vendor':
      return ids.vendorId ?? '';
    case 'user':
      return ids.userId ?? '';
    case 'employee':
      return `${ids.vendorId ?? ''}:${ids.userId ?? ''}`;
  }
}

/** The explicit value one row contributes at `now`, or null when the
 *  row is silent (expired with no revertTo = back to inherit). */
export function effectiveToggleValue(
  row: OptionToggleRow | null | undefined,
  now: Date = new Date(),
): boolean | null {
  if (!row) return null;
  // Corrupt rows grant/veto nothing (Team F audit): a non-boolean
  // enabled or an unparseable expiry must never read as a permanent
  // enable — same fail-safe as corrupt permission windows.
  if (typeof row.enabled !== 'boolean') return null;
  if (row.expiresAt) {
    const exp = new Date(row.expiresAt).getTime();
    if (!Number.isFinite(exp)) return row.enabled === false ? false : null;
    if (now.getTime() >= exp) {
      return typeof row.revertTo === 'boolean' ? row.revertTo : null;
    }
  }
  return row.enabled;
}

export function isToggleExpired(
  row: OptionToggleRow | null | undefined,
  now: Date = new Date(),
): boolean {
  if (!row?.expiresAt) return false;
  const exp = new Date(row.expiresAt).getTime();
  return Number.isFinite(exp) && now.getTime() >= exp;
}

/** Resolve one option across its scope rows (any subset, any order;
 *  at most one row per scope is expected — the table's unique index
 *  guarantees it). */
export function resolveOptionToggle(
  rows: readonly OptionToggleRow[],
  defaultEnabled: boolean,
  now: Date = new Date(),
): ResolvedOption {
  const byScope = new Map<OptionToggleScope, boolean | null>();
  for (const r of rows) {
    if (!OPTION_TOGGLE_SCOPES.includes(r.scope)) continue;
    byScope.set(r.scope, effectiveToggleValue(r, now));
  }
  // Veto first, highest scope reported (global > vendor > employee/user).
  for (const scope of OPTION_SCOPE_PRECEDENCE) {
    if (byScope.get(scope) === false) {
      return { enabled: false, source: scope, vetoed: true };
    }
  }
  // No veto: most specific explicit enable wins the attribution.
  for (const scope of [...OPTION_SCOPE_PRECEDENCE].reverse()) {
    if (byScope.get(scope) === true) {
      return { enabled: true, source: scope, vetoed: false };
    }
  }
  return { enabled: defaultEnabled, source: 'default', vetoed: false };
}

export interface ToggleWriteInput {
  enabled: unknown;
  durationMinutes?: unknown;
  expiresAt?: unknown;
}

export interface ToggleWritePlan {
  enabled: boolean;
  expiresAt: Date | null;
  revertTo: boolean | null;
}

/** Validate a toggle write and plan the stored row. Throws Error
 *  with an Arabic message — callers convert to 400 (house pattern,
 *  cf. validateTeamPermissions). `previousEffective` is the scope's
 *  current effective explicit value (null = inherit): a timed write
 *  reverts to it on expiry; a permanent write clears any timer. */
export function planToggleWrite(
  input: ToggleWriteInput,
  previousEffective: boolean | null,
  now: Date = new Date(),
): ToggleWritePlan {
  if (typeof input?.enabled !== 'boolean') {
    throw new Error('حالة الخيار لازم تكون مفعّل أو معطّل (نعم أو لا)');
  }
  const hasDuration =
    input.durationMinutes !== undefined && input.durationMinutes !== null;
  const hasExpiry =
    input.expiresAt !== undefined &&
    input.expiresAt !== null &&
    input.expiresAt !== '';
  if (hasDuration && hasExpiry) {
    throw new Error('حدّد مدة أو وقت انتهاء واحد بس — مش الاتنين');
  }
  let expiresAt: Date | null = null;
  if (hasDuration) {
    const m = input.durationMinutes;
    if (
      !Number.isInteger(m) ||
      (m as number) < 1 ||
      (m as number) > MAX_TOGGLE_DURATION_MINUTES
    ) {
      throw new Error(
        `المدة لازم تكون عدد دقائق صحيح من 1 لـ${MAX_TOGGLE_DURATION_MINUTES} (سنة)`,
      );
    }
    expiresAt = new Date(now.getTime() + (m as number) * 60_000);
  } else if (hasExpiry) {
    const t = new Date(String(input.expiresAt)).getTime();
    if (!Number.isFinite(t)) throw new Error('وقت الانتهاء مش تاريخ صحيح');
    if (t <= now.getTime())
      throw new Error('وقت الانتهاء لازم يكون في المستقبل');
    if (t - now.getTime() > MAX_TOGGLE_DURATION_MINUTES * 60_000) {
      throw new Error(
        'المدة القصوى للخيار المؤقت سنة واحدة — الأطول يتعمل دائم من غير مدة',
      );
    }
    expiresAt = new Date(t);
  }
  return {
    enabled: input.enabled,
    expiresAt,
    revertTo: expiresAt ? previousEffective : null,
  };
}

/** Public shape of a stored row: the row plus its effective value
 *  at `now`, so panels never re-derive expiry themselves. */
export function presentToggle<T extends OptionToggleRow>(
  row: T,
  now: Date = new Date(),
): T & { effectiveEnabled: boolean | null; expired: boolean } {
  // Depths P2-3: explicit field list — a future internal column on
  // the toggle row does not ride to panels by spread.
  const src = row as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const f of [
    'id',
    'optionKey',
    'scope',
    'scopeId',
    'vendorId',
    'userId',
    'enabled',
    'revertTo',
    'expiresAt',
    'createdAt',
    'updatedAt',
  ]) {
    if (f in src) out[f] = src[f];
  }
  return {
    ...(out as T),
    effectiveEnabled: effectiveToggleValue(row, now),
    expired: isToggleExpired(row, now),
  };
}
