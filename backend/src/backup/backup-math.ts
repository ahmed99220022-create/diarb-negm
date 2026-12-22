// النسخة الاحتياطية الكاملة — دوال نقية (بلا Nest وبلا DB) حتى
// تغطيها اختبارات الوحدة: توقيت القاهرة، قرار الليلة، الاحتفاظ
// بآخر 7، حد الحصة الصلب، اسم الملف، والتسلسل القانوني للصفوف
// (نفسه في أداة الاستعادة backend/tools/restore-backup.js).
// دلتا المراجعة D-BK1/D-BK2: حكم الوصول وبثّ gzip القابل للإلغاء
// هنا أيضًا (zlib/crypto فقط) لأن خدمة Nest لا تُستورد في jest
// (‏@nestjs/typeorm ESM) — المنطق الخطر نفسه مغطى وحدةً.
import { createHash } from 'crypto';
import { createGzip } from 'zlib';
import { createBackupCipherStream } from './backup-crypto';

export const BACKUP_PERMISSION = 'admin.backup';
export const BACKUP_FORMAT_VERSION = 1;
export const NIGHTLY_HOUR_CAIRO = 3;
export const NIGHTLY_ALERT_HOUR_CAIRO = 4;
export const NIGHTLY_KEEP = 7;
export const NIGHTLY_MAX_ATTEMPTS = 3;
export const NIGHTLY_RETRY_GAP_MS = 15 * 60 * 1000;
export const STALE_RUNNING_MS = 5 * 60 * 1000;
export const FAILED_KEEP_DAYS = 30;
/** حصة Supabase المجانية الافتراضية (قابلة للضبط بالبيئة). */
export const DEFAULT_DB_QUOTA_BYTES = 500 * 1024 * 1024;
export const QUOTA_WARN_RATIO = 0.6;
export const QUOTA_WARN_BACKUPS_BYTES = 200 * 1024 * 1024;
export const QUOTA_REFUSE_RATIO = 0.8;
export const QUOTA_REFUSE_PROJECTED_RATIO = 0.85;
export const QUOTA_ABORT_RATIO = 0.9;

/** Numeric backup env, fail-closed (adv3 P2-1): a typo used to be
 *  swallowed — BACKUP_MAX_MINUTES=abc/0/-5 timed every backup out
 *  instantly, a huge value wrapped setTimeout to ~1ms, and
 *  BACKUP_DB_QUOTA_BYTES=abc silently restored the 500MB default
 *  while an extra zero disabled the quota guard. Unset/blank =
 *  documented default; anything set must be an integer in range. */
export const BACKUP_MAX_MINUTES_DEFAULT = 30;
export const BACKUP_MAX_MINUTES_MAX = 120;
export function parseBackupMaxMinutes(raw: string | undefined): number {
  const v = (raw ?? '').trim();
  if (v === '') return BACKUP_MAX_MINUTES_DEFAULT;
  const n = /^\d+$/.test(v) ? Number(v) : NaN;
  if (!Number.isSafeInteger(n) || n < 1 || n > BACKUP_MAX_MINUTES_MAX)
    throw new Error(
      `backup-env-invalid:BACKUP_MAX_MINUTES must be an integer 1..${BACKUP_MAX_MINUTES_MAX} when set`,
    );
  return n;
}
export const BACKUP_DB_QUOTA_BYTES_MIN = 50 * 1024 * 1024;
export const BACKUP_DB_QUOTA_BYTES_MAX = 20 * 1024 * 1024 * 1024;
export function parseBackupQuotaBytes(raw: string | undefined): number {
  const v = (raw ?? '').trim();
  if (v === '') return DEFAULT_DB_QUOTA_BYTES;
  const n = /^\d+$/.test(v) ? Number(v) : NaN;
  if (
    !Number.isSafeInteger(n) ||
    n < BACKUP_DB_QUOTA_BYTES_MIN ||
    n > BACKUP_DB_QUOTA_BYTES_MAX
  )
    throw new Error(
      'backup-env-invalid:BACKUP_DB_QUOTA_BYTES must be an integer byte count between 50MB and 20GB when set',
    );
  return n;
}
/** Restore write-gate deadline (adv3 P1-3): bounded, default 45m. */
export const RESTORE_GATE_MAX_MINUTES_DEFAULT = 45;
export function parseRestoreGateMaxMinutes(raw: string | undefined): number {
  const v = (raw ?? '').trim();
  if (v === '') return RESTORE_GATE_MAX_MINUTES_DEFAULT;
  const n = /^\d+$/.test(v) ? Number(v) : NaN;
  if (!Number.isSafeInteger(n) || n < 5 || n > 180)
    throw new Error(
      'backup-env-invalid:RESTORE_GATE_MAX_MINUTES must be an integer 5..180 when set',
    );
  return n;
}

