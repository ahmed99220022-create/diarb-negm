// النسخة الاحتياطية الكاملة (أحمد 2026-12-11) — خدمة الإنشاء/التنزيل/
// الحذف/الجدولة الليلية. التصميم المقبول بدلتا في
// four-rounds-2026-12-10/round4/feature-backup-design.md؛ النقاط
// الحاكمة المنفذة هنا:
// - تخزين خاص داخل القاعدة نفسها (قطع bytea ~1MB)، لا repo ولا مكان
//   عام ولا لوجز بمحتوى. التنزيل للمالك/الممنوح صراحةً فقط (الحارس).
// - لقطة REPEATABLE READ واحدة، مساران: بيان كامل (مخطط+عدّ+بصمة كل
//   جدول) قبل أي قطعة، ثم بثّ الصفوف دفعات مع إعادة العدّ/البصمة.
// - قفل إنشاء واحد = صف running وحيد (فهرس فريد جزئي)؛ كل كتابة
//   للعملية المالكة مشروطة ذرّيًا بـ leaseToken وبقاء running
//   (تسييج الزومبي بعد حصد المنظّف).
// - حد حصة صلب (فحص مسبق + إجهاض أثناء الكتابة)، بلا حذف أقدم عند
//   الرفض أبدًا. ليلي 03:00 قاهرة، آخر 7 ready، 3 محاولات بفاصل 15د.
// - الميزة مغلقة افتراضيًا: PLATFORM_BACKUP_ENABLED=true تفعيل صريح
//   بعد بوابات RLS (Security Advisor صفر + [rls] + anon) — قبلها لا
//   إنشاء ولا جدولة ولا تنزيل.
import {
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { redactLogString } from '../observability';
import { returningRows } from '../returning-rows';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, QueryRunner } from 'typeorm';
import { createHash, randomUUID } from 'crypto';
import {
  BACKUP_FORMAT_VERSION,
  FAILED_KEEP_DAYS,
  NIGHTLY_ALERT_HOUR_CAIRO,
  QUOTA_ABORT_RATIO,
  STALE_RUNNING_MS,
  backupFileName,
  cairoIso,
  cairoParts,
  canonicalRow,
  nightlyDateKey,
  nightlyFailureStats,
  normalizedRow,
  parseBackupMaxMinutes,
  parseBackupQuotaBytes,
  quotaVerdict,
  retentionVictims,
  ExternalMediaCollector,
  runBackupBuild,
  streamGzipToChunks,
  throwIfBackupCancelled,
} from './backup-math';
import type { BackupCancel } from './backup-math';
import {
  loadBackupKeysFromEnv,
  encryptionRequiredFromEnv,
  keyFingerprint,
  parseEncryptedBackupHeader,
} from './backup-crypto';
import { envBool } from '../env-bool';
import { isProductionLike } from '../prod-env';
import { buildRlsDenyPostureSql } from '../rls';
import { withEnsureAdvisoryLock } from '../ensure-lock';
import {
  backupAutomationStatus,
  dispatchBackupAlert,
  offsiteExportPlan,
  offsiteRequiredFailure,
  offsiteRetentionPlan,
  parseBackupAutomationConfig,
  scheduledNightlyDecision,
  tieredRetentionPlan,
} from './backup-automation';
import type { BackupAlertEvent, RetentionRow } from './backup-automation';
import { OffsiteUploader, parseOffsiteDestination } from './offsite-upload';
import { sharedLimiter, type SharedLimiter } from '../scale/shared-limiter';
import { auditChainVerificationStatus } from '../audit-hash-chain';
import { PushService } from '../push/push.module';
import {
  dispatchExternalAlert,
  insertDedupedNotification,
  recordOpsOutcome,
  type FencingContext,
} from '../reliability';

export interface BackupActor {
  id: string | null;
  label: string;
  role?: string;
}
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export interface BackupRow {
  id: string;
  kind: string;
  status: string;
  nightlyDateCairo: string | null;
  createdAt: Date;
  finishedAt: Date | null;
  createdBy: string | null;
  fileName: string;
  sizeBytes: string;
  sha256: string | null;
  formatVersion: number;
  appCommit: string;
  tablesCount: number;
  rowsTotal: string;
  error: string | null;
  attemptNo: number;
}

// Explicit raw-query row shapes (ds/em query<T>): pg returns bigint
// as string, timestamptz as Date; unknown where only truthiness or a
// guarded conversion is used.
interface RegclassRow {
  b: unknown;
  c: unknown;
}
interface BytesRow {
  bytes: string;
}
interface IdRow {
  id: string;
}
interface StaleRow {
  id: string;
  kind: string;
}
interface SizeBytesRow {
  sizeBytes: string;
}
interface ExistingBackupRow {
  createdAt: Date;
  kind: string;
  sizeBytes: string;
  sha256: string | null;
}
interface ChunkRow {
  seq: number;
  data: Buffer;
}
interface MetricsRow {
  age: string | null;
  failed: string | null;
  running: string | null;
  local_only: string | null;
}
interface TonightRow {
  id: string;
  attemptNo: number;
  status: string;
  error: string | null;
  finishedAt: unknown;
  createdAt: unknown;
}
interface SchemaTableRow {
  name: string;
  rowsecurity: boolean;
  forcerowsecurity: boolean;
}
interface SchemaColumnRow {
  name: string;
  type: string;
  nullable: boolean;
  default: string | null;
  generated: string | null;
  identity: string | null;
}
interface NameRow {
  name: string;
}
interface DefinitionRow {
  definition: string;
}
interface ConstraintRow {
  name: string;
  kind: string | null;
  definition: string;
}
interface IndexRow {
  name: string;
  definition: string;
  constraint_backed: boolean;
}
interface PolicyRow {
  name: string;
  cmd: string;
  roles: string[];
  qual: string | null;
  with_check: string | null;
  // Adv4 P2-5: PERMISSIVE/RESTRICTIVE — restoring a restrictive
  // policy as permissive widens access; capture it explicitly.
  permissive: string;
}
interface SequenceRow {
  name: string;
  data_type: string;
  start_value: string | number;
  increment: string | number;
  minimum_value: string | number;
  maximum_value: string | number;
  cache_size: string | number;
  cycle_option: boolean | string;
}
interface SequenceValueRow {
  last_value: string;
  is_called: boolean;
}
interface SequenceOwnedRow {
  owned_by: string;
  deptype: string;
}
interface ExtensionRow {
  name: string;
  version: string;
}
interface EnumRow {
  name: string;
  labels: string[];
}
interface DomainRow {
  name: string;
  base_type: string;
  not_null: boolean;
  default: string | null;
}
interface ViewRow {
  name: string;
  definition: string;
}
interface GrantRow {
  table: string;
  grantee: string;
  privilege: string;
}

const CHUNK_BYTES = 1024 * 1024;
const BATCH_ROWS = 1000;
export const EXCLUDED_TABLES = [
  'platform_backups',
  'platform_backup_chunks',
  // Pre-migration audit archive: operational copy, not app data;
  // excluding it keeps older backups restorable (preserved on restore).
  'audit_log_backup_20261220_premigration',
  // Reliability7 dedupe archive: operational copy of archived
  // duplicate notifications, not app data; excluding it keeps
  // older backups restorable (preserved on restore).
  'notifications_dedupe_archive',
  // Idempotency claims/results are runtime state, not business data:
  // backing them up would resurrect stale replays after a restore.
  'action_idempotency_records',
  // Adv5-backup P1-3: phone claims are auth runtime state like
  // sessions (in-app restore preserves+clears them). Carrying
  // them in backups let the operator tool resurrect a pending
  // claim whose objection window expired during downtime, and
  // the sweep then moved the number with no objection window.
  'phone_claims',
  // Coverage P1-9 (2026-12-21): session/OTP/lockout hashes are
  // auth runtime state, preserved+cleared by in-app restore
  // (RESTORE_CLEAR_TABLES) — carrying them in every backup file
  // only put live session/refresh/OTP hashes at rest in B2 and
  // let an isolated restore resurrect them. Excluded now; the
  // restore tool recreates them empty and never inserts rows
  // from a pre-exclusion backup (RUNTIME_CLEAR_TABLES there).
  'auth_sessions',
  'auth_refresh_tokens',
  'otp_codes',
  'logout_nonces',
  'auth_lockout_counters',
];
/** Adv5-backup P2-4: the manifest must state the REAL reason per
 *  excluded table (was 'backup storage itself' for all). */
export const EXCLUDED_TABLE_REASONS: Record<string, string> = {
  platform_backups: 'backup storage itself',
  platform_backup_chunks: 'backup storage itself',
  audit_log_backup_20261220_premigration:
    'pre-migration audit archive (operational copy, preserved on restore, not app data)',
  notifications_dedupe_archive:
    'dedupe duplicate archive (operational copy, preserved on restore, not app data)',
  action_idempotency_records:
    'runtime idempotency claims (restoring them would resurrect stale replays)',
  phone_claims:
    'auth runtime state (a restored pending claim would move a phone number with no objection window)',
  auth_sessions:
    'auth runtime state (session hashes must not sit in backup files or be resurrected by a restore; recreated empty, everyone signs in again)',
  auth_refresh_tokens:
    'auth runtime state (refresh-token hashes must not sit in backup files or be resurrected by a restore; recreated empty)',
  otp_codes:
    'auth runtime state (OTP code hashes and pending-credential hashes must not sit in backup files; recreated empty)',
  logout_nonces:
    'auth runtime state (logout-nonce hashes; recreated empty, tokenVersion remains the kill switch)',
  auth_lockout_counters:
    'auth runtime state (login lockout counters; recreated empty)',
};
/** Adv7-backup P2-9: the three offsite object keys belonging
 *  to one backup file under a prefix (object + sha256 sidecar
 *  + manifest). Pure; deletion execution is gated on the
 *  offsite config actually being enabled/configured. */
export function offsiteObjectKeysForBackup(
  fileName: string,
  prefix: string,
): string[] {
  const objectKey = `${prefix}/database/${fileName}`;
  return [objectKey, `${objectKey}.sha256`, `${objectKey}.manifest.json`];
}

/** Adv8-backup P1-2 (UNAPPROVED EXCEPTION, safe by default):
 *  offsite (B2) deletion following a local backup delete has
 *  NOT been approved by Hassan/Ahmed for production. Decision
 *  recorded 2026-12-22: it stays OFF unless the owner
 *  explicitly sets BACKUP_OFFSITE_DELETE_ENABLED=true after
 *  that approval, and even then ONLY an explicit manual owner
 *  delete may remove the offsite set — retention and
 *  quota-emergency pruning NEVER delete offsite objects (they
 *  are automatic, irreversible, and have no per-delete owner
 *  decision; quota-prune before a restore safety backup must
 *  not be able to erase the external copy of an old manual).
 *  Pure decision so the gate is unit-pinned without B2. */
export function offsiteDeleteDecision(
  reason: string,
  cfg: {
    offsiteEnabled: boolean;
    configErrors: number;
    deleteEnabled: boolean;
  },
): { allowed: boolean; status: string } {
  if (!cfg.offsiteEnabled)
    return { allowed: false, status: 'offsite-disabled' };
  if (cfg.configErrors > 0)
    return { allowed: false, status: 'offsite-config-invalid' };
  if (reason !== 'manual')
    return {
      allowed: false,
      status: 'offsite-delete-skipped-automatic-pending-approval',
    };
  if (!cfg.deleteEnabled)
    return {
      allowed: false,
      status: 'offsite-delete-disabled-pending-approval',
    };
  return { allowed: true, status: 'delete-allowed-manual-owner' };
}

