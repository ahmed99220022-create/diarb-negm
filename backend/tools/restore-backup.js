#!/usr/bin/env node
// استعادة نسخة احتياطية كاملة (diarb-negm-backup format_version 1)
// على قاعدة فارغة معزولة — من DDL البيان نفسه، لا من هجرات التطبيق.
// الاستخدام:
//   RESTORE_DATABASE_URL=postgres://... node tools/restore-backup.js <file.json.gz.enc> [--sha256 <hex>]
// التشفير: الملف المشفّر (AES-256-GCM، tools/lib/backup-crypto.js)
// يحتاج BACKUP_ENCRYPTION_KEY أو BACKUP_ENCRYPTION_KEY_FILE (حيازة
// المفتاح منفصلة عن ملفات النسخ). النسخ القديمة الصريحة (gzip بلا
// تشفير) مرفوضة افتراضيًا — قبولها يحتاج --allow-plaintext صراحةً
// (قرار مشغّل موثّق في المخرجات)، وBACKUP_ENCRYPTION_REQUIRED=true
// يرفضها حتى مع العلم.
// حدود صارمة: يرفض أي قاعدة فيها جداول public قائمة (لا كتابة فوق
// حي أبدًا)، يتحقق من بصمة الملف إن أُعطيت، وبعد الاستعادة يقارن
// عدّ كل جدول وبصمة محتواه بالبيان — اختلاف واحد = فشل بصوت عالٍ.
// حدود موثقة: الملف كله في الذاكرة؛ الاستعادة كلها معاملة واحدة
// (ultimate-db) — أي فشل أو اختلاف بصمة يتراجع بكل شيء فتبقى
// القاعدة فارغة وقابلة لإعادة المحاولة، لا جداول جزئية؛ جدول بلا PK بصمته
// بترتيب ctid؛ matviews/aggregates/قيود domains غير ملتقطة أصلًا
// (لا شيء منها في التطبيق حاليًا). سياسات RLS تُستعاد بنوعها
// permissive/restrictive كما في البيان (adv4 P2-5)؛ بيان قديم بلا
// نوع يُستعاد permissive بتحذير صريح وعدّ، لا بصمت.
// المنح (grants) لا تُعاد عمياءً: تُراجَع يدويًا بفحص RLS في الدليل،
// ولا يُمنح PUBLIC/anon شيئًا من هنا.
// جداول تخزين النسخ (platform_backups/platform_backup_chunks)
// مستبعدة من كل نسخة بالتصميم (EXCLUDED_TABLES في backup.service)،
// فالاستعادة تعيد إنشاءها فارغة (RLS مفعّلة) داخل نفس المعاملة —
// وإلا رفض إقلاع production بوابة RLS (missing) واحتاج المشغّل
// تطبيق migrations/platform-backup.sql يدويًا، وهو ما لا يصلحه
// run-all.sh لأن سجل schema_migrations المستعاد يعدّه مطبقًا (SKIP).
// Restore ثم إقلاع = بلا أي خطوة يدوية.
'use strict';
const fs = require('fs');
const zlib = require('zlib');
const nodeCrypto = require('crypto');
const { Client } = require('pg');
const {
  isEncryptedBackup,
  decryptBackupBuffer,
  decryptBackupBufferWithKeys,
  loadBackupKeysFromEnv,
  encryptionRequiredFromEnv,
} = require('./lib/backup-crypto');

/** Unwrap a backup file to its plaintext gzip bytes.
 *  Encrypted envelope -> decrypt with the separately-held key
 *  (missing/wrong key or tamper = throw, nothing partial).
 *  Legacy plaintext gzip -> refused unless the operator passes
 *  allowPlaintext explicitly; required mode refuses regardless. */
function unwrapBackupFile(
  buf,
  { key = null, allowPlaintext = false, requireEncryption = false } = {},
) {
  if (isEncryptedBackup(buf)) {
    return {
      encrypted: true,
      // key may be a {current, old} set (decrypt-only OLD for
      // pre-rotation backups) or a single Buffer (legacy callers).
      plaintext:
        key && !Buffer.isBuffer(key)
          ? decryptBackupBufferWithKeys(buf, key, { context: 'db-backup' })
          : decryptBackupBuffer(buf, key, { context: 'db-backup' }),
    };
  }
  if (requireEncryption || !allowPlaintext) {
    throw new Error(
      'plaintext backup refused: file is not encrypted — pass --allow-plaintext only for a legacy pre-encryption backup (and never in BACKUP_ENCRYPTION_REQUIRED=true mode)',
    );
  }
  return { encrypted: false, plaintext: buf };
}