export interface CairoParts {
  date: string; // YYYY-MM-DD بتقويم القاهرة
  hour: number;
  minute: number;
  second: number;
}

/** أجزاء اللحظة بتوقيت Africa/Cairo صراحةً (لا إزاحة ثابتة —
 *  التوقيت الصيفي المصري يُحسب من قاعدة المنطقة). */
export function cairoParts(now: Date): CairoParts {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const parts: Record<string, string> = {};
  for (const p of fmt.formatToParts(now)) parts[p.type] = p.value;
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    hour: Number(parts.hour) % 24,
    minute: Number(parts.minute),
    second: Number(parts.second),
  };
}

/** مفتاح تاريخ الليلة YYYY-MM-DD من قيمة عمود date كما تعود من
 *  pg: كائن Date عند منتصف الليل المحلي (postgres-date) أو نص ISO.
 *  عيب حي 2026-12-11: String(Date).slice(0,10) = «Fri Dec 11»
 *  فلا يطابق تاريخ اليوم أبدًا ويظهر بانر «مفيش نسخة ليلية جاهزة»
 *  رغم وجود نسخة جاهزة في القائمة. وبقي البانر بعد إصلاح UTC:
 *  الخادم TZ=Africa/Cairo (main.ts) فمنتصف ليل القاهرة =
 *  22:00 UTC في اليوم السابق، وgetUTCDate يرجع أمس. الحل:
 *  تاريخ القاهرة نفسه من اللحظة — يصح لمنتصف ليل القاهرة
 *  (00:00 قاهرة = نفس اليوم) ولمنتصف ليل UTC (02:00 قاهرة). */
export function nightlyDateKey(value: unknown): string | null {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    return cairoParts(value).date;
  }
  if (typeof value === 'string') {
    const m = value.match(/^\d{4}-\d{2}-\d{2}/);
    return m ? m[0] : null;
  }
  return null;
}

export function cairoIso(now: Date): string {
  const p = cairoParts(now);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${p.date}T${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)} Africa/Cairo`;
}

/** اسم ملف التنزيل: النوع والتوقيت القاهري بالثواني ومعرّف قصير —
 *  نسختان في الدقيقة نفسها لا تتصادمان. */
export function backupFileName(
  kind: 'manual' | 'nightly' | 'safety',
  now: Date,
  id: string,
): string {
  const p = cairoParts(now);
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${p.date.replace(/-/g, '')}-${pad(p.hour)}${pad(p.minute)}${pad(p.second)}`;
  return `diarb-negm-backup-${kind}-${stamp}-cairo-${id.slice(0, 8)}.json.gz`;
}

export interface NightlyState {
  /** توجد ليلية running/ready بتاريخ اليوم القاهري. */
  hasTonight: boolean;
  /** محاولات الليلة حتى الآن (صفوف failed بتاريخ اليوم). */
  failedAttempts: number;
  /** آخر محاولة فاشلة (ms) أو null. */
  lastFailedAtMs: number | null;
  /** آخر فشل كان رفض حصة والقاعدة ما زالت ممتلئة. */
  quotaBlocked: boolean;
}

export type NightlyDecision =
  | { action: 'create'; attemptNo: number }
  | { action: 'wait'; reason: string }
  | { action: 'alert-missing' };

/** قرار فحص الجدولة (كل دقيقة): ذاتي التعويض — إن فات الموعد
 *  والخادم متوقف ثم عاد في اليوم نفسه تُنشأ ليلية اليوم؛ لا تُختلق
 *  ليلية بتاريخ ماضٍ أبدًا. */
