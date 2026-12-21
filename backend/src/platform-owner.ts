// Platform Owner identity (Hassan condition 2026-12-18): Ahmed
// alone, not any admin. The seed owner account is role=admin with
// this email; PLATFORM_OWNER_EMAIL may override it server-side —
// unset or blank falls back to the seed identity, and a
// non-matching value fails closed (nobody passes) rather than
// opening owner-only surfaces. Leaf module (adversarial audit2
// 2026-12-21) so common.ts's impersonation binding can check the
// same identity without an rbac<->common import cycle; rbac.ts
// re-exports these names for its existing importers.
export const DEFAULT_PLATFORM_OWNER_EMAIL = 'ahmed99220022@gmail.com';
export function platformOwnerEmail(): string {
  return (
    (process.env.PLATFORM_OWNER_EMAIL ?? '').trim().toLowerCase() ||
    DEFAULT_PLATFORM_OWNER_EMAIL
  );
}

/** True only for the Platform Owner identity row: DB role admin
 *  AND the owner email. */
export function isPlatformOwnerIdentity(
  db: { role?: string | null; email?: string | null } | null | undefined,
): boolean {
  return (
    db?.role === 'admin' &&
    (db.email ?? '').trim().toLowerCase() === platformOwnerEmail()
  );
}