function quoteIdent(name) {
  return '"' + String(name).replace(/"/g, '""') + '"';
}

/** Backup-storage tables excluded from every backup by design
 *  (EXCLUDED_TABLES in src/backup/backup.service.ts). A restore
 *  must recreate them empty or the production RLS boot gate
 *  refuses to boot ("platform_backups: missing") and run-all.sh
 *  cannot fix it — the restored schema_migrations already records
 *  platform-backup.sql as applied, so it SKIPs. The DDL below is
 *  migrations/platform-backup.sql verbatim (statements, not
 *  comments); src/backup/restore-no-manual.spec.ts fails if the
 *  two drift. Embedded rather than read from disk so the tool
 *  still works copied standalone, away from the repo. */
const PLATFORM_BACKUP_TABLES = ['platform_backups', 'platform_backup_chunks'];
const PLATFORM_BACKUP_DDL = `
CREATE TABLE IF NOT EXISTS public.platform_backups (
  "id" uuid NOT NULL DEFAULT gen_random_uuid(),
  "kind" varchar(10) NOT NULL,
  "status" varchar(10) NOT NULL DEFAULT 'running',
  "nightlyDateCairo" date,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "finishedAt" timestamptz,
  "createdBy" uuid,
  "fileName" varchar NOT NULL,
  "sizeBytes" bigint NOT NULL DEFAULT 0,
  "sha256" varchar(64),
  "formatVersion" int NOT NULL DEFAULT 1,
  "appCommit" varchar NOT NULL,
  "tablesCount" int NOT NULL DEFAULT 0,
  "rowsTotal" bigint NOT NULL DEFAULT 0,
  "manifest" jsonb,
  "error" varchar,
  "attemptNo" int NOT NULL DEFAULT 1,
  "heartbeatAt" timestamptz,
  "leaseToken" uuid,
  CONSTRAINT "PK_platform_backups" PRIMARY KEY ("id")
);
CREATE TABLE IF NOT EXISTS public.platform_backup_chunks (
  "backupId" uuid NOT NULL,
  "seq" int NOT NULL,
  "data" bytea NOT NULL,
  CONSTRAINT "PK_platform_backup_chunks" PRIMARY KEY ("backupId", "seq"),
  CONSTRAINT "FK_platform_backup_chunks_backup" FOREIGN KEY ("backupId")
    REFERENCES public.platform_backups ("id") ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "UQ_platform_backups_one_running"
  ON public.platform_backups ((1)) WHERE "status" = 'running';
CREATE UNIQUE INDEX IF NOT EXISTS "UQ_platform_backups_nightly_date"
  ON public.platform_backups ("nightlyDateCairo")
  WHERE "kind" = 'nightly' AND "status" IN ('running', 'ready');
CREATE INDEX IF NOT EXISTS "IDX_platform_backups_status_created"
  ON public.platform_backups ("status", "createdAt");
ALTER TABLE public.platform_backups ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.platform_backup_chunks ENABLE ROW LEVEL SECURITY;
`;

/** Which excluded backup-storage tables the manifest does NOT
 *  carry (normally both) and the restore must therefore recreate. */
function backupStorageTablesToCreate(manifestTableNames) {
  const present = new Set(manifestTableNames || []);
  return PLATFORM_BACKUP_TABLES.filter((name) => !present.has(name));
}

/** action_idempotency_records is likewise excluded from every
 *  backup (runtime claims, not business data), so an isolated
 *  restore must recreate it empty — table + RLS + PK + expiry
 *  index — or idempotent actions fail closed after "RESTORE OK"
 *  (adversarial audit 2026-12-21). DDL verbatim from
 *  migrations/action-idempotency.sql; spec-pinned against drift. */
const ACTION_IDEMPOTENCY_TABLE = 'action_idempotency_records';
const ACTION_IDEMPOTENCY_DDL = `
CREATE TABLE IF NOT EXISTS public.action_idempotency_records (
  actor_id text NOT NULL,
  action_id text NOT NULL,
  idempotency_key text NOT NULL,
  fingerprint char(64) NOT NULL,
  status text NOT NULL CHECK (status IN ('in_progress', 'completed')),
  result jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '10 minutes',
  PRIMARY KEY (actor_id, action_id, idempotency_key)
);
ALTER TABLE public.action_idempotency_records ENABLE ROW LEVEL SECURITY;
CREATE INDEX IF NOT EXISTS idx_action_idempotency_expires
  ON public.action_idempotency_records (expires_at);
`;
function idempotencyTableToCreate(manifestTableNames) {
  return (manifestTableNames || []).includes(ACTION_IDEMPOTENCY_TABLE)
    ? []
    : [ACTION_IDEMPOTENCY_TABLE];
}

/** Adv5-backup P1-3: phone_claims is auth runtime state, excluded
 *  from backups (EXCLUDED_TABLES) and cleared by in-app restore.
 *  A pre-exclusion backup still CARRIES its rows: inserting them
 *  would resurrect a pending claim whose objection deadline
 *  passed during downtime, and the scheduled sweep would then
 *  move the number with no objection window after restore. So:
 *  the table schema is restored (or recreated empty below when
 *  the manifest lacks it) but its rows are NEVER inserted, and
 *  verification expects zero rows. DDL mirrors
 *  migrations/auth-extra-phone-claims.sql + the two FKs from
 *  ultimate-db-hardening.sql (guarded: users must exist). */
const RUNTIME_CLEAR_TABLES = [
  // Adv7-backup P2-11: pre-exclusion/crafted backup rows for
  // idempotency/backup-registry must not resurrect replay
  // claims or a backup registry (recreated empty instead).
  'action_idempotency_records',
  'platform_backups',
  'platform_backup_chunks',
  'phone_claims',
  // Coverage P1-9: session/OTP/lockout hashes from a
  // pre-exclusion backup are never inserted (see AUTH_RUNTIME_DDL).
  'auth_sessions',
  'auth_refresh_tokens',
  'otp_codes',
  'logout_nonces',
  'auth_lockout_counters',
];
/** Stage5 DB-audit P2-3: app_config runtime rows (mail/wa
 *  counters, product-import preview proofs) are excluded from
 *  new backups (backup-math RUNTIME_APP_CONFIG_KEY_PREFIXES);
 *  a pre-exclusion backup still carries them. The isolated
 *  target has no current counters to preserve, so these rows
 *  are never inserted (counters start fresh, preview proofs
 *  are not resurrected) and verification compares settings
 *  rows only. */
const RUNTIME_APP_CONFIG_KEY_PREFIXES = [
  'mail-rate:',
  'wa-metrics:',
  'product-import-preview:',
];
function isRuntimeAppConfigKey(key) {
  return (
    typeof key === 'string' &&
    RUNTIME_APP_CONFIG_KEY_PREFIXES.some((p) => key.startsWith(p))
  );
}
const PHONE_CLAIMS_DDL = `
CREATE TABLE IF NOT EXISTS public.phone_claims (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  phone varchar NOT NULL,
  "claimantId" uuid NOT NULL,
  "holderId" uuid NOT NULL,
  status varchar NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'objected', 'approved', 'cancelled')),
  "proofType" varchar NOT NULL DEFAULT 'email_verified',
  "objectionDeadline" timestamptz NOT NULL,
  "resolvedAt" timestamptz,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.phone_claims ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.phone_claims FROM PUBLIC;
CREATE INDEX IF NOT EXISTS "IDX_phone_claims_phone_status"
  ON public.phone_claims (phone, status);
CREATE INDEX IF NOT EXISTS "IDX_phone_claims_claimant"
  ON public.phone_claims ("claimantId", status);
CREATE INDEX IF NOT EXISTS "IDX_phone_claims_holder"
  ON public.phone_claims ("holderId", status);
CREATE UNIQUE INDEX IF NOT EXISTS "UQ_phone_claims_pending_phone"
  ON public.phone_claims (phone) WHERE status = 'pending';
DO $$
BEGIN
  IF to_regclass('public.users') IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                    WHERE conname = 'FK_dbh_phone_claims_claimantId') THEN
      ALTER TABLE public.phone_claims
        ADD CONSTRAINT "FK_dbh_phone_claims_claimantId"
        FOREIGN KEY ("claimantId") REFERENCES public.users (id)
        ON DELETE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                    WHERE conname = 'FK_dbh_phone_claims_holderId') THEN
      ALTER TABLE public.phone_claims
        ADD CONSTRAINT "FK_dbh_phone_claims_holderId"
        FOREIGN KEY ("holderId") REFERENCES public.users (id)
        ON DELETE CASCADE;
    END IF;
  END IF;
END $$;
`;
function phoneClaimsTableToCreate(manifestTableNames) {
  return (manifestTableNames || []).includes('phone_claims')
    ? []
    : ['phone_claims'];
}

/** Coverage P1-9 (2026-12-21): session/OTP/lockout tables are
 *  auth runtime state, excluded from backups (EXCLUDED_TABLES)
 *  and cleared by in-app restore. A pre-exclusion backup still
 *  CARRIES their rows (live session/refresh/OTP hashes):
 *  inserting them would resurrect sessions after restore. So,
 *  like phone_claims: schema restored/recreated empty, rows
 *  NEVER inserted, verification expects zero rows. DDL mirrors
 *  migrations/auth-continuous-sessions.sql,
 *  offline-logout-nonce-registry.sql, fix-d-session-revocation.sql
 *  (lockout + auth_sessions.tokenVersion), the fresh-schema
 *  otp_codes baseline + audit-auth-pending-credential.sql
 *  pending columns, and the FK_dbh_ FKs from
 *  ultimate-db-hardening.sql (guarded: users must exist). */
const AUTH_RUNTIME_TABLES = [
  'auth_sessions',
  'auth_refresh_tokens',
  'otp_codes',
  'logout_nonces',
  'auth_lockout_counters',
];
const AUTH_RUNTIME_DDL = `
CREATE TABLE IF NOT EXISTS public.auth_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "userId" uuid NOT NULL,
  "familyId" uuid NOT NULL,
  client varchar NOT NULL DEFAULT 'web',
  "deviceLabel" varchar,
  "fingerprintHash" varchar,
  "ipHash" varchar,
  "authTimeAt" timestamptz,
  "stepUpRequired" boolean NOT NULL DEFAULT false,
  "riskReason" varchar,
  "expiresAt" timestamptz NOT NULL,
  "lastUsedAt" timestamptz,
  "revokedAt" timestamptz,
  "revokeReason" varchar,
  "tokenVersion" integer,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "IDX_auth_sessions_user" ON public.auth_sessions ("userId", "revokedAt");
CREATE INDEX IF NOT EXISTS "IDX_auth_sessions_family" ON public.auth_sessions ("familyId");
CREATE INDEX IF NOT EXISTS "IDX_auth_sessions_expires" ON public.auth_sessions ("expiresAt");
CREATE INDEX IF NOT EXISTS "IDX_auth_sessions_revoked" ON public.auth_sessions ("revokedAt");
ALTER TABLE public.auth_sessions ENABLE ROW LEVEL SECURITY;
CREATE TABLE IF NOT EXISTS public.auth_refresh_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "sessionId" uuid NOT NULL,
  "familyId" uuid NOT NULL,
  "userId" uuid NOT NULL,
  "tokenHash" varchar(64) NOT NULL,
  generation integer NOT NULL DEFAULT 0,
  "expiresAt" timestamptz NOT NULL,
  "usedAt" timestamptz,
  "replacedById" uuid,
  "graceRedemptions" integer NOT NULL DEFAULT 0,
  "createdAt" timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "IDX_auth_refresh_hash" ON public.auth_refresh_tokens ("tokenHash");
CREATE INDEX IF NOT EXISTS "IDX_auth_refresh_session" ON public.auth_refresh_tokens ("sessionId", generation);
CREATE INDEX IF NOT EXISTS "IDX_auth_refresh_user" ON public.auth_refresh_tokens ("userId");
CREATE INDEX IF NOT EXISTS "IDX_auth_refresh_expires" ON public.auth_refresh_tokens ("expiresAt");
ALTER TABLE public.auth_refresh_tokens ENABLE ROW LEVEL SECURITY;
CREATE TABLE IF NOT EXISTS public.otp_codes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  phone varchar,
  email varchar,
  "codeHash" varchar NOT NULL,
  purpose varchar NOT NULL,
  "expiresAt" timestamptz NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  "usedAt" timestamptz,
  "pendingPasswordHash" varchar,
  "pendingFullName" varchar,
  "pendingPhone" varchar,
  "pendingGender" varchar,
  "createdAt" timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.otp_codes ENABLE ROW LEVEL SECURITY;
CREATE TABLE IF NOT EXISTS public.logout_nonces (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "userId" uuid NOT NULL,
  "sessionId" uuid,
  "nonceHash" varchar(64) NOT NULL,
  "tokenVersion" integer NOT NULL DEFAULT 0,
  "revokedAt" timestamptz,
  "createdAt" timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "IDX_logout_nonces_hash" ON public.logout_nonces ("nonceHash");
CREATE INDEX IF NOT EXISTS "IDX_logout_nonces_user" ON public.logout_nonces ("userId", "revokedAt");
CREATE INDEX IF NOT EXISTS "IDX_logout_nonces_session" ON public.logout_nonces ("sessionId", "revokedAt");
ALTER TABLE public.logout_nonces ENABLE ROW LEVEL SECURITY;
CREATE TABLE IF NOT EXISTS public.auth_lockout_counters (
  "keyHash" varchar(64) PRIMARY KEY,
  "count" integer NOT NULL DEFAULT 0,
  "windowStart" timestamptz NOT NULL,
  "windowMs" integer NOT NULL,
  "updatedAt" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "IDX_auth_lockout_window" ON public.auth_lockout_counters ("windowStart");
ALTER TABLE public.auth_lockout_counters ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.auth_lockout_counters FROM PUBLIC;
-- Column-shape convergence for a pre-exclusion backup whose
-- manifest created these tables with an older shape.
ALTER TABLE public.auth_sessions ADD COLUMN IF NOT EXISTS "tokenVersion" integer;
ALTER TABLE public.auth_refresh_tokens ADD COLUMN IF NOT EXISTS "graceRedemptions" integer NOT NULL DEFAULT 0;
ALTER TABLE public.logout_nonces ADD COLUMN IF NOT EXISTS "sessionId" uuid;
ALTER TABLE public.otp_codes ADD COLUMN IF NOT EXISTS "pendingPasswordHash" varchar;
ALTER TABLE public.otp_codes ADD COLUMN IF NOT EXISTS "pendingFullName" varchar;
ALTER TABLE public.otp_codes ADD COLUMN IF NOT EXISTS "pendingPhone" varchar;
ALTER TABLE public.otp_codes ADD COLUMN IF NOT EXISTS "pendingGender" varchar;
DO $$
BEGIN
  IF to_regclass('public.users') IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'FK_dbh_auth_sessions_userId') THEN
      ALTER TABLE public.auth_sessions ADD CONSTRAINT "FK_dbh_auth_sessions_userId" FOREIGN KEY ("userId") REFERENCES public.users (id) ON DELETE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'FK_dbh_auth_refresh_tokens_sessionId') THEN
      ALTER TABLE public.auth_refresh_tokens ADD CONSTRAINT "FK_dbh_auth_refresh_tokens_sessionId" FOREIGN KEY ("sessionId") REFERENCES public.auth_sessions (id) ON DELETE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'FK_dbh_auth_refresh_tokens_userId') THEN
      ALTER TABLE public.auth_refresh_tokens ADD CONSTRAINT "FK_dbh_auth_refresh_tokens_userId" FOREIGN KEY ("userId") REFERENCES public.users (id) ON DELETE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'FK_dbh_auth_refresh_tokens_replacedById') THEN
      ALTER TABLE public.auth_refresh_tokens ADD CONSTRAINT "FK_dbh_auth_refresh_tokens_replacedById" FOREIGN KEY ("replacedById") REFERENCES public.auth_refresh_tokens (id) ON DELETE SET NULL;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'FK_dbh_logout_nonces_userId') THEN
      ALTER TABLE public.logout_nonces ADD CONSTRAINT "FK_dbh_logout_nonces_userId" FOREIGN KEY ("userId") REFERENCES public.users (id) ON DELETE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'FK_dbh_logout_nonces_sessionId') THEN
      ALTER TABLE public.logout_nonces ADD CONSTRAINT "FK_dbh_logout_nonces_sessionId" FOREIGN KEY ("sessionId") REFERENCES public.auth_sessions (id) ON DELETE CASCADE;
    END IF;
  END IF;
END $$;
`;
function authRuntimeTablesToCreate(manifestTableNames) {
  const present = new Set(manifestTableNames || []);
  return AUTH_RUNTIME_TABLES.filter((name) => !present.has(name));
}

/** Normalize a manifest field that is a Postgres array in the catalog.
 *  New backups capture `roles::text[]` / labels as text[], which node-pg
 *  returns as a JS array. Backups taken before that cast stored the raw
 *  `name[]` value, which node-pg returns as the PG array-literal string
 *  "{anon,authenticated}" — restore must accept BOTH, or every
 *  policy-bearing (i.e. production-shaped, deny-all) backup crashes.
 *  Also accepts a bare single value; malformed literals throw so the
 *  restore fails closed inside its transaction. */
function parsePgTextArray(value, field = 'array') {
  if (value === null || value === undefined) return [];
  if (Array.isArray(value)) return value.map((v) => String(v));
  if (typeof value !== 'string') {
    throw new Error(
      `manifest ${field}: expected array or PG array literal, got ${typeof value}`,
    );
  }
  const s = value.trim();
  if (!s) return [];
  if (!s.startsWith('{')) return [s];
  if (!s.endsWith('}'))
    throw new Error(`manifest ${field}: malformed PG array literal`);
  const inner = s.slice(1, -1);
  if (!inner) return [];
  const out = [];
  let i = 0;
  while (i < inner.length) {
    let elem = '';
    if (inner[i] === '"') {
      i++;
      let closed = false;
      while (i < inner.length) {
        const ch = inner[i];
        if (ch === '\\' && i + 1 < inner.length) {
          elem += inner[i + 1];
          i += 2;
          continue;
        }
        if (ch === '"') {
          closed = true;
          i++;
          break;
        }
        elem += ch;
        i++;
      }
      if (!closed)
        throw new Error(`manifest ${field}: unterminated quoted element`);
    } else {
      while (i < inner.length && inner[i] !== ',') {
        elem += inner[i];
        i++;
      }
      if (elem === 'NULL')
        throw new Error(`manifest ${field}: NULL element not allowed`);
    }
    out.push(elem);
    if (i < inner.length) {
      if (inner[i] !== ',')
        throw new Error(`manifest ${field}: malformed PG array literal`);
      i++;
      if (i >= inner.length)
        throw new Error(
          `manifest ${field}: trailing comma in PG array literal`,
        );
    }
  }
  return out;
}

/** SQL role list for CREATE POLICY ... TO ... — each role quoted as an
 *  identifier (a hostile/odd role name cannot break out), except PUBLIC
 *  which is a keyword in this position, not a quotable role name. */
function policyRolesSql(roles) {
  return parsePgTextArray(roles, 'policy roles')
    .map((r) => (r.toLowerCase() === 'public' ? 'PUBLIC' : quoteIdent(r)))
    .join(', ');
}

/** Adv3 P2-8: connection config for the restore target. A remote
 *  target without TLS would send credentials + the whole restored
 *  database in cleartext. Loopback may stay plain (local trial);
 *  remote requires sslmode=require/verify-ca/verify-full in the
 *  URL, or the operator's explicit --allow-insecure-remote.
 *  All TLS modes verify the certificate (repo policy: no
 *  rejectUnauthorized=false anywhere); a provider CA goes in
 *  NODE_EXTRA_CA_CERTS. */
function restoreConnectionConfig(url, { allowInsecureRemote = false } = {}) {
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new Error('RESTORE_DATABASE_URL is not a valid URL');
  }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const loopback =
    host === 'localhost' || host === '127.0.0.1' || host === '::1';
  const sslmode = (u.searchParams.get('sslmode') || '').toLowerCase();
  if (loopback) return { connectionString: url, ssl: false, loopback };
  if (['verify-ca', 'verify-full'].includes(sslmode)) {
    return {
      connectionString: url,
      ssl: { rejectUnauthorized: true },
      loopback,
    };
  }
  if (sslmode === 'require') {
    return {
      connectionString: url,
      ssl: { rejectUnauthorized: true },
      loopback,
    };
  }
  if (allowInsecureRemote) {
    return { connectionString: url, ssl: false, loopback, insecure: true };
  }
  throw new Error(
    'remote restore target without TLS refused: add sslmode=verify-full (or require) to RESTORE_DATABASE_URL, or pass --allow-insecure-remote explicitly',
  );
}

