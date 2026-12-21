-- validation/validate-constraints.sql — VALIDATE every NOT VALID
-- FK/CHECK constraint in the public schema (coverage P2-8: the
-- old prefix list FK_dbh_/CK_dbh_ + FK_platform_backup_chunks_backup
-- silently missed coupons_type_check, the quantity_type checks,
-- CK_cov_* status checks and any future NOT VALID constraint).
-- VALIDATE scans existing rows (SHARE UPDATE EXCLUSIVE lock: writes
-- continue). Each constraint is attempted independently: failures
-- are reported as NOTICEs and left NOT VALID (still enforcing new
-- writes) — fix the rows orphan-scan.sql names, then re-run.
-- After attempting every constraint, the script RAISES if any are
-- still NOT VALID, so `psql -v ON_ERROR_STOP=1` exits non-zero and
-- automation cannot mistake a partial validation for success
-- (Task E audit 2026-12-14; previously it exited 0 with failures).
-- coverage-db-convergent.sql attempts the same validation on
-- every run-all.sh run with warnings instead of a hard failure.
DO $$
DECLARE c record; ok int := 0; failed int := 0;
BEGIN
  FOR c IN SELECT conname, conrelid::regclass AS tbl FROM pg_constraint
            WHERE connamespace = 'public'::regnamespace
              AND contype IN ('f', 'c')
              AND NOT convalidated
            ORDER BY conname
  LOOP
    BEGIN
      EXECUTE format('ALTER TABLE %s VALIDATE CONSTRAINT %I', c.tbl, c.conname);
      ok := ok + 1;
      RAISE NOTICE 'VALIDATED % on %', c.conname, c.tbl;
    EXCEPTION WHEN OTHERS THEN
      failed := failed + 1;
      RAISE NOTICE 'STILL NOT VALID % on %: %', c.conname, c.tbl, SQLERRM;
    END;
  END LOOP;
  RAISE NOTICE 'validate-constraints: % validated, % still not valid', ok, failed;
END $$;
SELECT conname, conrelid::regclass AS tbl, convalidated
  FROM pg_constraint
 WHERE connamespace = 'public'::regnamespace
   AND contype IN ('f', 'c')
 ORDER BY convalidated, conname;
DO $$
DECLARE remaining int;
BEGIN
  SELECT count(*) INTO remaining FROM pg_constraint
   WHERE connamespace = 'public'::regnamespace
     AND contype IN ('f', 'c')
     AND NOT convalidated;
  IF remaining > 0 THEN
    RAISE EXCEPTION 'validate-constraints: % constraint(s) still NOT VALID — fix the rows orphan-scan.sql names and re-run', remaining;
  END IF;
END $$;
