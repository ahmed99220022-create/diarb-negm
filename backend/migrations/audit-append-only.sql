-- Audit log append-only at the DATABASE level (batch gaps
-- 2026-12-15). Mirror of src/audit-append-only.ts (the boot path
-- enforces the same SQL on every boot because nothing runs this
-- chain in the deploy path; this file covers synchronize-off
-- deploys). UPDATE/DELETE/TRUNCATE on audit_log raise; INSERT
-- stays open. Idempotent. No new table (nothing to RLS-enable).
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
