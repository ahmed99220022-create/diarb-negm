-- validation/validate-constraints.sql — VALIDATE every NOT VALID
-- FK_dbh_/CK_dbh_ constraint from ultimate-db-hardening.sql, plus
-- FK_platform_backup_chunks_backup when its convergent recreation
-- had to land NOT VALID (orphan chunks).
-- VALIDATE scans existing rows (SHARE UPDATE EXCLUSIVE lock: writes
-- continue). Each constraint is attempted independently: failures
-- are reported as NOTICEs and left NOT VALID (still enforcing new
-- writes) — fix the rows orphan-scan.sql names, then re-run.
-- Exit code is 0 even with failures; read the output / final count.
DO $$
DECLARE c record; ok int := 0; failed int := 0;
BEGIN
  FOR c IN SELECT conname, conrelid::regclass AS tbl FROM pg_constraint
            WHERE (conname LIKE 'FK_dbh\_%' OR conname LIKE 'CK_dbh\_%'
              OR conname = 'FK_platform_backup_chunks_backup')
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
 WHERE conname LIKE 'FK_dbh\_%' OR conname LIKE 'CK_dbh\_%'
    OR conname = 'FK_platform_backup_chunks_backup'
 ORDER BY convalidated, conname;
