-- ============================================================================
-- Archive-first deprecation of the estate-listing-fee mechanism
-- (blocker-estate-gate, 2026-12-13). Chain step 11 — REPLACES
-- remove-estate-listing-fee.sql in the default chain.
--
-- Why: remove-estate-listing-fee.sql physically DROPs 6 ad_campaigns
-- columns (listingFee, receiptMethod, receiptAmount, receiptStatus,
-- receiptSubmittedAt, receiptConfirmedAt) and DELETEs 2 app_config
-- keys (estate_listing_fee, owner_payee_details). That is irreversible
-- on any database that holds historical fee/receipt data, and Ahmed
-- has NOT given separate explicit approval for the physical deletion
-- (audit: media-and-irreversible.md §2). A plain "run migrations"
-- approval must never silently include it.
--
-- This file is the backward-compatible alternative. It deletes
-- NOTHING:
--   1. Creates archive tables (RLS enabled in this same file, PUBLIC
--      and anon/authenticated revoked, explicit deny policy when the
--      Supabase roles exist — owner_payee_details is sensitive, so
--      the archive is owner/backend-role only).
--   2. Copies every ad_campaigns row that carries fee/receipt data
--      and both app_config rows into the archive (first snapshot
--      wins: ON CONFLICT DO NOTHING, so a re-run never overwrites
--      the originally archived values).
--   3. Records row counts + sha256 hashes of the archive contents in
--      estate_fee_archive_manifest, so a later gated drop can prove
--      the archive is complete before destroying the source.
--   4. Leaves the source columns and config keys in place, ignored
--      by the app (entity fields/routes were removed in ce0392e).
--      tools/schema-drift.js allowlists exactly these 6 kept columns
--      as expected deprecation, so the drift gate still exits 0.
--
-- The physical DROP/DELETE now lives at
-- manual/remove-estate-listing-fee.sql (byte-identical to the former
-- chain file — same sha256, so any recorded checksum still matches)
-- and runs ONLY via manual/run-gated-estate-drop.sh with Ahmed's
-- separate explicit approval. It is NOT in run-all.sh / verify-chain.
--
-- Empty-DB safe: source tables/columns may not exist yet (fresh
-- synchronize schema has no fee columns; a DB where the old chain
-- already dropped them has none either). Archive tables are still
-- created (empty) and the manifest records what was found.
-- Idempotent: safe to re-run; counts/hash are recomputed from the
-- archive tables each run.
-- ============================================================================