/** Adv3 P1-2: policy roles that may not exist on a non-Supabase
 *  target (anon/authenticated on Aiven/self-hosted). Pure planner:
 *  given manifest policies + existing roles, list missing roles and
 *  which policies are deny-only (qual/with_check literally false),
 *  for which skipping the policy is safe because RLS with no
 *  permissive policy already denies non-owner roles. */
function missingPolicyRoles(doc, existingRoles) {
  const existing = new Set(existingRoles || []);
  const missing = new Set();
  for (const t of (doc && doc.manifest && doc.manifest.tables) || []) {
    for (const pol of (t.rls && t.rls.policies) || []) {
      for (const r of parsePgTextArray(pol.roles, 'policy roles')) {
        if (r.toLowerCase() === 'public') continue;
        if (!existing.has(r)) missing.add(r);
      }
    }
  }
  return [...missing].sort();
}
function isDenyOnlyPolicy(pol) {
  // Adv4 P2-5: skipping is safe ONLY for a PERMISSIVE deny-only
  // policy (RLS deny-by-default covers it). A RESTRICTIVE
  // deny-only policy narrows other permissive policies —
  // skipping it WIDENS access. Legacy manifests without the
  // permissive field are unknown, hence not safe to skip.
  if (!pol || String(pol.permissive || '').toUpperCase() !== 'PERMISSIVE')
    return false;
  const norm = (v) =>
    String(v || '')
      .trim()
      .toLowerCase()
      .replace(/^\(+|\)+$/g, '');
  const qual = norm(pol && pol.qual);
  const check = norm(pol && pol.with_check);
  return (
    (qual === 'false' || qual === '') &&
    (check === 'false' || check === '') &&
    (qual === 'false' || check === 'false')
  );
}

