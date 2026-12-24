// استعادة من داخل التطبيق — زر المالك في «سيرفرات التحكم في
// التطبيق» (أحمد 2026-12-19: «لازم انا مش انت» + «حطه ف التحكم
// ف السيرفر»). أحمد نفسه يختار نسخة موجودة، يعاينها، يؤكد بكلمة
// سرّه وكلمة تأكيد مكتوبة، والاستعادة تتم بأمان:
//
// - مالك المنصة وحده بهويته (role=admin + إيميل المالك، نفس قاعدة
//   سيرفرات التحكم) — أي admin آخر أو ممنوح admin.backup مرفوض 403.
// - معاينة قبل أي كتابة: فك تشفير + تحقق بصمة الملف وبصمة محتوى
//   كل جدول وتوافق المخطط الحالي، وعدّ الحالي مقابل النسخة.
// - قبل التنفيذ: نسخة أمان يدوية فورية من الحالة الحالية — لو
//   فشلت، الاستعادة لا تبدأ (فشل مغلق).
// - التنفيذ معاملة واحدة: قفل جداول، تعطيل triggers، مسح وإدخال،
//   ضبط تسلسلات، تحقق عدّ وبصمة كل جدول داخل المعاملة — أي اختلاف
//   = تراجع كامل والحي كما كان. لا نصف استعادة أبدًا.
// - جداول لا تُستبدل أبدًا: تخزين النسخ نفسه، سجل التدقيق
//   (append-only ويُضاف له حدث الاستعادة)، سجل الهجرات (المخطط
//   الحالي هو الحكم)، وجداول الجلسات/OTP (تُمسح فالكل يسجل دخول
//   من جديد — لا إحياء لجلسات ملغاة من نسخة قديمة).
// - حماية قفل المالك: النسخة لازم تحمل حساب أحمد نفسه admin
//   بإيميل المالك، وإلا رفض قبل أي كتابة.
// - نسخة غير مشفرة مرفوضة من داخل التطبيق (القديمة الصريحة
//   لأداة المشغّل بس بقرار موثق).
// حدود موثقة: النسخة تُقرأ كلها في الذاكرة (حد 512MB)، والصور/
// الإيصالات في التخزين الخارجي ليست داخل النسخة (روابطها بس).
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  Optional,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, QueryRunner } from 'typeorm';
import { createHash } from 'crypto';
import { gunzipSync } from 'zlib';
import type { AuthedUser } from '../common';
import { runSensitiveWithAudit } from '../audit-sensitive';
import { platformOwnerEmail } from '../expansion-center/expansion-center.module';
import { assertExplicitPrepare } from '../rbac';
import { withEnsureAdvisoryLock, type EnsureQueryable } from '../ensure-lock';
import { effectiveAccountStatus } from '../grant-duration';
import {
  BackupActor,
  BackupRow,
  BackupService,
  EXCLUDED_TABLES,
} from './backup.service';
import {
  canonicalRow,
  cairoIso,
  ExternalMediaCollector,
  type ExternalMediaInventory,
} from './backup-math';
import {
  PHOTO_BUCKET,
  PRIVATE_PHOTO_BUCKET,
  UploadsService,
} from '../uploads/uploads.module';
import {
  decryptBackupBufferWithKeys,
  isEncryptedBackup,
  loadBackupKeysFromEnv,
} from './backup-crypto';
import {
  assertRestoreGateWithinDeadline,
  beginRestoreWriteGate,
  endRestoreWriteGate,
  markRestorePointOfNoReturn,
  restoreCancelRequested,
  restoreGateRemainingMs,
} from './restore-write-gate';

/** جداول لا تستبدلها الاستعادة من النسخة أبدًا. */
export const RESTORE_PRESERVE_TABLES: readonly string[] = [
  'platform_backups',
  'platform_backup_chunks',
  'audit_log',
  'audit_chain_head',
  // Insert-only verification anchors: never rewound by a restore.
  'audit_chain_anchor',
  // Pre-migration audit archive (2026-12-20): created after older
  // backups, never replaced or cleared by a restore.
  'audit_log_backup_20261220_premigration',
  // Reliability7 dedupe archive: never replaced/cleared by restore.
  'notifications_dedupe_archive',
  'schema_migrations',
  'auth_sessions',
  'auth_refresh_tokens',
  'otp_codes',
  'logout_nonces',
  'auth_lockout_counters',
  // Durable idempotency claims: never restored from an old backup
  // (stale replay), cleared after restore like sessions.
  'action_idempotency_records',
  // Auth-extra P1-1 phone claims: auth runtime state like sessions;
  // an old backup must not resurrect a claim/objection state, and
  // older backups predate the table entirely.
  'phone_claims',
];
/** من المحفوظة: جداول جلسات تُمسح بعد الاستعادة (تسجيل دخول جديد للكل). */
/** Coverage P1-9 (2026-12-21): tables that postdate older
 *  backups and hold only transient queue state. A backup taken
 *  before the table existed must stay restorable: the table is
 *  absent from the backup, so compatibility does not reject it
 *  and the execute path leaves the CURRENT rows untouched
 *  (preserved). A backup that DOES carry the table replaces it
 *  like normal app data — booking_waitlist is deliberately not
 *  in RESTORE_PRESERVE_TABLES/EXCLUDED_TABLES (sec-backup adv6:
 *  normal app data in backups).
 *  Semantic-stage3 P1-2 (2026-12-21): job_application_attempts
 *  (classifieds-admin adv5 attempt ledger, pruned after 48h) is
 *  the same shape — a backup predating it must not be rejected,
 *  and preserving the CURRENT rows keeps the 20/day attempt cap
 *  from being reset by restoring an older backup. No FKs, so
 *  preserved rows cannot block the restore; rows naming users/
 *  jobs absent from the restored state are inert (cap counting
 *  only) and age out within 48h.
 *  Semantic2 P1-1 (2026-12-21): vendor_recruiter_history and
 *  scheduler_fencing_tokens (coverage-service) are the same
 *  shape — a backup predating them must not be rejected, and
 *  preserving CURRENT rows is also the correct semantics:
 *  fencing tokens must stay monotonic (rewinding one could let
 *  a stale leader write), and recruiter history keeps the
 *  current attribution record. Neither table has FKs, so
 *  preserved rows cannot block the restore. Adv7-backup P2-6:
 *  preserved recruiter history is NOT inert — the commission
 *  report builds scope/attribution from it, so keeping current
 *  history over restored orders changes who sees/is credited
 *  for what; the preview warning names that explicitly. A
 *  backup that DOES carry recruiter history replaces it; a
 *  backup carrying fencing tokens replaces the rows but the
 *  execute path re-applies GREATEST(current, restored) per
 *  lock name so a token can never rewind. */
export const RESTORE_OPTIONAL_TABLES: readonly string[] = [
  'booking_waitlist',
  'job_application_attempts',
  'vendor_recruiter_history',
  'scheduler_fencing_tokens',
];
export const RESTORE_CLEAR_TABLES: readonly string[] = [
  'auth_sessions',
  'auth_refresh_tokens',
  'otp_codes',
  'logout_nonces',
  'auth_lockout_counters',
  'action_idempotency_records',
  'phone_claims',
];
export const RESTORE_CONFIRM_PHRASES: readonly string[] = [
  'استعادة',
  'RESTORE',
];
const RESTORE_MAX_BYTES = 512 * 1024 * 1024;
const RESTORE_LOCK_KEY = 20261219;
/** Session-level execute lock (ported 2026-12-21 from
 *  owner-restore-evidence bc9bae62; different key from the
 *  transaction lock so execution never blocks itself): claimed
 *  before loading the backup / safety backup and released at the
 *  end of execution or by connection/process death, so a second
 *  restore from another process/replica is refused 409 at once
 *  instead of taking a safety backup then hitting the xact lock. */
const RESTORE_EXECUTE_LOCK_KEY = 20261220;

/** action_idempotency_records DDL — verbatim mirror of
 *  migrations/action-idempotency.sql (spec-pinned). The table is
 *  excluded from backups, so an isolated restore must recreate it
 *  (tools/restore-backup.js embeds the same DDL) and an in-app
 *  restore onto a DB missing it must self-heal before locking —
 *  otherwise idempotent actions fail closed after a "RESTORE OK"
 *  (adversarial audit 2026-12-21). RLS in the same DDL. */
export const ACTION_IDEMPOTENCY_DDL = `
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

/** Adv5-backup P1-3: phone_claims DDL — mirror of
 *  migrations/auth-extra-phone-claims.sql + hardening FKs (same
 *  DDL embedded in tools/restore-backup.js). The table is now
 *  excluded from backups and cleared by restore; a DB lacking
 *  it (isolated restore by an older tool, pre-migration) must
 *  self-heal empty before LOCK/TRUNCATE, never resurrect rows. */
export const PHONE_CLAIMS_DDL = `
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

/** Stage5 P2 re-audit (2026-12-22): CREATE TABLE IF NOT EXISTS is
 *  NOT concurrency-safe — 20 simultaneous ensures on a fresh DB
 *  (replicas first-previewing after a synchronize boot, or two
 *  restores self-healing at once) died with duplicate key on
 *  pg_type_typname_nsp_index, failing the preview/restore closed
 *  for no reason. Serialize the whole ensure (DDL + heal +
 *  verify) under a session advisory lock on a dedicated
 *  connection; unit fakes without a runner keep the direct path.
 *  Stage8 union: stage7 lacked the 7b7c5218 wrapper entirely, so
 *  the shared-lock wrapper is transplanted here, not assumed. */
export async function ensurePhoneClaimsTable(
  ds: EnsureQueryable,
): Promise<void> {
  return withEnsureAdvisoryLock(ds, 'phone_claims.ensure', (q) =>
    ensurePhoneClaimsTableInner(q),
  );
}

async function ensurePhoneClaimsTableInner(
  ds: Pick<DataSource, 'query'>,
): Promise<void> {
  await ds.query(PHONE_CLAIMS_DDL);
  const rows = await ds.query<Array<{ rls: boolean }>>(
    `SELECT c.relrowsecurity AS rls FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = 'phone_claims'`,
  );
  if (!rows[0]?.rls) {
    throw new HttpException(
      'جدول مطالبات الهاتف مش جاهز (RLS) — الاستعادة اتوقفت قبل أي مسح',
      500,
    );
  }
}

/** Expected columns (name -> format_type + NOT NULL). A table
 *  created by an older/partial DDL keeps its wrong shape under
 *  CREATE TABLE IF NOT EXISTS, so existence + RLS + PK + index
 *  alone (the old check) could pass a table every idempotent
 *  action then fails on (adversarial audit 2). */
export const ACTION_IDEMPOTENCY_COLUMNS: ReadonlyArray<{
  name: string;
  type: string;
  notNull: boolean;
}> = [
  { name: 'actor_id', type: 'text', notNull: true },
  { name: 'action_id', type: 'text', notNull: true },
  { name: 'idempotency_key', type: 'text', notNull: true },
  { name: 'fingerprint', type: 'character(64)', notNull: true },
  { name: 'status', type: 'text', notNull: true },
  { name: 'result', type: 'jsonb', notNull: false },
  { name: 'created_at', type: 'timestamp with time zone', notNull: true },
  { name: 'updated_at', type: 'timestamp with time zone', notNull: true },
  { name: 'expires_at', type: 'timestamp with time zone', notNull: true },
];

/** Columns safely addable to a pre-existing partial table
 *  (nullable or defaulted); anything else missing/wrong-typed is
 *  an explicit failure, never a silent heal over live claims. */
// gap-security: values are complete literal DDL statements, so the
// ALTER below needs no SQL interpolation at all.
const ACTION_IDEMPOTENCY_ADDABLE: Record<string, string> = {
  result:
    'ALTER TABLE public.action_idempotency_records ADD COLUMN IF NOT EXISTS "result" jsonb',
  created_at:
    'ALTER TABLE public.action_idempotency_records ADD COLUMN IF NOT EXISTS "created_at" timestamptz NOT NULL DEFAULT now()',
  updated_at:
    'ALTER TABLE public.action_idempotency_records ADD COLUMN IF NOT EXISTS "updated_at" timestamptz NOT NULL DEFAULT now()',
  expires_at:
    'ALTER TABLE public.action_idempotency_records ADD COLUMN IF NOT EXISTS "expires_at" timestamptz NOT NULL DEFAULT now() + interval \'10 minutes\'',
};

/** Create/verify action_idempotency_records (table + columns +
 *  RLS + PK columns + status check + expiry index). Throws
 *  explicitly naming every mismatch — never a silent "restored
 *  but idempotency broken" state. */
export async function ensureActionIdempotencyTable(
  ds: EnsureQueryable,
): Promise<void> {
  return withEnsureAdvisoryLock(ds, 'action_idempotency_records.ensure', (q) =>
    ensureActionIdempotencyTableInner(q),
  );
}

