// Audit log append-only at the DATABASE level (batch gaps
// 2026-12-15). Until now append-only was convention only: no
// update/delete endpoint exists, but any code path (or compromised
// DB credential with table-owner rights) could UPDATE/DELETE/
// TRUNCATE audit_log silently. A BEFORE UPDATE OR DELETE trigger
// plus a BEFORE TRUNCATE statement trigger raise on every attempt;
// INSERT stays open (every writer keeps working unchanged).
//
// Same root-cause pattern as rls.ts: nothing runs the migration
// chain in the deploy path, so the backend enforces this itself on
// every boot (main.ts, boot leader, fail-closed in production-like
// envs). The migration-chain mirror is
// migrations/audit-append-only.sql for synchronize-off deploys.
// Idempotent: CREATE OR REPLACE FUNCTION + DROP TRIGGER IF EXISTS
// + CREATE TRIGGER, so re-boots and chain re-runs converge.
// No new table is created (no RLS-in-own-migration case); the
// function/trigger live beside audit_log itself.
import type { DataSource } from 'typeorm';
import { withEnsureAdvisoryLock } from './ensure-lock';

export const AUDIT_APPEND_ONLY_SQL = `
CREATE OR REPLACE FUNCTION public.audit_log_append_only()
RETURNS trigger
LANGUAGE plpgsql
AS $fn$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only: % is forbidden', TG_OP
    USING ERRCODE = 'raise_exception';
END;
$fn$;
DROP TRIGGER IF EXISTS trg_audit_log_append_only ON public.audit_log;
CREATE TRIGGER trg_audit_log_append_only
  BEFORE UPDATE OR DELETE ON public.audit_log
  FOR EACH ROW EXECUTE FUNCTION public.audit_log_append_only();
DROP TRIGGER IF EXISTS trg_audit_log_no_truncate ON public.audit_log;
CREATE TRIGGER trg_audit_log_no_truncate
  BEFORE TRUNCATE ON public.audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION public.audit_log_append_only();
`;

export interface AuditAppendOnlyResult {
  enforced: boolean;
  /** Trigger names verified present after enforcement. */
  triggers: string[];
}

/** Install + verify the append-only triggers. Throws when the
 *  table is missing or the triggers do not verify — the caller
 *  (main.ts) fails closed in production-like envs, exactly like
 *  the RLS boot gate: serving with a mutable audit log is worse
 *  than not serving. */
export async function enforceAuditAppendOnly(
  ds: DataSource,
): Promise<AuditAppendOnlyResult> {
  return withEnsureAdvisoryLock(ds, 'audit_append_only.ensure', () =>
    enforceAuditAppendOnlyInner(ds),
  );
}

async function enforceAuditAppendOnlyInner(
  ds: DataSource,
): Promise<AuditAppendOnlyResult> {
  await ds.query(AUDIT_APPEND_ONLY_SQL);
  const rows = await ds.query<Array<{ tgname: string }>>(
    `SELECT tgname FROM pg_trigger
      WHERE tgrelid = 'public.audit_log'::regclass
        AND NOT tgisinternal
        AND tgname IN ('trg_audit_log_append_only', 'trg_audit_log_no_truncate')
      ORDER BY tgname`,
  );
  const triggers = rows.map((r) => r.tgname);
  if (triggers.length !== 2) {
    throw new Error(
      `audit append-only triggers missing after enforce: ${triggers.join(',') || 'none'}`,
    );
  }
  return { enforced: true, triggers };
}