export function nightlyDecision(
  now: Date,
  state: NightlyState,
  opts?: { hourCairo?: number; alertHourCairo?: number },
): NightlyDecision {
  const hour = opts?.hourCairo ?? NIGHTLY_HOUR_CAIRO;
  const alertHour = opts?.alertHourCairo ?? NIGHTLY_ALERT_HOUR_CAIRO;
  const p = cairoParts(now);
  if (state.hasTonight) return { action: 'wait', reason: 'tonight-exists' };
  if (p.hour < hour) return { action: 'wait', reason: 'before-hour' };
  if (state.failedAttempts >= NIGHTLY_MAX_ATTEMPTS) {
    return p.hour >= alertHour
      ? { action: 'alert-missing' }
      : { action: 'wait', reason: 'attempts-exhausted' };
  }
  if (state.quotaBlocked) {
    return p.hour >= alertHour
      ? { action: 'alert-missing' }
      : { action: 'wait', reason: 'quota-blocked' };
  }
  if (
    state.lastFailedAtMs !== null &&
    now.getTime() - state.lastFailedAtMs < NIGHTLY_RETRY_GAP_MS
  ) {
    return { action: 'wait', reason: 'retry-gap' };
  }
  return { action: 'create', attemptNo: state.failedAttempts + 1 };
}

/** «آخر 7» = أحدث 7 ليليات ready بغض النظر عن فجوات التاريخ.
 *  المدخل مرتب تنازليًا (الأحدث أولًا)؛ المخرج معرّفات ما يُحذف. */
export function retentionVictims<T extends { id: string }>(
  readyNightlyNewestFirst: T[],
  keep = NIGHTLY_KEEP,
): string[] {
  return readyNightlyNewestFirst.slice(keep).map((r) => r.id);
}

export interface QuotaInput {
  dbBytes: number;
  quotaBytes: number;
  backupsBytes: number;
  /** حجم آخر نسخة جاهزة من النوع نفسه، أو null. */
  lastReadyBytes: number | null;
}

export interface QuotaVerdict {
  warn: boolean;
  refuse: boolean;
  estimateBytes: number;
  dbRatio: number;
}

/** حد الحصة الصلب قبل أي إنشاء: رفض عند 80% أو تجاوز المتوقع 85%؛
 *  تحذير عند 60% أو نسخ إجمالية 200MB. الرفض لا يحذف أقدم أبدًا. */
export function quotaVerdict(input: QuotaInput): QuotaVerdict {
  const quota =
    input.quotaBytes > 0 ? input.quotaBytes : DEFAULT_DB_QUOTA_BYTES;
  const estimateBytes =
    input.lastReadyBytes !== null && input.lastReadyBytes > 0
      ? Math.ceil(input.lastReadyBytes * 1.2)
      : Math.ceil(input.dbBytes * 0.1);
  const dbRatio = input.dbBytes / quota;
  const projectedRatio = (input.dbBytes + estimateBytes) / quota;
  return {
    warn:
      dbRatio >= QUOTA_WARN_RATIO ||
      input.backupsBytes >= QUOTA_WARN_BACKUPS_BYTES,
    refuse:
      dbRatio >= QUOTA_REFUSE_RATIO ||
      projectedRatio > QUOTA_REFUSE_PROJECTED_RATIO,
    estimateBytes,
    dbRatio,
  };
}

/** تطبيع قيمة صف للكتابة في الملف وللبصمة معًا — بلا فقد:
 *  bytea بصيغة base64 موسومة، التواريخ ISO، والأرقام الكبيرة/العشرية
 *  نصوص كما يعيدها pg أصلًا. أداة الاستعادة تعكس التطبيع بنوع العمود. */
export function normalizeValue(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (Buffer.isBuffer(v)) return { __bytea_b64: v.toString('base64') };
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'bigint') return v.toString();
  if (Array.isArray(v)) return v.map(normalizeValue);
  if (typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v).sort()) {
      out[k] = normalizeValue((v as Record<string, unknown>)[k]);
    }
    return out;
  }
  return v;
}

