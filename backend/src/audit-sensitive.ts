// Mandatory audit for sensitive operations (Hassan P1, 2026-12-19).
// Records who executed, environment, build SHA, approvals, outcome
// (started/succeeded/failed/rejected) — never secrets. If the
// mandatory audit write is unavailable the sensitive operation does
// NOT run (fail-closed, same pattern as backup auditStrict).
import type { DataSource, EntityManager } from 'typeorm';
import { arabicDiagnosticError } from './http-exception-filter';
import {
  redactAuditDetails as redactAuditDetailsRead,
  redactLogString,
} from './observability';

export class AuditUnavailableError extends Error {
  constructor(cause: string) {
    super(`mandatory audit unavailable: ${cause}`);
    this.name = 'AuditUnavailableError';
  }
}

/** Extra free-text scrub on top of observability's audit redactor
 *  (Hassan batch 2): the old write-side redactor only masked
 *  secret-looking KEYS, so a secret embedded in an error/note string
 *  under an innocuous key was persisted verbatim. Now the write side
 *  runs the same recursive redactor as the read side (sensitive-key
 *  segments at any depth + redactLogString over every string: JWT,
 *  Bearer, key=value, provider keys, emails/phones/cards, dnr./sb_
 *  shapes), plus the shapes below that redactLogString does not
 *  cover: `credential: x` / `password is x` prose and bare
 *  high-entropy token-looking values under plain keys. Legitimate
 *  audit identifiers survive: UUIDs, 64-hex hashes, and values under
 *  *Id/*Hash/*Sha keys are exempt from the bare-token rule. */
const PROSE_SECRET =
  /\b(password|passwd|pwd|secret|token|credential|api[_-]?key|private[_-]?key|access[_-]?key|authorization|cookie|session)\b(["']?\s*(?:is|:|=)\s*)("[^"]*"|'[^']*'|[^\s,;'"}]+)/gi;
const BARE_TOKEN = /\b[A-Za-z0-9_-]{40,}\b/g;
const UUID_VALUE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX64_VALUE = /^[0-9a-f]{64}$/i;
const IDENTIFIER_KEY =
  /(^|[_-])(id|ids|uuid|hash|sha256|sha)$|Id$|Ids$|Hash$|Sha256$/;

function scrubBareSecrets(value: unknown, key = ''): unknown {
  if (typeof value === 'string') {
    let s = value.replace(PROSE_SECRET, '$1$2[redacted]');
    if (
      !IDENTIFIER_KEY.test(key) &&
      !UUID_VALUE.test(s.trim()) &&
      !HEX64_VALUE.test(s.trim())
    ) {
      s = s.replace(BARE_TOKEN, (m) =>
        /[a-z]/.test(m) && /[A-Z]/.test(m) && /\d/.test(m)
          ? '[redacted-token]'
          : m,
      );
    }
    return s;
  }
  if (Array.isArray(value)) return value.map((v) => scrubBareSecrets(v, key));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = scrubBareSecrets(v, k);
    }
    return out;
  }
  return value;
}

/** The read-side redactor masks any key with a 'session' segment,
 *  including sessionId — but a session UUID is an audit identifier,
 *  not a credential, and auth audit rows correlate by it. Restore
 *  *Id keys whose original value is exactly a UUID; everything else
 *  the redactor masked stays masked. */
function restoreUuidIdentifiers(
  original: unknown,
  redacted: unknown,
): unknown {
  if (Array.isArray(original) && Array.isArray(redacted)) {
    return redacted.map((v, i) => restoreUuidIdentifiers(original[i], v));
  }
  if (
    original &&
    redacted &&
    typeof original === 'object' &&
    typeof redacted === 'object'
  ) {
    const out: Record<string, unknown> = {
      ...(redacted as Record<string, unknown>),
    };
    for (const [k, v] of Object.entries(original as Record<string, unknown>)) {
      if (/Id$/.test(k) && typeof v === 'string' && UUID_VALUE.test(v)) {
        out[k] = v;
      } else if (k in out) {
        out[k] = restoreUuidIdentifiers(v, out[k]);
      }
    }
    return out;
  }
  return redacted;
}

