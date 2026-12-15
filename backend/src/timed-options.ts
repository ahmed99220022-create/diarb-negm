// Timed enable/disable of options & permissions (Ahmed 2026-12-15:
// «كل خيار يقدر يفعّله/يعطّله/يفعّله لمدة/يعطّله لمدة»).
// Pure functions, no imports — unit-testable like role-permissions.ts.
//
// An override targets ONE key. Permission keys are `permission:<code>`
// (e.g. `permission:orders.confirm_payment`); any other key is a plain
// option key future surfaces can consult via isOptionEnabled().
// Scope precedence: user > vendor (the staff scope) > platform.
// An override is ACTIVE only inside [startsAt, endsAt) — a missing
// bound is open-ended, so plain enable/disable is the same shape with
// no window, and enable-for-duration / disable-for-duration just set
// endsAt (and optionally a future startsAt). Expired/not-yet-started
// overrides are inert and never need a cleanup job to stop applying.

export type TimedOptionScope = 'platform' | 'vendor' | 'user';
export interface TimedOptionOverride {
  key: string;
  scope: TimedOptionScope;
  /** vendorId for scope=vendor, userId for scope=user, null for platform. */
  scopeId: string | null;
  state: 'enabled' | 'disabled';
  startsAt: string | null;
  endsAt: string | null;
}

export const TIMED_OPTIONS_CONFIG_KEY = 'timed_option_overrides';
export const MAX_TIMED_OVERRIDES = 500;
/** Destructive owner-identity powers can never ride a timed grant —
 *  they stay on explicit custom roles only (same spirit as D-BK1). */
export const TIMED_GRANT_FORBIDDEN: ReadonlySet<string> = new Set([
  '*', 'admin.reset', 'admin.seed_demo', 'admin.storage', 'admin.backup',
]);

const KEY_RE = /^[a-z0-9][a-z0-9_.:-]{0,127}$/i;

function parseInstant(v: unknown, field: string): string | null {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v !== 'string') throw new Error(`«${field}» لازم يكون تاريخًا صحيحًا`);
  const t = Date.parse(v);
  if (!Number.isFinite(t)) throw new Error(`«${field}» لازم يكون تاريخًا صحيحًا`);
  return new Date(t).toISOString();
}

/** Validate + normalise a stored/submitted override list. Throws Error
 *  (caller converts to 400). Unknown fields are dropped, never stored. */
export function normalizeTimedOverrides(input: unknown): TimedOptionOverride[] {
  if (input === null || input === undefined) return [];
  if (!Array.isArray(input)) throw new Error('الخيارات المؤقتة لازم تكون قائمة');
  if (input.length > MAX_TIMED_OVERRIDES) {
    throw new Error(`الخيارات المؤقتة كتيرة أوي — الحد الأقصى ${MAX_TIMED_OVERRIDES}`);
  }
  const out: TimedOptionOverride[] = [];
  const seen = new Set<string>();
  for (const raw of input) {
    if (!raw || typeof raw !== 'object') throw new Error('كل خيار مؤقت لازم يكون كائنًا صحيحًا');
    const r = raw as Record<string, unknown>;
    const key = typeof r.key === 'string' ? r.key.trim() : '';
    if (!KEY_RE.test(key)) throw new Error(`مفتاح الخيار غير صحيح: ${String(r.key ?? '')}`);
    const scope = r.scope;
    if (scope !== 'platform' && scope !== 'vendor' && scope !== 'user') {
      throw new Error('نطاق الخيار لازم يكون منصة أو نشاط أو مستخدم');
    }
    const scopeId = scope === 'platform'
      ? null
      : (typeof r.scopeId === 'string' && r.scopeId.trim() ? r.scopeId.trim() : null);
    if (scope !== 'platform' && !scopeId) {
      throw new Error('نطاق النشاط/المستخدم محتاج معرّف النطاق');
    }
    if (r.state !== 'enabled' && r.state !== 'disabled') {
      throw new Error('حالة الخيار لازم تكون مفعّل أو معطّل');
    }
    const startsAt = parseInstant(r.startsAt, 'startsAt');
    const endsAt = parseInstant(r.endsAt, 'endsAt');
    if (startsAt && endsAt && Date.parse(endsAt) <= Date.parse(startsAt)) {
      throw new Error('نهاية مدة الخيار لازم تكون بعد بدايتها');
    }
    // One live rule per (key, scope, scopeId): a later entry replaces
    // the earlier one instead of stacking contradictory rules.
    const id = `${key}|${scope}|${scopeId ?? ''}`;
    const prev = out.findIndex((o) => `${o.key}|${o.scope}|${o.scopeId ?? ''}` === id);
    const entry: TimedOptionOverride = { key, scope, scopeId, state: r.state, startsAt, endsAt };
    if (prev >= 0) out[prev] = entry; else out.push(entry);
    seen.add(id);
  }
  return out;
}