async function ensureActionIdempotencyTableInner(
  ds: Pick<DataSource, 'query'>,
): Promise<void> {
  await ds.query(ACTION_IDEMPOTENCY_DDL);
  const readColumns = () =>
    ds.query<Array<{ name: string; type: string; notnull: boolean }>>(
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
  let columns = await readColumns();
  const missingAddable = ACTION_IDEMPOTENCY_COLUMNS.filter(
    (want) =>
      !columns.some((c) => c.name === want.name) &&
      ACTION_IDEMPOTENCY_ADDABLE[want.name],
  );
  for (const want of missingAddable) {
    await ds.query(ACTION_IDEMPOTENCY_ADDABLE[want.name]);
  }
  if (missingAddable.length) columns = await readColumns();
  const problems: string[] = [];
  for (const want of ACTION_IDEMPOTENCY_COLUMNS) {
    const got = columns.find((c) => c.name === want.name);
    if (!got) problems.push(`missing column ${want.name}`);
    else if (got.type !== want.type)
      problems.push(`column ${want.name} type ${got.type} != ${want.type}`);
    else if (want.notNull && !got.notnull)
      problems.push(`column ${want.name} must be NOT NULL`);
  }
  const rows = await ds.query<
    Array<{
      rls: boolean;
      pk_cols: string[] | null;
      idx: boolean;
      status_check: boolean;
    }>
  >(
    `SELECT c.relrowsecurity AS rls,
            (SELECT array_agg(a.attname::text ORDER BY k.ord)
               FROM pg_constraint con
               JOIN unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
                 ON true
               JOIN pg_attribute a
                 ON a.attrelid = c.oid AND a.attnum = k.attnum
              WHERE con.conrelid = c.oid AND con.contype = 'p') AS pk_cols,
            EXISTS (SELECT 1 FROM pg_indexes
                     WHERE schemaname = 'public'
                       AND indexname = 'idx_action_idempotency_expires') AS idx,
            EXISTS (SELECT 1 FROM pg_constraint
                     WHERE conrelid = c.oid AND contype = 'c'
                       AND pg_get_constraintdef(oid) LIKE '%in_progress%completed%')
              AS status_check
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relname = 'action_idempotency_records'`,
  );
  const r = rows[0];
  if (!r) problems.push('table missing');
  else {
    if (!r.rls) problems.push('RLS not enabled');
    const pk = (r.pk_cols ?? []).join(',');
    if (pk !== 'actor_id,action_id,idempotency_key')
      problems.push(
        `primary key columns ${pk || '(none)'} != actor_id,action_id,idempotency_key`,
      );
    if (!r.idx) problems.push('expiry index missing');
    if (!r.status_check) problems.push('status check constraint missing');
  }
  if (problems.length) {
    throw new Error(
      `action_idempotency_records verification failed (${problems.join('; ')}) — refusing to proceed`,
    );
  }
}

/** Tables excluded from the post-safety-backup watermark check:
 *  system notifications written during the safety backup itself
 *  (e.g. an offsite-failure alert) must not abort the restore;
 *  notifications created in that window may be wiped by the
 *  restore — announced in the preview warnings, never business
 *  data. Every other replace table is hash-compared. */
export const RESTORE_WATERMARK_EXCLUDED_TABLES: readonly string[] = [
  'notifications',
];

export interface RestoreColumn {
  name: string;
  type: string;
  generated?: string | null;
  identity?: string | null;
  /** Current-schema side only (semantic2 P1-2): whether a column
   *  absent from an older backup can be filled safely on insert
   *  (nullable, or a DB default/generated/identity fills it).
   *  Backup manifests already carry nullable/default per column;
   *  older callers that omit them keep the strict behaviour. */
  nullable?: boolean;
  default?: string | null;
}
export interface RestoreTable {
  name: string;
  columns: RestoreColumn[];
  primary_key?: string[];
  row_count: number;
  content_sha256: string;
}
export interface RestoreDoc {
  format: string;
  format_version: number;
  created_at_utc?: string;
  created_at_cairo?: string;
  kind?: string;
  app_commit?: string;
  manifest: {
    tables: RestoreTable[];
    tables_count: number;
    rows_total: number;
    sequences?: Array<Record<string, unknown>>;
    external_media?: Partial<ExternalMediaInventory> | null;
  };
  tables: Record<string, Array<Record<string, unknown>>>;
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/** اتساق البيان الداخلي — نفس فحص أداة الاستعادة (tools/restore-backup.js). */
export function restoreManifestProblems(doc: RestoreDoc): string[] {
  const problems: string[] = [];
  const tables = doc?.manifest?.tables ?? [];
  const rowsByTable = doc?.tables ?? {};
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
  const seen = new Set<string>();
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
    // Adv7-backup P2-2: bind the manifest to the row keys. A row
    // key outside the manifest would be silently dropped at
    // insert (insert names manifest columns only) while the
    // content hash still verified; a duplicated manifest column
    // previewed clean then died mid-execute; a key missing from
    // a row inserted NULL even when the manifest says NOT NULL.
    // All three refuse here, named, before any preview verdict.
    const colNames = (t.columns ?? []).map((c) => c.name);
    const colSet = new Set<string>();
    for (const name of colNames) {
      if (colSet.has(name))
        problems.push(`table ${t.name}: duplicate manifest column ${name}`);
      colSet.add(name);
    }
    if (colNames.length && Array.isArray(rowsByTable[t.name])) {
      const notNullCols = (t.columns ?? []).filter(
        (c) => c.nullable === false && !c.generated,
      );
      let extraKeys = 0;
      let missingKeys = 0;
      for (const row of rowsByTable[t.name]) {
        if (!row || typeof row !== 'object' || Array.isArray(row)) {
          problems.push(`table ${t.name}: row is not an object`);
          break;
        }
        for (const key of Object.keys(row)) {
          if (!colSet.has(key) && extraKeys < 5) {
            problems.push(
              `table ${t.name}: row key ${key} is not in the manifest columns — refusing to silently drop it`,
            );
            extraKeys++;
          }
        }
        for (const c of notNullCols) {
          if (!(c.name in row) && missingKeys < 5) {
            problems.push(
              `table ${t.name}: row is missing NOT NULL column ${c.name} declared in the manifest`,
            );
            missingKeys++;
          }
        }
        if (extraKeys >= 5 && missingKeys >= 5) break;
      }
    }
  }
  for (const name of Object.keys(rowsByTable)) {
    if (!seen.has(name))
      problems.push(`rows present for table ${name} absent from manifest`);
  }
  return problems;
}

/** بصمة محتوى جدول من صفوفه بترتيبها في الملف (ترتيب PK وقت النسخ). */
export function restoreTableSha(rows: Array<Record<string, unknown>>): string {
  const hash = createHash('sha256');
  for (const row of rows) hash.update(`${canonicalRow(row)}\n`);
  return hash.digest('hex');
}

export function restoreReplaceTables(doc: RestoreDoc): RestoreTable[] {
  return doc.manifest.tables.filter(
    (t) => !RESTORE_PRESERVE_TABLES.includes(t.name),
  );
}

export interface ExternalMediaPreview {
  /** false = النسخة بلا جرد (قديمة) — العدد غير معروف، مش صفر. */
  known: boolean;
  refsDistinct: number | null;
  refsTotal: number | null;
  byBucket: Record<string, number> | null;
  pathsSha256: string | null;
  dataUrlImages: number | null;
  /** مطابقة الجرد المُعلن مع إعادة حسابه من صفوف النسخة نفسها.
   *  unknown: لا جرد أصلًا؛ mismatch: الجرد لا يطابق الصفوف؛
   *  match: متطابق. فحص الوجود الفعلي في التخزين منفصل في
   *  storageReconcile (سرد قرائي) ويظهر في المعاينة باسمه. */
  reconcile: {
    status: 'match' | 'mismatch' | 'unknown';
    recomputedRefsDistinct: number;
    recomputedPathsSha256: string;
    problems: string[];
  };
}

/** جرد الملفات الخارجية للمعاينة: غياب الجرد = غير معروف (تحذير)
 *  لا صفر مطمئن، والحاضر يُطابَق بإعادة حسابه من صفوف النسخة. */
export function restoreExternalMediaPreview(
  doc: RestoreDoc,
): ExternalMediaPreview {
  const collector = new ExternalMediaCollector();
  for (const rows of Object.values(doc.tables ?? {})) {
    for (const row of rows) collector.addValue(row);
  }
  const recomputed = collector.inventory();
  const declared = doc.manifest.external_media;
  const reconcileBase = {
    recomputedRefsDistinct: recomputed.storage_refs_distinct,
    recomputedPathsSha256: recomputed.paths_sha256,
  };
  if (!declared || typeof declared !== 'object') {
    return {
      known: false,
      refsDistinct: null,
      refsTotal: null,
      byBucket: null,
      pathsSha256: null,
      dataUrlImages: null,
      reconcile: {
        status: 'unknown',
        ...reconcileBase,
        problems: ['external_media inventory missing from backup manifest'],
      },
    };
  }
  const problems: string[] = [];
  const checkNum = (label: string, declaredVal: unknown, actual: number) => {
    if (typeof declaredVal !== 'number' || !Number.isFinite(declaredVal)) {
      problems.push(`external_media.${label} missing/malformed`);
    } else if (declaredVal !== actual) {
      problems.push(
        `external_media.${label} ${declaredVal} != recomputed ${actual}`,
      );
    }
  };
  checkNum(
    'storage_refs_distinct',
    declared.storage_refs_distinct,
    recomputed.storage_refs_distinct,
  );
  checkNum(
    'storage_refs_total',
    declared.storage_refs_total,
    recomputed.storage_refs_total,
  );
  checkNum(
    'data_url_images',
    declared.data_url_images,
    recomputed.data_url_images,
  );
  if (
    typeof declared.paths_sha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(declared.paths_sha256)
  ) {
    problems.push('external_media.paths_sha256 missing/malformed');
  } else if (declared.paths_sha256 !== recomputed.paths_sha256) {
    problems.push('external_media.paths_sha256 != recomputed paths sha256');
  }
  const declaredBuckets =
    declared.by_bucket && typeof declared.by_bucket === 'object'
      ? declared.by_bucket
      : null;
  if (!declaredBuckets) {
    problems.push('external_media.by_bucket missing/malformed');
  } else {
    const keys = new Set([
      ...Object.keys(declaredBuckets),
      ...Object.keys(recomputed.by_bucket),
    ]);
    for (const k of keys) {
      if (Number(declaredBuckets[k] ?? 0) !== (recomputed.by_bucket[k] ?? 0)) {
        problems.push(
          `external_media.by_bucket.${k} ${declaredBuckets[k] ?? 0} != recomputed ${recomputed.by_bucket[k] ?? 0}`,
        );
      }
    }
  }
  return {
    known: true,
    refsDistinct:
      typeof declared.storage_refs_distinct === 'number'
        ? declared.storage_refs_distinct
        : null,
    refsTotal:
      typeof declared.storage_refs_total === 'number'
        ? declared.storage_refs_total
        : null,
    byBucket: declaredBuckets,
    pathsSha256:
      typeof declared.paths_sha256 === 'string' ? declared.paths_sha256 : null,
    dataUrlImages:
      typeof declared.data_url_images === 'number'
        ? declared.data_url_images
        : null,
    reconcile: {
      status: problems.length ? 'mismatch' : 'match',
      ...reconcileBase,
      problems,
    },
  };
}

/** توافق المخطط: انظر restoreCompatibilityProblems — تطابق
 *  صارم مع تسامح ضيق موثق للأعمدة المضافة ذات التعبئة الآمنة
 *  (semantic2 P1-2)، ورفض صريح لأي انحراف آخر. */
export interface ExternalMediaActualEntry {
  /** "bucket/path" exactly as the storage listing reports it. */
  path: string;
  sizeBytes?: number | null;
  sha256?: string | null;
}

/** Read-only storage reconcile (Hassan P0): compares the paths the
 *  backup rows reference against an operator-supplied storage
 *  listing and NAMES missing / extra / corrupt objects. It mutates
 *  nothing — extra objects are reported, never deleted; missing or
 *  corrupt fail the verdict. Size/sha are checked only when the
 *  listing carries them AND the caller supplies expectations via
 *  `expectedMeta` (the backup manifest itself stores no per-object
 *  size/sha, so absence is "unverified", never invented as corrupt). */
export function reconcileExternalMediaReadOnly(
  doc: RestoreDoc,
  actual: ExternalMediaActualEntry[],
  expectedMeta: Record<string, { sizeBytes?: number; sha256?: string }> = {},
): {
  status: 'match' | 'mismatch' | 'unknown';
  expectedCount: number;
  actualCount: number;
  missing: string[];
  extra: string[];
  corrupt: string[];
  unverified: string[];
} {
  const collector = new ExternalMediaCollector();
  for (const rows of Object.values(doc.tables ?? {})) {
    for (const row of rows) collector.addValue(row);
  }
  const expected = collector.sortedPaths();
  const declared = doc.manifest.external_media;
  if (!declared || typeof declared !== 'object') {
    return {
      status: 'unknown',
      expectedCount: expected.length,
      actualCount: actual.length,
      missing: [],
      extra: [],
      corrupt: [],
      unverified: expected,
    };
  }
  const actualByPath = new Map(actual.map((e) => [e.path, e]));
  const expectedSet = new Set(expected);
  const missing = expected.filter((path) => !actualByPath.has(path)).sort();
  const extra = [...actualByPath.keys()]
    .filter((path) => !expectedSet.has(path))
    .sort();
  const corrupt: string[] = [];
  const unverified: string[] = [];
  for (const path of expected) {
    const entry = actualByPath.get(path);
    if (!entry) continue;
    // An empty object is corrupt on its face, expectations or not.
    if (entry.sizeBytes === 0) {
      corrupt.push(path);
      continue;
    }
    const meta = expectedMeta[path];
    if (!meta || (meta.sizeBytes === undefined && !meta.sha256)) {
      unverified.push(path);
      continue;
    }
    if (
      (meta.sizeBytes !== undefined && entry.sizeBytes !== meta.sizeBytes) ||
      (meta.sha256 && entry.sha256 !== meta.sha256)
    )
      corrupt.push(path);
  }
  return {
    status: missing.length || corrupt.length ? 'mismatch' : 'match',
    expectedCount: expected.length,
    actualCount: actualByPath.size,
    missing,
    extra,
    corrupt: corrupt.sort(),
    unverified: unverified.sort(),
  };
}

/** Semantic2 P1-2 (2026-12-21): safe column-signature tolerance.
 *  The strict name:type signature made EVERY pre-publish backup
 *  unrestorable after any migration that added a column — the
 *  rollback safety net itself. Tolerance is narrow and explicit:
 *   - a current column ABSENT from the backup is accepted only
 *     when the database fills it deterministically on insert:
 *     nullable (NULL), a DEFAULT expression, GENERATED, or
 *     IDENTITY. The insert path names only backup columns, so
 *     Postgres applies exactly that fill; preview warns which
 *     columns will be filled (restoreToleratedColumns).
 *   - a missing column that is NOT NULL with no default /
 *     generated / identity REJECTS, naming table.column.
 *   - a backup column unknown to the current schema REJECTS
 *     (never silently dropped), and a type change on a shared
 *     column REJECTS naming both types.
 *   - column ORDER alone no longer rejects (inserts are by name).
 *  Limits, honestly: a filled default is the migration's own
 *  semantics (e.g. isDemo=false, lat/lng=NULL, idempotencyKey=
 *  NULL) — data the old backup never had cannot be invented;
 *  a non-null default that violates a current FK/unique/CHECK
 *  still fails the execute transaction and rolls back fully
 *  (preview pre-validates uniques/CHECKs and names the ones it
 *  cannot evaluate because they reference a filled column). */
export interface RestoreToleratedColumn {
  table: string;
  column: string;
  fill: 'null' | 'default' | 'generated' | 'identity';
  /** Adv7-backup P2-1: the exact fill expression the owner is
   *  approving (default/generated), null for NULL/identity. The
   *  preview shows it — approving a fill sight-unseen is how a
   *  positive default gets attributed to every old row. */
  expression: string | null;
}

/** Adv7-backup P2-1: a DEFAULT is only a safe fill when it is a
 *  constant literal — the same value the migration itself wrote
 *  into pre-existing rows when the column was added. Volatile /
 *  function defaults (now(), gen_random_uuid(), nextval(...),
 *  random()) would invent a fresh value per restored row at
 *  restore time (an event timestamp becomes the restore moment
 *  and can fire/extend expiry logic), so they REJECT, naming the
 *  expression, instead of previewing as a safe fill. Constant
 *  literals (false, 0, 'pending', '{}'::jsonb) pass but the
 *  preview now displays the exact expression (see
 *  RestoreToleratedColumn.expression); a migration that later
 *  backfilled a different value cannot be detected from the
 *  schema alone — that limit is named in the preview warning. */
const VOLATILE_DEFAULT_RE =
  /\b(now|clock_timestamp|statement_timestamp|transaction_timestamp|timeofday|gen_random_uuid|uuid_generate_v[14]|nextval|random|txid_current)\s*\(|\bcurrent_(timestamp|date|time|role|user)\b/i;

export function restoreDefaultIsConstantLiteral(
  expr: string | null | undefined,
): boolean {
  if (typeof expr !== 'string' || !expr.trim()) return false;
  const e = expr.trim();
  if (VOLATILE_DEFAULT_RE.test(e)) return false;
  // Constant literals only: boolean/null, number, quoted string
  // (optionally cast), negative number, empty array literal.
  return /^(true|false|null|-?[0-9]+(\.[0-9]+)?|'(?:[^']|'')*'(::[a-z][a-z0-9_ ]*(\([0-9]+(,[0-9]+)?\))?(\[\])?)?|\(\s*-?[0-9]+(\.[0-9]+)?\s*\)|'\{\}'::jsonb|'\[\]'::jsonb)$/i.test(
    e,
  );
}

function toleratedFill(
  c: RestoreColumn,
): RestoreToleratedColumn['fill'] | null {
  if (c.generated) return 'generated';
  if (c.identity) return 'identity';
  if (restoreDefaultIsConstantLiteral(c.default)) return 'default';
  // A non-constant default applies on insert even when the
  // column is nullable (omitting the column fires the default,
  // not NULL), so nullable does not rescue a volatile default.
  if (typeof c.default === 'string' && c.default.trim()) return null;
  if (c.nullable === true) return 'null';
  return null;
}

/** Current columns absent from the backup that will be filled by
 *  NULL/constant-default/generated/identity on restore. */
export function restoreToleratedColumns(
  doc: RestoreDoc,
  current: Map<string, RestoreColumn[]>,
): RestoreToleratedColumn[] {
  const out: RestoreToleratedColumn[] = [];
  for (const t of restoreReplaceTables(doc)) {
    const cur = current.get(t.name);
    if (!cur) continue;
    const bakNames = new Set(t.columns.map((c) => c.name));
    for (const c of cur) {
      if (bakNames.has(c.name)) continue;
      const fill = toleratedFill(c);
      if (fill)
        out.push({
          table: t.name,
          column: c.name,
          fill,
          expression:
            fill === 'default'
              ? (c.default ?? null)
              : fill === 'generated'
                ? (c.generated ?? null)
                : null,
        });
    }
  }
  return out;
}

/** Adv7-backup P2-3: safe type WIDENING between backup era and
 *  current schema. A shared column whose type only widened
 *  (varchar(80)->varchar(255)/text, int->bigint, int->
 *  numeric(12,3)) holds every backup value losslessly, so it
 *  no longer rejects an otherwise-restorable older backup.
 *  Value-checked conversions (varchar/text->uuid, unbounded
 *  varchar/text->varchar(n)) pass only when every non-null
 *  backup value actually fits — checked against the rows, so
 *  the preview verdict is exact, and execute re-checks before
 *  any write. Anything else still rejects naming both types.
 *  This also covers the vendor_recruiter_history /
 *  scheduler_fencing_tokens entity-vs-migration shape split
 *  (uuid vs varchar(255), varchar vs varchar(255)) in both
 *  directions until the entities converge (done alongside). */
// DB/backup scalar -> string without Object's default
// '[object Object]' (which also collides distinct objects in FK
// keys). Objects/arrays use JSON so length/UUID/key checks see the
// real content; scalars keep String() semantics exactly.
const scalarString = (v: unknown): string =>
  typeof v === 'string'
    ? v
    : typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint'
      ? String(v)
      : v instanceof Date
        ? v.toISOString()
        : (JSON.stringify(v) ?? '');

const UUID_VALUE_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseVarcharLen(type: string): number | null | undefined {
  // undefined = not varchar/char; null = unbounded.
  const m =
    /^(?:character varying|varchar|character|char)(?:\(([0-9]+)\))?$/.exec(
      type.trim().toLowerCase(),
    );
  if (!m) return undefined;
  return m[1] ? Number(m[1]) : null;
}

