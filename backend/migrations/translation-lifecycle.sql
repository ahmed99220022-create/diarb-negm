-- ============================================================================
-- Content translation lifecycle (Hassan+Sayed joint decision 2026-12-17).
-- Every content translation carries an explicit state that is never
-- hidden: pending (in progress, never shown as completed), completed
-- (present and valid for the current source version), failed (attempt
-- failed, reason + time kept), stale (source text changed after the
-- translation was built). Stored per translation: the original text
-- verbatim as its owner entered it, source/target language, the
-- source-version fingerprint (SHA-256 of the verbatim source) the
-- translation was built on, attempt time/state/failure reason, and
-- whether the owner edited it manually (owner review/edit stays
-- possible and is never auto-erased). Display policy when a
-- translation is missing/stale is Ahmed's decision, still pending:
-- configurable via TRANSLATION_DISPLAY_POLICY, default = current
-- behaviour. No paid provider (local dictionary translator).
-- New table => RLS enabled in THIS file (AGENTS.md rule; no
-- policies, no FORCE — deny-all sweep follows). Additive,
-- idempotent, empty-DB safe, deletes nothing.
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.content_translations (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  "entityTable" varchar(128) NOT NULL,
  "entityId" uuid,
  field varchar(128) NOT NULL,
  "sourceText" text NOT NULL,
  "sourceLang" varchar(2) NOT NULL,
  "targetLang" varchar(2) NOT NULL,
  "translatedText" text,
  "sourceVersion" varchar(64) NOT NULL,
  status varchar(16) NOT NULL DEFAULT 'pending',
  manual boolean NOT NULL DEFAULT false,
  "attemptAt" timestamptz NOT NULL DEFAULT now(),
  "failureReason" varchar(500),
  "reviewedBy" uuid,
  "reviewedAt" timestamptz,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "CHK_content_translation_status"
    CHECK (status IN ('pending', 'completed', 'failed', 'stale')),
  CONSTRAINT "CHK_content_translation_langs"
    CHECK ("sourceLang" IN ('ar', 'en') AND "targetLang" IN ('ar', 'en')
      AND "sourceLang" <> "targetLang"),
  CONSTRAINT "UQ_content_translation_field"
    UNIQUE ("entityTable", "entityId", field, "targetLang")
);
ALTER TABLE public.content_translations ENABLE ROW LEVEL SECURITY;
CREATE INDEX IF NOT EXISTS "IDX_content_translation_status"
  ON public.content_translations (status, "attemptAt");