// نفس التسلسل القانوني في src/backup/backup-math.ts حرفيًا.
function normalizeValue(v) {
  if (v === null || v === undefined) return null;
  if (Buffer.isBuffer(v)) return { __bytea_b64: v.toString('base64') };
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'bigint') return v.toString();
  if (Array.isArray(v)) return v.map(normalizeValue);
  if (typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v).sort()) out[k] = normalizeValue(v[k]);
    return out;
  }
  return v;
}
function canonicalRow(row) {
  const out = {};
  for (const k of Object.keys(row).sort()) out[k] = normalizeValue(row[k]);
  return JSON.stringify(out);
}

function denormalize(value, column) {
  if (value === null || value === undefined) return null;
  const type = column.type || '';
  // نوع العمود أولًا (دلتا صغيرة 4): قيمة jsonb مشروعة بشكل
  // {"__bytea_b64": "..."} تبقى JSON كما هي، لا تتحول Buffer.
  if (type === 'jsonb' || type === 'json') return JSON.stringify(value);
  if (Array.isArray(value) && type.endsWith('[]')) {
    const elemType = type.slice(0, -2);
    return value.map((v) => denormalize(v, { type: elemType }));
  }
  if (
    type === 'bytea' &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    typeof value.__bytea_b64 === 'string'
  ) {
    return Buffer.from(value.__bytea_b64, 'base64');
  }
  return value;
}

/** Internal-consistency preflight (pure; unit-tested). Duplicate
 *  table entries and row payloads for tables absent from the
 *  manifest are tamper/truncation signals — refuse before any DDL,
 *  not halfway through the single restore transaction. */