/** التسلسل القانوني لصف واحد (مفاتيح مرتبة) — أساس content_sha256
 *  في المسارين وفي التحقق بعد الاستعادة. */
export function canonicalRow(row: Record<string, unknown>): string {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(row).sort()) out[k] = normalizeValue(row[k]);
  return JSON.stringify(out);
}

export function normalizedRow(
  row: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(row)) out[k] = normalizeValue(row[k]);
  return out;
}

/** Stage5 DB-audit P2-3: app_config also holds runtime state that
 *  is not platform settings — mail/WhatsApp rate+metric counters
 *  ({n} values) and product-import preview proofs. Backing them
 *  up let an old restore rewind the counters (cap reset) and
 *  resurrect a preview proof. New backups exclude these rows;
 *  in-app restore drops them from older backups too, preserves
 *  the CURRENT counters (never rewound, like fencing tokens),
 *  and preview proofs never survive a restore — a fresh preview
 *  is required. The operator tool mirrors these prefixes. */
export const RUNTIME_APP_CONFIG_COUNTER_PREFIXES: readonly string[] = [
  'mail-rate:',
  'wa-metrics:',
];
export const RUNTIME_APP_CONFIG_KEY_PREFIXES: readonly string[] = [
  ...RUNTIME_APP_CONFIG_COUNTER_PREFIXES,
  'product-import-preview:',
];
export function isRuntimeAppConfigKey(key: unknown): boolean {
  return (
    typeof key === 'string' &&
    RUNTIME_APP_CONFIG_KEY_PREFIXES.some((p) => key.startsWith(p))
  );
}
export function isRuntimeAppConfigCounterKey(key: unknown): boolean {
  return (
    typeof key === 'string' &&
    RUNTIME_APP_CONFIG_COUNTER_PREFIXES.some((p) => key.startsWith(p))
  );
}

/** الأدوار الأساسية الأربعة — صفوفها في جدول roles قابلة للتعديل
 *  وإضافاتها تندمج في effectivePermissions لكل حامل للقدرة، فلو
 *  حملت admin.backup وصلت النسخة الكاملة لكل عميل/تاجر/مندوب
 *  (ثغرة D-BK1). الصلاحية لا تُحتسب منها أبدًا ولا تُكتب عليها. */
export const BASE_ROLE_NAMES: readonly string[] = [
  'admin',
  'customer',
  'vendor',
  'courier',
];
export function isBaseRoleName(name: string | null | undefined): boolean {
  return !!name && BASE_ROLE_NAMES.includes(name.trim().toLowerCase());
}

export interface BackupAccessInput {
  userRole: string | null;
  userStatus: string | null;
  /** DB email of the caller + the platform owner email: owner
   *  identity is admin AND owner email, never any admin. */
  userEmail?: string | null;
  ownerEmail?: string | null;
  /** 'full' = create/download/delete a complete backup (owner
   *  identity only); 'metadata' = status/list read (explicit
   *  admin.backup grant, or a non-owner admin, may prepare/read).
   *  Defaults to 'full' — fail closed when a caller forgets. */
  action?: 'full' | 'metadata';
  /** اسم الدور المخصص الفعّال (customRoleId بعد فحص نشاط الموظف)
   *  أو null — إضافات الأدوار الأساسية لا تدخل الحكم أصلًا. */
  customRoleName: string | null;
  customRolePermissions: string[] | null;
  scopeVendorId: string | null;
}

/** D-BK1 + adversarial audit 2026-12-21: a complete backup is
 *  the whole database — create/download/delete belong to the
 *  Platform Owner identity alone (active admin AND owner email;
 *  any other admin was previously treated as the owner). An
 *  explicit unscoped admin.backup grant (or a non-owner admin)
 *  may only read metadata / prepare. '*' in a custom role never
 *  suffices — the grant is explicit by name. Missing email or
 *  owner-email input fails closed for 'full'. */