/** جداول إعدادات المنصة المكررة صراحةً في platform_settings. */
export const PLATFORM_SETTINGS_TABLES = ['app_config'];
// Adv5-backup P2-4: EVERY documented env var name (mirrors
// backend/.env.example exactly; spec-pinned so a new variable
// cannot silently miss the manifest). Names only, never values:
// a restore operator reads this to know what to configure.
export const ENV_VAR_NAMES_EXPECTED = [
  'PORT',
  'NODE_ENV',
  'LOCAL_DEV',
  'TZ',
  'CORS_ORIGINS',
  'TRUST_PROXY',
  'PUBLIC_API_URL',
  'PUBLIC_BACKEND_URL',
  'BUILD_SHA',
  'GIT_SHA',
  'DB_HOST',
  'DB_PORT',
  'DB_USER',
  'DB_PASSWORD',
  'DB_NAME',
  'DATABASE_URL',
  'DATABASE_SSL_CA',
  'DB_SYNCHRONIZE',
  'DB_ALLOW_PROD_SYNCHRONIZE',
  'DB_LOGGING',
  'DB_POOL_MODE',
  'DB_POOL_MAX',
  'DB_POOL_CONNECT_TIMEOUT_MS',
  'DB_POOL_IDLE_TIMEOUT_MS',
  'DB_POOL_MAX_USES',
  'DB_STATEMENT_TIMEOUT_MS',
  'DB_LOCK_TIMEOUT_MS',
  'DB_IDLE_IN_TRANSACTION_TIMEOUT_MS',
  'DB_APPLICATION_NAME',
  'DB_REPLICAS',
  'DB_POOL_CEILING',
  'JWT_SECRET',
  'JWT_EXPIRES_IN_SECONDS',
  'AUTH_COOKIE_SAMESITE',
  'AUTH_ABSOLUTE_SESSION_DAYS_ADMIN',
  'AUTH_ABSOLUTE_SESSION_DAYS_CUSTOMER',
  'AUTH_IDLE_SESSION_DAYS_ADMIN',
  'AUTH_IDLE_SESSION_DAYS_CUSTOMER',
  'AUTH_LOGIN_TARPIT_MS',
  'AUTH_ENUM_PAD_MS',
  'DN_MIN_CLIENT_BUILD',
  'DN_ALLOWED_CLIENT_BUILDS',
  'SEED',
  'OWNER_PASSWORD',
  'SEED_DEFAULT_PASSWORD',
  'PLATFORM_OWNER_EMAIL',
  'PRIVATE_PHOTO_LINK_EPOCH',
  'GMAIL_CLIENT_ID',
  'GMAIL_CLIENT_SECRET',
  'GMAIL_REFRESH_TOKEN',
  'MAIL_HOST',
  'MAIL_PORT',
  'MAIL_SECURE',
  'MAIL_USER',
  'MAIL_PASS',
  'MAIL_FROM',
  'MAIL_OUTBOX_DIR',
  'SUPABASE_URL',
  'SUPABASE_SERVICE_ROLE_KEY',
  'VAPID_PUBLIC_KEY',
  'VAPID_PRIVATE_KEY',
  'VAPID_SUBJECT',
  'WHATSAPP_ACCESS_TOKEN',
  'WHATSAPP_PHONE_NUMBER_ID',
  'WHATSAPP_APP_SECRET',
  'WHATSAPP_APP_ID',
  'GLOBAL_RATE_LIMIT_IP',
  'GLOBAL_RATE_LIMIT_USER',
  'REALTIME_SSE_MAX_CONNECTIONS',
  'REALTIME_SSE_MAX_BUFFERED_BYTES',
  'SCHEDULER_ENABLED',
  'SCHEDULER_LOCK',
  'SCHEDULER_MAX_CONCURRENT_LOCKS',
  'SCHEDULER_LOCK_DATABASE_URL',
  'BOOT_LEADER_GATE',
  'SCHEDULER_TASK_TIMEOUT_MS',
  'RECEIPT_ESCALATION_HOURS',
  'RECEIPT_ESCALATION_SWEEP_MINUTES',
  'ALLOW_LOOPBACK_RECEIPT_PHOTOS',
  'PLATFORM_BACKUP_ENABLED',
  'PLATFORM_BACKUP_NIGHTLY_DISABLED',
  'BACKUP_NIGHTLY_HOUR_CAIRO',
  'BACKUP_NIGHTLY_ALERT_HOUR_CAIRO',
  'BACKUP_RETENTION_TIERS_ENABLED',
  'BACKUP_RETENTION_DAILY_KEEP',
  'BACKUP_RETENTION_WEEKLY_KEEP',
  'BACKUP_RETENTION_MONTHLY_KEEP',
  'BACKUP_DB_QUOTA_BYTES',
  'BACKUP_MAX_MINUTES',
  'RESTORE_GATE_MAX_MINUTES',
  'BACKUP_ENCRYPTION_REQUIRED',
  'BACKUP_ENCRYPTION_KEY',
  'BACKUP_ENCRYPTION_KEY_FILE',
  'BACKUP_ENCRYPTION_KEY_OLD',
  'BACKUP_ENCRYPTION_KEY_OLD_FILE',
  'BACKUP_OFFSITE_ENABLED',
  'BACKUP_OFFSITE_REQUIRED',
  'BACKUP_OFFSITE_ENDPOINT',
  'BACKUP_OFFSITE_BUCKET',
  'BACKUP_OFFSITE_REGION',
  'BACKUP_OFFSITE_ACCESS_KEY_ID',
  'BACKUP_OFFSITE_SECRET_ACCESS_KEY',
  'BACKUP_OFFSITE_PREFIX',
  'BACKUP_OFFSITE_FORCE_PATH_STYLE',
  'BACKUP_OFFSITE_RETENTION_ENABLED',
  'BACKUP_OFFSITE_RETENTION_KEEP',
  'BACKUP_OFFSITE_DELETE_ENABLED',
  'BACKUP_ALERT_WEBHOOK_ENABLED',
  'BACKUP_ALERT_WEBHOOK_URL',
  'BACKUP_APP_COMMIT',
  'RESTORE_DATABASE_URL',
  'PARTIAL_RESTORE_DATABASE_URL',
  'OBSERVABILITY_METRICS_ENABLED',
  'OBSERVABILITY_METRICS_TOKEN',
  'OBSERVABILITY_TRACING_ENABLED',
  'SLOW_REQUEST_MS',
  'SCALE_REDIS_ENABLED',
  'REDIS_URL',
  'SCALE_CACHE_ENABLED',
  'SCALE_RATE_LIMIT_REDIS',
  'SCALE_SSE_REDIS',
  'SCALE_QUEUE_ENABLED',
  'SCALE_QUEUE_CONCURRENCY',
  'SCALE_QUEUE_MAX_PENDING',
  'SCALE_CDN_ENABLED',
  'SCALE_CDN_S_MAXAGE_SEC',
  'SCALE_CDN_SWR_SEC',
  'SCALE_BUS_HMAC_SECRET',
  'INSTANCE_ID',
  'GLOBAL_MULTI_COUNTRY_ENABLED',
  'GLOBAL_MULTI_CURRENCY_ENABLED',
  'GLOBAL_MULTI_LANGUAGE_ENABLED',
  'GLOBAL_MULTI_BRANCH_ENABLED',
  'GLOBAL_COUNTRY',
  'GLOBAL_CURRENCY',
  'GLOBAL_LANGUAGE',
  'GLOBAL_TIMEZONE',
  'GLOBAL_AI_FORECASTING_ENABLED',
  'GLOBAL_AUTOMATION_ENABLED',
  'GLOBAL_LOYALTY_ENABLED',
  'CARD_GATEWAY_PROVIDER',
  'CARD_GATEWAY_MODE',
  'CARD_GATEWAY_API_KEY',
  'CARD_GATEWAY_WEBHOOK_SECRET',
  'CARD_GATEWAY_CHECKOUT_BASE_URL',
  'CARD_GATEWAY_CREDENTIALS_ENCRYPTION_KEY',
  'TRANSLATION_DISPLAY_POLICY',
  'AI_PRODUCT_IMAGE_ENABLED',
  'AI_PRODUCT_IMAGE_PROVIDER',
  'AI_PRODUCT_IMAGE_DAILY_LIMIT',
  'AI_PRODUCT_IMAGE_GLOBAL_DAILY_LIMIT',
  'AI_PRODUCT_IMAGE_OWNER_DAILY_LIMIT',
  'AI_PRODUCT_IMAGE_MODEL',
  'CLOUDFLARE_ACCOUNT_ID',
  'CLOUDFLARE_WORKERS_AI_TOKEN',
  'RAILWAY_API_TOKEN',
  'RAILWAY_DEPLOYMENT_ID',
  'RAILWAY_ENVIRONMENT_NAME',
  'RAILWAY_ENVIRONMENT_ID',
  'RAILWAY_ENVIRONMENT',
  'RAILWAY_PROJECT_ID',
  'RAILWAY_SERVICE_ID',
  'RAILWAY_GIT_COMMIT_SHA',
  'RAILWAY_GIT_BRANCH',
  'RAILWAY_PUBLIC_DOMAIN',
  'RAILWAY_REPLICA_ID',
  'RENDER',
  'RENDER_SERVICE_ID',
  'RENDER_EXTERNAL_URL',
  'RENDER_INSTANCE_ID',
  'BUILD_COMMIT_SHA',
  'GIT_COMMIT_SHA',
  'NODE_TLS_REJECT_UNAUTHORIZED',
  'AI_IMAGE_ATTESTATION_APPROVED_AT',
  'AI_IMAGE_ATTESTATION_APPROVED_BY',
  'AI_IMAGE_ATTESTATION_EXPIRES_AT',
  'AI_IMAGE_ATTESTATION_SCOPE',
  'AI_IMAGE_OWNER_APPROVED_SELF_ATTESTATION',
  'BOOT_LEADER_HEARTBEAT_MS',
  'MAIL_CIRCUIT_OPEN_MS',
  'MAIL_CIRCUIT_THRESHOLD',
  'MAIL_FAILURE_HOUR_CAP',
  'MAIL_GLOBAL_DAY_CAP',
  'MAIL_GLOBAL_HOUR_CAP',
  'MAIL_SEND_ATTEMPTS',
  'MAIL_SEND_CONCURRENCY',
  'MAIL_SEND_DEADLINE_MS',
  'OPS_ALERT_WEBHOOK_ENABLED',
  'OPS_ALERT_WEBHOOK_URL',
  'PUSH_DIRECT_CONCURRENCY',
  'PUSH_DIRECT_WAITER_CAP',
  'PUSH_DIRECT_WAIT_MS',
  'SCHEDULER_LOCK_HEARTBEAT_MS',
  'SCHEDULER_STALE_SECONDS',
  'SHUTDOWN_DRAIN_TIMEOUT_MS',
  'SHUTDOWN_GLOBAL_DEADLINE_MS',
  'MAIL_RATE_HASH_SECRET',
  'RESET_BACKUP_MAX_AGE_HOURS',
  'RESET_REQUIRE_FRESH_BACKUP',
  'RESTORE_EVIDENCE_BACKUP',
  'RESTORE_EVIDENCE_DB',
  'RESTORE_EVIDENCE_PG_URL',
  'SEED_LOG_GENERATED_PASSWORDS',
  'WHATSAPP_SENDER_NUMBER',
];

/** Adv5-backup P2-1: after a schema-changing publish, every
 *  pre-publish backup is restore-incompatible in-app (exact
 *  column-signature check) until the first nightly. Surface
 *  that window explicitly: no ready backup from the CURRENT
 *  build = warn the owner to take a manual encrypted backup
 *  and preview it now. Unknown current commit = no warning
 *  (cannot judge), never a false alarm. */
export function postDeployBackupWarning(
  rows: Array<{ status: string; appCommit: string }>,
  currentCommit: string,
): string | null {
  const cur = (currentCommit ?? '').trim();
  if (cur.length < 7) return null;
  const hasCurrent = rows.some((r) => {
    if (!['ready', 'local-only'].includes(r.status)) return false;
    const c = (r.appCommit ?? '').trim();
    return c.length >= 7 && (cur.startsWith(c) || c.startsWith(cur));
  });
  return hasCurrent
    ? null
    : 'مفيش نسخة احتياطية جاهزة من البناء الحالي — النسخ اللي قبل آخر نشر ممكن تكون غير متوافقة مع زر الاستعادة لو المخطط اتغير. اعمل نسخة يدوية مشفرة دلوقتي وعاينها قبل ما تعتمد عليها.';
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}
function isUniqueViolation(e: unknown): boolean {
  return (
    (e as { code?: string })?.code === '23505' ||
    String((e as Error)?.message ?? '').includes('duplicate key')
  );
}

@Injectable()
export class BackupService {
  private schemaReady: Promise<void> | null = null;
  // Phase6 Team C: shared per-actor budget across replicas (flag-gated).
  private limiter?: SharedLimiter;
  private deniedAuditAt = new Map<string, number>();
  /** Reliability7 P2-5: watchdog overlap guard (incl. the
   *  config-invalid/disabled paths that run before the DB lock). */
  private watchdogInFlight: Promise<string> | null = null;

  constructor(
    @InjectDataSource() private ds: DataSource,
    // Notify-extra P2-3: owner backup alerts also push (bell-only
    // could sit unseen). Optional for positional unit construction.
    @Optional() private push?: PushService,
  ) {}

  enabled(): boolean {
    // Same normalization as the boot gate: TRUE enables, a typo
    // throws naming the variable instead of silently disabling.
    return envBool(process.env, 'PLATFORM_BACKUP_ENABLED');
  }
  private assertEnabled(): void {
    if (!this.enabled()) {
      throw new ForbiddenException(
        'النسخ الاحتياطي مش مفعّل لسه — التفعيل بعد فحص الأمان',
      );
    }
  }
  private quotaBytes(): number {
    // Adv3 P2-1: invalid quota env throws naming the variable
    // (prod gate refuses boot) instead of silently restoring the
    // 500MB default or disabling the guard with an extra zero.
    return parseBackupQuotaBytes(process.env.BACKUP_DB_QUOTA_BYTES);
  }
  private appCommit(): string {
    return (
      process.env.RAILWAY_GIT_COMMIT_SHA ??
      process.env.BUILD_COMMIT_SHA ??
      process.env.GIT_COMMIT_SHA ??
      process.env.BACKUP_APP_COMMIT ??
      ''
    ).trim();
  }

  /** فرض الفهارس الجزئية وFK وRLS عند أول استخدام/إقلاع — لا مشغّل
   *  هجرات في مسار الإقلاع (درس rls.ts)، والهجرة SQL توثيق موازٍ. */
  ensureSchema(): Promise<void> {
    if (!this.schemaReady) {
      this.schemaReady = withEnsureAdvisoryLock(
        this.ds,
        'boot-ddl.ensure',
        async () => {
          const exists = await this.ds.query<RegclassRow[]>(
            `SELECT to_regclass('public.platform_backups') AS b,
                  to_regclass('public.platform_backup_chunks') AS c`,
          );
          if (!exists[0]?.b || !exists[0]?.c) {
            // دلتا صغيرة 2: لا صمت ولا تخبئة نتيجة سلبية — فشل صريح
            // (الـcatch تحت يصفّر schemaReady فيُعاد الفحص كل نداء)
            // حتى يعمل synchronize أو تُشغَّل هجرة platform-backup.sql.
            console.error(
              '[backup] platform_backups tables missing — run synchronize or migrations/platform-backup.sql; backup stays fail-closed',
            );
            throw new Error('backup-tables-missing');
          }
          await this.ds.query(
            `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_platform_backups_one_running"
             ON public.platform_backups ((1)) WHERE "status" = 'running'`,
          );
          await this.ds.query(
            `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_platform_backups_nightly_date"
             ON public.platform_backups ("nightlyDateCairo")
             WHERE "kind" = 'nightly' AND "status" IN ('running', 'ready')`,
          );
          await this.ds.query(
            `DO $$ BEGIN
             IF NOT EXISTS (SELECT 1 FROM pg_constraint
                            WHERE conname = 'FK_platform_backup_chunks_backup') THEN
               ALTER TABLE public.platform_backup_chunks
                 ADD CONSTRAINT "FK_platform_backup_chunks_backup"
                 FOREIGN KEY ("backupId") REFERENCES public.platform_backups ("id")
                 ON DELETE CASCADE;
             END IF;
           END $$`,
          );
          // Same explicit deny posture as boot (src/rls.ts): ENABLE +
          // REVOKE PUBLIC/anon/authenticated + deny policy, via the
          // shared builder so this path can never drift narrower.
          await this.ds.query(
            buildRlsDenyPostureSql([
              'platform_backups',
              'platform_backup_chunks',
            ]),
          );
        },
      ).catch((e) => {
        this.schemaReady = null;
        throw e;
      });
    }
    return this.schemaReady;
  }

  // ---------- تدقيق (جدول audit_log القائم، أحداث backup.*) ----------
  private async auditInsert(
    actor: BackupActor,
    action: string,
    backupId: string | null,
    details: Record<string, unknown>,
    ip?: string,
    userAgent?: string,
  ): Promise<void> {
    await this.ds.query(
      `INSERT INTO audit_log ("actorId", "actorName", "actorRole", action,
         "resourceType", "resourceId", details)
       VALUES ($1, $2, $3, $4, 'platform_backup', $5, $6::jsonb)`,
      [
        actor.id,
        actor.label.slice(0, 200),
        actor.role ?? (actor.id ? null : 'system'),
        action,
        backupId,
        JSON.stringify({
          ...details,
          ...(ip ? { ip } : {}),
          ...(userAgent ? { userAgent: userAgent.slice(0, 200) } : {}),
        }),
      ],
    );
  }
  async audit(
    actor: BackupActor,
    action: string,
    backupId: string | null,
    details: Record<string, unknown>,
    ip?: string,
    userAgent?: string,
  ): Promise<void> {
    try {
      await this.auditInsert(actor, action, backupId, details, ip, userAgent);
    } catch (e) {
      console.error(
        '[backup] audit write failed:',
        redactLogString((e as Error).message),
      );
    }
  }
  /** D-BK3: تدقيق فشل-مغلق — إن تعذّرت كتابته لا يخرج التنزيل. */
  async auditStrict(
    actor: BackupActor,
    action: string,
    backupId: string | null,
    details: Record<string, unknown>,
    ip?: string,
    userAgent?: string,
  ): Promise<void> {
    try {
      await this.auditInsert(actor, action, backupId, details, ip, userAgent);
    } catch (e) {
      console.error(
        '[backup] strict audit write failed:',
        redactLogString((e as Error).message),
      );
      throw new HttpException(
        'تعذّر تسجيل التدقيق — التنزيل اتوقف حمايةً للبيانات',
        500,
      );
    }
  }

