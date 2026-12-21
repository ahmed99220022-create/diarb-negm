-- Coverage-service recruiter-history uuid convergence (2026-12-22).
--
-- Defect (reliability7 proof, 2026-12-21): on a database whose
-- vendor_recruiter_history table was created by TypeORM
-- synchronize BEFORE the entity converged to uuid (backup7
-- ff9c21ed), "vendorId"/"employeeId"/"createdById" are
-- varchar(255), while coverage-service-20261221.sql creates them
-- as uuid. Its CREATE TABLE IF NOT EXISTS is then a no-op and the
-- backfill dies on `character varying = uuid`, so the chain stops
-- and scheduler_fencing_tokens is never reached. The applied file
-- is immutable, so this NEW file runs BEFORE it in the chain
-- (run-all.sh / verify-chain.sh) and converges a pre-existing
-- table to the entity/migration types first. On a fresh database
-- the table does not exist yet: this file is a no-op and
-- coverage-service-20261221.sql creates it as uuid. On a database
-- where the chain already applied, this file is simply the next
-- unrecorded file and no-ops on the already-uuid columns.
--
-- Fail-closed: any non-NULL value that is not a well-formed uuid
-- aborts the whole file (the runner wraps it in one transaction)
-- with a count, never a silent delete/NULL/cast. Fix the named
-- rows by hand, then re-run. Idempotent; empty-DB safe; deletes
-- nothing. RLS re-asserted in-file (no new table).
DO $covuuid$
DECLARE
  col text;
  col_type text;
  bad bigint;
  nulls bigint;
  uuid_re constant text :=
    '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
BEGIN
  -- The coverage-service backfill casts vendors."recruitedByEmployeeId"
  -- after a loose '^[0-9a-fA-F-]{36}$' filter, which also matches
  -- non-uuid strings (e.g. 36 hyphens) whose cast then crashes the
  -- chain cryptically. Name that data problem here, fail-closed,
  -- before the backfill runs. Values are never rewritten.
  IF EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_schema = 'public' AND table_name = 'vendors'
                AND column_name = 'recruitedByEmployeeId') THEN
    EXECUTE 'SELECT count(*) FROM vendors
              WHERE "recruitedByEmployeeId" ~ ''^[0-9a-fA-F-]{36}$''
                AND "recruitedByEmployeeId" !~ $1'
      INTO bad USING uuid_re;
    IF bad > 0 THEN
      RAISE EXCEPTION
        'coverage-service-recruiter-uuid: % vendors.recruitedByEmployeeId value(s) look like a uuid to the coverage-service backfill filter but are not well-formed uuids; fix them by hand and re-run (nothing was changed)',
        bad;
    END IF;
  END IF;

  IF to_regclass('public.vendor_recruiter_history') IS NULL THEN
    RAISE NOTICE 'coverage-service-recruiter-uuid: vendor_recruiter_history absent (fresh DB); coverage-service-20261221.sql will create it as uuid';
    RETURN;
  END IF;

  FOREACH col IN ARRAY ARRAY['vendorId', 'employeeId', 'createdById'] LOOP
    SELECT data_type INTO col_type
      FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = 'vendor_recruiter_history'
       AND column_name = col;
    IF col_type IS NULL THEN
      -- Partial-schema table missing the column entirely: add it
      -- with the entity type (vendorId NOT NULL is enforced below
      -- only when no NULLs exist, else fail-closed).
      EXECUTE format(
        'ALTER TABLE vendor_recruiter_history ADD COLUMN %I uuid', col);
    ELSIF col_type <> 'uuid' THEN
      EXECUTE format(
        'SELECT count(*) FROM vendor_recruiter_history
          WHERE %I IS NOT NULL AND %I::text !~ $1', col, col)
        INTO bad USING uuid_re;
      IF bad > 0 THEN
        RAISE EXCEPTION
          'coverage-service-recruiter-uuid: % vendor_recruiter_history."%" value(s) are not well-formed uuids; refusing to convert % to uuid (nothing was changed) — fix the rows by hand and re-run',
          bad, col, col_type;
      END IF;
      EXECUTE format(
        'ALTER TABLE vendor_recruiter_history
           ALTER COLUMN %I TYPE uuid USING %I::uuid', col, col);
    END IF;
  END LOOP;

  -- vendorId is NOT NULL in both the entity and the creating
  -- migration; a synchronize/partial table may lack that. Enforce
  -- it only over clean data, fail-closed over NULLs.
  SELECT count(*) INTO nulls
    FROM vendor_recruiter_history WHERE "vendorId" IS NULL;
  IF nulls > 0 THEN
    RAISE EXCEPTION
      'coverage-service-recruiter-uuid: % vendor_recruiter_history row(s) have NULL "vendorId"; refusing to guess an owner (nothing was changed) — fix the rows by hand and re-run',
      nulls;
  END IF;
  ALTER TABLE vendor_recruiter_history
    ALTER COLUMN "vendorId" SET NOT NULL;

  ALTER TABLE vendor_recruiter_history ENABLE ROW LEVEL SECURITY;
  IF EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_schema = 'public'
                AND table_name = 'vendor_recruiter_history'
                AND column_name = 'effectiveFrom') THEN
    CREATE INDEX IF NOT EXISTS "IDX_vendor_recruiter_history_vendor_from"
      ON vendor_recruiter_history ("vendorId", "effectiveFrom");
  END IF;
  CREATE INDEX IF NOT EXISTS "IDX_vendor_recruiter_history_employee"
    ON vendor_recruiter_history ("employeeId");
END
$covuuid$;
