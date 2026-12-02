// Role permission shapes (fix round 15 follow-up, B15-6) — pure
// functions, no imports, so the jest unit suite can cover them
// (the unit suite cannot import @nestjs/typeorm v11, ESM-only —
// same rule as delivery-math.ts / refund-rules.ts).
//
// The frontend's role editor sends permissions as a MAP
// `{domain: {r, w, a, d, m}}` (1 = ticked), while the server stores
// an ARRAY of permission codes (`'orders.view'`, …) and the guard
// matches codes exactly. The mapping (API.md §13.39):
//   r -> '<domain>.view'                 w -> '<domain>.create' + '<domain>.update'
//   a -> '<domain>.approve'              d -> '<domain>.delete'
//   m -> '<domain>.manage'
// A domain key that is itself a full code with no action suffix
// (e.g. `'admin.users'`, `'tickets.assign'`) maps its `r` tick to
// that code verbatim, and its w/a/d/m ticks are ignored (no code can
// be derived from them). The map is a VIEW of the array: the array
// stays the truth, and the conversion round-trips for every code the
// codebase uses. Validation failures throw Error — the caller
// (AdminService) converts them to BadRequestException.

export type RolePermsMap = Record<string, { r: number; w: number; a: number; d: number; m: number }>;

const ROLE_PERM_ACTIONS: Record<string, string[]> = {
  r: ['view'], w: ['create', 'update'], a: ['approve'], d: ['delete'], m: ['manage'],
};
const ROLE_PERM_ACTION_TO_KEY: Record<string, string> = {
  view: 'r', create: 'w', update: 'w', approve: 'a', delete: 'd', manage: 'm',
};

function emptyPermsRow(): { r: number; w: number; a: number; d: number; m: number } {
  return { r: 0, w: 0, a: 0, d: 0, m: 0 };
}

/** R35 (D-65) — the WHITELIST of permission codes a custom role may hold.
 *  A code is grantable iff it is `<domain>.<action>` with a KNOWN domain
 *  and a KNOWN action, or one of the explicit full codes below. The old
 *  normalize() accepted ANY string, so a crafted request could put
 *  `admin.users`, `admin.config`, `admin.roles`, `admin.audit`,
 *  `admin.delivery_fees` — or the `*` wildcard — into a staff role and
 *  hand a receptionist owner powers. Those are now rejected:
 *    - '*' (the admin wildcard) — no dot, never grantable.
 *    - admin.* — 'users'/'config'/'roles'/'audit'/'delivery_fees' are
 *      not actions, and no admin.* code is in the full-code list, so
 *      every admin.* code is rejected. `admin.reports` is the ONE
 *      exception (full-code list): the seeded accountant role holds it
 *      (it reads the dues summary) and it confers no write power.
 *  The domain set is every domain the codebase actually uses (all
 *  @RequirePermissions codes + BASE_ROLE_PERMISSIONS) PLUS the role
 *  editor's five legacy local domains (cats, merchants, subs, payments,
 *  marketing): the shipped editor sends those keys, and the server has
 *  always stored them as inert codes no guard matches (a pre-existing
 *  editor-mapping gap, NOT changed here — translating them to real
 *  server codes would silently grant powers the owner never
 *  effectively granted). They stay inert; they just must not 400 the
 *  owner's every editor save.
 *  The action set is every action a guard or the editor's r/w/a/d/m
 *  expansion actually produces (view/create/update/approve/delete/
 *  manage/cancel/accept/assign/update_status/apply); the odd-suffix codes
 *  (confirm_payment, cash_proof, update_own, assign, execute) live in
 *  the explicit full-code list so e.g. 'tickets.confirm_payment'
 *  cannot be invented. */