  /** محاولة مرفوضة — تدقيق بمعدل مقيد (مرة/دقيقة/فاعل) ضد الإغراق. */
  async auditAccessDenied(
    actor: BackupActor,
    path: string,
    ip?: string,
  ): Promise<void> {
    const key = actor.id ?? ip ?? 'anon';
    const now = Date.now();
    if (now - (this.deniedAuditAt.get(key) ?? 0) < 60_000) return;
    this.deniedAuditAt.set(key, now);
    await this.audit(actor, 'backup.access_denied', null, { path }, ip);
  }

  private async checkRate(
    actor: BackupActor,
    action: string,
    limitPerHour: number,
  ): Promise<void> {
    this.limiter ??= sharedLimiter();
    const key = `backup:${action}:${actor.id ?? 'system'}`;
    if (!(await this.limiter.reserve(key, limitPerHour, 3_600_000))) {
      throw new HttpException(
        'طلبات كتير في وقت قصير — استنى شوية وحاول تاني',
        429,
      );
    }
  }

  // ---------- حصة ----------
  private async dbBytes(): Promise<number> {
    const rows = await this.ds.query<BytesRow[]>(
      'SELECT pg_database_size(current_database())::bigint AS bytes',
    );
    return Number(rows[0]?.bytes ?? 0);
  }
  private async backupsBytes(): Promise<number> {
    const rows = await this.ds.query<BytesRow[]>(
      `SELECT COALESCE(SUM("sizeBytes"), 0)::bigint AS bytes
         FROM platform_backups WHERE status IN ('ready', 'local-only')`,
    );
    return Number(rows[0]?.bytes ?? 0);
  }

  // ---------- منظّف العالق + تنظيف failed القديمة ----------
  async reapStale(): Promise<number> {
    await this.ensureSchema();
    const stale = await this.ds.query<StaleRow[]>(
      `SELECT id, kind FROM platform_backups
        WHERE status = 'running'
          AND COALESCE("heartbeatAt", "createdAt") < now() - ($1 || ' milliseconds')::interval`,
      [String(STALE_RUNNING_MS)],
    );
    let reaped = 0;
    for (const row of stale) {
      const done = await this.ds.transaction(async (em) => {
        const upd = await em.query<IdRow[]>(
          `UPDATE platform_backups
              SET status = 'failed', error = 'انقطع الإنشاء', "finishedAt" = now()
            WHERE id = $1 AND status = 'running'
              AND COALESCE("heartbeatAt", "createdAt") < now() - ($2 || ' milliseconds')::interval
            RETURNING id`,
          [row.id, String(STALE_RUNNING_MS)],
        );
        if (!returningRows(upd).length) return false;
        await em.query(
          'DELETE FROM platform_backup_chunks WHERE "backupId" = $1',
          [row.id],
        );
        return true;
      });
      if (done) {
        reaped++;
        await this.audit(
          { id: null, label: 'system' },
          'backup.failed',
          row.id,
          { kind: row.kind, reason: 'stale-running-reaped' },
        );
      }
    }
    // Orphan chunks on failed rows (adversarial audit 2): a failed
    // backup is never downloadable/restorable, so its chunks are
    // dead bytes against the DB quota — delete them for EVERY
    // failed row, not only reaped ones. Then failed rows older
    // than 30 days are cleaned (audit rows remain).
    await this.ds
      .transaction(async (em) => {
        await em.query(
          `DELETE FROM platform_backup_chunks
            WHERE "backupId" IN (SELECT id FROM platform_backups
                                  WHERE status = 'failed')`,
        );
        await em.query(
          `DELETE FROM platform_backups
          WHERE status = 'failed' AND "createdAt" < now() - ($1 || ' days')::interval`,
          [String(FAILED_KEEP_DAYS)],
        );
      })
      .catch((e) => {
        console.error(
          '[backup] failed-row chunk cleanup failed:',
          redactLogString((e as Error).message),
        );
      });
    return reaped;
  }

  // ---------- إنشاء ----------
  /** Complete-backup create/download/delete: Platform Owner
   *  identity only (the guard sets role='owner' solely for admin
   *  + owner email; restore's safety backup passes the same).
   *  A granted delegate or another admin is refused here too, so
   *  no future caller can reopen exfiltration by skipping the
   *  guard. Nightly automation uses the private create(). */
  private assertBackupOwner(actor: BackupActor): void {
    if (actor?.role !== 'owner') {
      throw new ForbiddenException(
        'إنشاء أو تنزيل أو حذف نسخة كاملة لمالك المنصة بس',
      );
    }
  }

  async createManual(
    actor: BackupActor,
    ip?: string,
    ua?: string,
  ): Promise<BackupRow> {
    this.assertBackupOwner(actor);
    this.assertEnabled();
    await this.checkRate(actor, 'create', 10);
    return this.create('manual', actor, 1, null, ip, ua);
  }

  /** Pre-restore safety backup (adv3 P1-3/P2-9): kind='safety' so
   *  retention can cap it separately from owner manuals; exempt
   *  from the manual create rate limit (a restore must not be
   *  blocked because the owner made manuals this hour); offsite
   *  export DEFERRED until after the restore so B2 latency/outage
   *  is outside the write-gate window and cannot block the
   *  restore; quota refusal first prunes oldest safety/manual
   *  copies (never the restore target, never the newest usable
   *  nightly/manual) instead of making restore impossible on a
   *  near-full DB. */
  async createSafetyBackup(
    actor: BackupActor,
    ip?: string,
    ua?: string,
    excludeFromPruneId?: string,
    gate?: {
      deadlineMs?: number | null;
      shouldAbort?: () => boolean;
    },
  ): Promise<BackupRow> {
    this.assertBackupOwner(actor);
    this.assertEnabled();
    return this.create('safety', actor, 1, null, ip, ua, {
      deferOffsite: true,
      quotaEmergency: true,
      excludeFromPruneId,
      deadlineMs: gate?.deadlineMs ?? null,
      shouldAbort: gate?.shouldAbort,
    });
  }

  private async create(
    kind: 'manual' | 'nightly' | 'safety',
    actor: BackupActor,
    attemptNo: number,
    nightlyDate: string | null,
    ip?: string,
    ua?: string,
    opts: {
      deferOffsite?: boolean;
      quotaEmergency?: boolean;
      excludeFromPruneId?: string;
      /** Adv4 P1-3: hard wall-clock cap for the build (restore
       *  gate share); owner cancel interrupts via shouldAbort. */
      deadlineMs?: number | null;
      shouldAbort?: () => boolean;
    } = {},
  ): Promise<BackupRow> {
    if (opts.deadlineMs != null && Date.now() >= opts.deadlineMs) {
      const e = new HttpException(
        'نسخة الأمان عدّت حصتها من مهلة بوابة الكتابة قبل ما تبدأ',
        503,
      );
      (e as { code?: string }).code = 'restore-gate-deadline-exceeded';
      throw e;
    }
    await this.ensureSchema();
    await this.reapStale();
    // Encryption key resolution is fail-closed BEFORE any row/chunk:
    // required mode without a valid key creates nothing at all; a
    // configured-but-invalid key also stops (never silently fall
    // back to plaintext). No key + not required = legacy plaintext
    // (local/dev only; production must set BACKUP_ENCRYPTION_REQUIRED).
    let encryptionKey: Buffer | null;
    try {
      // Validate the decrypt-only OLD key too: an invalid OLD must
      // fail loud now, not at restore time. Encryption always uses
      // the current key only.
      encryptionKey = loadBackupKeysFromEnv(process.env, {
        required: encryptionRequiredFromEnv(process.env),
      }).current;
    } catch (e) {
      const reason = (e as Error).message.split(':')[0];
      await this.audit(actor, 'backup.failed', null, { kind, reason }, ip, ua);
      throw new HttpException(
        reason === 'backup-env-invalid'
          ? 'قيمة متغير تشغيل النسخ غلط — لازم تكون true أو false بالظبط (راجع BACKUP_ENCRYPTION_REQUIRED في Railway) والنسخة اتوقفت بدل ما تطلع من غير حماية'
          : reason === 'backup-encryption-key-invalid'
            ? 'صيغة مفتاح تشفير النسخ غلط — النسخة اتوقفت بدل ما تطلع من غير تشفير. المفتاح لازم يكون 44 حرف base64 بينتهي بـ = أو 64 حرف hex (كلمة السر العادية مرفوضة)؛ ولّده بـ openssl rand -base64 32 واحفظه عندك قبل ما تلصقه في Railway'
            : 'مفتاح تشفير النسخ الاحتياطية مش مضبوط — النسخة اتوقفت بدل ما تطلع من غير تشفير',
        500,
      );
    }
    const commit = this.appCommit();
    if (!commit) {
      await this.audit(
        actor,
        'backup.failed',
        null,
        { kind, reason: 'app-commit-missing' },
        ip,
        ua,
      );
      throw new HttpException(
        'إصدار التطبيق مش معروف — النسخة اتوقفت بدل ما تطلع مجهولة الإصدار',
        500,
      );
    }
    // فحص الحصة المسبق المانع — الرفض لا يحذف أي أقدم ولا ينقص السبع.
    // الاستثناء الوحيد نسخة أمان الاستعادة (adv3 P2-9): تقليم
    // أقدم safety/manual تحت، بلا لمس هدف الاستعادة أو أحدث نسخة.
    let [dbBytes, backupsBytes] = await Promise.all([
      this.dbBytes(),
      this.backupsBytes(),
    ]);
    const lastReady = await this.ds.query<SizeBytesRow[]>(
      `SELECT "sizeBytes" FROM platform_backups
        WHERE status IN ('ready', 'local-only')
        ORDER BY "createdAt" DESC LIMIT 1`,
    );
    let verdict = quotaVerdict({
      dbBytes,
      quotaBytes: this.quotaBytes(),
      backupsBytes,
      lastReadyBytes: lastReady.length ? Number(lastReady[0].sizeBytes) : null,
    });
    if (verdict.refuse && opts.quotaEmergency) {
      // Adv4 P2-10: prune ONE copy at a time and re-check the
      // quota after each — the old batch deleted every safety
      // but the newest and every manual but 3 even when freeing
      // one copy was enough.
      for (let guard = 0; verdict.refuse && guard < 50; guard++) {
        const pruned = await this.pruneForSafetyQuota(
          opts.excludeFromPruneId,
          1,
        );
        if (!pruned.length) break;
        [dbBytes, backupsBytes] = await Promise.all([
          this.dbBytes(),
          this.backupsBytes(),
        ]);
        verdict = quotaVerdict({
          dbBytes,
          quotaBytes: this.quotaBytes(),
          backupsBytes,
          lastReadyBytes: lastReady.length
            ? Number(lastReady[0].sizeBytes)
            : null,
        });
      }
    }
    if (verdict.refuse) {
      const id = randomUUID();
      const now = new Date();
      // صف failed ظاهر بسبب الحصة (لا يحجز الليلة ولا قفل الإنشاء).
      await this.ds.query(
        `INSERT INTO platform_backups (id, kind, status, "nightlyDateCairo",
           "createdBy", "fileName", "appCommit", error, "attemptNo", "finishedAt")
         VALUES ($1, $2, 'failed', $3, $4, $5, $6, $7, $8, now())`,
        [
          id,
          kind,
          nightlyDate,
          actor.id,
          backupFileName(kind, now, id),
          commit,
          'مساحة القاعدة قربت تمتلئ — النسخة اترفضت حمايةً للتطبيق',
          attemptNo,
        ],
      );
      await this.audit(
        actor,
        'backup.failed',
        id,
        {
          kind,
          reason: 'quota-refused',
          dbRatio: Number(verdict.dbRatio.toFixed(3)),
        },
        ip,
        ua,
      );
      await this.notifyOwnerQuota();
      throw new HttpException(
        'مساحة القاعدة قربت تمتلئ — النسخة اترفضت حمايةً للتطبيق. نزّل نسخ قديمة واحذفها يدويًا الأول',
        507,
      );
    }

    const id = randomUUID();
    const lease = randomUUID();
    const startedAt = new Date();
    const fileName =
      backupFileName(kind, startedAt, id) + (encryptionKey ? '.enc' : '');
    try {
      await this.ds.query(
        `INSERT INTO platform_backups (id, kind, status, "nightlyDateCairo",
           "createdBy", "fileName", "appCommit", "attemptNo", "heartbeatAt", "leaseToken")
         VALUES ($1, $2, 'running', $3, $4, $5, $6, $7, now(), $8)`,
        [id, kind, nightlyDate, actor.id, fileName, commit, attemptNo, lease],
      );
    } catch (e) {
      if (isUniqueViolation(e)) {
        throw new ConflictException(
          'فيه نسخة احتياطية شغالة دلوقتي، استنى لما تخلص',
        );
      }
      throw e;
    }

    const heartbeat = setInterval(() => {
      this.ds
        .query(
          `UPDATE platform_backups SET "heartbeatAt" = now()
          WHERE id = $1 AND "leaseToken" = $2 AND status = 'running'`,
          [id, lease],
        )
        .catch(() => undefined);
    }, 20_000);
    const maxMs = Math.min(
      parseBackupMaxMinutes(process.env.BACKUP_MAX_MINUTES) * 60_000,
      opts.deadlineMs != null
        ? Math.max(1, opts.deadlineMs - Date.now())
        : Number.POSITIVE_INFINITY,
    );
    let offsiteRequiredFailed = false;
    try {
      // D-BK2: المهلة تضبط علم الإلغاء وتنتظر استقرار البناء
      // (تحرّر الـrunner/اللقطة) قبل وسم failed وحذف القطع تحت.
      const result = await runBackupBuild(
        (cancel) =>
          this.buildAndStore(
            id,
            lease,
            kind,
            commit,
            startedAt,
            cancel,
            encryptionKey,
            // Safety backup: pruning already freed what it could;
            // abort only at 98% of the soft quota so a near-full
            // DB does not make restore impossible (adv3 P2-9).
            opts.quotaEmergency ? 0.98 : QUOTA_ABORT_RATIO,
          ),
        maxMs,
        opts.shouldAbort,
      );
      // Adv4 P1-5: a deferred-offsite safety copy must not read
      // 'ready' while its required external copy does not exist
      // yet — process death before the deferred upload left a
      // fake-ready restore point with no offsite copy and no
      // retry path. It lands 'local-only' (usable, labelled,
      // watchdog-swept for upload) and promotes to ready only
      // when the upload verifies. No required offsite = ready
      // is honest as before.
      const deferNeedsOffsite =
        !!opts.deferOffsite &&
        parseBackupAutomationConfig(process.env).offsite.required;
      const upd = await this.ds.query<IdRow[]>(
        `UPDATE platform_backups
            SET status = $8, "finishedAt" = now(), "sizeBytes" = $3,
                sha256 = $4, "tablesCount" = $5, "rowsTotal" = $6,
                manifest = $7::jsonb, "leaseToken" = NULL,
                error = $9
          WHERE id = $1 AND "leaseToken" = $2 AND status = 'running'
          RETURNING id`,
        [
          id,
          lease,
          result.sizeBytes,
          result.sha256,
          result.tablesCount,
          result.rowsTotal,
          JSON.stringify(result.manifest),
          deferNeedsOffsite ? 'local-only' : 'ready',
          deferNeedsOffsite
            ? 'نسخة أمان محلية فقط لحد ما الرفع الخارجي الإلزامي ينجح — سليمة وقابلة للاستعادة الطارئة، ولسه مفيش نسخة خارجية منها'
            : null,
        ],
      );
      if (!returningRows(upd).length) throw new Error('lease-lost');
      await this.audit(
        actor,
        'backup.created',
        id,
        {
          kind,
          sizeBytes: result.sizeBytes,
          sha256: result.sha256,
          tablesCount: result.tablesCount,
          rowsTotal: result.rowsTotal,
          encrypted: !!encryptionKey,
          ...(encryptionKey ? { keyId: keyFingerprint(encryptionKey) } : {}),
        },
        ip,
        ua,
      );
      console.log(
        `[backup] created kind=${kind} size=${result.sizeBytes} sha256=${result.sha256.slice(0, 12)} encrypted=${!!encryptionKey}`,
      );
      // Offsite export runs for manual backups too: the owner's
      // manual backup is the activation proof, and a required
      // offsite copy must not wait for the nightly slot. Safety
      // backups defer it until after the restore (adv3 P1-3): B2
      // latency/outage stays outside the write-gate window.
      if (opts.deferOffsite) {
        await this.audit(actor, 'backup.offsite_deferred', id, { kind });
        return (await this.getRow(id))!;
      }
      const offsite = await this.executeOffsiteExport(
        id,
        fileName,
        result.sha256,
        result.sizeBytes,
        {
          encrypted: !!encryptionKey,
          keyId: encryptionKey ? keyFingerprint(encryptionKey) : null,
        },
      );
      // BACKUP_OFFSITE_REQUIRED actually requires (audit
      // 2026-12-21), but adv3 P1-4: a required-offsite failure must
      // NOT destroy the valid local copy — that turned B2 outage +
      // DB loss into total loss of the newest restore point. The
      // row becomes 'local-only': chunks kept, downloadable and
      // restorable by explicit owner action, clearly labelled NOT
      // offsite-verified, never counted as tonight's ready nightly
      // (the nightly tick retries the upload, then a fresh backup
      // next night), and the caller still gets an explicit error.
      if (offsiteRequiredFailure(offsite)) {
        offsiteRequiredFailed = true;
        await this.ds.query(
          `UPDATE platform_backups
              SET status = 'local-only', "finishedAt" = now(), error = $2
            WHERE id = $1 AND status = 'ready'`,
          [
            id,
            'الرفع الخارجي الإلزامي فشل — النسخة محلية فقط (سليمة وقابلة للاستعادة الطارئة، لكن مفيش نسخة خارجية منها)',
          ],
        );
        await this.audit(actor, 'backup.local_only', id, {
          kind,
          reason: 'offsite-required-failed',
          offsiteReason: offsite.reason ?? 'unknown',
        });
        await this.applyRetention().catch(() => undefined);
        throw new HttpException(
          'الرفع الخارجي الإلزامي للنسخة فشل — النسخة محفوظة محليًا بس (سليمة وقابلة للتنزيل والاستعادة الطارئة) ومفيش منها نسخة خارجية، راجع إعدادات التخزين الخارجي',
          502,
        );
      }
      await this.applyRetention();
      return (await this.getRow(id))!;
    } catch (e) {
      // Already handled + audited above (failed row, or local-only kept);
      // the generic handler must not audit a second failure.
      if (offsiteRequiredFailed) throw e;
      const reason = (e as Error).message || 'unknown';
      // حذف القطع الجزئية + failed — مشروط بالتسييج حتى لا نمس صفًا حصده المنظّف.
      await this.ds
        .transaction(async (em) => {
          const upd = await em.query<IdRow[]>(
            `UPDATE platform_backups
              SET status = 'failed', error = $3, "finishedAt" = now(), "leaseToken" = NULL
            WHERE id = $1 AND "leaseToken" = $2 AND status = 'running' RETURNING id`,
            [
              id,
              lease,
              reason === 'quota-abort'
                ? 'مساحة القاعدة وصلت حد الخطر أثناء الإنشاء — النسخة اتوقفت'
                : 'فشل إنشاء النسخة',
            ],
          );
          if (returningRows(upd).length) {
            await em.query(
              'DELETE FROM platform_backup_chunks WHERE "backupId" = $1',
              [id],
            );
          }
        })
        .catch(() => undefined);
      await this.audit(
        actor,
        'backup.failed',
        id,
        { kind, reason: reason.slice(0, 120) },
        ip,
        ua,
      );
      if (reason === 'quota-abort') await this.notifyOwnerQuota();
      if (e instanceof HttpException) throw e;
      // Adv4 P1-3: gate-cap timeout / owner cancel during the
      // safety build surface as coded 503s, not a generic 500.
      if (reason === 'restore-cancelled-by-owner') {
        const ex = new HttpException(
          'الاستعادة اتلغت بطلبك أثناء نسخة الأمان — البيانات زي ما هي',
          503,
        );
        (ex as { code?: string }).code = 'restore-cancelled-by-owner';
        throw ex;
      }
      if (reason === 'backup-timeout' && opts.deadlineMs != null) {
        const ex = new HttpException(
          'نسخة الأمان عدّت حصتها من مهلة بوابة الكتابة فاتوقفت',
          503,
        );
        (ex as { code?: string }).code = 'restore-gate-deadline-exceeded';
        throw ex;
      }
      throw new HttpException(
        'فشل إنشاء النسخة الاحتياطية — مفيش ملف ناقص اتقدّم كنسخة',
        500,
      );
    } finally {
      clearInterval(heartbeat);
    }
  }