export function backupAccessAllowed(
  input: BackupAccessInput,
): 'owner' | 'granted' | null {
  if (input.userStatus !== 'active') return null;
  const isOwner =
    input.userRole === 'admin' &&
    !!input.ownerEmail &&
    (input.userEmail ?? '').trim().toLowerCase() ===
      input.ownerEmail.trim().toLowerCase();
  if (isOwner) return 'owner';
  if ((input.action ?? 'full') === 'full') return null;
  // Adv7-backup P2-11: a non-owner admin with NO explicit
  // admin.backup grant no longer reads backup metadata/list by
  // role alone — the explicit-grant path below is the only
  // delegate route (an admin holding an unscoped custom role
  // with admin.backup still passes through it).
  if (input.scopeVendorId) return null;
  if (!input.customRoleName || isBaseRoleName(input.customRoleName))
    return null;
  if (!(input.customRolePermissions ?? []).includes(BACKUP_PERMISSION))
    return null;
  return 'granted';
}

/** إحصاء فشل الليلة: رفضات/إجهاضات الحصة لا تُحتسب من محاولات
 *  الليلة الثلاث (دلتا صغيرة 3) — إن تحررت مساحة تُعاد المحاولة
 *  في الليلة نفسها بدل انتظار الليلة التالية. */
export function nightlyFailureStats(
  failed: Array<{
    error: string | null;
    finishedAt: unknown;
    createdAt: unknown;
  }>,
): {
  failedAttempts: number;
  lastFailedAtMs: number | null;
  quotaFailed: boolean;
} {
  const isQuota = (e: string | null) => (e ?? '').includes('مساحة القاعدة');
  const nonQuota = failed.filter((r) => !isQuota(r.error));
  const last = nonQuota[0];
  return {
    failedAttempts: nonQuota.length,
    lastFailedAtMs: last
      ? new Date((last.finishedAt ?? last.createdAt) as string).getTime()
      : null,
    quotaFailed: failed.some((r) => isQuota(r.error)),
  };
}

// ---------- D-BK2: إلغاء البناء واستقراره ----------
export interface BackupCancel {
  aborted: boolean;
  reason: string;
}

export function throwIfBackupCancelled(cancel?: BackupCancel | null): void {
  if (cancel?.aborted) throw new Error(cancel.reason || 'backup-cancelled');
}

/** يشغّل البناء بمهلة حقيقية: المهلة (أو أي خطأ) تضبط علم
 *  الإلغاء ثم تنتظر استقرار البناء فعليًا قبل إعادة الرمي —
 *  لا سباق Promise.race يترك البناء حيًا ممسكًا بلقطته واتصاله.
 *  وسم failed وحذف القطع في المستدعي يحدثان بعد هذا الانتظار. */
export async function runBackupBuild<T>(
  build: (cancel: BackupCancel) => Promise<T>,
  maxMs: number,
  shouldAbort?: () => boolean,
): Promise<T> {
  const cancel: BackupCancel = { aborted: false, reason: '' };
  const buildPromise = build(cancel);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let poll: ReturnType<typeof setInterval> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      cancel.aborted = true;
      cancel.reason = 'backup-timeout';
      reject(new Error('backup-timeout'));
    }, maxMs);
    // Adv4 P1-3: external abort (owner restore-cancel) interrupts
    // the safety build within ~1s instead of only being noticed
    // after it finishes. The build checks the flag between
    // tables/batches/chunks, so settle stays bounded.
    if (shouldAbort) {
      poll = setInterval(() => {
        if (shouldAbort()) {
          cancel.aborted = true;
          if (!cancel.reason) cancel.reason = 'restore-cancelled-by-owner';
          const e = new Error('restore-cancelled-by-owner');
          (e as { code?: string }).code = 'restore-cancelled-by-owner';
          reject(e);
        }
      }, 1000);
      poll.unref?.();
    }
  });
  try {
    return await Promise.race([buildPromise, timeout]);
  } catch (e) {
    cancel.aborted = true;
    if (!cancel.reason)
      cancel.reason = (e as Error).message || 'backup-cancelled';
    // استقرار البناء قبل أي وسم/حذف: الـrunner يتحرر داخل build.
    await buildPromise.catch(() => undefined);
    throw e;
  } finally {
    if (timer) clearTimeout(timer);
    if (poll) clearInterval(poll);
  }
}