export function isOverrideActive(o: TimedOptionOverride, nowMs: number): boolean {
  if (o.startsAt && nowMs < Date.parse(o.startsAt)) return false;
  if (o.endsAt && nowMs >= Date.parse(o.endsAt)) return false;
  return true;
}

const SCOPE_RANK: Record<TimedOptionScope, number> = { platform: 1, vendor: 2, user: 3 };

/** Resolve one key for one actor. Returns null when no active override
 *  applies (caller keeps its default), else the winning state. */
export function resolveTimedOption(
  overrides: TimedOptionOverride[], key: string,
  ctx: { userId?: string | null; vendorId?: string | null },
  nowMs: number = Date.now(),
): 'enabled' | 'disabled' | null {
  let best: TimedOptionOverride | null = null;
  for (const o of overrides ?? []) {
    if (o.key !== key || !isOverrideActive(o, nowMs)) continue;
    if (o.scope === 'user' && o.scopeId !== ctx.userId) continue;
    if (o.scope === 'vendor' && (!ctx.vendorId || o.scopeId !== ctx.vendorId)) continue;
    if (!best || SCOPE_RANK[o.scope] > SCOPE_RANK[best.scope]) best = o;
  }
  return best ? best.state : null;
}

export function isOptionEnabled(
  overrides: TimedOptionOverride[], key: string,
  ctx: { userId?: string | null; vendorId?: string | null },
  defaultEnabled: boolean, nowMs: number = Date.now(),
): boolean {
  const r = resolveTimedOption(overrides, key, ctx, nowMs);
  return r === null ? defaultEnabled : r === 'enabled';
}

/** Apply `permission:<code>` overrides to an effective permission set.
 *  Deny removes the code (from both lists); a timed grant adds it to
 *  `permissions` only — never to customRolePermissions, so platform-
 *  wide staff-read gates (staffMayReadAll) are not widened by a grant.
 *  Forbidden codes are never granted; `*` is never touched (the owner
 *  identity cannot be timed away — lockout protection). */
export function applyTimedPermissionOverrides(
  permissions: string[], customRolePermissions: string[],
  overrides: TimedOptionOverride[],
  ctx: { userId?: string | null; vendorId?: string | null },
  nowMs: number = Date.now(),
): { permissions: string[]; customRolePermissions: string[] } {
  if (!overrides?.length || permissions.includes('*')) {
    return { permissions, customRolePermissions };
  }
  const perms = new Set(permissions);
  const custom = new Set(customRolePermissions);
  const keys = new Set(
    overrides.filter((o) => o.key.startsWith('permission:')).map((o) => o.key),
  );
  for (const key of keys) {
    const code = key.slice('permission:'.length);
    if (!code || code === '*') continue;
    const state = resolveTimedOption(overrides, key, ctx, nowMs);
    if (state === 'disabled') { perms.delete(code); custom.delete(code); }
    else if (state === 'enabled' && !TIMED_GRANT_FORBIDDEN.has(code)) perms.add(code);
  }
  return { permissions: [...perms].sort(), customRolePermissions: [...custom].sort() };
}