const GRANTABLE_DOMAINS: ReadonlySet<string> = new Set([
  'addresses', 'ads', 'badges', 'bookings', 'categories', 'couriers',
  'deliveries', 'departments', 'employees', 'hall-pricing', 'jobs',
  'myorders', 'notifications', 'ops', 'orders', 'products', 'refunds',
  'resources', 'seekers', 'service_requests', 'subscriptions', 'tasks',
  'tickets', 'vendor_team', 'vendors', 'viewing', 'wallet',
  // Legacy role-editor local domains (see header comment — inert codes).
  'cats', 'merchants', 'subs', 'payments', 'marketing',
]);
const GRANTABLE_ACTIONS: ReadonlySet<string> = new Set([
  'view', 'create', 'update', 'approve', 'delete', 'manage',
  'cancel', 'accept', 'assign', 'update_status', 'apply',
]);
const GRANTABLE_FULL_CODES: ReadonlySet<string> = new Set([
  'admin.reports',
  'tickets.assign',
  'vendors.update_own',
  'orders.confirm_payment', 'bookings.confirm_payment',
  'refunds.cash_proof', 'refunds.execute',
]);

/** Is this code grantable to a custom role? (Exported for tests.) */
export function isGrantablePermission(code: string): boolean {
  if (typeof code !== 'string' || !code || code === '*') return false;
  if (GRANTABLE_FULL_CODES.has(code)) return true;
  const i = code.lastIndexOf('.');
  if (i <= 0) return false;
  return GRANTABLE_DOMAINS.has(code.slice(0, i))
    && GRANTABLE_ACTIONS.has(code.slice(i + 1));
}

/** Reject any code no custom role may hold (see above).
 *  Throws Error — the caller (AdminService) converts it to 400. */
export function assertGrantablePermissions(codes: string[]): void {
  for (const c of codes) {
    if (!isGrantablePermission(c)) {
      throw new Error(`permission is not grantable to a custom role: ${c}`);
    }
  }
}

export function rolePermissionsFromMap(map: unknown): string[] {
  if (map == null) return [];
  if (Array.isArray(map)) return normalizeRolePermissions(map);
  if (typeof map !== 'object') {
    throw new Error('permissions must be an array of codes or a {domain: {r,w,a,d,m}} map');
  }
  const out = new Set<string>();
  for (const [domain, ticks] of Object.entries(map as Record<string, unknown>)) {
    if (!domain.trim() || typeof ticks !== 'object' || ticks === null) continue;
    const lastDot = domain.lastIndexOf('.');
    const suffix = lastDot > 0 ? domain.slice(lastDot + 1) : '';
    const isFullCode = suffix !== '' && !(suffix in ROLE_PERM_ACTION_TO_KEY);
    for (const [key, actions] of Object.entries(ROLE_PERM_ACTIONS)) {
      const ticked = (ticks as Record<string, unknown>)[key];
      if (ticked !== 1 && ticked !== true) continue;
      if (isFullCode) {
        // A full code (e.g. 'admin.users') only has an r tick.
        if (key === 'r') out.add(domain);
        continue;
      }
      for (const action of actions) out.add(`${domain}.${action}`);
    }
  }
  const codes = [...out].sort();
  assertGrantablePermissions(codes);
  return codes;
}

export function rolePermissionsToMap(codes: string[]): RolePermsMap {
  const out: RolePermsMap = {};
  for (const code of codes) {
    if (typeof code !== 'string' || !code.trim()) continue;
    const lastDot = code.lastIndexOf('.');
    const suffix = lastDot > 0 ? code.slice(lastDot + 1) : '';
    const key = ROLE_PERM_ACTION_TO_KEY[suffix];
    if (key) {
      const domain = code.slice(0, lastDot);
      (out[domain] ??= emptyPermsRow())[key as 'r' | 'w' | 'a' | 'd' | 'm'] = 1;
    } else {
      // A code with no action suffix is its own domain, r tick.
      (out[code] ??= emptyPermsRow()).r = 1;
    }
  }
  return out;
}

/** Accept either stored shape and return the canonical sorted code
 *  array. A code must be a non-empty string; anything else is an
 *  Error (never silently dropped — a dropped permission would look
 *  like a saved tick that does nothing). */
export function normalizeRolePermissions(input: unknown): string[] {
  if (input == null) return [];
  if (Array.isArray(input)) {
    for (const c of input) {
      if (typeof c !== 'string' || !c.trim()) {
        throw new Error('permissions must be non-empty permission codes');
      }
    }
    const codes = [...new Set((input as string[]).map((c) => c.trim()))].sort();
    assertGrantablePermissions(codes);
    return codes;
  }
  if (typeof input === 'object') return rolePermissionsFromMap(input);
  throw new Error('permissions must be an array of codes or a {domain: {r,w,a,d,m}} map');
}