  /** المساران داخل لقطة واحدة + ضغط وقطع وكتابة مسيّجة. */
  private async buildAndStore(
    id: string,
    lease: string,
    kind: string,
    commit: string,
    startedAt: Date,
    cancel: BackupCancel,
    encryptionKey: Buffer | null = null,
    quotaAbortRatio: number = QUOTA_ABORT_RATIO,
  ): Promise<{
    sizeBytes: number;
    sha256: string;
    tablesCount: number;
    rowsTotal: number;
    manifest: unknown;
  }> {
    const runner: QueryRunner = this.ds.createQueryRunner();
    await runner.connect();
    try {
      throwIfBackupCancelled(cancel);
      await runner.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const schema = await this.readSchema(runner, cancel);
      const tables: Array<Record<string, unknown>> = [];
      const settings: Record<string, unknown[]> = {};
      const media = new ExternalMediaCollector();
      let rowsTotal = 0;
      // المسار الأول: عدّ + بصمة كل جدول داخل اللقطة نفسها.
      for (const t of schema.tables) {
        throwIfBackupCancelled(cancel);
        const { count, hash, rows } = await this.scanTable(
          runner,
          t,
          PLATFORM_SETTINGS_TABLES.includes(t.name as string),
          cancel,
          media,
        );
        t.row_count = count;
        t.content_sha256 = hash;
        rowsTotal += count;
        tables.push(t);
        if (rows) settings[t.name as string] = rows;
      }
      const existing = await this.ds.query<ExistingBackupRow[]>(
        `SELECT "createdAt", kind, "sizeBytes", sha256 FROM platform_backups
          WHERE status = 'ready' ORDER BY "createdAt" DESC`,
        undefined,
        runner,
      );
      const manifest = {
        tables,
        tables_count: tables.length,
        rows_total: rowsTotal,
        excluded: EXCLUDED_TABLES.map((name) => ({
          name,
          reason: EXCLUDED_TABLE_REASONS[name] ?? 'excluded by design',
        })),
        sequences: schema.sequences,
        schema_objects: schema.objects,
        existing_backups: existing.map((r) => ({
          created_at_cairo: cairoIso(new Date(r.createdAt)),
          kind: r.kind,
          size_bytes: Number(r.sizeBytes),
          sha256: r.sha256,
        })),
        env_var_names_expected: ENV_VAR_NAMES_EXPECTED,
        encryption: encryptionKey
          ? {
              enabled: true,
              alg: 'aes-256-gcm',
              key_id: keyFingerprint(encryptionKey),
              note: 'الملف مشفّر AES-256-GCM؛ المفتاح خارج النسخة والقاعدة (BACKUP_ENCRYPTION_KEY أو ملف 0600) — من غيره الاستعادة مستحيلة',
            }
          : {
              enabled: false,
              note: 'نسخة غير مشفّرة (وضع قديم/محلي) — الإنتاج لازم BACKUP_ENCRYPTION_REQUIRED=true مع مفتاح منفصل',
            },
        external_media: media.inventory(),
        coverage_limits: [
          'قيم الأسرار ومتغيرات البيئة غير منسوخة — الأسماء فقط',
          'مخططا auth/storage الداخليان غير منسوخين — النطاق public',
          'الصور/الإيصالات في Supabase Storage (دلاء photos وphotos-private) ملفات خارج القاعدة: النسخة تحمل روابطها فقط لا محتواها، وجردها في external_media بالبيان؛ ما كان data URL داخل القاعدة منسوخ مع صفوفه',
          'جدولا تخزين النسخ مستثنيان من المحتوى (موثق في excluded) وصف تدقيق إنشاء هذه النسخة يُكتب بعد اكتمالها فليس داخلها',
          'حدود تغطية المخطط: materialized views وaggregate functions وقيود domains غير ملتقطة — لا شيء منها في التطبيق حاليًا، وإن أُضيف واحد وجب توسيع النسخ قبل الاعتماد عليها. سياسات RLS ملتقطة بنوعها permissive/restrictive وتُستعاد كما هي',
          'جدول بلا مفتاح أساسي تُحسب بصمته بترتيب ctid — تحقق الاستعادة قد يختلف ترتيبه؛ كل جداول التطبيق الحالية بمفاتيح أساسية',
          'أداة الاستعادة تقرأ الملف كله في الذاكرة؛ الاستعادة معاملة واحدة فأي فشل يتراجع بكل شيء وتبقى القاعدة الهدف فارغة قابلة لإعادة المحاولة',
        ],
      };
      const header = {
        format: 'diarb-negm-backup',
        format_version: BACKUP_FORMAT_VERSION,
        created_at_utc: startedAt.toISOString(),
        created_at_cairo: cairoIso(startedAt),
        kind,
        app_commit: commit,
        database: { schema: 'public', postgres_major: schema.pgMajor },
        manifest,
        platform_settings: settings,
      };

      // المسار الثاني: بثّ JSON مضغوطًا إلى قطع مسيّجة — قابل
      // للإلغاء فعليًا (D-BK2): quota-abort/lease-lost/مهلة توقف
      // المنتج والمستهلك معًا ويستقر البناء قبل تحرّر الـrunner.
      let seq = 0;
      const flushChunk = async (buf: Buffer) => {
        throwIfBackupCancelled(cancel);
        const ins = await this.ds.query<Array<{ seq: number }>>(
          `INSERT INTO platform_backup_chunks ("backupId", seq, data)
           SELECT $1, $2, $3
            WHERE EXISTS (SELECT 1 FROM platform_backups
                           WHERE id = $1 AND "leaseToken" = $4 AND status = 'running')
           RETURNING seq`,
          [id, seq, buf, lease],
        );
        if (!returningRows(ins).length) {
          cancel.aborted = true;
          cancel.reason = 'lease-lost';
          throw new Error('lease-lost');
        }
        seq++;
        // إجهاض الحصة أثناء الكتابة (90%) — لا تمتلئ قاعدة التطبيق بنسختها.
        if (seq % 4 === 0) {
          const ratio = (await this.dbBytes()) / this.quotaBytes();
          if (ratio >= quotaAbortRatio) {
            cancel.aborted = true;
            cancel.reason = 'quota-abort';
            throw new Error('quota-abort');
          }
        }
        throwIfBackupCancelled(cancel);
      };
      const headerJson = JSON.stringify(header);
      const streamed = await streamGzipToChunks({
        chunkBytes: CHUNK_BYTES,
        cancel,
        encryptionKey,
        encryptionContext: 'db-backup',
        flushChunk,
        produce: async (write) => {
          await write(`${headerJson.slice(0, -1)},"tables":{`);
          let firstTable = true;
          for (const t of tables) {
            throwIfBackupCancelled(cancel);
            const name = t.name as string;
            await write(`${firstTable ? '' : ','}${JSON.stringify(name)}:[`);
            firstTable = false;
            const verifyHash = createHash('sha256');
            let verifyCount = 0;
            let firstRow = true;
            await this.eachBatch(
              runner,
              t,
              async (rows) => {
                for (const row of rows) {
                  verifyHash.update(`${canonicalRow(row)}\n`);
                  verifyCount++;
                  await write(
                    `${firstRow ? '' : ','}${JSON.stringify(normalizedRow(row))}`,
                  );
                  firstRow = false;
                }
              },
              cancel,
            );
            await write(']');
            if (
              verifyCount !== t.row_count ||
              verifyHash.digest('hex') !== t.content_sha256
            ) {
              throw new Error(`verify-mismatch:${name}`);
            }
          }
          await write('}}');
        },
      });
      throwIfBackupCancelled(cancel);
      await runner.query('COMMIT');
      return {
        sizeBytes: streamed.sizeBytes,
        sha256: streamed.sha256,
        tablesCount: tables.length,
        rowsTotal,
        manifest,
      };
    } catch (e) {
      await runner.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      await runner.release();
    }
  }

  /** أعمدة تُقرأ نصًا كما هي في القاعدة: date/timestamp بلا منطقة
   *  يحوّلها سائق pg إلى Date بمنتصف ليل العملية المحلي (القاهرة)
   *  فتتزحزح يومًا عند الاستعادة — النص يمنع الفقد والزحزحة معًا.
   *  أداة الاستعادة تقرأ بالطريقة نفسها عند التحقق. */
  private selectList(table: Record<string, unknown>): string {
    const textTypes = new Set([
      'date',
      'timestamp without time zone',
      'time without time zone',
      'time with time zone',
      'interval',
    ]);
    const cols = table.columns as Array<{ name: string; type: string }>;
    return cols
      .map((c) =>
        textTypes.has(c.type)
          ? `${quoteIdent(c.name)}::text AS ${quoteIdent(c.name)}`
          : quoteIdent(c.name),
      )
      .join(', ');
  }

