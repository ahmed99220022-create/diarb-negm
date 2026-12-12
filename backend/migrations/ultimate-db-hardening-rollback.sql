-- Rollback for ultimate-db-hardening.sql: drops exactly the FK/CHECK
-- constraints that file adds (by name prefix FK_dbh_ / CK_dbh_).
-- Safe to re-run; no-op when absent. Does NOT touch data.
DO $$
DECLARE c record;
BEGIN
  FOR c IN SELECT conname, conrelid::regclass AS tbl FROM pg_constraint
            WHERE conname LIKE 'FK_dbh\_%' OR conname LIKE 'CK_dbh\_%'
  LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', c.tbl, c.conname);
  END LOOP;
END $$;
