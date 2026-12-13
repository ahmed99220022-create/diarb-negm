-- ============================================================================
-- Blocker-documents — verification_documents.fileUrl length alignment
-- (2026-12-13, local branch blocker-documents).
--
-- Why: the CreateDocDto allowed fileUrl up to 2048 chars while the
-- column was varchar(255) (TypeORM default), so a long app-issued
-- private document ref could pass DTO validation and then fail at
-- the DB. The entity now declares the column `text`
-- (src/entities.ts VerificationDocument.fileUrl); this file widens
-- the live column to match. Widening varchar -> text is lossless:
-- every existing row keeps its exact value (legacy rows are neither
-- rewritten nor deleted by this migration).
--
-- RLS: verification_documents holds ID / trade-licence references,
-- so this file also re-asserts ENABLE ROW LEVEL SECURITY (no
-- policies, no FORCE — the standing posture; boot-time src/rls.ts
-- enforces the same on every boot). No new table is created.
--
-- Empty-DB safe (guarded on table + column existence), idempotent
-- (only alters when the column is not already text).
-- ============================================================================
DO $$
BEGIN
  IF to_regclass('public.verification_documents') IS NULL THEN
    RETURN;
  END IF;
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = 'verification_documents'
       AND column_name = 'fileUrl'
       AND data_type <> 'text'
  ) THEN
    ALTER TABLE public.verification_documents
      ALTER COLUMN "fileUrl" TYPE text;
  END IF;
  ALTER TABLE public.verification_documents ENABLE ROW LEVEL SECURITY;
END $$;
