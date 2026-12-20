// Mandatory audit for sensitive operations (Hassan P1, 2026-12-19).
// Records who executed, environment, build SHA, approvals, outcome
// (started/succeeded/failed/rejected) — never secrets. If the
// mandatory audit write is unavailable the sensitive operation does
// NOT run (fail-closed, same pattern as backup auditStrict).
import type { DataSource, EntityManager } from 'typeorm';
import { arabicDiagnosticError } from './http-exception-filter';
import { redactLogString } from './observability';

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

export interface SensitiveAuditOptions<T> {
  /**
   * The operation manages its own transactions and cannot share the
   * audit transaction (owner restore: safety-backup creation plus a
   * separate restore transaction; holding the audit chain-head lock
   * across both would deadlock the safety backup's own audit writes).
   * The mandatory 'started' row is committed FIRST, on its own: if
   * that write fails the operation never runs and nothing is written.
   * The outcome row follows the operation; for restore the atomic
   * in-transaction 'backup.restore_committed' row is the success
   * proof, so a failed post-hoc 'succeeded' write is logged, not
   * turned into a false failure of an already-committed restore.
   */
  multiTransaction?: boolean;
  /** Extra non-secret details for the 'succeeded' row. */
  resultDetails?: (result: T) => Record<string, unknown>;
}

/**
 * Run a sensitive operation with mandatory audit: intent row first,
 * then the operation, then the outcome row. Default: all inside one
 * transaction — if audit is unavailable at any point the transaction
 * rolls back and the operation leaves no effect. A rejected/failed
 * operation still gets its outcome row committed (separate
 * best-effort write after rollback; if that also fails the original
 * error still propagates). See multiTransaction for operations that
 * own their transactions (restore).
 */
export async function runSensitiveWithAudit<T>(
  ds: DataSource,
  entry: Omit<SensitiveAuditEntry, 'outcome'>,
  op: (em: EntityManager | null) => Promise<T>,
  options: SensitiveAuditOptions<T> = {},
): Promise<T> {
  try {
    if (options.multiTransaction) {
      // Fail-closed gate: committed before the operation writes
      // anything at all (safety backup included).
      await recordMandatoryAudit(ds, { ...entry, outcome: 'started' });
      const result = await op(null);
      try {
        await recordMandatoryAudit(ds, {
          ...entry,
          outcome: 'succeeded',
          details: {
            ...(entry.details ?? {}),
            ...(options.resultDetails ? options.resultDetails(result) : {}),
          },
        });
      } catch (auditErr) {
        console.error(
          '[audit] succeeded outcome write failed after committed ' +
            'multi-transaction operation:',
          redactLogString((auditErr as Error).message),
        );
      }
      return result;
    }
    return await ds.transaction(async (em) => {
      await recordMandatoryAudit(em, { ...entry, outcome: 'started' });
      const result = await op(em);
      await recordMandatoryAudit(em, {
        ...entry,
        outcome: 'succeeded',
        details: {
          ...(entry.details ?? {}),
          ...(options.resultDetails ? options.resultDetails(result) : {}),
        },
      });
      return result;
    });
  } catch (e) {
    if (e instanceof AuditUnavailableError) throw e;
    const status = (e as { status?: number }).status;
    const rejected =
      (typeof status === 'number' && status >= 400 && status < 500) ||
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
          ...(typeof status === 'number' ? { status } : {}),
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