CREATE TABLE IF NOT EXISTS ad_campaigns_estate_fee_archive (
  ad_id text PRIMARY KEY,
  "listingFee" numeric(10,2),
  "receiptMethod" varchar,
  "receiptAmount" numeric(10,2),
  "receiptStatus" varchar,
  "receiptSubmittedAt" timestamptz,
  "receiptConfirmedAt" timestamptz,
  archived_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS app_config_archive (
  key text PRIMARY KEY,
  value jsonb,
  description text,
  "updatedAt" timestamptz,
  archived_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS estate_fee_archive_manifest (
  id integer PRIMARY KEY CHECK (id = 1),
  ad_rows integer NOT NULL,
  config_rows integer NOT NULL,
  ad_sha256 text NOT NULL,
  config_sha256 text NOT NULL,
  source_columns_present boolean NOT NULL,
  source_config_present boolean NOT NULL,
  computed_at timestamptz NOT NULL DEFAULT now()
);

-- RLS in the same breath as creation (AGENTS.md rule), owner-only
-- posture identical to final-prod-gate-rls.sql.
DO $$
DECLARE
  t text;
  roles text;
BEGIN
  SELECT string_agg(quote_ident(rolname), ', ')
    INTO roles
    FROM pg_roles
   WHERE rolname IN ('anon', 'authenticated');
  FOREACH t IN ARRAY ARRAY['ad_campaigns_estate_fee_archive',
                           'app_config_archive',
                           'estate_fee_archive_manifest']
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    IF roles IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %s', t, roles);
      EXECUTE format('DROP POLICY IF EXISTS deny_anon_authenticated ON public.%I', t);
      EXECUTE format(
        'CREATE POLICY deny_anon_authenticated ON public.%I '
        'FOR ALL TO %s USING (false) WITH CHECK (false)', t, roles);
    END IF;
  END LOOP;
END $$;

-- Copy source data (whatever of it still exists) + write the manifest.
DO $$
DECLARE
  cols text[] := ARRAY['listingFee','receiptMethod','receiptAmount',
                       'receiptStatus','receiptSubmittedAt','receiptConfirmedAt'];
  types text[] := ARRAY['numeric(10,2)','varchar','numeric(10,2)',
                        'varchar','timestamptz','timestamptz'];
  present boolean[] := '{}';
  any_present boolean := false;
  config_present boolean := false;
  select_list text := 'id::text';
  where_list text := '';
  i integer;
  ad_count integer;
  cfg_count integer;
  ad_hash text;
  cfg_hash text;
BEGIN
  -- Which fee columns still exist on ad_campaigns?
  FOR i IN 1 .. array_length(cols, 1) LOOP
    present[i] := EXISTS (
      SELECT 1 FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'ad_campaigns'
         AND column_name = cols[i]);
    any_present := any_present OR present[i];
    IF present[i] THEN
      select_list := select_list || format(', %I::%s', cols[i], types[i]);
      where_list := where_list || format(' OR %I IS NOT NULL', cols[i]);
      EXECUTE format(
        'COMMENT ON COLUMN ad_campaigns.%I IS %L', cols[i],
        'DEPRECATED estate listing fee (archived in ad_campaigns_estate_fee_archive). '
        'Physical drop is gated: migrations/manual/run-gated-estate-drop.sh, '
        'separate explicit approval required. Do not write.');
    ELSE
      select_list := select_list || format(', NULL::%s', types[i]);
    END IF;
  END LOOP;

  IF any_present THEN
    EXECUTE format(
      'INSERT INTO ad_campaigns_estate_fee_archive '
      '(ad_id, "listingFee", "receiptMethod", "receiptAmount", "receiptStatus", '
      ' "receiptSubmittedAt", "receiptConfirmedAt") '
      'SELECT %s FROM ad_campaigns WHERE false %s '
      'ON CONFLICT (ad_id) DO NOTHING',
      select_list, where_list);
  END IF;

  config_present := to_regclass('public.app_config') IS NOT NULL;
  IF config_present THEN
    INSERT INTO app_config_archive (key, value, description, "updatedAt")
    SELECT key, value, description, "updatedAt"
      FROM app_config
     WHERE key IN ('estate_listing_fee', 'owner_payee_details')
    ON CONFLICT (key) DO NOTHING;
  END IF;

  SELECT count(*) INTO ad_count FROM ad_campaigns_estate_fee_archive;
  SELECT count(*) INTO cfg_count FROM app_config_archive;
  SELECT encode(sha256(convert_to(COALESCE(string_agg(
           concat_ws('|', ad_id,
                     COALESCE("listingFee"::text, ''),
                     COALESCE("receiptMethod", ''),
                     COALESCE("receiptAmount"::text, ''),
                     COALESCE("receiptStatus", ''),
                     COALESCE("receiptSubmittedAt"::text, ''),
                     COALESCE("receiptConfirmedAt"::text, '')),
           E'\n' ORDER BY ad_id), ''), 'UTF8')), 'hex')
    INTO ad_hash FROM ad_campaigns_estate_fee_archive;
  SELECT encode(sha256(convert_to(COALESCE(string_agg(
           concat_ws('|', key, COALESCE(value::text, ''),
                     COALESCE(description, ''),
                     COALESCE("updatedAt"::text, '')),
           E'\n' ORDER BY key), ''), 'UTF8')), 'hex')
    INTO cfg_hash FROM app_config_archive;

  INSERT INTO estate_fee_archive_manifest
    (id, ad_rows, config_rows, ad_sha256, config_sha256,
     source_columns_present, source_config_present, computed_at)
  VALUES (1, ad_count, cfg_count, ad_hash, cfg_hash,
          any_present, config_present, now())
  ON CONFLICT (id) DO UPDATE SET
    ad_rows = EXCLUDED.ad_rows,
    config_rows = EXCLUDED.config_rows,
    ad_sha256 = EXCLUDED.ad_sha256,
    config_sha256 = EXCLUDED.config_sha256,
    source_columns_present = EXCLUDED.source_columns_present,
    source_config_present = EXCLUDED.source_config_present,
    computed_at = EXCLUDED.computed_at;

  RAISE NOTICE 'estate-fee archive: ad_rows=% config_rows=% source_columns_present=% source_config_present=% (source columns/keys kept, nothing dropped)',
    ad_count, cfg_count, any_present, config_present;
END $$;