  private async eachBatch(
    runner: QueryRunner,
    table: Record<string, unknown>,
    fn: (rows: Array<Record<string, unknown>>) => Promise<void> | void,
    cancel?: BackupCancel,
  ): Promise<void> {
    const pk = table.primary_key as string[];
    // Capacity P2-2: keyset pagination instead of LIMIT/OFFSET —
    // deep OFFSET re-scanned every prior row per batch (O(n^2) on
    // large tables, twice: fingerprint + write passes). Single/
    // composite PK: tuple comparison on the last row's key; no PK:
    // ctid keyset (stable inside the REPEATABLE READ snapshot).
    // Row order and batch contents are identical to the OFFSET walk.
    let lastKey: unknown[] | null = null;
    for (;;) {
      throwIfBackupCancelled(cancel);
      let rows: Array<Record<string, unknown>>;
      if (!pk.length) {
        rows = await this.ds.query<Array<Record<string, unknown>>>(
          lastKey
            ? `SELECT ctid::text AS __dn_ctid, ${this.selectList(table)} FROM public.${quoteIdent(table.name as string)} WHERE ctid > $2::tid ORDER BY ctid LIMIT $1`
            : `SELECT ctid::text AS __dn_ctid, ${this.selectList(table)} FROM public.${quoteIdent(table.name as string)} ORDER BY ctid LIMIT $1`,
          lastKey ? [BATCH_ROWS, lastKey[0]] : [BATCH_ROWS],
          runner,
        );
      } else if (!lastKey) {
        rows = await this.ds.query<Array<Record<string, unknown>>>(
          `SELECT ${this.selectList(table)} FROM public.${quoteIdent(table.name as string)} ORDER BY ${pk.map(quoteIdent).join(', ')} LIMIT $1`,
          [BATCH_ROWS],
          runner,
        );
      } else {
        const cols = pk.map(quoteIdent).join(', ');
        const params = pk.map((_, i) => `$${i + 2}`).join(', ');
        const where =
          pk.length === 1 ? `${cols} > $2` : `(${cols}) > (${params})`;
        rows = await this.ds.query<Array<Record<string, unknown>>>(
          `SELECT ${this.selectList(table)} FROM public.${quoteIdent(table.name as string)} WHERE ${where} ORDER BY ${cols} LIMIT $1`,
          [BATCH_ROWS, ...lastKey],
          runner,
        );
      }
      if (!rows.length) break;
      const last = rows[rows.length - 1];
      lastKey = pk.length ? pk.map((c) => last[c]) : [last.__dn_ctid];
      // The ctid helper column must never reach the backup payload.
      if (!pk.length) for (const r of rows) delete r.__dn_ctid;
      await fn(rows);
      if (rows.length < BATCH_ROWS) break;
    }
  }

  private async scanTable(
    runner: QueryRunner,
    table: Record<string, unknown>,
    collect: boolean,
    cancel?: BackupCancel,
    media?: ExternalMediaCollector,
  ): Promise<{ count: number; hash: string; rows: unknown[] | null }> {
    const hash = createHash('sha256');
    let count = 0;
    const collected: unknown[] = [];
    await this.eachBatch(
      runner,
      table,
      (rows) => {
        for (const row of rows) {
          hash.update(`${canonicalRow(row)}\n`);
          media?.addValue(row);
          count++;
          if (collect) collected.push(normalizedRow(row));
        }
      },
      cancel,
    );
    return {
      count,
      hash: hash.digest('hex'),
      rows: collect ? collected : null,
    };
  }

  /** مخطط public كاملًا من الكتالوج داخل اللقطة. */
  private async readSchema(
    runner: QueryRunner,
    cancel?: BackupCancel,
  ): Promise<{
    pgMajor: number;
    tables: Array<Record<string, unknown>>;
    sequences: unknown[];
    objects: Record<string, unknown>;
  }> {
    const q = <T>(sql: string, params: unknown[] = []): Promise<T> =>
      this.ds.query<T>(sql, params, runner);
    const ver = await q<Array<{ v: number }>>(
      `SELECT current_setting('server_version_num')::int AS v`,
    );
    const pgMajor = Math.floor(Number(ver[0].v) / 10000);
    const tableRows = await q<SchemaTableRow[]>(
      `SELECT t.tablename AS name, t.rowsecurity,
              c.relforcerowsecurity AS forcerowsecurity
         FROM pg_tables t
         JOIN pg_class c ON c.relname = t.tablename
          AND c.relnamespace = 'public'::regnamespace
        WHERE t.schemaname = 'public' ORDER BY t.tablename`,
    );
    const tables: Array<Record<string, unknown>> = [];
    for (const tr of tableRows) {
      throwIfBackupCancelled(cancel);
      if (EXCLUDED_TABLES.includes(tr.name)) continue;
      const columns = await q<SchemaColumnRow[]>(
        `SELECT a.attname AS name,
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
           LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
          WHERE n.nspname = 'public' AND c.relname = $1
            AND a.attnum > 0 AND NOT a.attisdropped
          ORDER BY a.attnum`,
        [tr.name],
      );
      const pkRows = await q<NameRow[]>(
        `SELECT a.attname AS name
           FROM pg_index i
           JOIN pg_class c ON c.oid = i.indrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
           JOIN unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord) ON true
           JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum
          WHERE n.nspname = 'public' AND c.relname = $1 AND i.indisprimary
          ORDER BY k.ord`,
        [tr.name],
      );
      const constraints = await q<ConstraintRow[]>(
        `SELECT conname AS name,
                CASE contype WHEN 'f' THEN 'fk' WHEN 'u' THEN 'unique'
                     WHEN 'c' THEN 'check' WHEN 'x' THEN 'exclusion' END AS kind,
                pg_get_constraintdef(oid) AS definition
           FROM pg_constraint
          WHERE connamespace = 'public'::regnamespace
            AND conrelid = ('public.' || quote_ident($1))::regclass
            AND contype IN ('f', 'u', 'c', 'x')
          ORDER BY conname`,
        [tr.name],
      );
      const indexes = await q<IndexRow[]>(
        `SELECT indexname AS name, indexdef AS definition,
                EXISTS (SELECT 1 FROM pg_constraint cc
                         WHERE cc.conindid = (SELECT oid FROM pg_class
                                               WHERE relname = pg_indexes.indexname
                                                 AND relnamespace = 'public'::regnamespace))
                  AS constraint_backed
           FROM pg_indexes WHERE schemaname = 'public' AND tablename = $1
          ORDER BY indexname`,
        [tr.name],
      );
      // roles is name[]: cast to text[] so node-pg returns a JS array.
      // Raw, it arrives as the string "{anon,authenticated}" and restore
      // (which also accepts that legacy shape) cannot join it.
      const policies = await q<PolicyRow[]>(
        `SELECT policyname AS name, cmd, roles::text[] AS roles, qual, with_check,
                permissive
           FROM pg_policies WHERE schemaname = 'public' AND tablename = $1
          ORDER BY policyname`,
        [tr.name],
      );
      const triggers = await q<DefinitionRow[]>(
        `SELECT pg_get_triggerdef(t.oid) AS definition
           FROM pg_trigger t
           JOIN pg_class c ON c.oid = t.tgrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relname = $1 AND NOT t.tgisinternal
          ORDER BY t.tgname`,
        [tr.name],
      );
      tables.push({
        name: tr.name,
        columns,
        primary_key: pkRows.map((r) => r.name),
        constraints,
        indexes,
        rls: {
          enabled: !!tr.rowsecurity,
          force: !!tr.forcerowsecurity,
          policies,
        },
        triggers: triggers.map((r) => r.definition),
      });
    }
    // التسلسلات بعد تثبيت اللقطة: قيمها غير معاملية فتكون ≥ معرّفاتها.
    const seqRows = await q<SequenceRow[]>(
      `SELECT sequencename AS name, data_type::text AS data_type, start_value,
              increment_by AS increment, min_value AS minimum_value,
              max_value AS maximum_value, cache_size, cycle AS cycle_option
         FROM pg_sequences WHERE schemaname = 'public'
        ORDER BY sequencename`,
    );
    const sequences: unknown[] = [];
    for (const s of seqRows) {
      const val = await q<SequenceValueRow[]>(
        `SELECT last_value::text AS last_value, is_called FROM public.${quoteIdent(s.name)}`,
      );
      const owned = await q<SequenceOwnedRow[]>(
        `SELECT c.relname || '.' || a.attname AS owned_by, d.deptype
           FROM pg_depend d
           JOIN pg_class seq ON seq.oid = d.objid AND seq.relkind = 'S'
           JOIN pg_namespace n ON n.oid = seq.relnamespace AND n.nspname = 'public'
           JOIN pg_class c ON c.oid = d.refobjid
           JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = d.refobjsubid
          WHERE seq.relname = $1 AND d.deptype IN ('a', 'i') LIMIT 1`,
        [s.name],
      );
      sequences.push({
        name: s.name,
        last_value: val[0]?.last_value ?? null,
        is_called: !!val[0]?.is_called,
        owned_by: owned[0]?.owned_by ?? null,
        // 'i' = identity داخلي (يُنشأ مع الجدول)، 'a' = serial/default
        owned_kind:
          owned[0]?.deptype === 'i'
            ? 'identity'
            : owned[0]?.deptype === 'a'
              ? 'serial'
              : null,
        definition: {
          data_type: s.data_type,
          start_value: String(s.start_value),
          increment: String(s.increment),
          minimum_value: String(s.minimum_value),
          maximum_value: String(s.maximum_value),
          cache_size: String(s.cache_size),
          cycle: s.cycle_option === true || s.cycle_option === 'YES',
        },
      });
    }
    const extensions = await q<ExtensionRow[]>(
      `SELECT extname AS name, extversion AS version FROM pg_extension ORDER BY extname`,
    );
    const enums = await q<EnumRow[]>(
      `SELECT t.typname AS name,
              array_agg(e.enumlabel ORDER BY e.enumsortorder)::text[] AS labels
         FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid
         JOIN pg_namespace n ON n.oid = t.typnamespace
        WHERE n.nspname = 'public' GROUP BY t.typname ORDER BY t.typname`,
    );
    const domains = await q<DomainRow[]>(
      `SELECT t.typname AS name, format_type(t.typbasetype, t.typtypmod) AS base_type,
              t.typnotnull AS not_null, pg_get_expr(t.typdefaultbin, 0) AS "default"
         FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
        WHERE n.nspname = 'public' AND t.typtype = 'd' ORDER BY t.typname`,
    );
    const functions = await q<DefinitionRow[]>(
      `SELECT pg_get_functiondef(p.oid) AS definition
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.prokind IN ('f', 'p')
          AND NOT EXISTS (SELECT 1 FROM pg_depend d
                           WHERE d.objid = p.oid AND d.deptype = 'e')
        ORDER BY p.proname`,
    );
    const views = await q<ViewRow[]>(
      `SELECT viewname AS name, definition FROM pg_views
        WHERE schemaname = 'public' ORDER BY viewname`,
    );
    const grants = await q<GrantRow[]>(
      `SELECT table_name AS "table", grantee, privilege_type AS privilege
         FROM information_schema.table_privileges
        WHERE table_schema = 'public' ORDER BY table_name, grantee, privilege_type`,
    );
    return {
      pgMajor,
      tables,
      sequences,
      objects: {
        extensions,
        enums,
        domains,
        functions: functions.map((r) => r.definition),
        views,
        grants,
      },
    };
  }

  // ---------- احتفاظ ----------
  /** Adv7-backup P2-9 + Adv8-backup P1-2/P2-1: offsite (B2)
   *  deletion is an UNAPPROVED exception kept safe by default
   *  (see offsiteDeleteDecision): no B2 object is deleted
   *  unless the owner explicitly enabled
   *  BACKUP_OFFSITE_DELETE_ENABLED after Hassan/Ahmed approval
   *  AND this is an explicit manual owner delete. Retention /
   *  quota-prune never delete offsite. Every outcome is
   *  audited + returned, never silent. When a delete IS
   *  allowed, each key is HEAD-verified present before and
   *  absent after (S3 DELETE of a missing key succeeds
   *  silently — a changed prefix must not produce a false
   *  'deleted'); deletedObjects counts only keys proven
   *  present-then-absent, a partial failure reports the real
   *  count with status 'delete-partial', and keys that were
   *  already absent are named in the audit (possible prefix/
   *  destination drift — the real copy may live elsewhere). */
  private async deleteOffsiteCopy(
    row: BackupRow,
    reason: string,
  ): Promise<{ status: string; deletedObjects: number }> {
    const cfg = parseBackupAutomationConfig(process.env);
    const decision = offsiteDeleteDecision(reason, {
      offsiteEnabled: cfg.offsite.enabled,
      configErrors: cfg.errors.length,
      deleteEnabled: cfg.offsite.deleteEnabled,
    });
    if (!decision.allowed) {
      if (decision.status !== 'offsite-disabled') {
        await this.audit(
          { id: null, label: 'system' },
          'backup.offsite_delete_skipped',
          row.id,
          { reason, status: decision.status },
        ).catch(() => undefined);
      }
      return { status: decision.status, deletedObjects: 0 };
    }
    let deletedObjects = 0;
    const alreadyAbsent: string[] = [];
    try {
      const uploader = new OffsiteUploader(
        parseOffsiteDestination(process.env),
      );
      const keys = offsiteObjectKeysForBackup(row.fileName, cfg.offsite.prefix);
      for (const key of keys) {
        if (!(await uploader.headObjectExists(key))) {
          alreadyAbsent.push(key);
          continue;
        }
        await uploader.deleteObject(key);
        if (await uploader.headObjectExists(key)) {
          throw new Error('offsite-delete-unverified:still-present');
        }
        deletedObjects++;
      }
      await this.audit(
        { id: null, label: 'system' },
        'backup.offsite_deleted',
        row.id,
        { reason, deletedObjects, alreadyAbsent },
      );
      return {
        status: alreadyAbsent.length ? 'deleted-partially-absent' : 'deleted',
        deletedObjects,
      };
    } catch (e) {
      const code = (e as Error).message.split(':').slice(0, 2).join(':');
      await this.audit(
        { id: null, label: 'system' },
        'backup.offsite_delete_failed',
        row.id,
        { reason, code, deletedObjects, alreadyAbsent },
      ).catch(() => undefined);
      return {
        status: deletedObjects > 0 ? 'delete-partial' : 'delete-failed',
        deletedObjects,
      };
    }
  }

  /** Delete one backup row + chunks, audited. Shared by retention
   *  and the safety-quota emergency prune. */
  private async deleteBackupRow(id: string, reason: string): Promise<boolean> {
    const row = await this.getRow(id);
    if (!row || row.status === 'running') return false;
    // Adv4 P2-10: re-check state INSIDE the transaction under a
    // row lock — the pre-check raced a download/export/running
    // transition that started after getRow.
    const deleted = await this.ds.transaction(async (em) => {
      const locked = await em.query<Array<{ status: string }>>(
        'SELECT status FROM platform_backups WHERE id = $1 FOR UPDATE',
        [id],
      );
      if (!locked.length || locked[0].status === 'running') return false;
      await em.query(
        'DELETE FROM platform_backup_chunks WHERE "backupId" = $1',
        [id],
      );
      const del = await em.query<IdRow[]>(
        "DELETE FROM platform_backups WHERE id = $1 AND status <> 'running' RETURNING id",
        [id],
      );
      return returningRows(del).length > 0;
    });
    if (!deleted) return false;
    const offsite = await this.deleteOffsiteCopy(row, reason);
    await this.audit({ id: null, label: 'system' }, 'backup.deleted', id, {
      kind: row.kind,
      reason,
      createdAt: row.createdAt,
      sizeBytes: Number(row.sizeBytes ?? 0),
      offsiteDelete: offsite.status,
      offsiteDeletedObjects: offsite.deletedObjects,
    });
    return true;
  }