function manifestProblems(doc) {
  const problems = [];
  const tables = (doc && doc.manifest && doc.manifest.tables) || [];
  const rowsByTable = (doc && doc.tables) || {};
  if (tables.length !== doc.manifest.tables_count) {
    problems.push(
      `tables_count ${doc.manifest.tables_count} != manifest tables ${tables.length}`,
    );
  }
  const rowSum = tables.reduce((n, t) => n + Number(t.row_count || 0), 0);
  if (rowSum !== Number(doc.manifest.rows_total)) {
    problems.push(
      `rows_total ${doc.manifest.rows_total} != sum(row_count) ${rowSum}`,
    );
  }
  const seen = new Set();
  for (const t of tables) {
    if (seen.has(t.name)) problems.push(`duplicate manifest table ${t.name}`);
    seen.add(t.name);
    if (!Array.isArray(rowsByTable[t.name]))
      problems.push(`missing rows for table ${t.name}`);
    else if (rowsByTable[t.name].length !== Number(t.row_count)) {
      problems.push(
        `table ${t.name}: ${rowsByTable[t.name].length} rows in file vs row_count ${t.row_count}`,
      );
    }
    if (!/^[0-9a-f]{64}$/.test(String(t.content_sha256 || ''))) {
      problems.push(`table ${t.name}: content_sha256 missing/malformed`);
    }
    for (const pol of (t.rls && t.rls.policies) || []) {
      if (
        pol.permissive !== undefined &&
        !['PERMISSIVE', 'RESTRICTIVE'].includes(
          String(pol.permissive).toUpperCase(),
        )
      ) {
        problems.push(
          `table ${t.name} policy ${pol.name}: permissive must be PERMISSIVE/RESTRICTIVE`,
        );
      }
    }
  }
  for (const name of Object.keys(rowsByTable)) {
    if (!seen.has(name))
      problems.push(`rows present for table ${name} absent from manifest`);
  }
  // Coverage-infra P2-11: manifest-carried SQL (functions/triggers/
  // constraints/defaults) is executed on restore, so refuse known
  // host-escape / exfiltration constructs outright — a legitimate
  // app backup never contains them.
  const DANGEROUS =
    /\b(COPY\b[^;]*\bPROGRAM\b|dblink|pg_read_file|pg_read_binary_file|pg_ls_dir|lo_export|lo_import|ALTER\s+SYSTEM|CREATE\s+EXTENSION|pg_stat_file|COPY\b[^;]*\b(TO|FROM)\s+')/i;
  const objs = (doc.manifest && doc.manifest.schema_objects) || {};
  const sqlFields = [];
  for (const fn of objs.functions || [])
    sqlFields.push(['function ' + fn.name, fn.definition || fn.body || '']);
  for (const tr of objs.triggers || [])
    sqlFields.push(['trigger ' + tr.name, tr.definition || '']);
  for (const d of objs.domains || [])
    sqlFields.push(['domain ' + d.name, d.default || '']);
  for (const t of tables) {
    for (const c of t.constraints || [])
      sqlFields.push(['constraint ' + (c.name || ''), c.definition || '']);
    for (const col of t.columns || [])
      sqlFields.push([
        'column default ' + t.name + '.' + col.name,
        col.default || '',
      ]);
  }
  for (const [where, sql] of sqlFields) {
    if (sql && DANGEROUS.test(String(sql)))
      problems.push(
        `${where}: dangerous SQL construct refused (host-escape/exfiltration pattern)`,
      );
  }
  return problems;
}

async function main() {
  const file = process.argv[2];
  const shaIdx = process.argv.indexOf('--sha256');
  const expectedSha = shaIdx > -1 ? process.argv[shaIdx + 1] : null;
  const allowPlaintext = process.argv.includes('--allow-plaintext');
  const allowInsecureRemote = process.argv.includes('--allow-insecure-remote');
  const allowMissingObjects = process.argv.includes('--allow-missing-objects');
  const url = process.env.RESTORE_DATABASE_URL;
  if (!file || !url) {
    console.error(
      'usage: RESTORE_DATABASE_URL=... node tools/restore-backup.js <file.json.gz.enc> [--sha256 <hex>] [--allow-plaintext]',
    );
    process.exit(2);
  }
  const gz = fs.readFileSync(file);
  const sha = nodeCrypto.createHash('sha256').update(gz).digest('hex');
  console.log(`file sha256=${sha} size=${gz.length}`);
  if (!expectedSha && !process.argv.includes('--allow-unverified-sha')) {
    console.error(
      'REFUSING: --sha256 <recorded fingerprint> is required (coverage-infra P2-11). Pass the fingerprint from the backup record, or --allow-unverified-sha as an explicit operator decision.',
    );
    process.exit(2);
  }
  if (!expectedSha) {
    console.warn(
      'تحذير صريح: استعادة بدون --sha256 بقرار --allow-unverified-sha من المشغّل.',
    );
  }
  if (expectedSha && expectedSha !== sha) {
    console.error('SHA MISMATCH — توقف، الملف مش مطابق للبصمة المحفوظة');
    process.exit(1);
  }
  // Decrypt (or explicitly accept legacy plaintext) BEFORE any DB
  // connection: wrong key / tamper / truncation / plaintext in
  // required mode all stop here with zero writes.
  let unwrapped;
  try {
    const key = loadBackupKeysFromEnv(process.env, { required: false });
    unwrapped = unwrapBackupFile(gz, {
      key,
      allowPlaintext,
      requireEncryption: encryptionRequiredFromEnv(process.env),
    });
  } catch (e) {
    console.error(`ENCRYPTION CHECK FAILED — توقف قبل أي كتابة: ${e.message}`);
    process.exit(1);
  }
  if (unwrapped.encrypted) {
    console.log(
      'encryption=aes-256-gcm (decrypted with separately-held key, integrity tag verified)',
    );
  } else {
    console.warn(
      'تحذير صريح: استعادة نسخة قديمة غير مشفّرة بقرار --allow-plaintext من المشغّل.',
    );
  }
  const doc = JSON.parse(zlib.gunzipSync(unwrapped.plaintext).toString('utf8'));
  if (doc.format !== 'diarb-negm-backup' || doc.format_version !== 1) {
    console.error('صيغة غير معروفة:', doc.format, doc.format_version);
    process.exit(1);
  }
  console.log(
    `app_commit=${doc.app_commit} kind=${doc.kind} created=${doc.created_at_utc} tables=${doc.manifest.tables_count} rows=${doc.manifest.rows_total}`,
  );
  // Final-security preflight: the manifest must be internally
  // consistent before anything touches the target DB — a truncated
  // or tampered file fails here, not halfway through the restore.
  {
    const problems = manifestProblems(doc);
    if (problems.length) {
      console.error(
        'MANIFEST INCONSISTENT — توقف قبل أي كتابة:\n - ' +
          problems.join('\n - '),
      );
      process.exit(1);
    }
  }
  // External media: Storage files are NOT in this file, only their
  // URLs in rows. Surface the inventory so the operator restores
  // the buckets (same names/paths) and verifies before opening
  // traffic — otherwise every photo/receipt reference is broken.
  {
    const media = doc.manifest.external_media;
    if (media) {
      console.log(
        `external_media: storage_refs=${media.storage_refs_distinct} distinct (${media.storage_refs_total} total) by_bucket=${JSON.stringify(media.by_bucket)} paths_sha256=${media.paths_sha256} data_url_images=${media.data_url_images}`,
      );
      if (media.storage_refs_distinct > 0) {
        console.warn(
          'تحذير: ملفات الصور/الإيصالات في Storage مش داخل النسخة — استعد الدلاء بنفس الأسماء والمسارات وتحقق من الجرد قبل فتح الموقع للمستخدمين.',
        );
      }
    } else {
      console.warn(
        'تحذير: نسخة قديمة بلا جرد external_media — افترض وجود روابط Storage في الصفوف وتحقق من الدلاء يدويًا قبل فتح الموقع.',
      );
    }
  }

  let connCfg;
  try {
    connCfg = restoreConnectionConfig(url, { allowInsecureRemote });
  } catch (e) {
    console.error(`RESTORE TARGET REFUSED — ${e.message}`);
    process.exit(1);
  }
  if (connCfg.insecure) {
    console.warn(
      'تحذير صريح: هدف استعادة بعيد من غير TLS بقرار --allow-insecure-remote من المشغّل.',
    );
  }
  const client = new Client(connCfg);
  await client.connect();
  try {
    // Adv3 P2-8: emptiness is more than tables — leftover
    // sequences/views/types/functions (non-extension-owned) can
    // fail the restore halfway or be silently replaced. Refuse
    // unless the target public schema is truly clean.
    const existing = await client.query(
      `SELECT c.relkind, c.relname AS name
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
          AND NOT EXISTS (
            SELECT 1 FROM pg_depend d
             WHERE d.objid = c.oid AND d.deptype = 'e')
       UNION ALL
       SELECT 'T', t.typname
         FROM pg_type t
         JOIN pg_namespace n ON n.oid = t.typnamespace
        WHERE n.nspname = 'public'
          AND t.typtype IN ('e', 'd', 'c')
          AND NOT EXISTS (
            SELECT 1 FROM pg_depend d
             WHERE d.objid = t.oid AND d.deptype = 'e')
          AND NOT EXISTS (
            SELECT 1 FROM pg_class c WHERE c.reltype = t.oid)
       UNION ALL
       SELECT 'F', p.proname
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'
          AND NOT EXISTS (
            SELECT 1 FROM pg_depend d
             WHERE d.objid = p.oid AND d.deptype = 'e')`,
    );
    if (existing.rows.length) {
      console.error(
        `القاعدة الهدف مش فارغة (فيها ${existing.rows.length} كائن public: ${existing.rows
          .slice(0, 10)
          .map((r) => r.name)
          .join(', ')}) — الاستعادة على قاعدة نظيفة معزولة بس. توقف.`,
      );
      process.exit(1);
    }
    // Adv4 P2-5: policy roles are cluster-global — CREATE ROLE
    // inside the restore transaction does NOT roll back with it.
    // Create missing ones BEFORE BEGIN, explicitly: they are
    // NOLOGIN with no privileges, persist even if the restore
    // later rolls back, and are reused on retry. Anything
    // uncreatable is recorded for the policy phase below
    // (deny-only permissive skip, everything else fails).
    const existingRoles = (
      await client.query('SELECT rolname FROM pg_roles')
    ).rows.map((r) => r.rolname);
    const uncreatableRoles = new Set();
    for (const role of missingPolicyRoles(doc, existingRoles)) {
      // Coverage-infra P2-11: only plain, non-privileged role names
      // may be created cluster-wide from a manifest.
      if (
        !/^[a-z_][a-z0-9_]{0,62}$/.test(role) ||
        [
          'postgres',
          'supabase_admin',
          'supabase_auth_admin',
          'supabase_storage_admin',
          'service_role',
          'authenticator',
          'pg_signal_backend',
        ].includes(role)
      ) {
        uncreatableRoles.add(role);
        console.warn(
          `policy role ${role} refused: not a plain non-privileged role name`,
        );
        continue;
      }
      try {
        await client.query(
          `CREATE ROLE ${quoteIdent(role)} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE`,
        );
        console.log(
          `policy role created on target: ${role} (NOLOGIN, cluster-global — persists even if the restore rolls back)`,
        );
      } catch (e) {
        uncreatableRoles.add(role);
        console.warn(
          `policy role ${role} missing and uncreatable: ${e.message}`,
        );
      }
    }
    // ultimate-db: كل الاستعادة (DDL + صفوف + قيود + تحقق) معاملة
    // واحدة. قبلها كان فشل منتصف الطريق يترك جداول جزئية ترفض أي
    // إعادة تشغيل حتى تنظيف يدوي (مُثبت: ملف ملوّث ترك 79 جدولًا).
    // DDL في Postgres معاملي، فالتراجع يعيد القاعدة فارغة كما كانت.
    await client.query('BEGIN');
    // عبارات «تابع عند الفشل» داخل المعاملة تحتاج savepoint — أي خطأ
    // بدونها يُجهض المعاملة كلها فتفشل كل العبارات التالية.
    const tolerant = async (sql, onErr) => {
      await client.query('SAVEPOINT restore_tolerant');
      try {
        await client.query(sql);
        await client.query('RELEASE SAVEPOINT restore_tolerant');
      } catch (e) {
        await client.query('ROLLBACK TO SAVEPOINT restore_tolerant');
        await client.query('RELEASE SAVEPOINT restore_tolerant');
        if (onErr) onErr(e);
        else throw e;
      }
    };
    const objs = doc.manifest.schema_objects || {};
    // Adv3 P2-8: tolerant skips are collected and FAIL the restore
    // (rollback) unless the operator passes --allow-missing-objects
    // explicitly — never a silent 'RESTORE OK' missing a function.
    const skippedObjects = [];
    // 1) امتدادات/enums/domains/تسلسلات/دوال
    for (const ext of objs.extensions || []) {
      if (ext.name === 'plpgsql') continue;
      await tolerant(
        `CREATE EXTENSION IF NOT EXISTS ${quoteIdent(ext.name)}`,
        (e) => {
          skippedObjects.push(`extension ${ext.name}`);
          console.warn(
            `extension ${ext.name}: ${e.message} (تابع — قد تكون غير متاحة في هذه البيئة)`,
          );
        },
      );
    }
    for (const en of objs.enums || []) {
      const labels = parsePgTextArray(en.labels, 'enum labels')
        .map((l) => `'${String(l).replace(/'/g, "''")}'`)
        .join(', ');
      await client.query(
        `CREATE TYPE public.${quoteIdent(en.name)} AS ENUM (${labels})`,
      );
    }
    for (const d of objs.domains || []) {
      let sql = `CREATE DOMAIN public.${quoteIdent(d.name)} AS ${d.base_type}`;
      if (d.default) sql += ` DEFAULT ${d.default}`;
      if (d.not_null) sql += ' NOT NULL';
      await client.query(sql);
    }
    for (const seq of doc.manifest.sequences || []) {
      // تسلسل identity الداخلي يُنشأ مع عموده — إنشاؤه هنا يخلق نسخة
      // ثانية ويضيع ضبط القيمة. يُضبط بعد الجداول بـ pg_get_serial_sequence.
      if (seq.owned_kind === 'identity') continue;
      const def = seq.definition || {};
      const type =
        def.data_type === 'bigint'
          ? 'bigint'
          : def.data_type === 'smallint'
            ? 'smallint'
            : 'integer';
      await client.query(
        `CREATE SEQUENCE public.${quoteIdent(seq.name)} AS ${type}
           START WITH ${Number(def.start_value) || 1}
           INCREMENT BY ${Number(def.increment) || 1}
           ${def.cycle ? 'CYCLE' : 'NO CYCLE'}`,
      );
    }
    for (const fn of objs.functions || []) {
      await tolerant(fn, (e) => {
        skippedObjects.push('function');
        console.warn(`function skipped: ${e.message}`);
      });
    }
    // 2) جداول بأعمدتها (generated/identity/defaults كما في البيان)
    for (const t of doc.manifest.tables) {
      const cols = t.columns.map((c) => {
        let s = `${quoteIdent(c.name)} ${c.type}`;
        if (c.generated) s += ` GENERATED ALWAYS AS (${c.generated}) STORED`;
        else if (c.identity === 'always') s += ' GENERATED ALWAYS AS IDENTITY';
        else if (c.identity === 'by_default')
          s += ' GENERATED BY DEFAULT AS IDENTITY';
        else if (c.default) s += ` DEFAULT ${c.default}`;
        if (!c.nullable && !c.generated) s += ' NOT NULL';
        return s;
      });
      await client.query(
        `CREATE TABLE public.${quoteIdent(t.name)} (${cols.join(', ')})`,
      );
    }
    // ربط التسلسلات المملوكة بعد إنشاء الجداول
    for (const seq of doc.manifest.sequences || []) {
      if (seq.owned_by && seq.owned_kind !== 'identity') {
        const [tbl, col] = seq.owned_by.split('.');
        await tolerant(
          `ALTER SEQUENCE public.${quoteIdent(seq.name)} OWNED BY public.${quoteIdent(tbl)}.${quoteIdent(col)}`,
          (e) => {
            skippedObjects.push(`sequence owned_by ${seq.name}`);
            console.warn(`sequence owned_by ${seq.name}: ${e.message}`);
          },
        );
      }
    }
    // 3) إدخال الصفوف (بلا generated، وتجاوز identity لحفظ القيم)
    for (const t of doc.manifest.tables) {
      const allRows = doc.tables[t.name] || [];
      const rows =
        t.name === 'app_config'
          ? allRows.filter((r) => !isRuntimeAppConfigKey(r.key))
          : allRows;
      if (t.name === 'app_config' && rows.length !== allRows.length) {
        console.warn(
          `تحذير صريح: ${allRows.length - rows.length} صف app_config تشغيلي في النسخة لم يُستعد (عدّادات بريد/واتساب وإثباتات معاينة استيراد — لا تُحيى بعد الاستعادة)`,
        );
      }
      if (RUNTIME_CLEAR_TABLES.includes(t.name)) {
        // Adv5-backup P1-3: never resurrect runtime auth state.
        if (rows.length) {
          console.warn(
            `تحذير صريح: ${rows.length} صف ${t.name} في النسخة لم يُستعد (حالة تشغيل مصادقة — مطالبة معلقة قديمة لا تُحيى بعد الاستعادة)`,
          );
        }
        continue;
      }
      const insertCols = t.columns.filter((c) => !c.generated);
      const hasIdentity = insertCols.some((c) => c.identity);
      const colSql = insertCols.map((c) => quoteIdent(c.name)).join(', ');
      for (let i = 0; i < rows.length; i += 200) {
        const batch = rows.slice(i, i + 200);
        const values = [];
        const params = [];
        batch.forEach((row, bi) => {
          const ph = insertCols.map((c, ci) => {
            params.push(denormalize(row[c.name], c));
            return `$${bi * insertCols.length + ci + 1}`;
          });
          values.push(`(${ph.join(', ')})`);
        });
        await client.query(
          `INSERT INTO public.${quoteIdent(t.name)} (${colSql})
           ${hasIdentity ? 'OVERRIDING SYSTEM VALUE' : ''} VALUES ${values.join(', ')}`,
          params,
        );
      }
    }
    // 4) PK/قيود/فهارس/triggers/RLS — على مرحلتين: PK وunique/check
    // لكل الجداول الأول، وبعدين FK (المرجع لازم يكون فريدًا قبل ربطه).
    for (const t of doc.manifest.tables) {
      if (t.primary_key && t.primary_key.length) {
        await client.query(
          `ALTER TABLE public.${quoteIdent(t.name)} ADD PRIMARY KEY (${t.primary_key.map(quoteIdent).join(', ')})`,
        );
      }
      for (const con of t.constraints || []) {
        if (con.kind === 'fk' || con.kind === 'exclusion') continue;
        await client.query(
          `ALTER TABLE public.${quoteIdent(t.name)} ADD CONSTRAINT ${quoteIdent(con.name)} ${con.definition}`,
        );
      }
    }
    // Policy roles were created before BEGIN (adv4 P2-5, above);
    // uncreatableRoles drives deny-only-skip vs explicit failure.
    const rlsForcedOn = [];
    let legacyPermissiveAssumed = 0;
    for (const t of doc.manifest.tables) {
      for (const con of t.constraints || []) {
        if (con.kind !== 'fk' && con.kind !== 'exclusion') continue;
        await client.query(
          `ALTER TABLE public.${quoteIdent(t.name)} ADD CONSTRAINT ${quoteIdent(con.name)} ${con.definition}`,
        );
      }
      for (const idx of t.indexes || []) {
        if (idx.constraint_backed) continue; // فهرس القيد اتعمل مع القيد
        await tolerant(idx.definition, (e) => {
          if (!/already exists/.test(e.message)) throw e;
        });
      }
      for (const trg of t.triggers || []) await client.query(trg);
      // Adv3 P2-8: RLS on EVERY restored table, even one whose
      // manifest said rls.enabled=false — the prod boot RLS gate
      // would refuse that table on the target anyway.
      await client.query(
        `ALTER TABLE public.${quoteIdent(t.name)} ENABLE ROW LEVEL SECURITY`,
      );
      if (!(t.rls && t.rls.enabled)) rlsForcedOn.push(t.name);
      // Adv4 P2-5: policies are restored even when the manifest
      // had RLS disabled on the table — forcing RLS on without
      // its policies silently turned it deny-all for non-owners.
      {
        if (t.rls && t.rls.force) {
          await client.query(
            `ALTER TABLE public.${quoteIdent(t.name)} FORCE ROW LEVEL SECURITY`,
          );
        }
        for (const p of (t.rls && t.rls.policies) || []) {
          const polRoles = parsePgTextArray(p.roles, 'policy roles');
          const uncreatable = polRoles.filter((r) => uncreatableRoles.has(r));
          if (uncreatable.length) {
            if (isDenyOnlyPolicy(p)) {
              // RLS on + no permissive policy = deny for non-owner:
              // skipping a deny-only policy changes nothing.
              console.log(
                `deny-only policy ${p.name} on ${t.name} skipped safely (roles ${uncreatable.join(',')} unavailable; RLS deny-by-default covers it)`,
              );
              continue;
            }
            throw new Error(
              `policy ${p.name} on ${t.name} needs role(s) ${uncreatable.join(', ')} which do not exist on the target and could not be created — refusing to widen it to PUBLIC; create the role(s) first (e.g. CREATE ROLE anon NOLOGIN) and retry`,
            );
          }
          const roles = policyRolesSql(p.roles);
          const cmd = String(p.cmd || 'ALL').toUpperCase();
          if (!['ALL', 'SELECT', 'INSERT', 'UPDATE', 'DELETE'].includes(cmd)) {
            throw new Error(`manifest policy ${p.name}: invalid cmd ${p.cmd}`);
          }
          // Adv4 P2-5: restore the policy KIND. Legacy manifests
          // (pre-capture) have no permissive field: assume
          // PERMISSIVE (the old behaviour) but count + warn
          // explicitly below — never silently.
          let kind = String(p.permissive || '').toUpperCase();
          if (!kind) {
            kind = 'PERMISSIVE';
            legacyPermissiveAssumed++;
          }
          if (!['PERMISSIVE', 'RESTRICTIVE'].includes(kind)) {
            throw new Error(
              `manifest policy ${p.name}: invalid permissive ${p.permissive}`,
            );
          }
          let sql = `CREATE POLICY ${quoteIdent(p.name)} ON public.${quoteIdent(t.name)} AS ${kind} FOR ${cmd}`;
          if (roles) sql += ` TO ${roles}`;
          if (p.qual) sql += ` USING (${p.qual})`;
          if (p.with_check) sql += ` WITH CHECK (${p.with_check})`;
          await client.query(sql);
        }
      }
    }
    // 5) views بعد الجداول والقيود
    for (const v of objs.views || []) {
      await client.query(
        `CREATE VIEW public.${quoteIdent(v.name)} AS ${v.definition}`,
      );
    }
    // 6) ضبط التسلسلات
    for (const seq of doc.manifest.sequences || []) {
      if (seq.last_value === null || seq.last_value === undefined) continue;
      if (seq.owned_kind === 'identity' && seq.owned_by) {
        const [tbl, col] = seq.owned_by.split('.');
        const r = await client.query(
          'SELECT pg_get_serial_sequence($1, $2) AS seq',
          [`public.${quoteIdent(tbl)}`, col],
        );
        if (r.rows[0].seq) {
          await client.query('SELECT setval($1::regclass, $2::bigint, $3)', [
            r.rows[0].seq,
            seq.last_value,
            !!seq.is_called,
          ]);
        }
      } else {
        await client.query('SELECT setval($1::regclass, $2::bigint, $3)', [
          `public.${quoteIdent(seq.name)}`,
          seq.last_value,
          !!seq.is_called,
        ]);
      }
    }
    // 7) تحقق: عدّ + بصمة محتوى كل جدول مقابل البيان
    let failures = 0;
    for (const t of doc.manifest.tables) {
      const order =
        t.primary_key && t.primary_key.length
          ? t.primary_key.map(quoteIdent).join(', ')
          : 'ctid';
      const hash = nodeCrypto.createHash('sha256');
      let count = 0;
      // نفس قراءة الخدمة: date/timestamp بلا منطقة نصًا (لا زحزحة يوم).
      const textTypes = new Set([
        'date',
        'timestamp without time zone',
        'time without time zone',
        'time with time zone',
        'interval',
      ]);
      const selectList = t.columns
        .map((c) =>
          textTypes.has(c.type)
            ? `${quoteIdent(c.name)}::text AS ${quoteIdent(c.name)}`
            : quoteIdent(c.name),
        )
        .join(', ');
      for (let offset = 0; ; offset += 1000) {
        const res = await client.query(
          `SELECT ${selectList} FROM public.${quoteIdent(t.name)} ORDER BY ${order} LIMIT 1000 OFFSET $1`,
          [offset],
        );
        if (!res.rows.length) break;
        for (const row of res.rows) {
          hash.update(canonicalRow(row) + '\n');
          count++;
        }
        if (res.rows.length < 1000) break;
      }
      const digest = hash.digest('hex');
      // Adv5-backup P1-3: runtime-clear tables verify EMPTY,
      // not against the manifest rows that were dropped.
      const clearTable = RUNTIME_CLEAR_TABLES.includes(t.name);
      // P2-3: app_config verifies against settings rows only
      // (runtime rows dropped above; doc order is PK order).
      let expectedCount = t.row_count;
      let expectedDigest = t.content_sha256;
      if (t.name === 'app_config') {
        const expectedRows = (doc.tables[t.name] || []).filter(
          (r) => !isRuntimeAppConfigKey(r.key),
        );
        const eh = nodeCrypto.createHash('sha256');
        for (const row of expectedRows) eh.update(canonicalRow(row) + '\n');
        expectedCount = expectedRows.length;
        expectedDigest = eh.digest('hex');
      }
      const ok = clearTable
        ? count === 0
        : count === expectedCount && digest === expectedDigest;
      if (!ok) {
        failures++;
        console.error(
          `MISMATCH ${t.name}: count ${count} vs ${t.row_count}, hash ${digest.slice(0, 12)} vs ${String(t.content_sha256).slice(0, 12)}`,
        );
      }
    }
    for (const v of objs.views || []) {
      await client.query(`SELECT * FROM public.${quoteIdent(v.name)} LIMIT 0`);
    }
    // 8) جداول تخزين النسخ المستبعدة من النسخة بالتصميم: تُعاد
    // فارغة داخل نفس المعاملة (DDL idempotent) فلا يحتاج الإقلاع
    // أي خطوة يدوية — بوابة RLS عند إقلاع production ترفض غيابها،
    // وrun-all.sh يتخطى platform-backup.sql لأن السجل المستعاد
    // يعدّه مطبقًا. عند فشل التحقق أعلاه لا إنشاء: التراجع يمسح
    // كل شيء أصلًا.
    if (!failures) {
      const manifestNames = doc.manifest.tables.map((t) => t.name);
      const toCreate = backupStorageTablesToCreate(manifestNames);
      if (toCreate.length) {
        await client.query(PLATFORM_BACKUP_DDL);
        console.log(
          `backup-storage tables recreated empty (excluded from backup by design): ${toCreate.join(', ')} — boot needs no manual migration step`,
        );
      }
      if (phoneClaimsTableToCreate(manifestNames).length) {
        await client.query(PHONE_CLAIMS_DDL);
        console.log(
          'phone_claims recreated empty (excluded from backup by design) — no claim is resurrected by a restore',
        );
      }
      const pc = await client.query(
        `SELECT c.relrowsecurity AS rls,
                (SELECT count(*)::int FROM public.phone_claims) AS rows
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relname = 'phone_claims'`,
      );
      if (!pc.rows[0] || !pc.rows[0].rls || pc.rows[0].rows !== 0) {
        failures++;
        console.error(
          'MISMATCH phone_claims: table/RLS/empty verification failed after restore',
        );
      }
      const authToCreate = authRuntimeTablesToCreate(manifestNames);
      // Always run the idempotent DDL: it also converges the
      // column shape/RLS of tables a pre-exclusion manifest
      // created with an older shape.
      await client.query(AUTH_RUNTIME_DDL);
      if (authToCreate.length) {
        console.log(
          `auth runtime tables recreated empty (excluded from backup by design): ${authToCreate.join(', ')} — no session/OTP hash is resurrected by a restore`,
        );
      }
      for (const t of AUTH_RUNTIME_TABLES) {
        const chk = await client.query(
          `SELECT c.relrowsecurity AS rls,
                  (SELECT count(*)::int FROM public.${quoteIdent(t)}) AS rows
             FROM pg_class c
             JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public' AND c.relname = $1`,
          [t],
        );
        if (!chk.rows[0] || !chk.rows[0].rls || chk.rows[0].rows !== 0) {
          failures++;
          console.error(
            `MISMATCH ${t}: table/RLS/empty verification failed after restore`,
          );
        }
      }
      if (idempotencyTableToCreate(manifestNames).length) {
        await client.query(ACTION_IDEMPOTENCY_DDL);
        console.log(
          'action_idempotency_records recreated empty (excluded from backup by design) — idempotent actions work after restore',
        );
      }
      // Verify the recreated runtime table actually landed with
      // RLS + PK + expiry index; anything less is a failed restore,
      // never a silent "RESTORE OK" with broken idempotency.
      const idem = await client.query(
        `SELECT c.relrowsecurity AS rls,
                EXISTS (SELECT 1 FROM pg_constraint
                         WHERE conrelid = c.oid AND contype = 'p') AS pk,
                EXISTS (SELECT 1 FROM pg_indexes
                         WHERE schemaname = 'public'
                           AND indexname = 'idx_action_idempotency_expires') AS idx
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public'
            AND c.relname = 'action_idempotency_records'`,
      );
      const ir = idem.rows[0];
      if (!ir || !ir.rls || !ir.pk || !ir.idx) {
        failures++;
        console.error(
          'MISMATCH action_idempotency_records: table/RLS/PK/index verification failed after restore',
        );
      }
      // Column shape too: CREATE TABLE IF NOT EXISTS keeps a
      // pre-existing partial table's wrong columns (audit 2).
      const idemCols = await client.query(
        `SELECT a.attname AS name,
                format_type(a.atttypid, a.atttypmod) AS type,
                a.attnotnull AS notnull
           FROM pg_attribute a
           JOIN pg_class c ON c.oid = a.attrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public'
            AND c.relname = 'action_idempotency_records'
            AND a.attnum > 0 AND NOT a.attisdropped`,
      );
      const wantCols = {
        actor_id: ['text', true],
        action_id: ['text', true],
        idempotency_key: ['text', true],
        fingerprint: ['character(64)', true],
        status: ['text', true],
        result: ['jsonb', false],
        created_at: ['timestamp with time zone', true],
        updated_at: ['timestamp with time zone', true],
        expires_at: ['timestamp with time zone', true],
      };
      for (const [name, [type, notnull]] of Object.entries(wantCols)) {
        const got = idemCols.rows.find((c) => c.name === name);
        if (!got || got.type !== type || (notnull && !got.notnull)) {
          failures++;
          console.error(
            `MISMATCH action_idempotency_records column ${name}: expected ${type}${notnull ? ' NOT NULL' : ''}, got ${got ? got.type : 'missing'}`,
          );
        }
      }
    }
    const rls = await client.query(
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE rowsecurity)::int AS rls_on
         FROM pg_tables WHERE schemaname = 'public'`,
    );
    console.log(`tables=${rls.rows[0].total} rls_on=${rls.rows[0].rls_on}`);
    if (rlsForcedOn.length) {
      console.log(
        `RLS forced on ${rlsForcedOn.length} table(s) whose manifest had it disabled (their manifest policies were restored): ${rlsForcedOn.join(', ')}`,
      );
    }
    if (legacyPermissiveAssumed) {
      console.warn(
        `تحذير صريح: ${legacyPermissiveAssumed} سياسة من بيان قديم بلا نوع permissive/restrictive — استُعيدت PERMISSIVE كما كانت قبل الالتقاط؛ لو كان أي منها restrictive أصلًا فالوصول أوسع من الأصل، راجعها يدويًا.`,
      );
    }
    if (rls.rows[0].rls_on !== rls.rows[0].total) {
      failures++;
      console.error(
        `MISMATCH RLS: ${rls.rows[0].rls_on}/${rls.rows[0].total} tables have RLS — refusing RESTORE OK`,
      );
    }
    if (skippedObjects.length && !allowMissingObjects) {
      failures++;
      console.error(
        `MISSING OBJECTS skipped during restore: ${[...new Set(skippedObjects)].join('; ')} — refusing RESTORE OK (pass --allow-missing-objects only as an explicit operator decision)`,
      );
    } else if (skippedObjects.length) {
      console.warn(
        `تحذير صريح: كائنات متخطاة بقرار --allow-missing-objects: ${[...new Set(skippedObjects)].join('; ')}`,
      );
    }
    if (failures) {
      await client.query('ROLLBACK');
      console.error(
        `الاستعادة فشلت التحقق في ${failures} جدول — اتراجع بكل شيء والقاعدة فارغة، لا تُعتبر ناجحة`,
      );
      process.exit(1);
    }
    await client.query('COMMIT');
    console.log('RESTORE OK — كل الجداول مطابقة للبيان عدًّا وبصمة');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    await client.end().catch(() => undefined);
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error('restore failed:', e.message);
    process.exit(1);
  });
}
module.exports = {
  denormalize,
  canonicalRow,
  normalizeValue,
  manifestProblems,
  unwrapBackupFile,
  parsePgTextArray,
  policyRolesSql,
  PLATFORM_BACKUP_TABLES,
  PLATFORM_BACKUP_DDL,
  backupStorageTablesToCreate,
  ACTION_IDEMPOTENCY_TABLE,
  ACTION_IDEMPOTENCY_DDL,
  idempotencyTableToCreate,
  RUNTIME_CLEAR_TABLES,
  PHONE_CLAIMS_DDL,
  phoneClaimsTableToCreate,
  AUTH_RUNTIME_TABLES,
  AUTH_RUNTIME_DDL,
  authRuntimeTablesToCreate,
  restoreConnectionConfig,
  missingPolicyRoles,
  isDenyOnlyPolicy,
  RUNTIME_APP_CONFIG_KEY_PREFIXES,
  isRuntimeAppConfigKey,
};
