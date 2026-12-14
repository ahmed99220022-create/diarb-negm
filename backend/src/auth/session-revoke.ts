// Central session revocation shared by admin/ops paths that must kill
// every continuous session at once (account disable, admin/employee
// password reset): revoke all auth_sessions rows + bump tokenVersion
// (also kills impersonation tokens). Best-effort on the sessions table
// so a pre-migration DB cannot break the primary action — the account
// status / mustChangePassword / tokenVersion gates still apply.
import type { DataSource } from 'typeorm';
import { redactLogString } from '../observability';
import { ForbiddenException } from '@nestjs/common';
import { stepUpSatisfied, sessionPolicyExpired } from './session-policy';

/** Tier-1 step-up gate for modules that only hold a DataSource
 *  (admin/ops) — same rule as AuthService.assertStepUp, fail-closed:
 *  no sid, unknown/revoked/expired/risky session, or stale password
 *  proof all refuse with STEP_UP_REQUIRED (frontend prompts for the
 *  password, calls POST /auth/step-up, retries once). Unlike
 *  revokeAllUserSessions this is NOT best-effort: a DB error here
 *  must not silently waive the gate. */
export async function assertStepUpFor(
  ds: DataSource, userId: string, sid?: string | null,
): Promise<void> {
  const deny = () => new ForbiddenException('لازم تأكّد كلمة المرور الأول — STEP_UP_REQUIRED');
  if (!sid) throw deny();
  const rows = await ds.query(
    `SELECT s."authTimeAt", s."stepUpRequired", s."revokedAt", s."expiresAt",
            s."createdAt", s."lastUsedAt", u.role AS "userRole"
       FROM auth_sessions s LEFT JOIN users u ON u.id = s."userId"
      WHERE s.id = $1 AND s."userId" = $2`,
    [sid, userId],
  );
  const s = Array.isArray(rows) ? rows[0] : null;
  if (!s || s.revokedAt || sessionPolicyExpired(s.userRole ?? null, s)) throw deny();
  const authTime = s.authTimeAt ? new Date(s.authTimeAt).getTime() : null;
  if (!stepUpSatisfied({ authTime, stepUpRequired: s.stepUpRequired })) throw deny();
}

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
    console.error('[auth] session revoke failed:', redactLogString((e as Error).message));
  }
  try {
    await ds.query(
      `UPDATE users SET "tokenVersion" = COALESCE("tokenVersion", 0) + 1 WHERE id = $1`,
      [userId],
    );
  } catch (e) {
    console.error('[auth] tokenVersion bump failed:', redactLogString((e as Error).message));
  }
}