  /** Adv3 P2-9 emergency prune before a restore safety backup:
   *  oldest safety copies first (keep newest 1), then oldest
   *  manuals (keep newest 3). Never the restore target, never a
   *  nightly, never the newest usable copy of any kind. Returns
   *  pruned ids; the caller re-checks quota afterwards. */
  async pruneForSafetyQuota(
    excludeId?: string,
    limit = Number.POSITIVE_INFINITY,
  ): Promise<string[]> {
    const rows = await this.ds.query<Array<{ id: string; kind: string }>>(
      `SELECT id, kind FROM platform_backups
        WHERE status IN ('ready', 'local-only')
          AND kind IN ('safety', 'manual')
        ORDER BY "createdAt" ASC`,
    );
    const byKind = (k: string) => rows.filter((r) => r.kind === k);
    const keep = new Set<string>();
    for (const [k, n] of [
      ['safety', 1],
      ['manual', 3],
    ] as const) {
      byKind(k)
        .slice(-n)
        .forEach((r) => keep.add(r.id));
    }
    if (excludeId) keep.add(excludeId);
    // Oldest safety first, then oldest manual (rows are ASC);
    // adv4 P2-10 the caller passes limit=1 and re-checks quota
    // between deletions instead of batch-pruning everything.
    const candidates = [
      ...rows.filter((r) => r.kind === 'safety'),
      ...rows.filter((r) => r.kind === 'manual'),
    ].filter((r) => !keep.has(r.id));
    const pruned: string[] = [];
    for (const r of candidates) {
      if (pruned.length >= limit) break;
      if (await this.deleteBackupRow(r.id, 'quota-emergency-prune'))
        pruned.push(r.id);
    }
    return pruned;
  }

  async applyRetention(): Promise<string[]> {
    const usable = await this.ds.query<RetentionRow[]>(
      `SELECT id, kind, status, "nightlyDateCairo", "createdAt"
         FROM platform_backups
        WHERE status IN ('ready', 'local-only')
        ORDER BY "createdAt" DESC`,
    );
    // Query order is createdAt DESC = newest first for every kind.
    const nightlies = usable.filter((r) => r.kind === 'nightly');
    // Tiered GFS retention is OFF by default: legacy keep-7 over
    // USABLE nightlies (ready + local-only, adv3 P1-4 — a B2 outage
    // must not accumulate local copies without bound, and the
    // newest usable nightly always survives). When the owner
    // enables tiers, weekly/monthly anchors survive too (more
    // in-DB bytes — quota guard still refuses creation first);
    // local-only nightlies beyond keep-7 still prune.
    const cfg = parseBackupAutomationConfig(process.env);
    const readyNightlies = nightlies.filter((r) => r.status === 'ready');
    const nightlyVictims =
      cfg.retention.tiersEnabled && !cfg.errors.length
        ? [
            ...tieredRetentionPlan(readyNightlies, cfg.retention).victims,
            ...retentionVictims(
              nightlies.filter((r) => r.status === 'local-only'),
            ),
          ]
        : retentionVictims(nightlies);
    // Adv3 P2-9 caps: safety copies keep newest 3, owner manuals
    // keep newest 20 (documented in the panel) — unbounded manual/
    // safety accumulation used to choke quota and block restore.
    const capVictims = (kind: string, keepN: number) =>
      usable
        .filter((r) => r.kind === kind)
        .slice(keepN)
        .map((r) => r.id);
    const victims = [
      ...new Set([
        ...nightlyVictims,
        ...capVictims('safety', 3),
        ...capVictims('manual', 20),
      ]),
    ];
    const deleted: string[] = [];
    for (const id of victims) {
      if (
        await this.deleteBackupRow(
          id,
          cfg.retention.tiersEnabled && !cfg.errors.length
            ? 'retention-tiered'
            : 'retention',
        )
      )
        deleted.push(id);
    }
    return deleted;
  }

  // ---------- قائمة/حذف/تنزيل ----------
  async getRow(id: string): Promise<BackupRow | null> {
    // معرّف غير UUID = غير موجود (404) لا كاست Postgres يطلع 500.
    if (!UUID_RE.test(id)) return null;
    const rows = await this.ds.query<BackupRow[]>(
      `SELECT id, kind, status, "nightlyDateCairo", "createdAt", "finishedAt",
              "createdBy", "fileName", "sizeBytes", sha256, "formatVersion",
              "appCommit", "tablesCount", "rowsTotal", error, "attemptNo"
         FROM platform_backups WHERE id = $1`,
      [id],
    );
    return rows[0] ?? null;
  }

  /** Stored manifest of one backup (restore watermark check). */
  async getManifest(
    id: string,
  ): Promise<{ tables?: Array<Record<string, unknown>> } | null> {
    if (!UUID_RE.test(id)) return null;
    const rows = await this.ds.query<
      Array<{ manifest: { tables?: Array<Record<string, unknown>> } | null }>
    >(`SELECT manifest FROM platform_backups WHERE id = $1`, [id]);
    return rows[0]?.manifest ?? null;
  }

  async list(): Promise<Record<string, unknown>> {
    this.assertEnabled();
    await this.ensureSchema();
    // Adversarial audit2 (2026-12-21): this GET metadata read used
    // to reapStale() — a read that marked backups failed, deleted
    // their chunks and pruned old failed rows. Reads never mutate:
    // reaping stays on the write paths (create + nightly tick),
    // where a stale 'running' row is actually in the way.
    const rows: BackupRow[] = await this.ds.query<BackupRow[]>(
      `SELECT id, kind, status, "nightlyDateCairo", "createdAt", "finishedAt",
              "createdBy", "fileName", "sizeBytes", sha256, "formatVersion",
              "appCommit", "tablesCount", "rowsTotal", error, "attemptNo"
         FROM platform_backups
        WHERE status IN ('ready', 'local-only', 'running')
           OR id IN (SELECT id FROM platform_backups WHERE status = 'failed'
                      ORDER BY "createdAt" DESC LIMIT 50)
        ORDER BY "createdAt" DESC`,
    );
    const [dbBytes, backupsBytes] = await Promise.all([
      this.dbBytes(),
      this.backupsBytes(),
    ]);
    const quota = this.quotaBytes();
    const verdict = quotaVerdict({
      dbBytes,
      quotaBytes: quota,
      backupsBytes,
      lastReadyBytes: null,
    });
    const today = cairoParts(new Date());
    const tonightReady = rows.some(
      (r) =>
        r.kind === 'nightly' &&
        r.status === 'ready' &&
        nightlyDateKey(r.nightlyDateCairo) === today.date,
    );
    const tonightFailed = rows.filter(
      (r) =>
        r.kind === 'nightly' &&
        r.status === 'failed' &&
        nightlyDateKey(r.nightlyDateCairo) === today.date,
    );
    const automation = backupAutomationStatus(process.env);
    const postDeployWarning = postDeployBackupWarning(rows, this.appCommit());
    const auditChain = await auditChainVerificationStatus(this.ds);
    const alert =
      auditChain.status === 'broken'
        ? 'سلسلة سجل التدقيق مكسورة — راجع حالة التحقق فورًا'
        : auditChain.stale
          ? 'حالة تحقق سلسلة سجل التدقيق قديمة أو غير معروفة — التحقق الدوري مش شغال أو متأخر، راجع حالة التحقق'
          : automation.configErrors.length
            ? `إعدادات النسخ الاحتياطي مش مضبوطة (${automation.configErrors.join(', ')}) — النسخ/الرفع الخارجي واقف حمايةً للبيانات لحد ما تتظبط`
            : rows.some((r) => r.status === 'local-only')
              ? 'فيه نسخة محلية فقط — الرفع الخارجي الإلزامي فشل فمفيش منها نسخة بره السيرفر؛ النسخة سليمة وقابلة للتنزيل والاستعادة الطارئة، راجع التخزين الخارجي'
              : postDeployWarning
                ? postDeployWarning
                : !tonightReady && today.hour >= NIGHTLY_ALERT_HOUR_CAIRO
                  ? 'مفيش نسخة ليلية جاهزة لليوم — راجع سبب الفشل تحت أو اعمل نسخة يدوية دلوقتي'
                  : verdict.warn
                    ? 'مساحة القاعدة قربت من حد الخطر — نزّل نسخة واحفظها عندك، واحذف يدويات قديمة لو لزم'
                    : null;
    return {
      enabled: true,
      backups: rows.map((r) => ({
        ...r,
        sizeBytes: Number(r.sizeBytes),
        rowsTotal: Number(r.rowsTotal),
        createdAtCairo: cairoIso(new Date(r.createdAt)),
        nightlyDateCairo: nightlyDateKey(r.nightlyDateCairo),
      })),
      totals: {
        backupsBytes,
        dbBytes,
        quotaBytes: quota,
        dbPercent: Math.round((dbBytes / quota) * 1000) / 10,
        quotaWarn: verdict.warn,
      },
      alert,
      postDeployBackup: {
        currentCommit: this.appCommit() || null,
        warning: postDeployWarning,
      },
      tonightFailedCount: tonightFailed.length,
      automation,
      auditChain,
      coverageNote:
        'النسخة تشمل كل جداول قاعدة البيانات وإعدادات المنصة. الصور/الإيصالات المحفوظة كملفات في التخزين الخارجي مش داخل النسخة — روابطها بس اللي منسوخة. الاحتفاظ: آخر 7 ليلية، آخر 20 يدوية، آخر 3 نسخ أمان استعادة.',
    };
  }

  async remove(
    actor: BackupActor,
    id: string,
    ip?: string,
    ua?: string,
  ): Promise<{
    deleted: true;
    offsiteDelete: string;
    offsiteDeletedObjects: number;
  }> {
    this.assertBackupOwner(actor);
    this.assertEnabled();
    await this.ensureSchema();
    const row = await this.getRow(id);
    if (!row) throw new NotFoundException('النسخة دي مش موجودة');
    if (row.status === 'running') {
      throw new ConflictException('النسخة دي شغالة دلوقتي — استنى لما تخلص');
    }
    // Adv4 P2-10: same in-transaction re-check as deleteBackupRow.
    const deleted = await this.ds.transaction(async (em) => {
      const locked = await em.query<Array<{ status: string }>>(
        'SELECT status FROM platform_backups WHERE id = $1 FOR UPDATE',
        [id],
      );
      if (!locked.length) return 'missing' as const;
      if (locked[0].status === 'running') return 'running' as const;
      await em.query(
        'DELETE FROM platform_backup_chunks WHERE "backupId" = $1',
        [id],
      );
      await em.query(
        "DELETE FROM platform_backups WHERE id = $1 AND status <> 'running'",
        [id],
      );
      return 'deleted' as const;
    });
    if (deleted === 'missing')
      throw new NotFoundException('النسخة دي مش موجودة');
    if (deleted === 'running') {
      throw new ConflictException('النسخة دي شغالة دلوقتي — استنى لما تخلص');
    }
    const offsite = await this.deleteOffsiteCopy(row, 'manual');
    await this.audit(
      actor,
      'backup.deleted',
      id,
      {
        kind: row.kind,
        reason: 'manual',
        createdAt: row.createdAt,
        sizeBytes: Number(row.sizeBytes),
        offsiteDelete: offsite.status,
        offsiteDeletedObjects: offsite.deletedObjects,
      },
      ip,
      ua,
    );
    return {
      deleted: true,
      offsiteDelete: offsite.status,
      offsiteDeletedObjects: offsite.deletedObjects,
    };
  }

  /** بثّ التنزيل من القطع بترتيبها — بلا رابط عام ولا موقّع.
   *  D-BK3: تدقيق download_started صارم قبل أي بايت (فشل مغلق)،
   *  عدّ البايتات وبصمتها أثناء البث ومقارنتهما بـsizeBytes/sha256
   *  — الناقص (حذف أثناء التنزيل مثلًا) يُدقَّق download_failed
   *  ويُرمي ليُقطع الرد، ولا يُدقَّق downloaded أبدًا. */
  async download(
    actor: BackupActor,
    id: string,
    write: (buf: Buffer) => Promise<void>,
    ip?: string,
    ua?: string,
  ): Promise<BackupRow> {
    this.assertBackupOwner(actor);
    this.assertEnabled();
    await this.checkRate(actor, 'download', 30);
    await this.ensureSchema();
    const row = await this.getRow(id);
    if (!row || !['ready', 'local-only'].includes(row.status)) {
      throw new NotFoundException('النسخة دي مش جاهزة للتنزيل');
    }
    const expectedBytes = Number(row.sizeBytes);
    await this.auditStrict(
      actor,
      'backup.download_started',
      id,
      {
        kind: row.kind,
        sizeBytes: expectedBytes,
        sha256: row.sha256,
      },
      ip,
      ua,
    );
    let offset = 0;
    let bytesSent = 0;
    const hash = createHash('sha256');
    try {
      for (;;) {
        const chunks = await this.ds.query<ChunkRow[]>(
          `SELECT seq, data FROM platform_backup_chunks
            WHERE "backupId" = $1 AND seq >= $2 ORDER BY seq LIMIT 8`,
          [id, offset],
        );
        if (!chunks.length) break;
        for (const c of chunks) {
          if (Number(c.seq) !== offset) {
            throw new Error(`backup-chunk-gap:${offset}`);
          }
          const buf = c.data;
          hash.update(buf);
          bytesSent += buf.length;
          await write(buf);
          offset++;
        }
        if (chunks.length < 8) break;
      }
      if (bytesSent !== expectedBytes) {
        throw new Error(`backup-size-mismatch:${bytesSent}/${expectedBytes}`);
      }
      if (row.sha256 && hash.digest('hex') !== row.sha256) {
        throw new Error('backup-sha-mismatch');
      }
    } catch (e) {
      const rawReason = (e as Error).message ?? '';
      await this.audit(
        actor,
        'backup.download_failed',
        id,
        {
          kind: row.kind,
          bytesSent,
          sizeBytes: expectedBytes,
          // كود آلي بس في التدقيق — لا رسالة خطأ خام.
          reason: /^backup-[a-z-]+(:[0-9/]+)?$/.test(rawReason)
            ? rawReason.slice(0, 120)
            : 'download-error',
        },
        ip,
        ua,
      );
      throw e;
    }
    await this.audit(
      actor,
      'backup.downloaded',
      id,
      {
        kind: row.kind,
        sizeBytes: expectedBytes,
        bytesSent,
        sha256: row.sha256,
      },
      ip,
      ua,
    );
    return row;
  }