export function restoreTypeChangeSafe(
  backupType: string,
  currentType: string,
  values: unknown[],
): boolean {
  const b = backupType.trim().toLowerCase();
  const c = currentType.trim().toLowerCase();
  if (b === c) return true;
  const bLen = parseVarcharLen(b);
  const cLen = parseVarcharLen(c);
  if (bLen !== undefined && (cLen !== undefined || c === 'text')) {
    if (c === 'text' || cLen === null) return true;
    if (bLen !== null && bLen <= (cLen as number)) return true;
    // Unbounded/longer backup varchar into varchar(n): exact
    // value check.
    return values.every(
      (v) =>
        v === null ||
        v === undefined ||
        scalarString(v).length <= (cLen as number),
    );
  }
  if (b === 'text' && cLen !== undefined) {
    if (cLen === null) return true;
    return values.every(
      (v) => v === null || v === undefined || scalarString(v).length <= cLen,
    );
  }
  if ((bLen !== undefined || b === 'text') && c === 'uuid') {
    return values.every(
      (v) =>
        v === null || v === undefined || UUID_VALUE_RE.test(scalarString(v)),
    );
  }
  if (b === 'uuid' && (cLen !== undefined || c === 'text')) return true;
  const intRank: Record<string, number> = {
    smallint: 1,
    integer: 2,
    bigint: 3,
  };
  if (intRank[b] && intRank[c]) return intRank[c] >= intRank[b];
  const numeric = (t: string) => {
    const m = /^numeric(?:\(([0-9]+)(?:,([0-9]+))?\))?$/.exec(t);
    if (!m) return null;
    return m[1]
      ? { precision: Number(m[1]), scale: Number(m[2] ?? 0) }
      : { precision: Number.POSITIVE_INFINITY, scale: 0 };
  };
  const bNum = numeric(b);
  const cNum = numeric(c);
  if (intRank[b] && cNum) {
    const intDigits = b === 'smallint' ? 5 : b === 'integer' ? 10 : 19;
    if (cNum.precision - cNum.scale >= intDigits) return true;
    // e.g. products.stock integer -> numeric(12,3): 9 integer
    // digits cannot hold every int, but can hold every value
    // actually in this backup — exact value check.
    const limit = 10 ** (cNum.precision - cNum.scale);
    return values.every((v) => {
      if (v === null || v === undefined) return true;
      const n = Number(v);
      return Number.isFinite(n) && Math.abs(n) < limit;
    });
  }
  if (bNum && cNum) {
    return (
      cNum.scale >= bNum.scale &&
      cNum.precision - cNum.scale >= bNum.precision - bNum.scale
    );
  }
  if (b === 'real' && c === 'double precision') return true;
  if (b === 'json' && c === 'jsonb') return true;
  return false;
}

export function restoreCompatibilityProblems(
  doc: RestoreDoc,
  current: Map<string, RestoreColumn[]>,
): string[] {
  const problems: string[] = [];
  const replace = restoreReplaceTables(doc);
  const replaceNames = new Set(replace.map((t) => t.name));
  for (const t of replace) {
    const cur = current.get(t.name);
    if (!cur) {
      problems.push(`table ${t.name} in backup but not in current schema`);
      continue;
    }
    const curByName = new Map(cur.map((c) => [c.name, c]));
    const bakNames = new Set<string>();
    for (const bc of t.columns) {
      if (bakNames.has(bc.name)) {
        problems.push(
          `table ${t.name} column ${bc.name} duplicated in backup manifest`,
        );
        continue;
      }
      bakNames.add(bc.name);
      const cc = curByName.get(bc.name);
      if (!cc) {
        problems.push(
          `table ${t.name} column ${bc.name} in backup but not in current schema — refusing to silently drop it`,
        );
      } else if (cc.type !== bc.type) {
        const values = (doc.tables[t.name] ?? []).map((r) => r[bc.name]);
        if (!restoreTypeChangeSafe(bc.type, cc.type, values)) {
          problems.push(
            `table ${t.name} column ${bc.name} type ${bc.type} in backup != ${cc.type} in current schema (not a safe widening for the backup values)`,
          );
        }
      }
    }
    for (const cc of cur) {
      if (bakNames.has(cc.name)) continue;
      if (!toleratedFill(cc)) {
        problems.push(
          typeof cc.default === 'string' && cc.default.trim()
            ? `table ${t.name} column ${cc.name} (${cc.type}) is absent from backup and its current default ${cc.default} is volatile/non-constant — restoring would invent a fresh value per row, refusing`
            : `table ${t.name} column ${cc.name} (${cc.type}) is NOT NULL with no default in current schema but absent from backup — cannot fill it safely`,
        );
      }
    }
  }
  for (const name of current.keys()) {
    if (
      !replaceNames.has(name) &&
      !RESTORE_PRESERVE_TABLES.includes(name) &&
      !RESTORE_OPTIONAL_TABLES.includes(name)
    )
      problems.push(`table ${name} in current schema but not in backup`);
  }
  return problems;
}

/** Adv5-backup P2-5: unique-index pre-validation for restore.
 *  Column-signature compatibility alone let a backup from a
 *  duplicate-email era preview clean, then fail mid-execute on
 *  a unique index created after the backup (full rollback, but
 *  only after the safety backup + write lock). Preview/execute
 *  now check the backup rows against the CURRENT unique
 *  indexes first. Plain-column keys, lower()/btrim() expression
 *  keys, and simple predicates (IS [NOT] NULL, =/<> literal,
 *  btrim(col) <> '') are evaluated exactly; anything else is
 *  reported as unvalidated — named, never silently assumed. */
export interface RestoreUniqueIndex {
  table: string;
  index: string;
  /** Plain key columns in order; null entry = expression key. */
  keyColumns: Array<string | null>;
  expression: string | null;
  predicate: string | null;
  nullsNotDistinct?: boolean;
}

function stripSqlNoise(sql: string): string {
  return sql
    .replace(/::[a-zA-Z_][a-zA-Z0-9_ ]*(\([^)]*\))?/g, '')
    .replace(/"/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Strip ONE pair of outer parens only when they wrap the whole
 *  string (a greedy regex would mangle `(a) AND (b)`). */
function stripOuterParens(sql: string): string {
  const t = sql.trim();
  if (!t.startsWith('(') || !t.endsWith(')')) return t;
  let depth = 0;
  for (let i = 0; i < t.length; i++) {
    if (t[i] === '(') depth++;
    else if (t[i] === ')') {
      depth--;
      if (depth === 0 && i < t.length - 1) return t;
    }
  }
  return depth === 0 ? t.slice(1, -1).trim() : t;
}

/** Evaluate one predicate term; null = cannot evaluate. */
function predicateTermOk(
  term: string,
  row: Record<string, unknown>,
): boolean | null {
  const t = stripOuterParens(stripSqlNoise(term));
  let m = /^\(?([A-Za-z0-9_]+)\)? IS NOT NULL$/i.exec(t);
  if (m) return row[m[1]] !== null && row[m[1]] !== undefined;
  m = /^\(?([A-Za-z0-9_]+)\)? IS NULL$/i.exec(t);
  if (m) return row[m[1]] === null || row[m[1]] === undefined;
  m = /^btrim\(\(*([A-Za-z0-9_]+)\)*\)\s*(<>|=)\s*'([^']*)'$/i.exec(t);
  if (m) {
    const v = row[m[1]];
    if (v === null || v === undefined) return false;
    const eq = (typeof v === 'string' ? v : JSON.stringify(v)).trim() === m[3];
    return m[2] === '=' ? eq : !eq;
  }
  m = /^\(?([A-Za-z0-9_]+)\)?\s*(<>|=)\s*'([^']*)'$/i.exec(t);
  if (m) {
    const v = row[m[1]];
    if (v === null || v === undefined) return false;
    const eq = (typeof v === 'string' ? v : JSON.stringify(v)) === m[3];
    return m[2] === '=' ? eq : !eq;
  }
  m = /^\(?([A-Za-z0-9_]+)\)?\s*(<>|=)\s*(true|false)$/i.exec(t);
  if (m) {
    const v = row[m[1]];
    if (v === null || v === undefined) return false;
    const eq = v === (m[3].toLowerCase() === 'true');
    return m[2] === '=' ? eq : !eq;
  }
  return null;
}

function predicateOk(
  predicate: string | null,
  row: Record<string, unknown>,
): boolean | null {
  if (!predicate) return true;
  // Split top-level AND (predicates here carry no nested AND in
  // parens beyond simple terms; anything fancier returns null
  // via a term failing to parse).
  const terms = stripOuterParens(stripSqlNoise(predicate)).split(/\s+AND\s+/i);
  for (const term of terms) {
    const ok = predicateTermOk(term, row);
    if (ok === null) return null;
    if (!ok) return false;
  }
  return true;
}

/** Expression key value; undefined = cannot evaluate. */
function expressionKeyValue(
  expression: string,
  row: Record<string, unknown>,
): unknown {
  const e = stripOuterParens(stripSqlNoise(expression));
  const m =
    /^(lower\(btrim\(\(*([A-Za-z0-9_]+)\)*\)\)|lower\(\(*([A-Za-z0-9_]+)\)*\)|btrim\(\(*([A-Za-z0-9_]+)\)*\))$/i.exec(
      e,
    );
  if (!m) return undefined;
  const col = m[2] ?? m[3] ?? m[4];
  const v = row[col];
  if (v === null || v === undefined) return null;
  let s = typeof v === 'string' ? v : JSON.stringify(v);
  if (/btrim/i.test(e)) s = s.trim();
  if (/lower/i.test(e)) s = s.toLowerCase();
  return s;
}

/** Semantic2 P1-2: column names the backup actually carries
 *  per replace table (null when a manifest carries no column
 *  list — legacy shape, keep the old evaluation). A unique/
 *  CHECK referencing a column the backup predates cannot be
 *  evaluated from backup rows: the filled value (NULL/default)
 *  is only known at insert, so it is named unvalidated instead
 *  of a false violation (e.g. IS NOT NULL on a filled column,
 *  or a NULLS NOT DISTINCT key collapsing every row). */
function backupColumnNames(doc: RestoreDoc): Map<string, Set<string> | null> {
  const map = new Map<string, Set<string> | null>();
  for (const t of restoreReplaceTables(doc)) {
    map.set(
      t.name,
      t.columns?.length ? new Set(t.columns.map((c) => c.name)) : null,
    );
  }
  return map;
}

const SQL_NON_COLUMN_WORDS = new Set([
  'and',
  'or',
  'not',
  'null',
  'is',
  'in',
  'between',
  'true',
  'false',
  'case',
  'when',
  'then',
  'else',
  'end',
  'any',
  'all',
  'like',
  'ilike',
  'similar',
  'escape',
  'valid',
]);

/** Identifiers in a SQL fragment that are not columns the backup
 *  carries (empty when the backup column list is unknown).
 *  Adv7-backup P2-8: the old blanket word list hid real columns
 *  named date/text/uuid/check/now (a filled column with such a
 *  name previewed as validated) and invented missing columns
 *  from public. qualifiers and unlisted functions. Now context
 *  decides: quoted identifiers are always columns, function
 *  names (identifier followed by '(') and schema qualifiers
 *  (identifier followed by '.') are never columns, cast targets
 *  (::type) and CAST(... AS type) are types, the leading CHECK
 *  keyword is syntax — everything else that is not a carried
 *  column or a pure SQL keyword is a missing column, including
 *  one literally named date/text/uuid/now. */
function missingReferencedColumns(
  fragment: string | null,
  carried: Set<string> | null | undefined,
): string[] {
  if (!fragment || !carried) return [];
  let sql = stripSqlNoise(fragment).replace(/'[^']*'/g, "''");
  const missing = new Set<string>();
  // Quoted identifiers: always column references.
  sql = sql.replace(/"((?:[^"]|"")+)"(\s*\.)?/g, (_m, name: string, dot) => {
    const col = name.replace(/""/g, '"');
    if (!dot && !carried.has(col)) missing.add(col);
    return ' ';
  });
  // Cast targets ::type[(n[,m])] and CAST(x AS type).
  sql = sql.replace(
    /::\s*[A-Za-z_][A-Za-z0-9_]*(\s+[A-Za-z_][A-Za-z0-9_]*)?(\s*\([0-9]+(\s*,\s*[0-9]+)?\))?(\s*\[\])?/g,
    ' ',
  );
  sql = sql.replace(
    /\bAS\s+[A-Za-z_][A-Za-z0-9_]*(\s+[A-Za-z_][A-Za-z0-9_]*)?(\s*\([0-9]+(\s*,\s*[0-9]+)?\))?(\s*\[\])?/gi,
    ' ',
  );
  // Leading CHECK keyword of a constraint definition.
  sql = sql.replace(/^\s*CHECK\b/i, ' ');
  const words = sql.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? [];
  // Positions matter for function/schema detection: re-scan with
  // offsets so `regexp_replace(` and `public.` are syntax.
  for (const m of sql.matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)) {
    const w = m[0];
    const after = sql.slice((m.index ?? 0) + w.length);
    if (/^\s*\(/.test(after)) continue; // function name
    if (/^\s*\./.test(after)) continue; // schema qualifier
    if (carried.has(w)) continue;
    if (SQL_NON_COLUMN_WORDS.has(w.toLowerCase())) continue;
    missing.add(w);
  }
  void words;
  return [...missing];
}

export function restoreUniqueConstraintProblems(
  doc: RestoreDoc,
  indexes: RestoreUniqueIndex[],
): { problems: string[]; unvalidated: string[] } {
  const problems: string[] = [];
  const unvalidated: string[] = [];
  const replaceNames = new Set(restoreReplaceTables(doc).map((t) => t.name));
  const carriedByTable = backupColumnNames(doc);
  for (const idx of indexes) {
    if (!replaceNames.has(idx.table)) continue;
    const carried = carriedByTable.get(idx.table);
    if (
      carried &&
      (idx.keyColumns.some((c) => c !== null && !carried.has(c)) ||
        missingReferencedColumns(idx.expression, carried).length ||
        missingReferencedColumns(idx.predicate, carried).length)
    ) {
      unvalidated.push(`${idx.table}.${idx.index}`);
      continue;
    }
    const rows = doc.tables[idx.table] ?? [];
    const seen = new Set<string>();
    let duplicates = 0;
    let cannot = false;
    for (const row of rows) {
      const pred = predicateOk(idx.predicate, row);
      if (pred === null) {
        cannot = true;
        break;
      }
      if (!pred) continue;
      const keyParts: unknown[] = [];
      let hasNull = false;
      for (const col of idx.keyColumns) {
        let v: unknown;
        if (col === null) {
          if (!idx.expression) {
            cannot = true;
            break;
          }
          v = expressionKeyValue(idx.expression, row);
          if (v === undefined) {
            cannot = true;
            break;
          }
        } else {
          v = row[col] ?? null;
        }
        if (v === null) hasNull = true;
        keyParts.push(v);
      }
      if (cannot) break;
      // Postgres unique: NULLs are distinct unless the index
      // says NULLS NOT DISTINCT.
      if (hasNull && !idx.nullsNotDistinct) continue;
      const key = keyParts
        .map(
          (v) =>
            `${typeof v}:${typeof v === 'object' ? JSON.stringify(v) : String(v as string | number | boolean)}`,
        )
        .join('\u0001');
      if (seen.has(key)) duplicates++;
      else seen.add(key);
    }
    if (cannot) {
      unvalidated.push(`${idx.table}.${idx.index}`);
    } else if (duplicates > 0) {
      problems.push(
        `table ${idx.table} backup rows violate current unique index ${idx.index} (${duplicates} duplicate key(s)) — restore would fail mid-execute`,
      );
    }
  }
  return { problems, unvalidated };
}

/** Adv6-backup P2-5 (check half): CHECK-constraint pre-validation.
 *  Adv5 pre-validated unique indexes but left CHECKs as a count —
 *  a backup whose rows violate a CHECK added after its era (e.g.
 *  the adv6 numeric CHECKs) previewed clean then failed mid-
 *  execute. Simple terms are evaluated exactly (col op number,
 *  BETWEEN, col op col, <> , IS [NOT] NULL, AND-joined); anything
 *  else is named unvalidated, never silently assumed. NULL passes
 *  a CHECK in Postgres (unknown), except IS NOT NULL terms. */
export interface RestoreCheckConstraint {
  table: string;
  constraint: string;
  definition: string;
  /** Adv8-backup P2-2: validated-ness rides into the preview
   *  fingerprint (a NOT VALID -> VALIDATE drift between preview
   *  and execute must invalidate the approved preview). */
  validated?: boolean;
}