/** بثّ JSON مضغوطًا إلى قطع: المنتج يكتب، والمستهلك يقطّع ويكتب
 *  القطع (flushChunk قد يرمي quota-abort/lease-lost). أي رمي من
 *  المستهلك يضبط الإلغاء ويدمّر gzip فيستيقظ المنتج المنتظر
 *  drain فورًا بدل التعليق على ستريم ميت (D-BK2)، والعكس: خطأ
 *  المنتج يدمّر gzip وينتظر استقرار المستهلك قبل الرمي. */
export async function streamGzipToChunks(opts: {
  produce: (write: (s: string) => Promise<void>) => Promise<void>;
  flushChunk: (buf: Buffer) => Promise<void>;
  chunkBytes: number;
  cancel: BackupCancel;
  /** When set, the gzip stream is wrapped in the AES-256-GCM
   *  envelope (backup-crypto.ts): header prefix first, GCM tag
   *  last. sizeBytes/sha256 then cover the CIPHERTEXT file as
   *  stored/downloaded. Without a key: legacy plaintext gzip. */
  encryptionKey?: Buffer | null;
  encryptionContext?: string;
}): Promise<{ sizeBytes: number; sha256: string }> {
  const { cancel } = opts;
  const gzip = createGzip({ level: 6 });
  const enc = opts.encryptionKey
    ? createBackupCipherStream(
        opts.encryptionKey,
        opts.encryptionContext ?? 'db-backup',
      )
    : null;
  if (enc) gzip.pipe(enc.cipher);
  const output = enc ? enc.cipher : gzip;
  const fileHash = createHash('sha256');
  let sizeBytes = 0;
  let pending: Buffer[] = [];
  let pendingBytes = 0;
  let streamError: Error | null = null;
  const gzDone = (async () => {
    const emit = async (buf: Buffer) => {
      fileHash.update(buf);
      sizeBytes += buf.length;
      pending.push(buf);
      pendingBytes += buf.length;
      while (pendingBytes >= opts.chunkBytes) {
        const joined = Buffer.concat(pending);
        await opts.flushChunk(joined.subarray(0, opts.chunkBytes));
        const rest = joined.subarray(opts.chunkBytes);
        pending = rest.length ? [Buffer.from(rest)] : [];
        pendingBytes = rest.length;
      }
    };
    if (enc) await emit(enc.prefix);
    for await (const chunk of output) {
      await emit(chunk as Buffer);
    }
    if (enc) await emit(enc.cipher.getAuthTag());
    if (pendingBytes > 0) {
      throwIfBackupCancelled(cancel);
      await opts.flushChunk(Buffer.concat(pending));
    }
  })().catch((e: Error) => {
    // Premature close التابع لتدمير gzip بعد خطأ منتج/مهلة ليس
    // السبب الجذري — السبب هو ما ضبط الإلغاء أولًا.
    if (!cancel.aborted || cancel.reason === e.message) streamError = e;
    cancel.aborted = true;
    if (!cancel.reason) cancel.reason = e.message || 'backup-cancelled';
    gzip.destroy();
    if (enc) enc.cipher.destroy();
    throw e;
  });
  // منع unhandled rejection إن فشل المنتج قبل await gzDone.
  gzDone.catch(() => undefined);

  const write = async (s: string): Promise<void> => {
    throwIfBackupCancelled(cancel);
    if (gzip.destroyed) throw new Error(cancel.reason || 'backup-cancelled');
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        gzip.off('error', onError);
        gzip.off('close', onClose);
        gzip.off('drain', onDrain);
      };
      const onError = (e: Error) => {
        cleanup();
        reject(e);
      };
      const onClose = () => {
        cleanup();
        reject(new Error(cancel.reason || 'backup-cancelled'));
      };
      const onDrain = () => {
        cleanup();
        resolve();
      };
      gzip.once('error', onError);
      gzip.once('close', onClose);
      if (gzip.write(s)) {
        cleanup();
        resolve();
      } else {
        gzip.once('drain', onDrain);
      }
    });
    throwIfBackupCancelled(cancel);
  };

  try {
    await opts.produce(write);
    throwIfBackupCancelled(cancel);
    gzip.end();
    await gzDone;
  } catch (e) {
    cancel.aborted = true;
    if (!cancel.reason)
      cancel.reason = (e as Error).message || 'backup-cancelled';
    gzip.destroy();
    if (enc) enc.cipher.destroy();
    await gzDone.catch(() => undefined);
    // خطأ المستهلك (quota-abort/lease-lost) هو السبب الجذري حتى
    // لو استيقظ المنتج بخطأ إلغاء تابع له.
    throw streamError ?? e;
  }
  return { sizeBytes, sha256: fileHash.digest('hex') };
}

