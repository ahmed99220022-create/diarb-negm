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

/** TypeORM's pg driver resolves `UPDATE/DELETE ... RETURNING` as
 *  `[rows, affectedCount]`, NOT as the rows array itself (verified
 *  live 2026-12-22 on a migrated schema: `[[], 0]`). Treating the
 *  tuple as rows made every `r.id` undefined — revoke-all
 *  (exceptCurrent) then stamped ALL logout nonces (killing the
 *  current session's access token) and reported a constant count
 *  of 2. Unwrap both shapes: real driver tuple and the plain rows
 *  array fake DataSources in unit specs return. */
export function returningRows<T>(result: unknown): T[] {
  if (!Array.isArray(result)) return [];
  if (
    result.length === 2 &&
    Array.isArray(result[0]) &&
    typeof result[1] === 'number'
  ) {
    return result[0] as T[];
  }
  return result as T[];
}

/** Tier-1 step-up gate for modules that only hold a DataSource
 *  (admin/ops) — same rule as AuthService.assertStepUp, fail-closed:
 *  no sid, unknown/revoked/expired/risky session, or stale password
 *  proof all refuse with STEP_UP_REQUIRED (frontend prompts for the
 *  password, calls POST /auth/step-up, retries once). Unlike
 *  revokeAllUserSessions this is NOT best-effort: a DB error here
 *  must not silently waive the gate. */
export async function assertStepUpFor(
  ds: DataSource,
  userId: string,
  sid?: string | null,
): Promise<void> {
  const deny = () =>
    new ForbiddenException('لازم تأكّد كلمة المرور الأول — STEP_UP_REQUIRED');
  if (!sid) throw deny();
  interface SessionRow {
    authTimeAt: string | Date | null;
    stepUpRequired: boolean | null;
    revokedAt: string | Date | null;
    expiresAt: string | Date | null;
    createdAt: string | Date | null;
    lastUsedAt: string | Date | null;
    userRole: string | null;
  }
  const rows: unknown = await ds.query(
    `SELECT s."authTimeAt", s."stepUpRequired", s."revokedAt", s."expiresAt",
            s."createdAt", s."lastUsedAt", u.role AS "userRole"
       FROM auth_sessions s LEFT JOIN users u ON u.id = s."userId"
      WHERE s.id = $1 AND s."userId" = $2`,
    [sid, userId],
  );
  const s: SessionRow | null =
    Array.isArray(rows) && rows[0] && typeof rows[0] === 'object'
      ? (rows[0] as SessionRow)
      : null;
  if (!s || s.revokedAt || sessionPolicyExpired(s.userRole ?? null, s))
    throw deny();
  const authTime = s.authTimeAt ? new Date(s.authTimeAt).getTime() : null;
  if (!stepUpSatisfied({ authTime, stepUpRequired: s.stepUpRequired }))
    throw deny();
}

export async function revokeAllUserSessions(
  ds: DataSource,
  userId: string,
  reason: string,
): Promise<boolean> {
  // Fix D: atomic on a real DataSource — session rows and the
  // tokenVersion bump commit or roll back together (previously two
  // independent best-effort updates: a failed session update left
  // refresh tokens that could resurrect the account after
  // reactivation, and a failed tv bump left imp/access tokens
  // live). Returns whether the atomic revoke landed. Fallback
  // (fake DS in unit specs, or a pre-migration DB where the
  // transaction rolls back): the tv bump alone is retried — it is
  // the kill switch for access/imp tokens and, with session-tv
  // equality in refresh, for refresh tokens too.
  const bump = async (): Promise<boolean> => {
    try {
      await ds.query(
        `UPDATE users SET "tokenVersion" = COALESCE("tokenVersion", 0) + 1 WHERE id = $1`,
        [userId],
      );
      return true;
    } catch (e) {
      console.error(
        '[auth] tokenVersion bump failed:',
        redactLogString((e as Error).message),
      );
      return false;
    }
  };
  if (
    typeof ds.transaction === 'function' &&
    (ds as unknown as Record<string, unknown>).driver &&
    (ds as unknown as Record<string, unknown>).options
  ) {
    try {
      await ds.transaction(async (tx) => {
        await tx.query(
          `UPDATE auth_sessions SET "revokedAt" = now(), "revokeReason" = $2, "updatedAt" = now()
            WHERE "userId" = $1 AND "revokedAt" IS NULL`,
          [userId, reason],
        );
        await tx.query(
          `UPDATE users SET "tokenVersion" = COALESCE("tokenVersion", 0) + 1 WHERE id = $1`,
          [userId],
        );
      });
      return true;
    } catch (e) {
      console.error(
        '[auth] atomic session revoke failed, tv-bump fallback:',
        redactLogString((e as Error).message),
      );
      return bump();
    }
  }
  try {
    await ds.query(
      `UPDATE auth_sessions SET "revokedAt" = now(), "revokeReason" = $2, "updatedAt" = now()
        WHERE "userId" = $1 AND "revokedAt" IS NULL`,
      [userId, reason],
    );
  } catch (e) {
    console.error(
      '[auth] session revoke failed:',
      redactLogString((e as Error).message),
    );
  }
  return bump();
}