function stripAllOuterParens(sql: string): string {
  let t = sql.trim();
  for (;;) {
    const next = stripOuterParens(t);
    if (next === t) return t;
    t = next;
  }
}

function checkTermOk(
  term: string,
  row: Record<string, unknown>,
): boolean | null {
  const t = stripAllOuterParens(stripSqlNoise(term));
  let m = /^\(?([A-Za-z0-9_]+)\)? IS NOT NULL$/i.exec(t);
  if (m) return row[m[1]] !== null && row[m[1]] !== undefined;
  m = /^\(?([A-Za-z0-9_]+)\)? IS NULL$/i.exec(t);
  if (m) return row[m[1]] === null || row[m[1]] === undefined;
  m =
    /^\(?([A-Za-z0-9_]+)\)?\s+(?:NOT\s+)?BETWEEN\s+\(?(-?[0-9]+(?:\.[0-9]+)?)\)?\s+AND\s+\(?(-?[0-9]+(?:\.[0-9]+)?)\)?$/i.exec(
      t,
    );
  if (m) {
    const v = row[m[1]];
    if (v === null || v === undefined) return true;
    const n = Number(v);
    if (!Number.isFinite(n)) return null;
    const inside = n >= Number(m[2]) && n <= Number(m[3]);
    return /NOT\s+BETWEEN/i.test(t) ? !inside : inside;
  }
  m =
    /^\(?([A-Za-z0-9_]+)\)?\s*(>=|<=|<>|!=|=|>|<)\s*\(?(-?[0-9]+(?:\.[0-9]+)?)\)?$/.exec(
      t,
    );
  if (m) {
    const v = row[m[1]];
    if (v === null || v === undefined) return true;
    const n = Number(v);
    if (!Number.isFinite(n)) return null;
    const rhs = Number(m[3]);
    switch (m[2]) {
      case '>=':
        return n >= rhs;
      case '<=':
        return n <= rhs;
      case '>':
        return n > rhs;
      case '<':
        return n < rhs;
      case '=':
        return n === rhs;
      default:
        return n !== rhs;
    }
  }
  m =
    /^\(?([A-Za-z0-9_]+)\)?\s*(>=|<=|<>|!=|=|>|<)\s*\(?([A-Za-z0-9_]+)\)?$/.exec(
      t,
    );
  if (m) {
    const a = row[m[1]];
    const b = row[m[3]];
    if (a === null || a === undefined || b === null || b === undefined)
      return true;
    const na = Number(a);
    const nb = Number(b);
    if (!Number.isFinite(na) || !Number.isFinite(nb)) return null;
    switch (m[2]) {
      case '>=':
        return na >= nb;
      case '<=':
        return na <= nb;
      case '>':
        return na > nb;
      case '<':
        return na < nb;
      case '=':
        return na === nb;
      default:
        return na !== nb;
    }
  }
  return null;
}