// ---------- Final-security: external media reference inventory ----------
// The backup contains DB rows only. Uploaded photos/receipts live in
// Supabase Storage buckets (photos / photos-private); rows carry
// their URLs. A restore that forgets the buckets yields a database
// full of broken image references, so every backup manifest now
// inventories the external references it depends on: distinct
// bucket/object paths, per-bucket counts, and a sha256 over the
// sorted path list. The recovery checklist compares that inventory
// against the restored buckets BEFORE traffic opens. Data-URL
// images stored in columns are inside the backup and are counted
// separately (they need no bucket restore).
export interface ExternalMediaInventory {
  storage_refs_total: number;
  storage_refs_distinct: number;
  by_bucket: Record<string, number>;
  /** sha256 of the sorted distinct "bucket/path" list, one per line. */
  paths_sha256: string;
  data_url_images: number;
  note: string;
}

const STORAGE_REF_RE =
  /\/storage\/v1\/object\/(?:public\/|sign\/)?([A-Za-z0-9._-]+)\/([^\s"'<>?#\\]+)/g;

export class ExternalMediaCollector {
  private paths = new Set<string>();
  private total = 0;
  private dataUrls = 0;

  /** Feed every scanned row (any nested strings are inspected). */
  addValue(value: unknown, seen: WeakSet<object> = new WeakSet()): void {
    if (typeof value === 'string') {
      if (value.startsWith('data:image/')) {
        this.dataUrls++;
        return;
      }
      if (!value.includes('/storage/v1/object/')) return;
      STORAGE_REF_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = STORAGE_REF_RE.exec(value)) !== null) {
        this.total++;
        let path = m[2];
        try {
          path = decodeURIComponent(path);
        } catch {
          /* keep raw */
        }
        this.paths.add(`${m[1]}/${path}`);
      }
      return;
    }
    if (Array.isArray(value)) {
      if (seen.has(value)) return;
      seen.add(value);
      for (const v of value) this.addValue(v, seen);
      return;
    }
    if (
      value &&
      typeof value === 'object' &&
      !(value instanceof Date) &&
      !Buffer.isBuffer(value)
    ) {
      if (seen.has(value)) return;
      seen.add(value);
      for (const v of Object.values(value as Record<string, unknown>)) {
        this.addValue(v, seen);
      }
    }
  }

  /** Distinct "bucket/path" refs, sorted — the exact object list a
   *  media backup (tools/media-backup.js) must cover for this DB
   *  backup. Deliberately NOT embedded in the manifest: at scale
   *  the path list would bloat every backup header + manifest row;
   *  the offsite media-manifest.json carries per-object
   *  path/size/sha256 instead, and paths_sha256 ties the two. */
  sortedPaths(): string[] {
    return [...this.paths].sort();
  }

  inventory(): ExternalMediaInventory {
    const sorted = this.sortedPaths();
    const byBucket: Record<string, number> = {};
    for (const p of sorted) {
      const bucket = p.slice(0, p.indexOf('/'));
      byBucket[bucket] = (byBucket[bucket] ?? 0) + 1;
    }
    return {
      storage_refs_total: this.total,
      storage_refs_distinct: sorted.length,
      by_bucket: byBucket,
      paths_sha256: createHash('sha256')
        .update(sorted.join('\n'))
        .digest('hex'),
      data_url_images: this.dataUrls,
      note:
        'ملفات Storage (photos/photos-private) ليست داخل النسخة — ' +
        'الروابط فقط. لازم استعادة الدلاء بنفس الأسماء والمسارات ' +
        'والتحقق من هذا الجرد قبل فتح حركة المستخدمين، وإلا الصور ' +
        'والإيصالات هتظهر مكسورة.',
    };
  }
}