  // ---------- إشعار المالك ----------
  private async notifyOwner(
    type: string,
    titleAr: string,
    bodyAr: string,
    dedupeKey: string,
  ): Promise<void> {
    try {
      const owners = await this.ds.query<IdRow[]>(
        `SELECT id FROM users WHERE role = 'admin' AND status = 'active'`,
      );
      for (const o of owners) {
        // Reliability7 P2-10: atomic dedupe (unique index, weekly
        // window) instead of check-then-insert racing replicas.
        const inserted = await insertDedupedNotification(
          (sql, params) =>
            this.ds.query(sql, params).then((rows) => ({
              rows: rows as Array<Record<string, unknown>>,
            })),
          { userId: o.id, type, titleAr, bodyAr, dedupeKey },
        );
        if (!inserted) continue;
        try {
          await this.push?.sendToUser(o.id, {
            title: titleAr,
            body: bodyAr,
            tag: `backup-${dedupeKey}`.slice(0, 100),
          });
        } catch {
          /* best effort */
        }
      }
    } catch (e) {
      console.error(
        '[backup] owner notify failed:',
        redactLogString((e as Error).message),
      );
      // P1-2: the bell lives in the DB that may be down — fire the
      // DB-independent external channel (OFF by default).
      void dispatchExternalAlert({
        type: 'backup_owner_notify_failed',
        dedupeKey,
        reasonCode: 'owner-notify-db-failed',
      });
    }
  }
  private async notifyOwnerQuota(): Promise<void> {
    const today = cairoParts(new Date()).date;
    await this.notifyOwner(
      'backup_quota',
      'النسخ الاحتياطي اترفض — مساحة القاعدة قربت تمتلئ',
      'نزّل نسخة واحفظها عندك، واحذف نسخ يدوية قديمة من قسم النسخ الاحتياطي لو لزم.',
      `quota-${today}`,
    );
  }

  /** Alert hook: owner in-app notify always; webhook only when the
   *  owner enabled + https-configured it (OFF by default, no URL or
   *  secret ever leaves in the payload — see backup-automation.ts). */
  private async dispatchAlert(
    event: BackupAlertEvent,
    titleAr: string,
    bodyAr: string,
  ): Promise<void> {
    const cfg = parseBackupAutomationConfig(process.env);
    await dispatchBackupAlert(event, cfg, {
      ownerNotify: () =>
        this.notifyOwner(event.type, titleAr, bodyAr, event.dedupeKey),
      webhookUrl: process.env.BACKUP_ALERT_WEBHOOK_URL,
    }).catch(() => undefined);
  }

  /** Offsite export (OFF by default): plan, then REAL upload.
   *  Until 2026-12-18 this hook only audited 'backup.offsite_planned'
   *  and left uploading to the operator CLI, so enabling
   *  BACKUP_OFFSITE_* in production put nothing in the bucket
   *  (first activation attempt: bucket stayed at 0 files). Now the
   *  service PUTs the encrypted backup + sidecar + manifest itself
   *  (offsite-upload.ts) and HEAD-verifies before auditing
   *  'backup.offsite_uploaded'. Refusal/failure audits + alerts the
   *  owner; the local ready backup is never un-readied by an
   *  offsite failure, and success is never claimed unverified. */
  private async executeOffsiteExport(
    id: string,
    fileName: string,
    sha256: string,
    sizeBytes: number,
    // Adv7-backup P2-10: encryption state OF THE FILE (header
    // key_id for an existing backup, the encrypting key for a
    // fresh one) — never "a current key happens to be
    // configured", which mislabelled pre-rotation exports with
    // the current keyId and refused encrypted files as
    // plaintext when no current key was set.
    encryption: { encrypted: boolean; keyId: string | null },
  ): Promise<{ ok: boolean; required: boolean; reason?: string }> {
    const cfg = parseBackupAutomationConfig(process.env);
    const plan = offsiteExportPlan(
      {
        backupId: id,
        fileName,
        sha256,
        sizeBytes,
        encrypted: encryption.encrypted,
        keyId: encryption.keyId,
      },
      cfg,
    );
    if (plan.action === 'skip-disabled')
      return {
        ok: false,
        required: cfg.offsite.required,
        reason: 'offsite-disabled',
      };
    if (plan.action === 'refuse') {
      await this.audit(
        { id: null, label: 'system' },
        'backup.offsite_refused',
        id,
        { reason: plan.reason },
      );
      await this.dispatchAlert(
        {
          type: 'backup_offsite_refused',
          dedupeKey: `offsite-refused-${id}`,
          backupId: id,
          reasonCode: plan.reason,
        },
        'تصدير النسخة الاحتياطية برّه المنصة اترفض',
        cfg.offsite.required
          ? 'تصدير النسخة الخارجي الإلزامي اترفض فالنسخة هتفضل محلية فقط (سليمة وقابلة للاستعادة الطارئة، بلا نسخة خارجية) — راجع إعدادات التشفير والتصدير.'
          : 'النسخة جاهزة جوه المنصة، بس تصديرها الخارجي اترفض حمايةً للبيانات — راجع إعدادات التشفير والتصدير.',
      );
      return { ok: false, required: cfg.offsite.required, reason: plan.reason };
    }
    try {
      // Adv4 P2-10: stream chunks in seq batches — verify
      // size/sha in one pass, then upload streaming from a
      // second pass. The whole backup is never assembled in
      // memory (a growing backup OOM-killed the process on
      // export/retry before).
      const chunkSource = async function* (
        ds: DataSource,
      ): AsyncGenerator<Buffer> {
        let offset = 0;
        for (;;) {
          const chunks = await ds.query<ChunkRow[]>(
            `SELECT seq, data FROM platform_backup_chunks
              WHERE "backupId" = $1 AND seq >= $2 ORDER BY seq LIMIT 8`,
            [id, offset],
          );
          if (!chunks.length) break;
          for (const c of chunks) {
            if (Number(c.seq) !== offset)
              throw new Error('offsite-upload-invalid:chunk-gap');
            offset++;
            yield Buffer.from(c.data);
          }
          if (chunks.length < 8) break;
        }
        if (offset === 0) throw new Error('offsite-upload-invalid:no-chunks');
      };
      const verifyHash = createHash('sha256');
      let verifyBytes = 0;
      for await (const buf of chunkSource(this.ds)) {
        verifyHash.update(buf);
        verifyBytes += buf.length;
      }
      if (verifyBytes !== sizeBytes || verifyHash.digest('hex') !== sha256) {
        throw new Error('offsite-upload-invalid:assembled-mismatch');
      }
      const uploader = new OffsiteUploader(
        parseOffsiteDestination(process.env),
      );
      const uploaded = await uploader.uploadBackupStream(
        plan,
        () => chunkSource(this.ds),
        sizeBytes,
        sha256,
        {
          backupId: id,
          fileName,
          sizeBytes,
          encrypted: true,
          keyId: encryption.keyId,
          uploadedAt: new Date().toISOString(),
        },
      );
      await this.audit(
        { id: null, label: 'system' },
        'backup.offsite_uploaded',
        id,
        {
          objectKey: uploaded.objectKey,
          sizeBytes: uploaded.sizeBytes,
          sha256: uploaded.sha256,
          verified: uploaded.verified,
        },
      );
      console.log(
        `[backup] offsite uploaded size=${uploaded.sizeBytes} sha256=${uploaded.sha256.slice(0, 12)} verified=true`,
      );
      // Offsite lifecycle (owner-gated, OFF by default): only when
      // BACKUP_OFFSITE_RETENTION_ENABLED=true AND (adv8-backup
      // P1-2) BACKUP_OFFSITE_DELETE_ENABLED=true does anything
      // delete offsite objects — offsite deletion as a behaviour
      // is pending Hassan/Ahmed approval, so the retention sweep
      // must not become a back door around the manual-delete
      // gate. Newest BACKUP_OFFSITE_RETENTION_KEEP complete sets
      // stay, older sets + orphaned partial sets go (newest
      // partial spared: possibly in flight). A retention failure
      // never un-readies the local backup or the verified upload
      // above; it audits and alerts instead.
      if (cfg.offsite.retentionEnabled && cfg.offsite.deleteEnabled) {
        try {
          const keys = await uploader.listKeys(
            `${cfg.offsite.prefix}/database/`,
          );
          const retention = offsiteRetentionPlan(
            keys,
            cfg.offsite.retentionKeep,
          );
          // Bounded per export (adv3 P1-3): a huge retention
          // backlog must not stretch one backup call for hours;
          // the remainder is planned again on the next export.
          const deleteCap = 30;
          const toDelete = retention.victimKeys.slice(0, deleteCap);
          for (const key of toDelete) await uploader.deleteObject(key);
          await this.audit(
            { id: null, label: 'system' },
            'backup.offsite_retention',
            id,
            {
              keep: cfg.offsite.retentionKeep,
              keptSets: retention.keptSets.length,
              deletedObjects: toDelete.length,
              retentionRemaining: retention.victimKeys.length - toDelete.length,
              orphanSets: retention.orphanSets.length,
            },
          );
        } catch (e) {
          const reason = (e as Error).message.split(':').slice(0, 2).join(':');
          await this.audit(
            { id: null, label: 'system' },
            'backup.offsite_retention_failed',
            id,
            { reason },
          ).catch(() => undefined);
          await this.dispatchAlert(
            {
              type: 'backup_offsite_failed',
              dedupeKey: `offsite-retention-failed-${id}`,
              backupId: id,
              reasonCode: reason,
            },
            'تنظيف النسخ الخارجية القديمة فشل',
            'النسخة الخارجية اترفعت واتأكدت، بس تنظيف النسخ الأقدم من حد الاحتفاظ فشل — راجع إعدادات التخزين الخارجي.',
          );
        }
      }
      return { ok: true, required: cfg.offsite.required };
    } catch (e) {
      const reason = (e as Error).message.split(':').slice(0, 2).join(':');
      await this.audit(
        { id: null, label: 'system' },
        'backup.offsite_failed',
        id,
        { reason },
      ).catch(() => undefined);
      await this.dispatchAlert(
        {
          type: 'backup_offsite_failed',
          dedupeKey: `offsite-failed-${id}`,
          backupId: id,
          reasonCode: reason,
        },
        'رفع النسخة الاحتياطية برّه المنصة فشل',
        cfg.offsite.required
          ? 'رفع النسخة الخارجي الإلزامي فشل فالنسخة هتفضل محلية فقط (سليمة وقابلة للاستعادة الطارئة، بلا نسخة خارجية) — راجع إعدادات التخزين الخارجي.'
          : 'النسخة جاهزة جوه المنصة، بس رفعها الخارجي فشل — راجع إعدادات التخزين الخارجي.',
      );
      return { ok: false, required: cfg.offsite.required, reason };
    }
  }

  // ---------- فحص الجدولة الليلي (كل دقيقة من مؤقّت التطبيق) ----------
  /** Upload an EXISTING usable backup offsite (adv3 P1-3/P1-4):
   *  the deferred safety-backup export after a restore, and the
   *  nightly retry of a local-only copy when B2 recovers. Success
   *  promotes local-only -> ready; required failure demotes a
   *  deferred ready safety copy to local-only (chunks always kept)
   *  and stamps finishedAt/attemptNo so retries are spaced/capped. */
  async exportExistingBackup(id: string): Promise<boolean> {
    const row = await this.getRow(id);
    if (!row || !['ready', 'local-only'].includes(row.status)) return false;
    // Adv7-backup P2-10: the file's own envelope header decides
    // encrypted/keyId. A pre-rotation backup exports with the
    // OLD key's id in the offsite manifest (the key an external
    // restore actually needs), and an encrypted file is never
    // refused as plaintext because the current key is absent.
    // A genuinely plaintext/malformed file still refuses via
    // the plan's plaintext-backup verdict, accurately.
    const first = await this.ds.query<ChunkRow[]>(
      `SELECT seq, data FROM platform_backup_chunks
        WHERE "backupId" = $1 AND seq = 0`,
      [id],
    );
    const header = first[0] ? parseEncryptedBackupHeader(first[0].data) : null;
    const offsite = await this.executeOffsiteExport(
      id,
      row.fileName,
      row.sha256 ?? '',
      Number(row.sizeBytes),
      { encrypted: !!header, keyId: header?.keyId ?? null },
    );
    if (offsite.ok) {
      await this.ds.query(
        `UPDATE platform_backups
            SET status = 'ready', error = NULL, "finishedAt" = now()
          WHERE id = $1 AND status IN ('ready', 'local-only')`,
        [id],
      );
      await this.applyRetention().catch(() => undefined);
      return true;
    }
    if (offsiteRequiredFailure(offsite)) {
      await this.ds.query(
        `UPDATE platform_backups
            SET status = 'local-only', "finishedAt" = now(),
                "attemptNo" = "attemptNo" + 1, error = $2
          WHERE id = $1 AND status IN ('ready', 'local-only')`,
        [
          id,
          'الرفع الخارجي الإلزامي فشل — النسخة محلية فقط (سليمة وقابلة للاستعادة الطارئة، لكن مفيش نسخة خارجية منها)',
        ],
      );
      await this.audit({ id: null, label: 'system' }, 'backup.local_only', id, {
        kind: row.kind,
        reason: offsite.reason ?? 'unknown',
      });
    }
    return false;
  }

  /** Phase6 Team D metrics seam: read-only, counts/ages only.
   *  Unlike list() it never asserts enabled, reaps, or mutates —
   *  a metrics scrape must not change backup state. Disabled or
   *  schema-missing = nulls (unmeasured), never a fake zero age. */
  async metricsSnapshot(): Promise<{
    enabled: number;
    config_invalid?: number;
    last_ready_age_seconds: number | null;
    failed_last_24h: number | null;
    running: number | null;
    local_only: number | null;
  }> {
    let enabledNow: boolean;
    try {
      enabledNow = this.enabled();
    } catch (e) {
      console.error(
        '[backup] metrics: invalid backup env:',
        redactLogString((e as Error).message),
      );
      return {
        enabled: 0,
        config_invalid: 1,
        last_ready_age_seconds: null,
        failed_last_24h: null,
        running: null,
        local_only: null,
      };
    }
    if (!enabledNow) {
      return {
        enabled: 0,
        last_ready_age_seconds: null,
        failed_last_24h: null,
        running: null,
        local_only: null,
      };
    }
    try {
      const rows = await this.ds.query<MetricsRow[]>(
        `SELECT
           EXTRACT(EPOCH FROM (now() - max("createdAt") FILTER (WHERE status = 'ready'))) AS age,
           count(*) FILTER (WHERE status = 'failed' AND "createdAt" > now() - interval '24 hours') AS failed,
           count(*) FILTER (WHERE status = 'running') AS running,
           count(*) FILTER (WHERE status = 'local-only') AS local_only
         FROM platform_backups`,
      );
      const r: Partial<MetricsRow> = rows[0] ?? {};
      const num = (v: unknown) =>
        v === null || v === undefined ? null : Number(v);
      return {
        enabled: 1,
        last_ready_age_seconds: num(r.age),
        failed_last_24h: num(r.failed),
        running: num(r.running),
        local_only: num(r.local_only),
      };
    } catch {
      return {
        enabled: 1,
        last_ready_age_seconds: null,
        failed_last_24h: null,
        running: null,
        local_only: null,
      };
    }
  }

