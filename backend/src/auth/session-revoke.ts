// Central session revocation shared by admin/ops paths that must kill
// every continuous session at once (account disable, admin/employee
// password reset): revoke all auth_sessions rows + bump tokenVersion
// (also kills impersonation tokens). Best-effort on the sessions table
// so a pre-migration DB cannot break the primary action — the account
// status / mustChangePassword / tokenVersion gates still apply.
import type { DataSource } from 'typeorm';

export async function revokeAllUserSessions(
  ds: DataSource, userId: string, reason: string,
): Promise<void> {
  try {
    await ds.query(
      `UPDATE auth_sessions SET "revokedAt" = now(), "revokeReason" = $2, "updatedAt" = now()
        WHERE "userId" = $1 AND "revokedAt" IS NULL`,
      [userId, reason],
    );
  } catch (e) {
    console.error('[auth] session revoke failed:', (e as Error).message);
  }
  try {
    await ds.query(
      `UPDATE users SET "tokenVersion" = COALESCE("tokenVersion", 0) + 1 WHERE id = $1`,
      [userId],
    );
  } catch (e) {
    console.error('[auth] tokenVersion bump failed:', (e as Error).message);
  }
}
