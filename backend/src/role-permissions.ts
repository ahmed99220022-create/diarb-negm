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
  return [...out].sort();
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
    return [...new Set((input as string[]).map((c) => c.trim()))].sort();
  }
  if (typeof input === 'object') return rolePermissionsFromMap(input);
  throw new Error('permissions must be an array of codes or a {domain: {r,w,a,d,m}} map');
}