  /** Adv4 P1-5/P2-2: periodic re-upload sweep for EVERY
   *  local-only copy (nightly/manual/safety — the deferred
   *  safety copy included), oldest first, bounded per tick.
   *  Spacing: a failed attempt stamps finishedAt/attemptNo, so
   *  retries are >=15m apart; after 12 attempts the cadence
   *  drops to daily instead of never (the old nightly-only,
   *  attemptNo<3 rule stranded copies forever). */
  async retryLocalOnlyUploads(now = new Date()): Promise<string[]> {
    const rows = await this.ds.query<
      Array<{
        id: string;
        attemptNo: number;
        finishedAt: unknown;
        createdAt: unknown;
      }>
    >(
      `SELECT id, "attemptNo", "finishedAt", "createdAt"
         FROM platform_backups WHERE status = 'local-only'
        ORDER BY "createdAt" ASC LIMIT 20`,
    );
    const done: string[] = [];
    for (const r of rows) {
      if (done.length >= 3) break;
      const lastMs = new Date(
        (r.finishedAt ?? r.createdAt) as string,
      ).getTime();
      const gapMs = Number(r.attemptNo) >= 12 ? 24 * 3600_000 : 15 * 60_000;
      if (now.getTime() - lastMs < gapMs) continue;
      const ok = await this.exportExistingBackup(r.id).catch(() => false);
      done.push(`${r.id}:${ok ? 'uploaded' : 'retry-failed'}`);
    }
    return done;
  }

  /** Independent watchdog (adv3 P1-1/P2-4): runs on its own timer
   *  in main.ts even when SCHEDULER_ENABLED=false, so a dead/absent
   *  scheduler cannot silence its own alarm. Advisory-locked so
   *  replicas do not duplicate; owner notify dedupes in DB and the
   *  webhook dedupes in dispatchBackupAlert. Alerts: no ready
   *  nightly by alert hour / last ready >36h, local-only copies,
   *  audit-chain stale or broken. */
  async watchdogTick(now = new Date()): Promise<string> {
    if (this.watchdogInFlight) return 'already-running';
    const run = this.watchdogTickInner(now);
    this.watchdogInFlight = run;
    try {
      const result = await run;
      recordOpsOutcome('watchdog', result !== 'failed');
      return result;
    } finally {
      if (this.watchdogInFlight === run) this.watchdogInFlight = null;
    }
  }

  private async watchdogTickInner(now = new Date()): Promise<string> {
    let enabledNow = false;
    try {
      enabledNow = this.enabled();
    } catch {
      // Adv4 P2-1: never silent — a config-invalid backup switch
      // alerts the owner (deduped per Cairo day in DB) instead
      // of looking exactly like a healthy quiet system.
      await this.dispatchAlert(
        {
          type: 'backup_config_invalid',
          dedupeKey: `watchdog-config-invalid-${cairoParts(now).date}`,
          reasonCode: 'platform-backup-enabled-invalid',
        },
        'إعدادات النسخ الاحتياطي مش مضبوطة — النسخ واقف',
        'قيمة PLATFORM_BACKUP_ENABLED مش true/false صحيحة فالنسخ الاحتياطي واقف حمايةً للبيانات. راجع متغيرات Railway وظبطها.',
      ).catch(() => undefined);
      return 'config-invalid';
    }
    if (!enabledNow) {
      // Adv4 P2-1: backups explicitly OFF in production is an
      // owner decision, but it must be externally visible —
      // one deduped owner alert per Cairo day distinguishes it
      // from a silent death. Dev/test stays quiet.
      if (isProductionLike()) {
        await this.dispatchAlert(
          {
            type: 'backup_config_invalid',
            dedupeKey: `watchdog-backup-disabled-${cairoParts(now).date}`,
            reasonCode: 'platform-backup-disabled',
          },
          'النسخ الاحتياطي مطفي في الإنتاج',
          'PLATFORM_BACKUP_ENABLED مش مفعّلة فمفيش نسخ احتياطية بتتعمل. لو ده قرارك تجاهل التنبيه اليومي ده، ولو مش قصدك فعّلها من Railway.',
        ).catch(() => undefined);
      }
      return 'disabled';
    }
    const runner = this.ds.createQueryRunner();
    let locked = false;
    try {
      await runner.connect();
      const rows = (await runner.query(
        'SELECT pg_try_advisory_lock(hashtext($1)) AS locked',
        ['dn-backup-watchdog'],
      )) as Array<{ locked?: unknown }>;
      locked = rows?.[0]?.locked === true;
      if (!locked) return 'lock-held';
      await this.ensureSchema();
      const today = cairoParts(now);
      const cfg = parseBackupAutomationConfig(process.env);
      const rows2 = await this.ds.query<
        Array<{
          last_ready: Date | string | null;
          local_only: string;
          tonight_ready: string;
        }>
      >(
        `SELECT max("createdAt") FILTER (WHERE status = 'ready') AS last_ready,
                count(*) FILTER (WHERE status = 'local-only')::text AS local_only,
                count(*) FILTER (
                  WHERE kind = 'nightly' AND status = 'ready'
                    AND "nightlyDateCairo" = $1::date)::text AS tonight_ready
           FROM platform_backups`,
        [today.date],
      );
      const r = rows2[0];
      const lastReadyMs = r?.last_ready
        ? new Date(r.last_ready).getTime()
        : null;
      const alerts: string[] = [];
      if (
        today.hour >= cfg.schedule.alertHourCairo &&
        Number(r?.tonight_ready ?? 0) === 0 &&
        !envBool(process.env, 'PLATFORM_BACKUP_NIGHTLY_DISABLED')
      ) {
        await this.dispatchAlert(
          {
            type: 'backup_nightly_missing',
            dedupeKey: `watchdog-nightly-missing-${today.date}`,
            reasonCode:
              lastReadyMs === null
                ? 'no-ready-backup-ever'
                : now.getTime() - lastReadyMs > 36 * 3600_000
                  ? 'last-ready-over-36h'
                  : 'tonight-missing',
          },
          'مفيش نسخة احتياطية ليلية جاهزة — المجدول ممكن يكون واقف',
          'فحص المراقبة المستقل ملقاش نسخة ليلية جاهزة لليوم. راجع SCHEDULER_ENABLED وحالة النسخ في لوحتك، أو اعمل نسخة يدوية دلوقتي.',
        );
        alerts.push('nightly-missing');
      }
      // Adv4 P1-5: try to heal local-only copies (any kind)
      // before alerting about them; a successful sweep promotes
      // them to ready and the alert below re-counts.
      let localOnlyCount = Number(r?.local_only ?? 0);
      if (localOnlyCount > 0) {
        await this.retryLocalOnlyUploads(now).catch(() => []);
        const recount = await this.ds.query<Array<{ n: string }>>(
          `SELECT count(*)::text AS n FROM platform_backups
            WHERE status = 'local-only'`,
        );
        localOnlyCount = Number(recount[0]?.n ?? localOnlyCount);
      }
      if (localOnlyCount > 0) {
        await this.dispatchAlert(
          {
            type: 'backup_offsite_failed',
            dedupeKey: `watchdog-local-only-${today.date}`,
            reasonCode: 'local-only-present',
          },
          'فيه نسخة احتياطية محلية فقط — مفيش نسخة خارجية منها',
          'الرفع الخارجي الإلزامي فشل والنسخة محفوظة جوه المنصة بس. راجع التخزين الخارجي؛ النسخة سليمة وقابلة للتنزيل والاستعادة الطارئة.',
        );
        alerts.push('local-only');
      }
      const chain = await auditChainVerificationStatus(this.ds, now);
      if (chain.status === 'broken' || chain.stale) {
        await this.dispatchAlert(
          {
            type:
              chain.status === 'broken'
                ? 'audit_chain_broken'
                : 'audit_chain_stale',
            dedupeKey: `watchdog-audit-chain-${today.date}`,
            reasonCode: String(chain.status),
          },
          chain.status === 'broken'
            ? 'سلسلة سجل التدقيق مكسورة'
            : 'تحقق سلسلة سجل التدقيق قديم — المجدول ممكن يكون واقف',
          'راجع حالة تحقق سلسلة التدقيق في قسم النسخ الاحتياطي فورًا.',
        );
        alerts.push('audit-chain');
      }
      return alerts.length ? `alert:${alerts.join(',')}` : 'ok';
    } catch (e) {
      console.error(
        '[backup-watchdog] failed:',
        redactLogString((e as Error).message),
      );
      // P1-2: DB failure inside the watchdog must not be log-only.
      void dispatchExternalAlert({
        type: 'backup_watchdog_failed',
        dedupeKey: `watchdog-failed-${cairoParts(now).date}`,
        reasonCode: 'watchdog-tick-failed',
      });
      return 'failed';
    } finally {
      if (locked) {
        // Adv4 P2-4: a failed unlock must not return the session
        // to the pool with the lock still held (every later
        // watchdog would skip lock-held until pool rotation).
        // Destroy the session instead, like the scheduler lock.
        let unlocked = false;
        try {
          const rows = (await runner.query(
            'SELECT pg_advisory_unlock(hashtext($1)) AS unlocked',
            ['dn-backup-watchdog'],
          )) as Array<{ unlocked?: unknown }>;
          unlocked = rows?.[0]?.unlocked === true;
        } catch {
          unlocked = false;
        }
        if (!unlocked) {
          console.error(
            '[backup-watchdog] unlock failed — terminating lock session',
          );
          await runner
            .query('SELECT pg_terminate_backend(pg_backend_pid())')
            .catch(() => undefined);
        }
      }
      await runner.release().catch(() => undefined);
    }
  }

  async nightlyTick(now = new Date(), ctx?: FencingContext): Promise<string> {
    try {
      if (!this.enabled()) return 'disabled';
      // مفتاح إيقاف الليلية وحدها (اليدوية تفضل شغالة): ستاك الاختبار
      // يضبطه حتى لا يزاحم التعويض عند الإقلاع الإنشاء اليدوي في e2e.
      if (envBool(process.env, 'PLATFORM_BACKUP_NIGHTLY_DISABLED')) {
        return 'nightly-disabled';
      }
    } catch (e) {
      // Invalid boolean switch: fail closed + alert, never silent.
      const reason = (e as Error).message.split(':').slice(0, 2).join(':');
      console.error('[backup] nightly tick config invalid:', reason);
      await this.dispatchAlert(
        {
          type: 'backup_config_invalid',
          dedupeKey: `config-invalid-${cairoParts(now).date}`,
          reasonCode: reason,
        },
        'إعدادات النسخ الاحتياطي التلقائي مش مضبوطة',
        'النسخة الليلية اتوقفت حمايةً للبيانات لحد ما الإعدادات تتظبط — راجع متغيرات النسخ في Railway (true/false بس).',
      );
      return `config-invalid:${reason}`;
    }
    const cfg = parseBackupAutomationConfig(process.env);
    if (cfg.errors.length) {
      // Fail closed: a misconfigured automation switch creates
      // nothing and alerts once per Cairo day (codes only, no values).
      console.error(
        '[backup] automation config invalid:',
        redactLogString(cfg.errors.join(',')),
      );
      const todayKey = cairoParts(now).date;
      await this.dispatchAlert(
        {
          type: 'backup_config_invalid',
          dedupeKey: `config-invalid-${todayKey}`,
          reasonCode: cfg.errors[0],
        },
        'إعدادات النسخ الاحتياطي التلقائي مش مضبوطة',
        'النسخة الليلية اتوقفت حمايةً للبيانات لحد ما الإعدادات تتظبط — راجع إعدادات النسخ الاحتياطي.',
      );
      return `config-invalid:${cfg.errors.join(',')}`;
    }
    try {
      await this.ensureSchema();
    } catch (e) {
      // جداول غائبة = فشل مغلق بصوت عالٍ في اللوج، بلا رمي كل دقيقة.
      console.error(
        '[backup] nightly tick blocked:',
        redactLogString((e as Error).message),
      );
      return 'schema-missing';
    }
    ctx?.assertCurrent();
    await this.reapStale();
    ctx?.assertCurrent();
    const today = cairoParts(now).date;
    const tonight = await this.ds.query<TonightRow[]>(
      `SELECT id, "attemptNo", status, error, "finishedAt", "createdAt" FROM platform_backups
        WHERE kind = 'nightly' AND "nightlyDateCairo" = $1::date
        ORDER BY "createdAt" DESC`,
      [today],
    );
    const hasTonight = tonight.some(
      (r) => r.status === 'ready' || r.status === 'running',
    );
    // Adv3 P1-4: tonight's local-only copy is retried for upload
    // (spaced 15m) instead of creating another full backup or
    // deleting the valid local one. Adv4 P2-2: no attempt cap
    // that strands it forever (a copy born at attemptNo=3 was
    // never retried); spacing + the watchdog sweep govern, and
    // exportExistingBackup stamps finishedAt on failure so the
    // 15m gap always re-arms.
    const localOnly = tonight.find((r) => r.status === 'local-only');
    if (!hasTonight && localOnly) {
      const lastMs = new Date(
        (localOnly.finishedAt ?? localOnly.createdAt) as string,
      ).getTime();
      if (
        now.getTime() - lastMs >= 15 * 60 * 1000 &&
        cairoParts(now).hour >= cfg.schedule.hourCairo
      ) {
        ctx?.assertCurrent();
        const ok = await this.exportExistingBackup(localOnly.id);
        return ok ? 'local-only-uploaded' : 'local-only-retry-failed';
      }
      if (cairoParts(now).hour >= cfg.schedule.alertHourCairo) {
        await this.dispatchAlert(
          {
            type: 'backup_nightly_missing',
            dedupeKey: `nightly-local-only-${today}`,
          },
          'النسخة الليلية محلية فقط — مفيش نسخة خارجية',
          'النسخة الليلية سليمة جوه المنصة لكن رفعها الخارجي الإلزامي فشل — راجع التخزين الخارجي، والنسخة قابلة للتنزيل والاستعادة الطارئة.',
        );
        return 'alert-local-only';
      }
      return 'wait:local-only-retry-gap';
    }
    const failed = tonight.filter((r) => r.status === 'failed');
    // رفضات الحصة لا تُحتسب من محاولات الليلة (دلتا صغيرة 3).
    const stats = nightlyFailureStats(failed);
    let quotaBlocked = false;
    if (stats.quotaFailed && !hasTonight) {
      const ratio = (await this.dbBytes()) / this.quotaBytes();
      quotaBlocked = ratio >= 0.8;
    }
    const decision = scheduledNightlyDecision(
      now,
      {
        hasTonight,
        failedAttempts: stats.failedAttempts,
        lastFailedAtMs: stats.lastFailedAtMs,
        quotaBlocked,
      },
      cfg,
    );
    if (decision.action === 'wait') return `wait:${decision.reason}`;
    if (decision.action === 'alert-missing') {
      await this.dispatchAlert(
        {
          type: 'backup_nightly_missing',
          dedupeKey: `nightly-missing-${today}`,
        },
        'مفيش نسخة احتياطية ليلية جاهزة لليوم',
        'النسخة الليلية ما اكتملتش — افتح قسم النسخ الاحتياطي في لوحتك وشوف السبب، أو اعمل نسخة يدوية دلوقتي.',
      );
      return 'alert-missing';
    }
    // P1-1: verify (round-trip) right before the long create
    // commit; create() itself is lease/index fenced, and the
    // heartbeat aborts ctx if the lock dies during it — the
    // scheduler then refuses to report success.
    await ctx?.verifyCurrent();
    try {
      await this.create(
        'nightly',
        { id: null, label: 'system' },
        decision.attemptNo,
        today,
      );
      return 'created';
    } catch (e) {
      // 409 = يدوي شغال دلوقتي؛ الحصة/الفشل مسجلان صفًا وتدقيقًا أصلًا.
      return `failed:${(e as Error).message.slice(0, 80)}`;
    }
  }
}