export function restoreCheckConstraintProblems(
  doc: RestoreDoc,
  constraints: RestoreCheckConstraint[],
): { problems: string[]; unvalidated: string[] } {
  const problems: string[] = [];
  const unvalidated: string[] = [];
  const replaceNames = new Set(restoreReplaceTables(doc).map((t) => t.name));
  const carriedByTable = backupColumnNames(doc);
  for (const c of constraints) {
    if (!replaceNames.has(c.table)) continue;
    // Semantic2 P1-2: CHECK over a column the backup predates —
    // filled at insert, not evaluable from backup rows.
    if (
      missingReferencedColumns(c.definition, carriedByTable.get(c.table)).length
    ) {
      unvalidated.push(`${c.table}.${c.constraint}`);
      continue;
    }
    // pg_get_constraintdef: "CHECK ((expr))" / "CHECK (expr) NOT VALID"
    let expr = c.definition.trim();
    expr = expr.replace(/^CHECK\s*/i, '').replace(/\s+NOT VALID$/i, '');
    expr = stripAllOuterParens(stripSqlNoise(expr));
    // Split top-level AND, but keep BETWEEN..AND together: mask
    // the BETWEEN range first, split, then restore.
    const masked = expr.replace(
      /(BETWEEN\s+\(?-?[0-9]+(?:\.[0-9]+)?\)?)\s+AND\s+/gi,
      '$1 /*between-and*/ ',
    );
    const terms = masked
      .split(/\s+AND\s+/i)
      .map((x) => x.replace(/\/\*between-and\*\//g, 'AND'));
    if (terms.some((x) => /\sOR\s/i.test(x))) {
      unvalidated.push(`${c.table}.${c.constraint}`);
      continue;
    }
    const rows = doc.tables[c.table] ?? [];
    let violations = 0;
    let cannot = false;
    for (const row of rows) {
      for (const term of terms) {
        const ok = checkTermOk(term, row);
        if (ok === null) {
          cannot = true;
          break;
        }
        if (!ok) {
          violations++;
          break;
        }
      }
      if (cannot) break;
    }
    if (cannot) unvalidated.push(`${c.table}.${c.constraint}`);
    else if (violations > 0)
      problems.push(
        `table ${c.table} backup rows violate current check constraint ${c.constraint} (${violations} violating row(s)) — restore would fail mid-execute`,
      );
  }
  return { problems, unvalidated };
}

/** حماية قفل المالك: حساب أحمد نفسه لازم يكون داخل النسخة admin
 *  بإيميل المالك ونشطًا فعلًا — غير كده الاستعادة تقفله بره
 *  تطبيقه. Adv7-backup P1-1: existence+admin+email was not
 *  enough — a backup whose owner row is suspended/banned (or
 *  has an empty password hash) restored "successfully", wiped
 *  every session, and the request guard + password reset both
 *  refuse a non-active account, so Ahmed could neither sign in
 *  nor recover. The effective status (suspension expiry
 *  honoured, exactly like the guard) and a non-empty
 *  passwordHash are now required in preview AND execute.
 *  actorId null = delegate-prepare preview: the owner account
 *  is located by owner email (the preparer is not the owner,
 *  so checking the preparer's id was a false lockout). A status
 *  column absent from an older backup fills 'active' (constant
 *  default), so undefined status stays acceptable here; the
 *  compatibility check owns the fill verdict. */
export function restoreOwnerLockoutProblem(
  doc: RestoreDoc,
  actorId: string | null,
  ownerEmail: string,
  now: number = Date.now(),
): string | null {
  const users = doc.tables['users'] ?? [];
  const me =
    actorId !== null
      ? users.find((u) => String(u.id) === actorId)
      : users.find(
          (u) =>
            (typeof u.email === 'string' ? u.email : '')
              .trim()
              .toLowerCase() === ownerEmail,
        );
  if (!me) return 'owner account missing from backup';
  if (me.role !== 'admin') return 'owner account in backup is not admin';
  if (
    (typeof me.email === 'string' ? me.email : '').trim().toLowerCase() !==
    ownerEmail
  )
    return 'owner email in backup does not match platform owner';
  const status = effectiveAccountStatus(
    typeof me.status === 'string' ? me.status : undefined,
    typeof me.statusExpiresAt === 'string' || me.statusExpiresAt instanceof Date
      ? me.statusExpiresAt
      : null,
    now,
  );
  if (status !== 'active')
    return `owner account in backup is ${status} — restoring it would lock the platform owner out (guard and password reset refuse a non-active account)`;
  if (
    'passwordHash' in me &&
    (typeof me.passwordHash !== 'string' || !me.passwordHash.trim())
  )
    return 'owner account in backup has an empty password hash — restoring it would lock the platform owner out';
  // Adv8-backup P2-5: a non-empty hash that is not a well-formed
  // bcrypt hash ($2a/$2b/$2y, cost 04-31, 53-char salt+digest in
  // the bcrypt alphabet, 60 chars total — the only shape
  // bcrypt.hash(password, 10) ever writes here) can never sign
  // in; password reset is the only recovery and it needs mail.
  // Refuse in preview AND execute like the empty hash. AEAD
  // means only a crafted/legacy-era row can look like this.
  if (
    'passwordHash' in me &&
    typeof me.passwordHash === 'string' &&
    !/^\$2[aby]\$(?:0[4-9]|[12][0-9]|3[01])\$[./A-Za-z0-9]{53}$/.test(
      me.passwordHash.trim(),
    )
  )
    return 'owner account in backup has a password hash that is not a valid bcrypt hash — restoring it would lock the platform owner out (sign-in impossible, recovery only by password reset)';
  return null;
}

/** Adv8-backup P2-5: mustChangePassword=true on the restored
 *  owner row is not a lockout (sign-in works, then a forced
 *  change), but the owner must SEE it in the preview he
 *  approves instead of discovering it after every session was
 *  wiped. True only when the owner row is locatable and the
 *  flag is exactly boolean true (older backups predate the
 *  column: absent = default false). */
export function restoreOwnerMustChangePassword(
  doc: RestoreDoc,
  actorId: string | null,
  ownerEmail: string,
): boolean {
  const users = doc.tables['users'] ?? [];
  const me =
    actorId !== null
      ? users.find((u) => String(u.id) === actorId)
      : users.find(
          (u) =>
            (typeof u.email === 'string' ? u.email : '')
              .trim()
              .toLowerCase() === ownerEmail,
        );
  return me?.mustChangePassword === true;
}

/** Adv7-backup P2-5: FK orphan pre-validation. Execute inserts
 *  under DISABLE TRIGGER ALL (RI triggers included) and
 *  re-enabling triggers does not re-validate existing rows, so
 *  orphans committed silently — widened by tolerance (a backup
 *  older than a new FK). Preview now counts orphans for every
 *  FK whose child AND parent rows are both in the backup:
 *  orphans against a VALIDATED FK are a compatibility problem
 *  (refuse before any write); orphans against a NOT VALID FK
 *  are named as a warning with the count (historical orphans
 *  are accepted by design there, but no longer invisible).
 *  FKs whose parent is preserved/optional-absent cannot be
 *  counted from the backup alone — they are named unvalidated
 *  here and checked authoritatively inside the execute
 *  transaction against the live parent (see
 *  restoreInTransaction), rolling back on validated orphans. */
export interface RestoreForeignKey {
  table: string;
  constraint: string;
  columns: string[];
  refTable: string;
  refColumns: string[];
  validated: boolean;
}

export function restoreForeignKeyOrphans(
  doc: RestoreDoc,
  fks: RestoreForeignKey[],
): { problems: string[]; warnings: string[]; unvalidated: string[] } {
  const problems: string[] = [];
  const warnings: string[] = [];
  const unvalidated: string[] = [];
  const replaceNames = new Set(restoreReplaceTables(doc).map((t) => t.name));
  const keyOf = (row: Record<string, unknown>, cols: string[]) =>
    cols
      .map((c) => {
        const v = row[c];
        return v === null || v === undefined ? null : scalarString(v);
      })
      .join('\u0001');
  for (const fk of fks) {
    if (!replaceNames.has(fk.table)) continue;
    if (!replaceNames.has(fk.refTable)) {
      unvalidated.push(`${fk.table}.${fk.constraint}`);
      continue;
    }
    const parentKeys = new Set(
      (doc.tables[fk.refTable] ?? []).map((r) => keyOf(r, fk.refColumns)),
    );
    let orphans = 0;
    for (const row of doc.tables[fk.table] ?? []) {
      // Any NULL component: FK passes in Postgres.
      if (fk.columns.some((c) => row[c] === null || row[c] === undefined))
        continue;
      if (!parentKeys.has(keyOf(row, fk.columns))) orphans++;
    }
    if (!orphans) continue;
    const line = `table ${fk.table} backup rows orphan foreign key ${fk.constraint} -> ${fk.refTable} (${orphans} orphan row(s))`;
    if (fk.validated)
      problems.push(
        `${line} — restore would commit orphans under disabled RI triggers`,
      );
    else
      warnings.push(
        `${line} (NOT VALID constraint: historical orphans accepted by design, named here)`,
      );
  }
  return { problems, warnings, unvalidated };
}

/** Adv7-backup P2-7 + Adv8-backup P2-2: schema fingerprint
 *  binding a preview to the exact current schema it was
 *  computed against — tables/columns/types/nullability/
 *  defaults/generated/identity AND (adv8) foreign keys
 *  (columns, target, validated-ness), unique indexes
 *  (key columns/expression/predicate/nulls-not-distinct),
 *  CHECK constraints (definition + validated-ness), RLS
 *  posture per table (enabled/forced, policies, grants), and
 *  the restore classification lists (preserve/optional/clear/
 *  excluded) compiled into the running code. Drift in any of
 *  these between preview and execute changes the warnings or
 *  the fill/preserve set the owner approved (e.g. a new
 *  NOT VALID FK orphan warning he never saw); the action
 *  preview hash covers this fingerprint, so drift forces a
 *  fresh preview instead of silently restoring under a
 *  different picture. Extras are optional only so pure unit
 *  callers can fingerprint columns alone — preview and
 *  previewState always pass the full set. Row counts and
 *  external-storage state stay outside by design (they change
 *  under normal traffic; the safety backup + execute-time
 *  re-checks own them). */
export interface RestoreFingerprintExtras {
  foreignKeys?: RestoreForeignKey[];
  uniqueIndexes?: RestoreUniqueIndex[];
  checkConstraints?: RestoreCheckConstraint[];
  /** Per-table RLS posture lines (see currentRlsPosture). */
  rlsPosture?: string[];
  classification?: {
    preserve: readonly string[];
    optional: readonly string[];
    clear: readonly string[];
    excluded: readonly string[];
  };
}

export function restoreSchemaFingerprint(
  current: Map<string, RestoreColumn[]>,
  extras: RestoreFingerprintExtras = {},
): string {
  const lines: string[] = [];
  for (const table of [...current.keys()].sort()) {
    for (const c of current.get(table) ?? []) {
      lines.push(
        [
          'col',
          table,
          c.name,
          c.type,
          c.nullable === true ? 'null' : 'notnull',
          c.default ?? '',
          c.generated ?? '',
          c.identity ?? '',
        ].join('|'),
      );
    }
  }
  for (const fk of [...(extras.foreignKeys ?? [])].sort((a, b) =>
    `${a.table}.${a.constraint}`.localeCompare(`${b.table}.${b.constraint}`),
  )) {
    lines.push(
      [
        'fk',
        fk.table,
        fk.constraint,
        fk.columns.join(','),
        fk.refTable,
        fk.refColumns.join(','),
        fk.validated ? 'validated' : 'not-valid',
      ].join('|'),
    );
  }
  for (const idx of [...(extras.uniqueIndexes ?? [])].sort((a, b) =>
    `${a.table}.${a.index}`.localeCompare(`${b.table}.${b.index}`),
  )) {
    lines.push(
      [
        'unique',
        idx.table,
        idx.index,
        idx.keyColumns.map((c) => c ?? '<expr>').join(','),
        idx.expression ?? '',
        idx.predicate ?? '',
        idx.nullsNotDistinct ? 'nulls-not-distinct' : '',
      ].join('|'),
    );
  }
  for (const c of [...(extras.checkConstraints ?? [])].sort((a, b) =>
    `${a.table}.${a.constraint}`.localeCompare(`${b.table}.${b.constraint}`),
  )) {
    lines.push(
      [
        'check',
        c.table,
        c.constraint,
        c.definition,
        c.validated === true
          ? 'validated'
          : c.validated === false
            ? 'not-valid'
            : 'validated-unknown',
      ].join('|'),
    );
  }
  for (const line of [...(extras.rlsPosture ?? [])].sort()) {
    lines.push(`rls|${line}`);
  }
  if (extras.classification) {
    const cls = extras.classification;
    lines.push(`class|preserve|${[...cls.preserve].sort().join(',')}`);
    lines.push(`class|optional|${[...cls.optional].sort().join(',')}`);
    lines.push(`class|clear|${[...cls.clear].sort().join(',')}`);
    lines.push(`class|excluded|${[...cls.excluded].sort().join(',')}`);
  }
  return createHash('sha256').update(lines.join('\n')).digest('hex');
}

/** عكس تطبيع النسخة عند الإدخال — مرآة denormalize في أداة الاستعادة. */
export function restoreDenormalize(
  value: unknown,
  column: RestoreColumn,
): unknown {
  if (value === null || value === undefined) return null;
  const type = column.type || '';
  if (type === 'jsonb' || type === 'json') return JSON.stringify(value);
  if (Array.isArray(value) && type.endsWith('[]')) {
    const elemType = type.slice(0, -2);
    return value.map((v) =>
      restoreDenormalize(v, { name: column.name, type: elemType }),
    );
  }
  if (
    type === 'bytea' &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    typeof (value as { __bytea_b64?: unknown }).__bytea_b64 === 'string'
  ) {
    return Buffer.from(
      (value as { __bytea_b64: string }).__bytea_b64,
      'base64',
    );
  }
  return value;
}

interface ChunkRow {
  seq: number;
  data: Buffer;
}
interface ColumnRow {
  table_name: string;
  name: string;
  type: string;
  nullable: boolean;
  default: string | null;
  generated: string | null;
  identity: string | null;
}
interface CountRow {
  n: string;
}

/** Preview warnings for the storage reconcile verdict, Ar/En kept
 *  parallel by construction. `match` with unverified objects is
 *  NOT silent: presence was checked, content was not (the manifest
 *  carries no per-object size/sha), and the owner must see that. */
export function storageReconcileWarnings(rec: {
  status: 'match' | 'mismatch' | 'unknown';
  missing: string[];
  corrupt: string[];
  unverifiedCount: number;
}): { ar: string[]; en: string[] } {
  if (rec.status === 'mismatch') {
    return {
      ar: [
        `فحص التخزين الخارجي: ${rec.missing.length} ملف مرتبط ناقص و${rec.corrupt.length} تالف (فارغ) — الصور/الإيصالات دي هتظهر مكسورة بعد الاستعادة.`,
      ],
      en: [
        `External storage check: ${rec.missing.length} linked file(s) missing and ${rec.corrupt.length} corrupt (empty) — those photos/receipts will appear broken after restore.`,
      ],
    };
  }
  if (rec.status === 'unknown') {
    return {
      ar: [
        'فحص التخزين الخارجي ما اتعملش (غير مهيأ أو السرد فشل) — وجود الصور والإيصالات المرتبطة غير مؤكد.',
      ],
      en: [
        'External storage was not checked (not configured or listing failed) — linked photos/receipts are unconfirmed.',
      ],
    };
  }
  if (rec.unverifiedCount > 0) {
    return {
      ar: [
        `فحص التخزين الخارجي: الملفات المرتبطة موجودة، لكن محتوى ${rec.unverifiedCount} ملف غير مؤكد — النسخة مفيهاش حجم أو بصمة لكل ملف للمقارنة.`,
      ],
      en: [
        `External storage check: linked files are present, but the content of ${rec.unverifiedCount} file(s) is unverified — the backup carries no per-file size or hash to compare.`,
      ],
    };
  }
  return { ar: [], en: [] };
}

@Injectable()
export class OwnerRestoreService {
  private running = false;

  constructor(
    @InjectDataSource() private ds: DataSource,
    private backups: BackupService,
    // Optional so unit harnesses construct without storage; in the
    // app BackupModule imports UploadsModule and this is bound.
    @Optional() private uploads?: UploadsService,
  ) {}

  /** مالك المنصة بهويته وحده — نفس قاعدة سيرفرات التحكم. */
  async assertOwner(user: AuthedUser): Promise<BackupActor> {
    const rows = user?.id
      ? await this.ds.query<
          Array<{
            id: string;
            email: string | null;
            role: string;
            fullName: string | null;
          }>
        >('SELECT id, email, role, "fullName" FROM users WHERE id = $1', [
          user.id,
        ])
      : [];
    const db = rows[0] ?? null;
    if (
      !db ||
      db.role !== 'admin' ||
      (db.email ?? '').trim().toLowerCase() !== platformOwnerEmail()
    ) {
      await this.backups.auditAccessDenied(
        { id: user?.id ?? null, label: db?.fullName ?? 'user', role: db?.role },
        'backup.restore',
      );
      throw new ForbiddenException('الاستعادة لمالك المنصة بس');
    }
    return { id: db.id, label: db.fullName ?? 'owner', role: 'owner' };
  }

  /** Owner, or explicit-grant preparer (preview only). */
  private async assertOwnerOrPreparer(
    user: AuthedUser,
    preparePermission: string,
  ): Promise<BackupActor> {
    const kind = await assertExplicitPrepare(
      this.ds,
      user,
      preparePermission,
    ).catch(async (e) => {
      await this.backups.auditAccessDenied(
        { id: user?.id ?? null, label: 'user' },
        'backup.restore.preview',
      );
      throw e;
    });
    if (kind === 'owner') return this.assertOwner(user);
    return { id: user.id, label: 'preparer', role: 'preparer' };
  }

  /** Claim the session execute lock on a dedicated connection held
   *  for the whole execution; null = another process holds it.
   *  Process death releases it in Postgres — no stuck lock. */
  private async acquireExecuteLock(): Promise<QueryRunner | null> {
    const runner = this.ds.createQueryRunner();
    await runner.connect();
    try {
      const rows = (await runner.query(
        'SELECT pg_try_advisory_lock($1) AS ok',
        [RESTORE_EXECUTE_LOCK_KEY],
      )) as Array<{ ok: boolean }>;
      if (!rows[0]?.ok) {
        await runner.release();
        return null;
      }
      return runner;
    } catch (e) {
      await runner.release().catch(() => undefined);
      throw e;
    }
  }

  private async releaseExecuteLock(runner: QueryRunner): Promise<void> {
    await runner
      .query('SELECT pg_advisory_unlock($1)', [RESTORE_EXECUTE_LOCK_KEY])
      .catch(() => undefined);
    await runner.release().catch(() => undefined);
  }

  private async loadVerifiedDoc(
    id: string,
  ): Promise<{ row: BackupRow; doc: RestoreDoc }> {
    if (!this.backups.enabled()) {
      throw new ForbiddenException(
        'النسخ الاحتياطي مش مفعّل لسه — التفعيل بعد فحص الأمان',
      );
    }
    await this.backups.ensureSchema();
    const row = await this.backups.getRow(id);
    // Adv3 P1-4: a local-only copy (required offsite failed, local
    // file valid) is restorable by explicit owner action.
    if (!row || !['ready', 'local-only'].includes(row.status)) {
      throw new HttpException('النسخة دي مش جاهزة للاستعادة', 404);
    }
    if (Number(row.sizeBytes) > RESTORE_MAX_BYTES) {
      throw new BadRequestException(
        'النسخة أكبر من حد الاستعادة من داخل التطبيق — استخدم أداة المشغّل',
      );
    }
    const chunks: Buffer[] = [];
    let offset = 0;
    for (;;) {
      const part = await this.ds.query<ChunkRow[]>(
        `SELECT seq, data FROM platform_backup_chunks
          WHERE "backupId" = $1 AND seq >= $2 ORDER BY seq LIMIT 8`,
        [id, offset],
      );
      if (!part.length) break;
      for (const c of part) {
        if (Number(c.seq) !== offset)
          throw new HttpException('النسخة ناقصة قطع — الاستعادة اتوقفت', 422);
        chunks.push(c.data);
        offset++;
      }
      if (part.length < 8) break;
    }
    const buf = Buffer.concat(chunks);
    if (buf.length !== Number(row.sizeBytes)) {
      throw new HttpException('حجم النسخة مش مطابق لسجلها — اتوقفت', 422);
    }
    const sha = createHash('sha256').update(buf).digest('hex');
    if (row.sha256 && sha !== row.sha256) {
      throw new HttpException('بصمة النسخة مش مطابقة — اتوقفت', 422);
    }
    if (!isEncryptedBackup(buf)) {
      throw new BadRequestException(
        'النسخة دي غير مشفرة — الاستعادة من داخل التطبيق للمشفرة بس',
      );
    }
    let plain: Buffer;
    try {
      // Current key first, decrypt-only OLD key for pre-rotation
      // backups (BACKUP_ENCRYPTION_KEY_OLD).
      const keys = loadBackupKeysFromEnv(process.env, { required: true });
      plain = decryptBackupBufferWithKeys(buf, keys, {
        context: 'db-backup',
      });
    } catch {
      throw new HttpException(
        'ماقدرناش نفك تشفير النسخة بالمفتاح الحالي ولا المفتاح القديم (BACKUP_ENCRYPTION_KEY_OLD) — اتوقفت من غير أي تغيير',
        422,
      );
    }
    let doc: RestoreDoc;
    try {
      doc = JSON.parse(gunzipSync(plain).toString('utf8')) as RestoreDoc;
    } catch {
      throw new HttpException('النسخة تالفة — اتوقفت من غير أي تغيير', 422);
    }
    if (doc.format !== 'diarb-negm-backup' || doc.format_version !== 1) {
      throw new BadRequestException('صيغة النسخة غير معروفة — اتوقفت');
    }
    const problems = restoreManifestProblems(doc);
    if (problems.length) {
      throw new HttpException(
        'بيان النسخة مش متسق — اتوقفت من غير أي تغيير',
        422,
      );
    }
    for (const t of doc.manifest.tables) {
      if (restoreTableSha(doc.tables[t.name]) !== t.content_sha256) {
        throw new HttpException(
          `بصمة محتوى جدول ${t.name} مش مطابقة — اتوقفت من غير أي تغيير`,
          422,
        );
      }
    }
    return { row, doc };
  }

  private async currentSchema(): Promise<Map<string, RestoreColumn[]>> {
    // Semantic2 P1-2: nullable/default/generated/identity ride
    // along so compatibility can tell a safely-fillable added
    // column from a NOT NULL column with no fill (reject).
    const rows = await this.ds.query<ColumnRow[]>(
      `SELECT c.relname AS table_name, a.attname AS name,
              format_type(a.atttypid, a.atttypmod) AS type,
              NOT a.attnotnull AS nullable,
              pg_get_expr(d.adbin, d.adrelid) AS "default",
              CASE WHEN a.attgenerated = 's'
                   THEN pg_get_expr(d.adbin, d.adrelid) END AS generated,
              CASE a.attidentity WHEN 'a' THEN 'always'
                   WHEN 'd' THEN 'by_default' END AS identity
         FROM pg_attribute a
         JOIN pg_class c ON c.oid = a.attrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         LEFT JOIN pg_attrdef d
           ON d.adrelid = a.attrelid AND d.adnum = a.attnum
        WHERE n.nspname = 'public' AND c.relkind = 'r'
          AND a.attnum > 0 AND NOT a.attisdropped
        ORDER BY c.relname, a.attnum`,
    );
    const map = new Map<string, RestoreColumn[]>();
    for (const r of rows) {
      const list = map.get(r.table_name) ?? [];
      list.push({
        name: r.name,
        type: r.type,
        nullable: r.nullable === true,
        default: r.default ?? null,
        generated: r.generated ?? null,
        identity: r.identity ?? null,
      });
      map.set(r.table_name, list);
    }
    return map;
  }

  /** Adv5-backup P2-5: current unique indexes for pre-validation
   *  of backup rows (see restoreUniqueConstraintProblems). */
  private async currentUniqueIndexes(): Promise<RestoreUniqueIndex[]> {
    const rows = await this.ds.query<
      Array<{
        table: string;
        index: string;
        key_columns: Array<string | null>;
        expression: string | null;
        predicate: string | null;
        nulls_not_distinct: boolean | null;
      }>
    >(
      `SELECT t.relname AS table, i.relname AS index,
              (SELECT array_agg(a.attname ORDER BY k.ord)
                 FROM unnest(x.indkey) WITH ORDINALITY AS k(attnum, ord)
                 LEFT JOIN pg_attribute a
                   ON a.attrelid = x.indrelid AND a.attnum = k.attnum
                WHERE k.ord <= x.indnkeyatts) AS key_columns,
              pg_get_expr(x.indexprs, x.indrelid) AS expression,
              pg_get_expr(x.indpred, x.indrelid) AS predicate,
              (to_jsonb(x) ->> 'indnullsnotdistinct')::boolean
                AS nulls_not_distinct
         FROM pg_index x
         JOIN pg_class t ON t.oid = x.indrelid
         JOIN pg_class i ON i.oid = x.indexrelid
         JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = 'public' AND t.relkind = 'r'
          AND x.indisunique AND x.indisvalid`,
    );
    return rows.map((r) => ({
      table: r.table,
      index: r.index,
      keyColumns: r.key_columns ?? [],
      expression: r.expression,
      predicate: r.predicate,
      nullsNotDistinct: r.nulls_not_distinct === true,
    }));
  }

  /** Adv6-backup P2-5: current CHECK constraints for pre-validation
   *  of backup rows (see restoreCheckConstraintProblems). */
  private async currentCheckConstraints(): Promise<RestoreCheckConstraint[]> {
    const rows = await this.ds.query<
      Array<{
        table: string;
        constraint: string;
        definition: string;
        validated: boolean;
      }>
    >(
      `SELECT t.relname AS table, c.conname AS constraint,
              pg_get_constraintdef(c.oid) AS definition,
              c.convalidated AS validated
         FROM pg_constraint c
         JOIN pg_class t ON t.oid = c.conrelid
         JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = 'public' AND c.contype = 'c'`,
    );
    return rows.map((r) => ({
      table: r.table,
      constraint: r.constraint,
      definition: r.definition,
      validated: r.validated === true,
    }));
  }

  /** Adv7-backup P2-5: current FKs for orphan pre-validation. */
  private async currentForeignKeys(): Promise<RestoreForeignKey[]> {
    const rows = await this.ds.query<
      Array<{
        table: string;
        constraint: string;
        columns: string[];
        ref_table: string;
        ref_columns: string[];
        validated: boolean;
      }>
    >(
      `SELECT t.relname AS table, c.conname AS constraint,
              (SELECT array_agg(a.attname ORDER BY k.ord)
                 FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
                 JOIN pg_attribute a
                   ON a.attrelid = c.conrelid AND a.attnum = k.attnum)
                AS columns,
              rt.relname AS ref_table,
              (SELECT array_agg(a.attname ORDER BY k.ord)
                 FROM unnest(c.confkey) WITH ORDINALITY AS k(attnum, ord)
                 JOIN pg_attribute a
                   ON a.attrelid = c.confrelid AND a.attnum = k.attnum)
                AS ref_columns,
              c.convalidated AS validated
         FROM pg_constraint c
         JOIN pg_class t ON t.oid = c.conrelid
         JOIN pg_class rt ON rt.oid = c.confrelid
         JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = 'public' AND c.contype = 'f'`,
    );
    return rows.map((r) => ({
      table: r.table,
      constraint: r.constraint,
      columns: r.columns ?? [],
      refTable: r.ref_table,
      refColumns: r.ref_columns ?? [],
      validated: r.validated === true,
    }));
  }

  /** Adv8-backup P2-2: per-table RLS posture lines for the
   *  preview fingerprint — enabled/forced flags, every policy
   *  (name, command, roles, USING/WITH CHECK expressions) and
   *  every table grant (grantee, privilege, grantable). A
   *  policy/grant drift between preview and execute is exactly
   *  the kind of silent picture change the fingerprint exists
   *  to invalidate. Read-only catalog queries. */
  private async currentRlsPosture(): Promise<string[]> {
    const tables = await this.ds.query<
      Array<{ table: string; rls: boolean; forced: boolean }>
    >(
      `SELECT c.relname AS table, c.relrowsecurity AS rls,
              c.relforcerowsecurity AS forced
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'r'`,
    );
    const policies = await this.ds.query<
      Array<{
        table: string;
        policy: string;
        cmd: string;
        roles: string;
        qual: string | null;
        with_check: string | null;
      }>
    >(
      `SELECT t.relname AS table, p.polname AS policy, p.polcmd AS cmd,
              (SELECT string_agg(
                        CASE WHEN r.oid = 0 THEN 'PUBLIC'
                             ELSE r.rolname END, ',' ORDER BY 1)
                 FROM unnest(p.polroles) AS pr(oid)
                 LEFT JOIN pg_roles r ON r.oid = pr.oid) AS roles,
              pg_get_expr(p.polqual, p.polrelid) AS qual,
              pg_get_expr(p.polwithcheck, p.polrelid) AS with_check
         FROM pg_policy p
         JOIN pg_class t ON t.oid = p.polrelid
         JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = 'public'`,
    );
    const grants = await this.ds.query<
      Array<{
        table: string;
        grantee: string;
        privilege: string;
        grantable: boolean;
      }>
    >(
      `SELECT c.relname AS table,
              CASE WHEN a.grantee = 0 THEN 'PUBLIC'
                   ELSE r.rolname END AS grantee,
              a.privilege_type AS privilege,
              a.is_grantable AS grantable
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         CROSS JOIN LATERAL aclexplode(c.relacl) a
         LEFT JOIN pg_roles r ON r.oid = a.grantee
        WHERE n.nspname = 'public' AND c.relkind = 'r'
          AND c.relacl IS NOT NULL`,
    );
    return [
      ...tables.map(
        (t) =>
          `${t.table}|enabled=${t.rls === true}|forced=${t.forced === true}`,
      ),
      ...policies.map(
        (p) =>
          `${p.table}|policy=${p.policy}|cmd=${p.cmd}|roles=${p.roles ?? ''}|using=${p.qual ?? ''}|check=${p.with_check ?? ''}`,
      ),
      ...grants.map(
        (g) =>
          `${g.table}|grant=${g.grantee}:${g.privilege}${g.grantable ? ':grantable' : ''}`,
      ),
    ];
  }

  /** Adv8-backup P2-2: the full fingerprint extras set, loaded
   *  once per preview/previewState so both bind the identical
   *  picture (FK/unique/CHECK/RLS/classification). */
  private async fingerprintExtras(
    preloaded: {
      foreignKeys?: RestoreForeignKey[];
      uniqueIndexes?: RestoreUniqueIndex[];
      checkConstraints?: RestoreCheckConstraint[];
    } = {},
  ): Promise<RestoreFingerprintExtras> {
    return {
      foreignKeys: preloaded.foreignKeys ?? (await this.currentForeignKeys()),
      uniqueIndexes:
        preloaded.uniqueIndexes ?? (await this.currentUniqueIndexes()),
      checkConstraints:
        preloaded.checkConstraints ?? (await this.currentCheckConstraints()),
      rlsPosture: await this.currentRlsPosture(),
      classification: {
        preserve: RESTORE_PRESERVE_TABLES,
        optional: RESTORE_OPTIONAL_TABLES,
        clear: RESTORE_CLEAR_TABLES,
        excluded: EXCLUDED_TABLES,
      },
    };
  }

  /** Read-only reconcile against the ACTUAL storage listing:
   *  names missing/extra/corrupt (empty) objects, deletes nothing.
   *  Storage unreachable/unconfigured is `unknown` with a problem
   *  line — never a silent match, and preview still renders.
   *  Per-object size/sha expectations are not in the manifest, so
   *  present non-empty objects stay `unverified`, honestly. */
  async storageReconcile(doc: RestoreDoc): Promise<{
    status: 'match' | 'mismatch' | 'unknown';
    expectedCount: number;
    actualCount: number;
    missing: string[];
    extra: string[];
    corrupt: string[];
    unverifiedCount: number;
    truncated: boolean;
    problems: string[];
  }> {
    const cap = (xs: string[]) => xs.slice(0, 100);
    if (!this.uploads?.configured()) {
      const rec = reconcileExternalMediaReadOnly(doc, []);
      return {
        status: 'unknown',
        expectedCount: rec.expectedCount,
        actualCount: 0,
        missing: [],
        extra: [],
        corrupt: [],
        unverifiedCount: rec.expectedCount,
        truncated: false,
        problems: ['external storage not configured — listing not checked'],
      };
    }
    try {
      const actual = (
        await Promise.all([
          this.uploads.listBucketObjectsReadOnly(PHOTO_BUCKET),
          this.uploads.listBucketObjectsReadOnly(PRIVATE_PHOTO_BUCKET),
        ])
      ).flat();
      const rec = reconcileExternalMediaReadOnly(doc, actual);
      return {
        status: rec.status,
        expectedCount: rec.expectedCount,
        actualCount: rec.actualCount,
        missing: cap(rec.missing),
        extra: cap(rec.extra),
        corrupt: cap(rec.corrupt),
        unverifiedCount: rec.unverified.length,
        truncated:
          rec.missing.length > 100 ||
          rec.extra.length > 100 ||
          rec.corrupt.length > 100,
        problems:
          rec.status === 'unknown'
            ? ['external_media inventory missing from backup manifest']
            : [],
      };
    } catch {
      const rec = reconcileExternalMediaReadOnly(doc, []);
      return {
        status: 'unknown',
        expectedCount: rec.expectedCount,
        actualCount: 0,
        missing: [],
        extra: [],
        corrupt: [],
        unverifiedCount: rec.expectedCount,
        truncated: false,
        problems: ['external storage listing failed — not checked'],
      };
    }
  }

  /** معاينة بلا أي كتابة: تحقق كامل + مقارنة الحالي بالنسخة. */
  async preview(
    user: AuthedUser,
    id: string,
    preparePermission?: string,
  ): Promise<Record<string, unknown>> {
    // Delegate-prepare (2026-12-21): explicit admin.backup holder
    // may preview (read-only); execute stays owner-only. The grant
    // is re-verified here, wildcard/other-admin never prepares.
    const actor = preparePermission
      ? await this.assertOwnerOrPreparer(user, preparePermission)
      : await this.assertOwner(user);
    // Preview during a running restore would read counts behind
    // the restore's exclusive locks or post-restore state — refuse
    // explicitly instead of queueing / misleading numbers
    // (owner-restore-evidence, ported 2026-12-21). Cross-process:
    // the session execute lock being held means a restore runs on
    // another replica; probe = claim + immediate release, no write.
    if (this.running) {
      throw new ConflictException(
        'فيه استعادة شغالة دلوقتي — المعاينة تستنى لما تخلص',
      );
    }
    const probe = await this.acquireExecuteLock();
    if (!probe) {
      throw new ConflictException(
        'فيه استعادة شغالة دلوقتي على الخادم — المعاينة تستنى لما تخلص',
      );
    }
    await this.releaseExecuteLock(probe);
    const { row, doc } = await this.loadVerifiedDoc(id);
    const current = await this.currentSchema();
    const compat = restoreCompatibilityProblems(doc, current);
    // Semantic2 P1-2: added columns this older backup predates
    // and that will be filled by NULL/default on restore.
    const toleratedColumns = restoreToleratedColumns(doc, current);
    // Adv5-backup P2-5: unique-index pre-validation in preview.
    const uniqueIndexes = await this.currentUniqueIndexes();
    const uniqueCheck = restoreUniqueConstraintProblems(doc, uniqueIndexes);
    // Adv6-backup P2-5: CHECK pre-validation in preview too.
    const checkConstraints = await this.currentCheckConstraints();
    const checkCheck = restoreCheckConstraintProblems(doc, checkConstraints);
    // Adv7-backup P2-5: FK orphans counted/named in preview.
    const foreignKeys = await this.currentForeignKeys();
    const fkCheck = restoreForeignKeyOrphans(doc, foreignKeys);
    const lockout = restoreOwnerLockoutProblem(
      doc,
      // Delegate-prepare: locate the owner by email, not by the
      // preparer's own id (false lockout / wrong account).
      actor.role === 'preparer' ? null : actor.id,
      platformOwnerEmail(),
    );
    // Adv8-backup P2-5: forced password change on the restored
    // owner row, named in the preview warnings below.
    const ownerMustChangePassword = restoreOwnerMustChangePassword(
      doc,
      actor.role === 'preparer' ? null : actor.id,
      platformOwnerEmail(),
    );
    // Adv8-backup P2-2: fingerprint covers FK/unique/CHECK/RLS/
    // classification too, from the same loaded sets the checks
    // above ran on (no second, possibly drifted, read).
    const schemaFingerprint = restoreSchemaFingerprint(
      current,
      await this.fingerprintExtras({
        foreignKeys,
        uniqueIndexes,
        checkConstraints,
      }),
    );
    const replace = restoreReplaceTables(doc);
    let currentRows = 0;
    for (const t of replace) {
      const r = await this.ds.query<CountRow[]>(
        `SELECT count(*)::bigint AS n FROM public.${quoteIdent(t.name)}`,
      );
      currentRows += Number(r[0]?.n ?? 0);
    }
    const backupRows = replace.reduce((n, t) => n + Number(t.row_count), 0);
    const externalMedia = restoreExternalMediaPreview(doc);
    const externalMediaStorage = await this.storageReconcile(doc);
    // البيئة وقاعدة البيانات المستهدفة (حسن): المالك لازم يشوف
    // بنفسه الاستعادة هتغيّر أنهي قاعدة قبل ما يؤكد.
    const dbRows = await this.ds.query<Array<{ db: string }>>(
      'SELECT current_database() AS db',
    );
    const previewResult: Record<string, unknown> = {
      id: row.id,
      kind: row.kind,
      fileName: row.fileName,
      sizeBytes: Number(row.sizeBytes),
      sha256: row.sha256,
      createdAtCairo: cairoIso(new Date(row.createdAt)),
      appCommit: doc.app_commit ?? row.appCommit,
      tablesCount: replace.length,
      backupRows,
      currentRows,
      // عدد ملفات التخزين الخارجي المرتبطة — الواجهة تعرضه في
      // تحذير مستقل واضح (ملاحظات حسن البصرية)، مش مدفون في القائمة.
      // غياب الجرد = null (غير معروف) لا صفر، ومعاه حالة مطابقة
      // الجرد لصفوف النسخة + سرد التخزين الفعلي قرائيًا تحت.
      externalMediaRefs: externalMedia.refsDistinct,
      externalMedia,
      // Actual-storage reconcile (read-only listing): missing /
      // extra / corrupt named, nothing deleted, unknown is honest.
      externalMediaStorage,
      targetEnvironment: process.env.NODE_ENV ?? 'local',
      targetDatabase: dbRows[0]?.db ?? null,
      // Adv7-backup P2-7 + adv8 P2-2: bind this preview to the
      // exact schema/constraints/RLS/classification picture.
      schemaFingerprint,
      // Adv8-backup P2-5: restored owner row forces a password
      // change at first sign-in (named, not a lockout).
      ownerMustChangePassword,
      compatible:
        compat.length === 0 &&
        uniqueCheck.problems.length === 0 &&
        checkCheck.problems.length === 0 &&
        fkCheck.problems.length === 0 &&
        !lockout,
      problems: [
        ...compat,
        ...uniqueCheck.problems,
        ...checkCheck.problems,
        ...fkCheck.problems,
        ...(lockout ? [lockout] : []),
      ],
      // Adv7-backup P2-5: NOT VALID FK orphans + FKs whose parent
      // is preserved (checked inside the execute transaction).
      foreignKeyOrphanWarnings: fkCheck.warnings,
      foreignKeysNotPrevalidated: fkCheck.unvalidated,
      // Adv5-backup P2-5: unique indexes the preview could not
      // evaluate exactly — named, never silently assumed clean.
      uniqueIndexesNotPrevalidated: uniqueCheck.unvalidated,
      // Adv6-backup P2-5: CHECKs are pre-evaluated above; only
      // the ones the evaluator cannot parse exactly stay named
      // here (execute still fails closed + rolls back on them).
      checkConstraintsNotPrevalidated: checkCheck.unvalidated.length,
      checkConstraintsNotPrevalidatedNames: checkCheck.unvalidated,
      confirmPhrases: RESTORE_CONFIRM_PHRASES,
      // Semantic2 P1-2: machine-readable fill list for the UI.
      toleratedColumns,
      warningsAr: [
        ...(row.status === 'local-only'
          ? [
              'النسخة دي محلية فقط: رفعها الخارجي الإلزامي فشل فمفيش منها نسخة بره السيرفر، لكن ملفها المحلي سليم ومتحقق. الاستعادة منها قرارك الصريح.',
            ]
          : []),
        ...(!externalMedia.known
          ? [
              'النسخة دي قديمة ومفيهاش جرد للملفات الخارجية — عدد الصور والإيصالات المرتبطة غير معروف، مش صفر. اتأكد من التخزين الخارجي بنفسك قبل الاستعادة.',
            ]
          : externalMedia.reconcile.status === 'mismatch'
            ? [
                'جرد الملفات الخارجية في النسخة مش مطابق لصفوفها — اعتبر عدد الملفات المرتبطة غير مؤكد واتأكد من التخزين الخارجي قبل الاستعادة.',
              ]
            : []),
        ...storageReconcileWarnings(externalMediaStorage).ar,
        ...(uniqueCheck.unvalidated.length
          ? [
              `فيه ${uniqueCheck.unvalidated.length} فهرس فريد المعاينة ما قدرتش تتحقق منه مسبقًا (${uniqueCheck.unvalidated.join('، ')}) — لو صفوف النسخة مخالفة له التنفيذ هيفشل ويرجع بالكامل من غير تغيير.`,
            ]
          : []),
        ...(checkCheck.unvalidated.length
          ? [
              `فيه ${checkCheck.unvalidated.length} قيد فحص (CHECK) المعاينة ما قدرتش تتحقق منه مسبقًا (${checkCheck.unvalidated.join('، ')}) — لو صفوف النسخة مخالفة له التنفيذ هيفشل ويرجع بالكامل من غير تغيير.`,
            ]
          : []),
        'كل البيانات اللي اتعملت بعد تاريخ النسخة دي هتتمسح وترجع الحالة لوقت النسخة.',
        'قبل التنفيذ هتتعمل نسخة أمان فورية من الحالة الحالية للرجوع لو احتجت.',
        'أثناء الاستعادة الكتابة من التطبيق هتقف مؤقتًا برسالة واضحة (503) والقراءة شغالة، عشان الاستعادة تكمل من غير فقد. أي كتابة داخلية تتسلل هتوقف الاستعادة قبل أي مسح وتتعاد مرة تلقائيًا. إشعارات النظام في الفترة دي ممكن تتمسح.',
        'المعاينة دي لمرة واحدة وصالحة 10 دقائق ليك انت بس — لو الرد ضاع عاين من جديد، نفس المعاينة مش هتتنفذ مرتين.',
        ...(!replace.some((t) => t.name === 'booking_waitlist') &&
        current.has('booking_waitlist')
          ? [
              'النسخة دي أقدم من جدول قائمة الانتظار (booking_waitlist) فمش موجود فيها — صفوف قائمة الانتظار الحالية هتفضل زي ما هي ومش هتتمسح بالاستعادة دي.',
            ]
          : []),
        ...(!replace.some((t) => t.name === 'job_application_attempts') &&
        current.has('job_application_attempts')
          ? [
              'النسخة دي أقدم من جدول سجل محاولات التقديم على الوظائف (job_application_attempts) فمش موجود فيها — سجل المحاولات الحالي هيفضل زي ما هو ومش هيتمسح بالاستعادة دي، عشان حد التقديم اليومي ما يتصفرش.',
            ]
          : []),
        ...(!replace.some((t) => t.name === 'vendor_recruiter_history') &&
        current.has('vendor_recruiter_history')
          ? [
              'النسخة دي أقدم من جدول سجل مسؤولي التوظيف (vendor_recruiter_history) فمش موجود فيها — سجل التوظيف الحالي هيفضل زي ما هو ومش هيتمسح. خلي بالك: السجل ده مش خامل، تقرير العمولات بيبني النطاق والإسناد منه، فحفظه فوق بيانات مرتجعة ممكن يغيّر مين يشوف/يتحسب له إيه.',
            ]
          : []),
        ...(!replace.some((t) => t.name === 'scheduler_fencing_tokens') &&
        current.has('scheduler_fencing_tokens')
          ? [
              'النسخة دي أقدم من جدول عدّادات قفل المجدول (scheduler_fencing_tokens) فمش موجود فيها — العدّادات الحالية هتفضل زي ما هي ومش هترجع لورا بالاستعادة دي، عشان قفل القيادة يفضل سليم.',
            ]
          : []),
        ...(toleratedColumns.length
          ? [
              `النسخة دي أقدم من ${toleratedColumns.length} عمود اتضاف بعدها (${toleratedColumns.map((c) => `${c.table}.${c.column}=${c.expression ?? (c.fill === 'null' ? 'NULL' : c.fill)}`).join('، ')}) — دي القيمة/التعبير اللي هيتكتب في كل صف قديم عند الاستعادة، وباقي البيانات هترجع زي ما في النسخة بالظبط. لو هجرة عملت تعبئة مختلفة للصفوف القائمة بعد إضافة العمود، التعبئة دي مش هتتكرر.`,
            ]
          : []),
        ...(replace.some((t) => t.name === 'scheduler_fencing_tokens')
          ? [
              'النسخة دي فيها عدّادات قفل المجدول (scheduler_fencing_tokens) — هترجع صفوفها لكن كل عدّاد هيبقى الأكبر بين الحالي والنسخة، فمفيش عدّاد هيرجع لورا أبدًا.',
            ]
          : []),
        ...(replace.some((t) => t.name === 'vendor_recruiter_history')
          ? [
              'النسخة دي فيها سجل مسؤولي التوظيف (vendor_recruiter_history) وهيستبدل الحالي — تقرير العمولات بيبني النطاق والإسناد من السجل ده، فراجع أثره على مين يشوف/يتحسب له إيه.',
            ]
          : []),
        ...fkCheck.warnings.map((w) => `يتامى مفاتيح خارجية في النسخة: ${w}`),
        ...(fkCheck.unvalidated.length
          ? [
              `فيه ${fkCheck.unvalidated.length} مفتاح خارجي لأب محفوظ المعاينة ما قدرتش تعدّ يتاماه (${fkCheck.unvalidated.join('، ')}) — هيتفحص جوه معاملة التنفيذ قبل التثبيت، ولو فيه يتامى لقيد مُتحقق منه التنفيذ هيرجع بالكامل.`,
            ]
          : []),
        ...(ownerMustChangePassword
          ? [
              'حسابك في النسخة دي عليه تغيير كلمة سر إجباري (mustChangePassword) — هتسجل دخول عادي وبعدين هتتطلب منك كلمة سر جديدة على طول.',
            ]
          : []),
        'سجل التدقيق والنسخ الاحتياطية نفسها مش هتتمسح.',
        'كل المستخدمين هيتسجل خروجهم ويسجلوا دخول من جديد، وانت كمان.',
      ],
      warningsEn: [
        ...(row.status === 'local-only'
          ? [
              'This backup is local-only: its required offsite upload failed, so no offsite copy exists, but the local file is valid and verified. Restoring it is your explicit decision.',
            ]
          : []),
        ...(!externalMedia.known
          ? [
              'This backup has no external-media inventory — the number of linked photos/receipts is unknown, not zero. Verify external storage yourself before restoring.',
            ]
          : externalMedia.reconcile.status === 'mismatch'
            ? [
                'The external-media inventory does not match the backup rows — treat the linked-file count as unconfirmed and verify external storage before restoring.',
              ]
            : []),
        ...storageReconcileWarnings(externalMediaStorage).en,
        ...(uniqueCheck.unvalidated.length
          ? [
              `${uniqueCheck.unvalidated.length} unique index(es) could not be pre-validated (${uniqueCheck.unvalidated.join(', ')}) — if backup rows violate one, execute fails and rolls back fully with no change.`,
            ]
          : []),
        ...(checkCheck.unvalidated.length
          ? [
              `${checkCheck.unvalidated.length} check constraint(s) could not be pre-validated (${checkCheck.unvalidated.join(', ')}) — if backup rows violate one, execute fails and rolls back fully with no change.`,
            ]
          : []),
        'All data created after this backup will be removed; the app returns to the backup moment.',
        'A safety backup of the current state is taken first, so you can go back.',
        'During the restore, app writes pause with a clear retryable 503 (reads keep working) so it can complete without loss. A write that bypasses the gate aborts before any wipe and retries once automatically. System notifications in that window may be wiped.',
        'This preview is single-use, valid 10 minutes, for you only — if the response is lost, preview again; the same preview never executes twice.',
        ...(!replace.some((t) => t.name === 'booking_waitlist') &&
        current.has('booking_waitlist')
          ? [
              'This backup predates the booking waitlist table, so it does not carry it — current booking_waitlist rows are preserved untouched by this restore.',
            ]
          : []),
        ...(!replace.some((t) => t.name === 'job_application_attempts') &&
        current.has('job_application_attempts')
          ? [
              'This backup predates the job application attempt ledger, so it does not carry it — current job_application_attempts rows are preserved untouched by this restore, so the daily application cap is not reset.',
            ]
          : []),
        ...(!replace.some((t) => t.name === 'vendor_recruiter_history') &&
        current.has('vendor_recruiter_history')
          ? [
              'This backup predates the vendor recruiter history table, so it does not carry it — current vendor_recruiter_history rows are preserved. Note: that history is not inert; the commission report builds scope and attribution from it, so preserving it over restored data can change who sees/is credited for what.',
            ]
          : []),
        ...(!replace.some((t) => t.name === 'scheduler_fencing_tokens') &&
        current.has('scheduler_fencing_tokens')
          ? [
              'This backup predates the scheduler fencing tokens table, so it does not carry it — current scheduler_fencing_tokens rows are preserved untouched by this restore, so fencing stays monotonic.',
            ]
          : []),
        ...(toleratedColumns.length
          ? [
              `This backup predates ${toleratedColumns.length} column(s) added after it (${toleratedColumns.map((c) => `${c.table}.${c.column}=${c.expression ?? (c.fill === 'null' ? 'NULL' : c.fill)}`).join(', ')}) — that is the exact value/expression written into every old row on restore; every other value returns exactly as in the backup. If a migration later backfilled existing rows differently, that backfill is not replayed.`,
            ]
          : []),
        ...(replace.some((t) => t.name === 'scheduler_fencing_tokens')
          ? [
              'This backup carries scheduler_fencing_tokens — its rows return, but each token keeps the greater of current and backup, so no token ever rewinds.',
            ]
          : []),
        ...(replace.some((t) => t.name === 'vendor_recruiter_history')
          ? [
              'This backup carries vendor_recruiter_history and it will replace the current history — the commission report builds scope and attribution from it, so review who will see/be credited for what.',
            ]
          : []),
        ...fkCheck.warnings.map((w) => `Foreign-key orphans in backup: ${w}`),
        ...(fkCheck.unvalidated.length
          ? [
              `${fkCheck.unvalidated.length} foreign key(s) to a preserved parent could not be orphan-counted in preview (${fkCheck.unvalidated.join(', ')}) — they are checked inside the execute transaction before commit; validated orphans roll everything back.`,
            ]
          : []),
        ...(ownerMustChangePassword
          ? [
              'Your account in this backup has a forced password change (mustChangePassword) — you will sign in normally, then be required to set a new password immediately.',
            ]
          : []),
        'The audit log and the backups themselves are never wiped.',
        'Everyone will be signed out and must sign in again, including you.',
      ],
    };
    // Adv7-backup P2-11: delegate-prepare preview is redacted to
    // what preparation needs — no storage object paths, no
    // target database name, no per-bucket path fingerprint.
    // Counts/status/verdict/warnings stay so the preparer can
    // still do the job; the owner preview is unchanged.
    if (actor.role === 'preparer') {
      const storage = previewResult.externalMediaStorage as
        Record<string, unknown> | undefined;
      if (storage) {
        previewResult.externalMediaStorage = {
          status: storage.status,
          expectedCount: storage.expectedCount,
          actualCount: storage.actualCount,
          missingCount: Array.isArray(storage.missing)
            ? storage.missing.length
            : 0,
          corruptCount: Array.isArray(storage.corrupt)
            ? storage.corrupt.length
            : 0,
          extraCount: Array.isArray(storage.extra) ? storage.extra.length : 0,
          unverifiedCount: storage.unverifiedCount,
          truncated: storage.truncated,
          problems: storage.problems,
          redacted: true,
        };
      }
      const media = previewResult.externalMedia as
        Record<string, unknown> | undefined;
      if (media) {
        previewResult.externalMedia = {
          ...media,
          byBucket: null,
          pathsSha256: null,
          redacted: true,
        };
      }
      previewResult.targetDatabase = null;
      previewResult.redactedForPreparer = true;
    }
    return previewResult;
  }

  /** Action-registry preview fingerprint state: binds the preview to
   *  this exact backup row (id + file sha256 + status) without
   *  re-decrypting it at execute time. Execute itself still re-runs
   *  the full verification (decrypt, manifest, schema, lockout,
   *  safety backup) before any write. */
  async previewState(
    user: AuthedUser,
    id: string,
    preparePermission?: string,
  ): Promise<Record<string, unknown>> {
    if (preparePermission) {
      await this.assertOwnerOrPreparer(user, preparePermission);
    } else {
      await this.assertOwner(user);
    }
    const row = await this.backups.getRow(id).catch(() => null);
    // Adv7-backup P2-7 + adv8 P2-2: schema/constraint/RLS/
    // classification drift between preview and execute must
    // invalidate the preview hash (the picture the owner
    // approved), not just backup-row drift.
    const schemaFingerprint = restoreSchemaFingerprint(
      await this.currentSchema(),
      await this.fingerprintExtras(),
    );
    return {
      backupId: id,
      sha256: row?.sha256 ?? null,
      status: row?.status ?? null,
      sizeBytes: row ? Number(row.sizeBytes) : null,
      schemaFingerprint,
    };
  }

  /** سجل تدقيق الاستعادة المستقل (طلب حسن): آخر أحداث
   *  backup.restore_* من سجل التدقيق المحفوظ، للمالك وحده. */
  async history(user: AuthedUser): Promise<Record<string, unknown>> {
    await this.assertOwner(user);
    const rows = await this.ds.query<
      Array<{
        id: string;
        action: string;
        resourceId: string | null;
        details: Record<string, unknown> | null;
        createdAt: Date;
      }>
    >(
      `SELECT id, action, "resourceId", details, "createdAt"
         FROM audit_log
        WHERE action LIKE 'backup.restore_%'
        ORDER BY "createdAt" DESC LIMIT 50`,
    );
    return {
      events: rows.map((r) => ({
        id: r.id,
        action: r.action,
        backupId: r.resourceId,
        details: r.details ?? {},
        createdAtCairo: cairoIso(new Date(r.createdAt)),
      })),
    };
  }

  /**
   * التنفيذ مربوط كاملًا بالتدقيق الإلزامي (حسن): صف بدء ملتزم
   * قبل أي كتابة — لو التدقيق غير متاح لا نسخة أمان ولا مسح ولا
   * أي أثر. المرفوض (هوية/تأكيد/توافق/تعارض) والفاشل والناجح
   * كلها لها صف نتيجة، من غير أسرار (لا كلمة تأكيد ولا جسم طلب
   * ولا رسالة خطأ خام في التفاصيل). وضع متعدد المعاملات لأن نسخة
   * الأمان ومعاملة الاستعادة لا تشاركان معاملة التدقيق (قفل رأس
   * سلسلة الهاش كان هيعمل انتظارًا متبادلًا)؛ وصف
   * backup.restore_committed داخل معاملة الاستعادة نفسها هو إثبات
   * النجاح الذري.
   */
  async execute(
    user: AuthedUser,
    id: string,
    body: { confirmText?: unknown; expectedSha256?: unknown },
    ip?: string,
    ua?: string,
  ): Promise<Record<string, unknown>> {
    return runSensitiveWithAudit(
      this.ds,
      {
        actorId: user?.id ?? null,
        actorRole: 'owner-candidate',
        action: 'backup.restore_execute',
        resourceType: 'platform_backup',
        resourceId: id,
        approvedBy: user?.id ?? null,
        details: {
          ...(ip ? { ip } : {}),
          ...(ua ? { userAgent: ua.slice(0, 200) } : {}),
          confirmPhrasePresent:
            typeof body?.confirmText === 'string' &&
            body.confirmText.trim().length > 0,
          expectedSha256Present:
            typeof body?.expectedSha256 === 'string' &&
            body.expectedSha256.length > 0,
        },
      },
      () => this.executeInner(user, id, body, ip, ua),
      {
        multiTransaction: true,
        // Written inside the restore transaction itself (see
        // restoreInTransaction) — the atomic success proof that
        // licenses multiTransaction mode.
        atomicSuccessRecord: 'backup.restore_committed',
        resultDetails: (r) => ({
          safetyBackupId: r.safetyBackupId,
          tablesRestored: r.tablesRestored,
          rowsRestored: r.rowsRestored,
          durationMs: r.durationMs,
        }),
      },
    );
  }

  /** التنفيذ الفعلي: نسخة أمان ثم معاملة واحدة بتحقق داخلي. */
  private async executeInner(
    user: AuthedUser,
    id: string,
    body: { confirmText?: unknown; expectedSha256?: unknown },
    ip?: string,
    ua?: string,
  ): Promise<Record<string, unknown>> {
    // Atomic claim BEFORE any await: two concurrent executes must not
    // both pass the running check during owner/preview loading.
    if (this.running) {
      throw new ConflictException('فيه استعادة شغالة دلوقتي — استنى لما تخلص');
    }
    this.running = true;
    let lockRunner: QueryRunner | null = null;
    try {
      // Owner + confirm phrase first (re-checked in executeClaimed):
      // a rejected attempt must not claim the cross-process lock.
      await this.assertOwner(user);
      const confirmText = (
        typeof body?.confirmText === 'string' ? body.confirmText : ''
      ).trim();
      if (!RESTORE_CONFIRM_PHRASES.includes(confirmText)) {
        throw new BadRequestException(
          'اكتب كلمة التأكيد «استعادة» بالظبط عشان نكمل',
        );
      }
      // Cross-process claim BEFORE loading the backup or taking a
      // safety backup (owner-restore-evidence, ported 2026-12-21):
      // a second restore on another replica is refused 409 here,
      // not after its safety backup hits the transaction lock.
      lockRunner = await this.acquireExecuteLock();
      if (!lockRunner) {
        throw new ConflictException(
          'فيه استعادة شغالة دلوقتي على الخادم — استنى لما تخلص',
        );
      }
      return await this.executeClaimed(user, id, body, ip, ua);
    } finally {
      if (lockRunner) await this.releaseExecuteLock(lockRunner);
      this.running = false;
    }
  }

  private async executeClaimed(
    user: AuthedUser,
    id: string,
    body: { confirmText?: unknown; expectedSha256?: unknown },
    ip?: string,
    ua?: string,
  ): Promise<Record<string, unknown>> {
    const actor = await this.assertOwner(user);
    const confirmText = (
      typeof body?.confirmText === 'string' ? body.confirmText : ''
    ).trim();
    if (!RESTORE_CONFIRM_PHRASES.includes(confirmText)) {
      throw new BadRequestException(
        'اكتب كلمة التأكيد «استعادة» بالظبط عشان نكمل',
      );
    }
    const { row, doc } = await this.loadVerifiedDoc(id);
    if (
      typeof body?.expectedSha256 === 'string' &&
      body.expectedSha256 &&
      row.sha256 &&
      body.expectedSha256 !== row.sha256
    ) {
      throw new ConflictException(
        'النسخة اتغيرت بعد المعاينة — عاينها من جديد الأول',
      );
    }
    const current = await this.currentSchema();
    const compat = restoreCompatibilityProblems(doc, current);
    // Adv5-backup P2-5: refuse BEFORE the safety backup/write
    // gate when backup rows violate a current unique index.
    const uniqueCheck = restoreUniqueConstraintProblems(
      doc,
      await this.currentUniqueIndexes(),
    );
    const checkCheck = restoreCheckConstraintProblems(
      doc,
      await this.currentCheckConstraints(),
    );
    const foreignKeys = await this.currentForeignKeys();
    const fkCheck = restoreForeignKeyOrphans(doc, foreignKeys);
    const lockout = restoreOwnerLockoutProblem(
      doc,
      actor.id,
      platformOwnerEmail(),
    );
    if (
      compat.length ||
      uniqueCheck.problems.length ||
      checkCheck.problems.length ||
      fkCheck.problems.length ||
      lockout
    ) {
      throw new HttpException(
        'النسخة مش متوافقة مع المخطط الحالي — الاستعادة اتوقفت من غير أي تغيير',
        422,
      );
    }
    const runningBackup = await this.ds.query<Array<{ id: string }>>(
      `SELECT id FROM platform_backups WHERE status = 'running' LIMIT 1`,
    );
    if (runningBackup.length) {
      throw new ConflictException(
        'فيه نسخة احتياطية بتتعمل دلوقتي — استنى لما تخلص وحاول تاني',
      );
    }

    // Self-heal the excluded idempotency table before locking it:
    // a DB restored in isolation before this fix may lack it, and
    // the restore must not die on LOCK/TRUNCATE of a missing table
    // nor leave idempotent actions broken afterwards.
    await ensureActionIdempotencyTable(this.ds);
    // Adv5-backup P1-3: same self-heal for phone_claims (now
    // excluded from backups, cleared below — never resurrected).
    await ensurePhoneClaimsTable(this.ds);
    const startedAt = Date.now();
    // Write gate BEFORE the safety backup (adversarial audit 2):
    // HTTP writes get an explicit retryable 503 and reads keep
    // working, so the watermark window is quiet and restore is
    // actually possible under load. The watermark hash check
    // under lock still aborts (no wipe, no silent loss) if a
    // write bypassed the gate (scheduler/internal/other replica);
    // one automatic retry with a fresh safety backup then runs
    // while the gate is still held.
    beginRestoreWriteGate();
    const safetyIdsForDeferredExport: string[] = [];
    try {
      for (let attempt = 1; attempt <= 2; attempt++) {
        // Adv3 P1-3 deadline/cancel checkpoint before each attempt
        // (incl. the watermark retry): abort explicitly, no wipe,
        // gate released — never freeze writes unboundedly.
        try {
          assertRestoreGateWithinDeadline();
        } catch (e) {
          throw new HttpException(
            (e as { code?: string }).code === 'restore-cancelled-by-owner'
              ? 'الاستعادة اتلغت بطلبك قبل أي مسح — البيانات زي ما هي'
              : 'الاستعادة عدّت مهلة بوابة الكتابة فاتوقفت قبل أي مسح حمايةً للإنتاج — البيانات زي ما هي، حاول في وقت هادي',
            503,
          );
        }
        // نسخة الأمان أولًا — فشلها يوقف الاستعادة قبل أي مسح.
        // kind=safety, offsite deferred until after the restore,
        // quota-emergency prune, no manual rate limit (adv3).
        // Adv4 P1-3: the build is capped to 60% of the gate time
        // REMAINING (the rest is reserved for the transaction)
        // and owner cancel interrupts it — the freeze can no
        // longer run to BACKUP_MAX_MINUTES (120m) under a 45m
        // gate, twice over on a watermark retry.
        const remainingBeforeSafety = restoreGateRemainingMs();
        if (remainingBeforeSafety !== null && remainingBeforeSafety < 120_000) {
          throw new HttpException(
            'الاستعادة عدّت مهلة بوابة الكتابة فاتوقفت قبل أي مسح — البيانات زي ما هي، حاول في وقت هادي',
            503,
          );
        }
        let safety: BackupRow;
        try {
          safety = await this.backups.createSafetyBackup(
            actor,
            ip,
            ua,
            row.id,
            {
              deadlineMs:
                remainingBeforeSafety === null
                  ? null
                  : Date.now() + Math.floor(remainingBeforeSafety * 0.6),
              shouldAbort: () => restoreCancelRequested(),
            },
          );
          safetyIdsForDeferredExport.push(safety.id);
        } catch (e) {
          const code = (e as { code?: string })?.code;
          if (code === 'restore-cancelled-by-owner') {
            throw new HttpException(
              'الاستعادة اتلغت بطلبك أثناء نسخة الأمان — البيانات زي ما هي',
              503,
            );
          }
          if (code === 'restore-gate-deadline-exceeded') {
            throw new HttpException(
              'نسخة الأمان عدّت حصتها من مهلة بوابة الكتابة فاتوقفت الاستعادة قبل أي مسح — البيانات زي ما هي، حاول في وقت هادي أو زوّد RESTORE_GATE_MAX_MINUTES',
              503,
            );
          }
          // لا رسالة خام في الرد أو التدقيق — ممكن تحمل داخليات.
          throw new HttpException(
            'نسخة الأمان قبل الاستعادة فشلت فالاستعادة ما بدأتش',
            500,
          );
        }
        const safetyManifest = await this.backups.getManifest(safety.id);
        if (!safetyManifest?.tables?.length) {
          throw new HttpException(
            'بيان نسخة الأمان مش متاح للتحقق — الاستعادة اتوقفت قبل أي مسح',
            500,
          );
        }
        try {
          assertRestoreGateWithinDeadline();
        } catch (e) {
          throw new HttpException(
            (e as { code?: string }).code === 'restore-cancelled-by-owner'
              ? 'الاستعادة اتلغت بطلبك قبل أي مسح — نسخة الأمان محفوظة والبيانات زي ما هي'
              : 'الاستعادة عدّت مهلة بوابة الكتابة فاتوقفت قبل أي مسح — نسخة الأمان محفوظة والبيانات زي ما هي، حاول في وقت هادي',
            503,
          );
        }
        try {
          const result = await this.restoreInTransaction(
            actor,
            row,
            doc,
            foreignKeys,
            safety,
            safetyManifest.tables as Array<{
              name: string;
              row_count: number;
              content_sha256: string;
            }>,
          );
          return {
            restored: true,
            backupId: row.id,
            safetyBackupId: safety.id,
            tablesRestored: result.tablesRestored,
            rowsRestored: result.rowsRestored,
            durationMs: Date.now() - startedAt,
            attempts: attempt,
            signOutRequired: true,
          };
        } catch (e) {
          const code = (e as { code?: string })?.code;
          // Adv4 P1-3: deadline/cancel inside the transaction
          // rolled everything back — explicit 503, live intact.
          if (code === 'restore-cancelled-by-owner') {
            throw new HttpException(
              'الاستعادة اتلغت بطلبك واتراجع بكل شيء — البيانات زي ما هي',
              503,
            );
          }
          if (code === 'restore-gate-deadline-exceeded') {
            throw new HttpException(
              'الاستعادة عدّت مهلة بوابة الكتابة فاتراجع بكل شيء قبل التثبيت — البيانات زي ما هي، حاول في وقت هادي أو زوّد RESTORE_GATE_MAX_MINUTES',
              503,
            );
          }
          if (code === 'restore-watermark-abort' && attempt < 2) {
            console.error(
              '[restore] watermark abort (write bypassed the gate) — retrying once with a fresh safety backup, gate still held',
            );
            continue;
          }
          throw e;
        }
      }
      throw new HttpException('الاستعادة ما اكتملتش — حاول تاني', 500);
    } finally {
      endRestoreWriteGate();
      // Deferred safety-backup offsite export AFTER the gate
      // releases (adv3 P1-3): B2 never stretches the write freeze,
      // and a B2 outage demotes the safety copy to local-only
      // instead of blocking the restore.
      for (const sid of safetyIdsForDeferredExport) {
        void this.backups.exportExistingBackup(sid).catch(() => undefined);
      }
    }
  }

  /** Count + content hash of one live table, same canonical form
   *  the backup manifest uses. */
  private async hashLiveTable(
    runner: QueryRunner,
    t: RestoreTable,
    checkpoint?: () => Promise<void>,
  ): Promise<{ count: number; sha256: string }> {
    const textTypes = new Set([
      'date',
      'timestamp without time zone',
      'time without time zone',
      'time with time zone',
      'interval',
    ]);
    const order =
      t.primary_key && t.primary_key.length
        ? t.primary_key.map(quoteIdent).join(', ')
        : 'ctid';
    const selectList = t.columns
      .map((c) =>
        textTypes.has(c.type)
          ? `${quoteIdent(c.name)}::text AS ${quoteIdent(c.name)}`
          : quoteIdent(c.name),
      )
      .join(', ');
    const hash = createHash('sha256');
    let count = 0;
    for (let offset = 0; ; offset += 1000) {
      // Adv4 P1-3: deadline/cancel between hash batches too.
      if (checkpoint) await checkpoint();
      const part = (await runner.query(
        `SELECT ${selectList} FROM public.${quoteIdent(t.name)}
          ORDER BY ${order} LIMIT 1000 OFFSET $1`,
        [offset],
      )) as Array<Record<string, unknown>>;
      if (!part.length) break;
      for (const r of part) {
        hash.update(`${canonicalRow(r)}\n`);
        count++;
      }
      if (part.length < 1000) break;
    }
    return { count, sha256: hash.digest('hex') };
  }

  private async restoreInTransaction(
    actor: BackupActor,
    row: BackupRow,
    doc: RestoreDoc,
    foreignKeys: RestoreForeignKey[],
    safety: BackupRow,
    safetyTables: Array<{
      name: string;
      columns?: RestoreColumn[];
      primary_key?: string[];
      row_count: number;
      content_sha256: string;
    }>,
  ): Promise<{ tablesRestored: number; rowsRestored: number }> {
    const replace = restoreReplaceTables(doc);
    const runner: QueryRunner = this.ds.createQueryRunner();
    await runner.connect();
    try {
      await runner.query('BEGIN');
      const lock = (await runner.query(
        'SELECT pg_try_advisory_xact_lock($1) AS ok',
        [RESTORE_LOCK_KEY],
      )) as Array<{ ok: boolean }>;
      if (!lock[0]?.ok) {
        throw new ConflictException('فيه استعادة شغالة دلوقتي على الخادم');
      }
      // Adv4 P1-3: the WHOLE transaction is bounded by the gate
      // deadline, not each statement separately. checkpoint()
      // re-checks deadline/cancel (abort = rollback, live
      // intact) and resets statement_timeout to the time
      // REMAINING — no 60s floor that let every statement claim
      // a fresh minute past the deadline. Called before the
      // lock, between watermark tables/hash batches, before
      // TRUNCATE, between insert batches, sequences and verify
      // tables, and once more before COMMIT.
      const checkpoint = async (): Promise<void> => {
        assertRestoreGateWithinDeadline();
        const remaining = restoreGateRemainingMs();
        const stmtMs =
          remaining === null ? 30 * 60_000 : Math.max(1, remaining);
        // gap-security: timeouts are bound parameters via
        // set_config (is_local=true == SET LOCAL), never
        // interpolated into the SQL text.
        await runner.query("SELECT set_config('statement_timeout', $1, true)", [
          `${Math.floor(stmtMs)}ms`,
        ]);
        await runner.query("SELECT set_config('lock_timeout', $1, true)", [
          `${Math.floor(Math.min(10_000, stmtMs))}ms`,
        ]);
      };
      await checkpoint();
      const lockTables = [
        ...replace.map((t) => t.name),
        ...RESTORE_CLEAR_TABLES,
      ].filter((name, i, a) => a.indexOf(name) === i);
      await runner.query(
        `LOCK TABLE ${lockTables
          .map((n) => `public.${quoteIdent(n)}`)
          .join(', ')} IN ACCESS EXCLUSIVE MODE`,
      );
      // Watermark check under the exclusive locks (no writer can
      // slip between check and wipe): live state must still equal
      // the safety snapshot exactly, else abort BEFORE any wipe —
      // writes during the safety backup are never silently lost.
      const safetyByName = new Map(safetyTables.map((t) => [t.name, t]));
      for (const t of replace) {
        await checkpoint();
        if (RESTORE_WATERMARK_EXCLUDED_TABLES.includes(t.name)) continue;
        const expected = safetyByName.get(t.name);
        if (!expected) {
          throw new HttpException(
            `جدول ${t.name} مش في بيان نسخة الأمان — الاستعادة اتوقفت قبل أي مسح`,
            500,
          );
        }
        // Semantic2 P1-2: hash the live table over the SAFETY
        // manifest's column set (current schema), not the older
        // backup's — a tolerated added column would otherwise
        // make every watermark check false-abort. Falls back to
        // the backup columns only if a safety manifest somehow
        // carries none (pre-columns manifest shape).
        const live = await this.hashLiveTable(
          runner,
          expected.columns?.length
            ? {
                ...t,
                columns: expected.columns,
                primary_key: expected.primary_key ?? t.primary_key,
              }
            : t,
          checkpoint,
        );
        if (
          live.count !== Number(expected.row_count) ||
          live.sha256 !== expected.content_sha256
        ) {
          const abort = new ConflictException(
            'حصلت كتابات جديدة أثناء نسخة الأمان — الاستعادة اتوقفت قبل أي مسح حمايةً من فقد صامت. عاين من جديد وحاول في وقت هادي',
          );
          (abort as { code?: string }).code = 'restore-watermark-abort';
          throw abort;
        }
      }
      await checkpoint();
      // Adv7-backup P2-6: capture current fencing tokens under
      // the exclusive locks; after the insert they are re-applied
      // as GREATEST(current, restored) so restoring a backup
      // that carries scheduler_fencing_tokens can never rewind
      // a token (stale-leader protection), while a backup that
      // predates the table leaves current rows untouched.
      let fencingBefore: Array<{ name: string; token: string }> = [];
      if (replace.some((t) => t.name === 'scheduler_fencing_tokens')) {
        fencingBefore = (await runner.query(
          'SELECT name, token::text AS token FROM public.scheduler_fencing_tokens',
        )) as Array<{ name: string; token: string }>;
      }
      for (const t of replace) {
        await runner.query(
          `ALTER TABLE public.${quoteIdent(t.name)} DISABLE TRIGGER ALL`,
        );
      }
      // مسح واحد يشمل جداول الجلسات (مرجعها users فلا TRUNCATE
      // من غيرها) وكل جداول الاستبدال — بلا CASCADE حتى لا يمتد
      // المسح لأي جدول محفوظ.
      const truncateTables = [
        ...replace.map((t) => t.name),
        ...RESTORE_CLEAR_TABLES,
      ].filter((name, i, a) => a.indexOf(name) === i);
      await runner.query(
        `TRUNCATE TABLE ${truncateTables
          .map((n) => `public.${quoteIdent(n)}`)
          .join(', ')}`,
      );
      let rowsRestored = 0;
      for (const t of replace) {
        const rows = doc.tables[t.name] ?? [];
        const insertCols = t.columns.filter((c) => !c.generated);
        const hasIdentity = insertCols.some((c) => c.identity);
        const colSql = insertCols.map((c) => quoteIdent(c.name)).join(', ');
        for (let i = 0; i < rows.length; i += 200) {
          await checkpoint();
          const batch = rows.slice(i, i + 200);
          const values: string[] = [];
          const params: unknown[] = [];
          batch.forEach((r, bi) => {
            const ph = insertCols.map((c, ci) => {
              params.push(restoreDenormalize(r[c.name], c));
              return `$${bi * insertCols.length + ci + 1}`;
            });
            values.push(`(${ph.join(', ')})`);
          });
          await runner.query(
            `INSERT INTO public.${quoteIdent(t.name)} (${colSql})
             ${hasIdentity ? 'OVERRIDING SYSTEM VALUE' : ''} VALUES ${values.join(', ')}`,
            params,
          );
        }
        rowsRestored += rows.length;
      }
      for (const f of fencingBefore) {
        await runner.query(
          `INSERT INTO public.scheduler_fencing_tokens (name, token, "updatedAt")
           VALUES ($1, $2::bigint, now())
           ON CONFLICT (name) DO UPDATE
             SET token = GREATEST(public.scheduler_fencing_tokens.token, EXCLUDED.token)`,
          [f.name, f.token],
        );
      }
      // Adv7-backup P2-5: authoritative FK orphan check inside
      // the transaction (RI triggers are disabled, so Postgres
      // will not check for us). Covers preserved-parent FKs the
      // preview could only name unvalidated. Validated FK with
      // orphans = full rollback before COMMIT; NOT VALID
      // orphans are historical-by-design and already named in
      // the preview warnings.
      for (const fk of foreignKeys) {
        if (!fk.validated) continue;
        if (!replace.some((t) => t.name === fk.table)) continue;
        await checkpoint();
        const notNull = fk.columns
          .map((c) => `c.${quoteIdent(c)} IS NOT NULL`)
          .join(' AND ');
        const match = fk.columns
          .map(
            (c, i) => `p.${quoteIdent(fk.refColumns[i])} = c.${quoteIdent(c)}`,
          )
          .join(' AND ');
        const orphans = (await runner.query(
          `SELECT count(*)::bigint AS n FROM public.${quoteIdent(fk.table)} c
            WHERE ${notNull}
              AND NOT EXISTS (SELECT 1 FROM public.${quoteIdent(fk.refTable)} p WHERE ${match})`,
        )) as Array<{ n: string }>;
        if (Number(orphans[0]?.n ?? 0) > 0) {
          throw new HttpException(
            `تحقق الاستعادة فشل: يتامى مفتاح خارجي ${fk.table}.${fk.constraint} — اتراجع بكل شيء والحي زي ما كان`,
            422,
          );
        }
      }
      for (const seq of doc.manifest.sequences ?? []) {
        await checkpoint();
        const lastValue = seq.last_value;
        if (lastValue === null || lastValue === undefined) continue;
        const name = typeof seq.name === 'string' ? seq.name : '';
        if (!name) continue;
        // Audit chain seq is preserved with audit_log/head: rewinding
        // it would reuse seq values and fork/break the hash chain.
        if (name === 'audit_log_seq') continue;
        const exists = (await runner.query(
          `SELECT EXISTS (SELECT 1 FROM pg_sequences
            WHERE schemaname = 'public' AND sequencename = $1) AS ok`,
          [name],
        )) as Array<{ ok: boolean }>;
        if (!exists[0]?.ok) continue;
        await runner.query('SELECT setval($1::regclass, $2::bigint, $3)', [
          `public.${quoteIdent(name)}`,
          typeof lastValue === 'number' || typeof lastValue === 'string'
            ? String(lastValue)
            : '0',
          seq.is_called === true,
        ]);
      }
      // تحقق داخل المعاملة: عدّ وبصمة كل جدول مقابل البيان.
      for (const t of replace) {
        await checkpoint();
        const live = await this.hashLiveTable(runner, t, checkpoint);
        if (
          live.count !== Number(t.row_count) ||
          live.sha256 !== t.content_sha256
        ) {
          throw new HttpException(
            `تحقق الاستعادة فشل في جدول ${t.name} — اتراجع بكل شيء والحي زي ما كان`,
            500,
          );
        }
      }
      for (const t of replace) {
        await runner.query(
          `ALTER TABLE public.${quoteIdent(t.name)} ENABLE TRIGGER ALL`,
        );
      }
      // حدث التدقيق داخل نفس المعاملة (audit_log محفوظ append-only).
      await runner.query(
        `INSERT INTO audit_log ("actorId", "actorName", "actorRole", action,
           "resourceType", "resourceId", details)
         VALUES ($1, $2, 'owner', 'backup.restore_committed',
           'platform_backup', $3, $4::jsonb)`,
        [
          actor.id,
          actor.label.slice(0, 200),
          row.id,
          JSON.stringify({
            safetyBackupId: safety.id,
            tablesRestored: replace.length,
            rowsRestored,
          }),
        ],
      );
      // Last honourable-cancel point: after this checkpoint the
      // COMMIT is the point of no return and cancel answers
      // too-late honestly (adv4 P1-3).
      await checkpoint();
      markRestorePointOfNoReturn();
      await runner.query('COMMIT');
      return { tablesRestored: replace.length, rowsRestored };
    } catch (e) {
      await runner.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      await runner.release();
    }
  }
}
