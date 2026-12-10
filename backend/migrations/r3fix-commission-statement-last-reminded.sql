-- R3-D129 backstop for DB_SYNCHRONIZE=false deploys (house style:
-- the column is added by synchronize; this file is the backstop).
-- Daily commission-reminder claim marker on commission_statements.
-- No new table here — one column only, so no RLS needed
-- (~/AGENTS.md rule covers new tables).
ALTER TABLE commission_statements ADD COLUMN IF NOT EXISTS "lastRemindedOn" varchar(10);
