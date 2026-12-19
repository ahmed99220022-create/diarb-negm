// Mandatory audit for sensitive operations (Hassan P1, 2026-12-19).
// Records who executed, environment, build SHA, approvals, outcome
// (started/succeeded/failed/rejected) — never secrets. If the
// mandatory audit write is unavailable the sensitive operation does
// NOT run (fail-closed, same pattern as backup auditStrict).
import type { DataSource, EntityManager } from 'typeorm';
import { arabicDiagnosticError } from './http-exception-filter';

export class AuditUnavailableError extends Error {
  constructor(cause: string) {
    super(`mandatory audit unavailable: ${cause}`);
    this.name = 'AuditUnavailableError';
  }
}

const SECRET_KEY =
  /password|passwd|secret|token|api[_-]?key|authorization|credential|private[_-]?key|otp|pin/i;

/** Deep-redact secret-looking keys before anything reaches the log. */
export function redactAuditDetails(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactAuditDetails);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SECRET_KEY.test(k) ? '[redacted]' : redactAuditDetails(v);
    }
    return out;
  }
  return value;
}

export interface SensitiveAuditEntry {
  actorId: string | null;
  actorName?: string | null;
  actorRole?: string | null;
  action: string;
  resourceType: string;
  resourceId?: string | null;
  outcome: 'started' | 'succeeded' | 'failed' | 'rejected';
  /** Who approved (id/name) when the operation needed approval. */
  approvedBy?: string | null;
  details?: Record<string, unknown>;
}

export function auditEnvironment(): string {
  return process.env.NODE_ENV ?? 'development';
}

export function auditBuildSha(): string | null {
  return (
    process.env.BUILD_SHA ??
    process.env.RAILWAY_GIT_COMMIT_SHA ??
    process.env.GIT_SHA ??
    null
  );
}

type Queryable = Pick<DataSource, 'query'> | Pick<EntityManager, 'query'>;

/** Insert one mandatory audit row. Throws AuditUnavailableError on
 *  any failure — callers must let it abort the sensitive operation. */
export async function recordMandatoryAudit(
  q: Queryable,
  entry: SensitiveAuditEntry,
): Promise<void> {
  const details = redactAuditDetails({
    ...(entry.details ?? {}),
    outcome: entry.outcome,
    ...(entry.approvedBy ? { approvedBy: entry.approvedBy } : {}),
  }) as Record<string, unknown>;
  try {
    await q.query(
      `INSERT INTO audit_log ("actorId", "actorName", "actorRole", action,
         "resourceType", "resourceId", details, "environment", "buildSha")
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9)`,
      [
        entry.actorId,
        entry.actorName?.slice(0, 200) ?? null,
        entry.actorRole ?? null,
        entry.action,
        entry.resourceType,
        entry.resourceId ?? null,
        JSON.stringify(details),
        auditEnvironment(),
        auditBuildSha(),
      ],
    );
  } catch (e) {
    throw new AuditUnavailableError((e as Error).message);
  }
}

/**
 * Run a sensitive operation inside one transaction with mandatory
 * audit: intent row first, then the operation, then the outcome row.
 * If audit is unavailable at any point the transaction rolls back —
 * the operation leaves no effect. A rejected/failed operation still
 * gets its outcome row committed (separate best-effort write after
 * rollback; if that also fails the original error still propagates).
 */
export async function runSensitiveWithAudit<T>(
  ds: DataSource,
  entry: Omit<SensitiveAuditEntry, 'outcome'>,
  op: (em: EntityManager) => Promise<T>,
): Promise<T> {
  try {
    return await ds.transaction(async (em) => {
      await recordMandatoryAudit(em, { ...entry, outcome: 'started' });
      const result = await op(em);
      await recordMandatoryAudit(em, { ...entry, outcome: 'succeeded' });
      return result;
    });
  } catch (e) {
    if (e instanceof AuditUnavailableError) throw e;
    const rejected =
      (e as { status?: number }).status === 403 ||
      /forbidden|not allowed|rejected/i.test((e as Error).message);
    try {
      await recordMandatoryAudit(ds, {
        ...entry,
        outcome: rejected ? 'rejected' : 'failed',
        details: {
          ...(entry.details ?? {}),
          // Never persist the raw exception text (may carry English
          // internals/secrets); fixed Arabic diagnostic per project
          // pattern (R4-D502), raw error stays server-side only.
          error: arabicDiagnosticError('العملية الحساسة'),
          errorCode: (e as { code?: string }).code ?? (e as Error).name,
        },
      });
    } catch {
      // Outcome row could not be written; surface the original error.
    }
    throw e;
  }
}

/** Read gate for the audit trail: platform owner/admin only. */
export function canReadAuditTrail(user: {
  role?: string;
  isPlatformOwner?: boolean;
  permissions?: string[];
}): boolean {
  if (user.isPlatformOwner) return true;
  if (user.role === 'admin') return true;
  return (user.permissions ?? []).includes('admin.audit.read');
}