/** Deep-redact audit details before anything reaches the log:
 *  sensitive keys AND secret-shaped values/free text (see above). */
export function redactAuditDetails(value: unknown): unknown {
  return scrubBareSecrets(
    restoreUuidIdentifiers(value, redactAuditDetailsRead(value)),
  );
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
   *
   * Hassan batch 2: multiTransaction is RESTRICTED to operations
   * that write such an atomic success record inside their own
   * transaction, declared via atomicSuccessRecord (the audit action
   * name). Without that declaration the call is refused BEFORE the
   * 'started' row and before the operation runs — a committed
   * operation whose only success proof is a best-effort post-hoc
   * write is exactly the silent-audit-gap this gate exists to stop.
   * Operations without an atomic record must use the default
   * single-transaction mode, where a failed 'succeeded' write rolls
   * the operation back.
   */
  multiTransaction?: boolean;
  /** Audit action the operation itself writes atomically inside its
   *  own transaction as success proof (e.g.
   *  'backup.restore_committed'). Required with multiTransaction. */
  atomicSuccessRecord?: string;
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
      if (!options.atomicSuccessRecord?.trim()) {
        throw new AuditUnavailableError(
          'multiTransaction requires a declared atomicSuccessRecord ' +
            '(an audit row the operation writes inside its own ' +
            'transaction); refusing to run without atomic success proof',
        );
      }
      // Fail-closed gate: committed before the operation writes
      // anything at all (safety backup included).
      await recordMandatoryAudit(ds, { ...entry, outcome: 'started' });
      const result = await op(null);
      const succeededEntry = {
        ...entry,
        outcome: 'succeeded' as const,
        details: {
          ...(entry.details ?? {}),
          atomicSuccessRecord: options.atomicSuccessRecord,
          ...(options.resultDetails ? options.resultDetails(result) : {}),
        },
      };
      try {
        await recordMandatoryAudit(ds, succeededEntry);
      } catch (firstErr) {
        // One retry: a transient blip must not leave the trail at
        // 'started' when the atomic record already proves success.
        try {
          await recordMandatoryAudit(ds, succeededEntry);
        } catch (auditErr) {
          console.error(
            '[audit] succeeded outcome write failed after committed ' +
              'multi-transaction operation (atomic record ' +
              `${options.atomicSuccessRecord} is the success proof):`,
            redactLogString((auditErr as Error).message),
            redactLogString((firstErr as Error).message),
          );
        }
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

/** Read gate for the audit trail (Hassan batch 2): the Platform
 *  Owner alone (DB role admin AND the owner email — same identity
 *  rule as rbac.assertDestructiveOwnerOnly; the caller passes
 *  rbac.platformOwnerEmail()), or an explicit audit-read grant
 *  ('admin.audit', the code GET /admin/audit-log is guarded by, or
 *  the narrower 'admin.audit.read'). A bare admin role no longer
 *  suffices, and the admin wildcard '*' deliberately does NOT count
 *  as an explicit grant — every admin carries it, so counting it
 *  would reopen the hole. isPlatformOwner is honoured only as an
 *  already-verified owner flag from a trusted caller. */
export function canReadAuditTrail(
  user: {
    role?: string;
    email?: string | null;
    isPlatformOwner?: boolean;
    permissions?: string[];
  },
  ownerEmail?: string,
): boolean {
  if (user.isPlatformOwner) return true;
  const owner = (ownerEmail ?? '').trim().toLowerCase();
  if (
    owner &&
    user.role === 'admin' &&
    (user.email ?? '').trim().toLowerCase() === owner
  ) {
    return true;
  }
  const perms = user.permissions ?? [];
  return perms.includes('admin.audit') || perms.includes('admin.audit.read');
}
