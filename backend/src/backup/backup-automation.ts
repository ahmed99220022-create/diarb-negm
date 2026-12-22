// Phase 5 Team A — backup AUTOMATION foundations, kept OFF.
//
// Everything here is pure (no Nest, no DB, no network except through an
// injected fetch) so jest covers it directly, like backup-math.ts.
// Nothing in this module activates anything: every automation switch
// defaults OFF, config errors are fail-closed codes (never values), and
// the offsite/alert hooks refuse to pretend — an enabled flag without a
// complete, safe configuration is an error, not a silent no-op success.
//
// Activation (real key, real destination, schedule on) remains an
// owner-approved operational step; see docs/backup-automation.md and
// docs/backup-encryption-operations.md (key custody).
import {
  NIGHTLY_ALERT_HOUR_CAIRO,
  NIGHTLY_HOUR_CAIRO,
  NIGHTLY_KEEP,
  nightlyDateKey,
  nightlyDecision,
} from './backup-math';
import type { NightlyDecision, NightlyState } from './backup-math';
import { BACKUP_BOOL_ENV_VARS, envBoolCollect } from '../env-bool';
import {
  fetchPinnedPublicUrl,
  isLoopbackHostLiteral,
  isPublicHostLiteral,
  type DnsLookupFn,
} from '../ssrf-guard';
import { isLocalDevEnv, isProductionLike } from '../prod-env';

export interface BackupAutomationConfig {
  /** PLATFORM_BACKUP_ENABLED — master switch, default OFF. */
  enabled: boolean;
  schedule: { hourCairo: number; alertHourCairo: number };
  retention: {
    /** BACKUP_RETENTION_TIERS_ENABLED — default OFF = legacy keep-7. */
    tiersEnabled: boolean;
    dailyKeep: number;
    weeklyKeep: number;
    monthlyKeep: number;
  };
  encryptionRequired: boolean;
  offsite: {
    /** BACKUP_OFFSITE_ENABLED — default OFF; no destination configured. */
    enabled: boolean;
    required: boolean;
    /** All destination env names present (values never returned). */
    configured: boolean;
    prefix: string;
    /** BACKUP_OFFSITE_RETENTION_ENABLED — default OFF: no offsite
     *  object is ever deleted until the owner turns this on. */
    retentionEnabled: boolean;
    /** BACKUP_OFFSITE_RETENTION_KEEP — complete offsite sets kept
     *  when retention is enabled (owner-adjustable, 1..365). */
    retentionKeep: number;
    /** BACKUP_OFFSITE_DELETE_ENABLED — default OFF (adv8-backup
     *  P1-2, UNAPPROVED EXCEPTION made safe-by-default): deleting
     *  a local backup must NOT delete its offsite (B2) copy
     *  until Hassan/Ahmed explicitly approve that behaviour and
     *  the owner sets this flag. Even when ON, only an explicit
     *  MANUAL owner delete may remove the offsite set —
     *  retention and quota-emergency pruning never delete
     *  offsite objects (irreversible, no per-delete owner
     *  decision). The offsite retention sweep additionally
     *  requires BOTH this flag and retentionEnabled. */
    deleteEnabled: boolean;
  };
  alerts: {
    /** BACKUP_ALERT_WEBHOOK_ENABLED — default OFF. */
    webhookEnabled: boolean;
    /** A valid https webhook URL is present (URL never returned). */
    webhookConfigured: boolean;
  };
  keyCustody: {
    /** BACKUP_ENCRYPTION_KEY or _KEY_FILE name present (presence only). */
    keyConfigured: boolean;
    bothKeyVarsSet: boolean;
    /** BACKUP_ENCRYPTION_KEY_OLD/_OLD_FILE present (decrypt-only). */
    oldKeyConfigured: boolean;
  };
  /** Fail-closed config error CODES only — never env values. */
  errors: string[];
}

const OFFSITE_REQUIRED_VARS = [
  'BACKUP_OFFSITE_ENDPOINT',
  'BACKUP_OFFSITE_BUCKET',
  'BACKUP_OFFSITE_REGION',
  'BACKUP_OFFSITE_ACCESS_KEY_ID',
  'BACKUP_OFFSITE_SECRET_ACCESS_KEY',
] as const;

function boolEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  errors: string[],
): boolean {
  // Same normalization as the boot gate (TRUE/true): an invalid
  // value is a collected config error, never a silent false.
  return envBoolCollect(env, name, errors);
}
function present(env: NodeJS.ProcessEnv, name: string): boolean {
  return (env[name] ?? '').trim().length > 0;
}
function intEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  min: number,
  max: number,
  errors: string[],
): number {
  const raw = (env[name] ?? '').trim();
  if (!raw) return fallback;
  if (!/^-?\d+$/.test(raw)) {
    errors.push(`invalid-${name.toLowerCase()}`);
    return fallback;
  }
  const n = Number(raw);
  if (n < min || n > max) {
    errors.push(`out-of-range-${name.toLowerCase()}`);
    return fallback;
  }
  return n;
}

/** Parse + validate automation config. Defaults reproduce today's
 *  behaviour exactly (03:00 Cairo, alert 04:00, keep 7, all OFF).
 *  Any invalid value yields an error code; callers must fail closed
 *  (no backup creation, no export, no webhook) while errors exist
 *  AND the master switch is on — a typo can never silently turn a
 *  required protection into no protection, nor widen retention. */
export function parseBackupAutomationConfig(
  env: NodeJS.ProcessEnv = process.env,
): BackupAutomationConfig {
  const errors: string[] = [];
  const hourCairo = intEnv(
    env,
    'BACKUP_NIGHTLY_HOUR_CAIRO',
    NIGHTLY_HOUR_CAIRO,
    0,
    23,
    errors,
  );
  const alertHourCairo = intEnv(
    env,
    'BACKUP_NIGHTLY_ALERT_HOUR_CAIRO',
    Math.min(23, hourCairo + 1) === hourCairo + 1
      ? hourCairo + 1
      : NIGHTLY_ALERT_HOUR_CAIRO,
    0,
    23,
    errors,
  );
  if (alertHourCairo <= hourCairo)
    errors.push('alert-hour-not-after-schedule-hour');

  const dailyKeep = intEnv(
    env,
    'BACKUP_RETENTION_DAILY_KEEP',
    NIGHTLY_KEEP,
    1,
    31,
    errors,
  );
  const weeklyKeep = intEnv(
    env,
    'BACKUP_RETENTION_WEEKLY_KEEP',
    4,
    0,
    12,
    errors,
  );
  const monthlyKeep = intEnv(
    env,
    'BACKUP_RETENTION_MONTHLY_KEEP',
    3,
    0,
    24,
    errors,
  );

  // Validate switches this parser does not itself consume
  // (nightly kill switch, force-path-style) so a typo there is a
  // config error here too, not silent runtime divergence.
  for (const name of BACKUP_BOOL_ENV_VARS) {
    if (
      name === 'PLATFORM_BACKUP_NIGHTLY_DISABLED' ||
      name === 'BACKUP_OFFSITE_FORCE_PATH_STYLE'
    )
      boolEnv(env, name, errors);
  }
  const encryptionRequired = boolEnv(env, 'BACKUP_ENCRYPTION_REQUIRED', errors);
  const offsiteEnabled = boolEnv(env, 'BACKUP_OFFSITE_ENABLED', errors);
  const offsiteRequired = boolEnv(env, 'BACKUP_OFFSITE_REQUIRED', errors);
  const offsiteConfigured = OFFSITE_REQUIRED_VARS.every((n) => present(env, n));
  if (offsiteRequired && !offsiteEnabled)
    errors.push('offsite-required-but-not-enabled');
  if (offsiteEnabled && !offsiteConfigured)
    errors.push('offsite-enabled-but-incomplete-config');
  // A plaintext full-DB copy must never leave the platform: offsite
  // export is only meaningful on top of required encryption.
  if (offsiteEnabled && !encryptionRequired)
    errors.push('offsite-requires-encryption-required');
  // Adv3 P2-5: in production the endpoint must be a public https
  // origin — a dev-copied loopback/internal endpoint is a config
  // error here too, not only at the boot gate.
  if (
    offsiteEnabled &&
    present(env, 'BACKUP_OFFSITE_ENDPOINT') &&
    isProductionLike(env)
  ) {
    let ok = false;
    try {
      const u = new URL((env.BACKUP_OFFSITE_ENDPOINT ?? '').trim());
      ok =
        u.protocol === 'https:' &&
        isPublicHostLiteral(u.hostname) &&
        !u.username &&
        !u.password &&
        !u.search &&
        !u.hash &&
        (u.pathname === '/' || u.pathname === '');
    } catch {
      ok = false;
    }
    if (!ok) errors.push('offsite-endpoint-not-public-https');
  }

  const webhookEnabled = boolEnv(env, 'BACKUP_ALERT_WEBHOOK_ENABLED', errors);
  let webhookConfigured = false;
  if (present(env, 'BACKUP_ALERT_WEBHOOK_URL')) {
    try {
      const u = new URL((env.BACKUP_ALERT_WEBHOOK_URL ?? '').trim());
      webhookConfigured =
        u.protocol === 'https:' &&
        !u.username &&
        !u.password &&
        (!isProductionLike(env) || isPublicHostLiteral(u.hostname));
    } catch {
      webhookConfigured = false;
    }
  }
  if (webhookEnabled && !webhookConfigured)
    errors.push('alert-webhook-enabled-but-not-https-configured');

  const keyConfigured =
    present(env, 'BACKUP_ENCRYPTION_KEY') ||
    present(env, 'BACKUP_ENCRYPTION_KEY_FILE');
  const bothKeyVarsSet =
    present(env, 'BACKUP_ENCRYPTION_KEY') &&
    present(env, 'BACKUP_ENCRYPTION_KEY_FILE');
  if (bothKeyVarsSet) errors.push('both-backup-key-vars-set');
  const oldKeyConfigured =
    present(env, 'BACKUP_ENCRYPTION_KEY_OLD') ||
    present(env, 'BACKUP_ENCRYPTION_KEY_OLD_FILE');
  if (
    present(env, 'BACKUP_ENCRYPTION_KEY_OLD') &&
    present(env, 'BACKUP_ENCRYPTION_KEY_OLD_FILE')
  )
    errors.push('both-backup-old-key-vars-set');
  if (oldKeyConfigured && !keyConfigured)
    errors.push('old-backup-key-without-current-key');
  if (encryptionRequired && !keyConfigured)
    errors.push('encryption-required-but-no-key-configured');

  const offsiteRetentionKeep = intEnv(
    env,
    'BACKUP_OFFSITE_RETENTION_KEEP',
    14,
    1,
    365,
    errors,
  );
  const prefixRaw = (env.BACKUP_OFFSITE_PREFIX ?? 'diarb-negm')
    .trim()
    .replace(/^\/+|\/+$/g, '');
  const prefix =
    /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(prefixRaw) && !prefixRaw.includes('..')
      ? prefixRaw
      : 'diarb-negm';
  if (prefix !== prefixRaw) errors.push('invalid-backup-offsite-prefix');

  return {
    enabled: boolEnv(env, 'PLATFORM_BACKUP_ENABLED', errors),
    schedule: { hourCairo, alertHourCairo },
    retention: {
      tiersEnabled: boolEnv(env, 'BACKUP_RETENTION_TIERS_ENABLED', errors),
      dailyKeep,
      weeklyKeep,
      monthlyKeep,
    },
    encryptionRequired,
    offsite: {
      enabled: offsiteEnabled,
      required: offsiteRequired,
      configured: offsiteConfigured,
      prefix,
      retentionEnabled: boolEnv(
        env,
        'BACKUP_OFFSITE_RETENTION_ENABLED',
        errors,
      ),
      retentionKeep: offsiteRetentionKeep,
      deleteEnabled: boolEnv(env, 'BACKUP_OFFSITE_DELETE_ENABLED', errors),
    },
    alerts: { webhookEnabled, webhookConfigured },
    keyCustody: { keyConfigured, bothKeyVarsSet, oldKeyConfigured },
    errors,
  };
}

/** Safe status summary for the admin list endpoint: booleans, counts
 *  and error codes only — no URLs, bucket, prefix value, or key data. */
export function backupAutomationStatus(env: NodeJS.ProcessEnv = process.env) {
  const c = parseBackupAutomationConfig(env);
  return {
    enabled: c.enabled,
    scheduleHourCairo: c.schedule.hourCairo,
    alertHourCairo: c.schedule.alertHourCairo,
    retentionTiersEnabled: c.retention.tiersEnabled,
    retention: {
      dailyKeep: c.retention.dailyKeep,
      weeklyKeep: c.retention.weeklyKeep,
      monthlyKeep: c.retention.monthlyKeep,
    },
    encryptionRequired: c.encryptionRequired,
    keyConfigured: c.keyCustody.keyConfigured,
    oldKeyConfigured: c.keyCustody.oldKeyConfigured,
    // Provider-side B2 bucket lifecycle (old versions / incomplete
    // multipart) is NOT managed by this app: the bucket-restricted
    // key must not hold bucket-admin rights. Explicit state, owner
    // decision pending — see docs/backup-automation.md. App-side
    // offsite retention above is separate and OFF by default.
    offsiteBucketLifecycle: 'unmanaged-owner-decision-pending',
    offsiteEnabled: c.offsite.enabled,
    offsiteRequired: c.offsite.required,
    offsiteConfigured: c.offsite.configured,
    offsiteRetentionEnabled: c.offsite.retentionEnabled,
    offsiteRetentionKeep: c.offsite.retentionKeep,
    // Adv8-backup P1-2: offsite deletion is an unapproved
    // exception kept OFF by default; status names it so the
    // owner panel never implies B2 copies follow local deletes.
    offsiteDeleteEnabled: c.offsite.deleteEnabled,
    offsiteDeleteApproval: c.offsite.deleteEnabled
      ? 'owner-enabled-manual-delete-only'
      : 'pending-hassan-ahmed-approval-default-off',
    alertWebhookEnabled: c.alerts.webhookEnabled,
    alertWebhookConfigured: c.alerts.webhookConfigured,
    configErrors: c.errors,
  };
}

/** Nightly decision honouring the configured Cairo hours. */
export function scheduledNightlyDecision(
  now: Date,
  state: NightlyState,
  config: BackupAutomationConfig,
): NightlyDecision {
  return nightlyDecision(now, state, {
    hourCairo: config.schedule.hourCairo,
    alertHourCairo: config.schedule.alertHourCairo,
  });
}

// ---------- Tiered (GFS) retention ----------
export interface RetentionRow {
  id: string;
  kind: string;
  status: string;
  nightlyDateCairo: unknown;
  createdAt?: unknown;
}
export interface TieredRetentionPlan {
  victims: string[];
  /** id -> tier reasons it is kept ('daily'|'weekly'|'monthly'|'protected'). */
  kept: Record<string, string[]>;
}

/** ISO-8601 week key (Mon-start) for a YYYY-MM-DD date, or null. */
export function isoWeekKey(dateKey: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (Number.isNaN(d.getTime())) return null;
  const day = (d.getUTCDay() + 6) % 7; // Mon=0
  d.setUTCDate(d.getUTCDate() - day + 3); // Thursday of this week
  const isoYear = d.getUTCFullYear();
  const firstThu = new Date(Date.UTC(isoYear, 0, 4));
  const fDay = (firstThu.getUTCDay() + 6) % 7;
  firstThu.setUTCDate(firstThu.getUTCDate() - fDay + 3);
  const week =
    1 + Math.round((d.getTime() - firstThu.getTime()) / (7 * 86_400_000));
  return `${isoYear}-W${String(week).padStart(2, '0')}`;
}

/** Grandfather-father-son retention over ready nightlies, newest
 *  first: keep the newest `dailyKeep`, plus the newest backup of each
 *  of the most recent `weeklyKeep` ISO weeks and `monthlyKeep`
 *  calendar months (union — a backup kept by any tier survives).
 *  Manual/running/failed rows are NEVER victims here (manual deletion
 *  stays manual; failed rows have their own 30-day cleanup), rows
 *  with an unparseable nightly date are protected (never delete what
 *  we cannot classify), and the newest ready nightly always survives
 *  even if dailyKeep were misconfigured to its minimum. */
export function tieredRetentionPlan(
  rowsNewestFirst: RetentionRow[],
  policy: { dailyKeep: number; weeklyKeep: number; monthlyKeep: number },
): TieredRetentionPlan {
  const kept: Record<string, string[]> = {};
  const keep = (id: string, reason: string) => {
    (kept[id] ??= []).push(reason);
  };
  const nightlies = rowsNewestFirst.filter(
    (r) => r.kind === 'nightly' && r.status === 'ready',
  );
  for (const r of rowsNewestFirst) {
    if (!(r.kind === 'nightly' && r.status === 'ready'))
      keep(r.id, 'protected');
  }
  nightlies
    .slice(0, Math.max(1, policy.dailyKeep))
    .forEach((r) => keep(r.id, 'daily'));
  const seenWeeks = new Set<string>();
  const seenMonths = new Set<string>();
  for (const r of nightlies) {
    const dateKey = nightlyDateKey(r.nightlyDateCairo);
    if (!dateKey) {
      keep(r.id, 'protected');
      continue;
    }
    const week = isoWeekKey(dateKey);
    if (week && !seenWeeks.has(week)) {
      seenWeeks.add(week);
      if (seenWeeks.size <= policy.weeklyKeep) keep(r.id, 'weekly');
    }
    const month = dateKey.slice(0, 7);
    if (!seenMonths.has(month)) {
      seenMonths.add(month);
      if (seenMonths.size <= policy.monthlyKeep) keep(r.id, 'monthly');
    }
  }
  const victims = nightlies.filter((r) => !kept[r.id]).map((r) => r.id);
  return { victims, kept };
}

// ---------- Offsite export interface (OFF) ----------
export interface OffsiteExportInput {
  backupId: string;
  fileName: string;
  sha256: string | null;
  sizeBytes: number;
  encrypted: boolean;
  keyId?: string | null;
}
export type OffsiteExportPlan =
  | { action: 'skip-disabled' }
  | { action: 'refuse'; reason: string }
  | {
      action: 'export';
      objectKey: string;
      sha256SidecarKey: string;
      manifestKey: string;
      verifyAfterPut: true;
      deleteLocalAfterExport: false;
    };

/** Plan the offsite export of one ready DB backup. The service
 *  performs the upload itself behind this plan (offsite-upload.ts,
 *  wired 2026-12-18 after the first activation attempt proved the
 *  old plan-only hook put nothing in the bucket) and audits
 *  'backup.offsite_uploaded' only after HEAD verification, so
 *  enabling the flag can never silently look like a completed
 *  offsite copy. Plaintext is always refused. */
export function offsiteExportPlan(
  input: OffsiteExportInput,
  config: BackupAutomationConfig,
): OffsiteExportPlan {
  if (!config.offsite.enabled) return { action: 'skip-disabled' };
  if (config.errors.length)
    return { action: 'refuse', reason: 'config-invalid' };
  if (!input.encrypted) return { action: 'refuse', reason: 'plaintext-backup' };
  if (!input.sha256 || !/^[0-9a-f]{64}$/i.test(input.sha256)) {
    return { action: 'refuse', reason: 'missing-sha256' };
  }
  if (!(input.sizeBytes > 0))
    return { action: 'refuse', reason: 'empty-backup' };
  // Refuse (never silently basename-sanitize) any path-bearing name:
  // a traversal-shaped fileName means the caller is not the backup
  // service's own generated name.
  const safeName = input.fileName;
  if (
    /[\\/]/.test(safeName) ||
    safeName.includes('..') ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]*\.enc$/.test(safeName)
  ) {
    return { action: 'refuse', reason: 'unsafe-file-name' };
  }
  const objectKey = `${config.offsite.prefix}/database/${safeName}`;
  return {
    action: 'export',
    objectKey,
    sha256SidecarKey: `${objectKey}.sha256`,
    manifestKey: `${objectKey}.manifest.json`,
    verifyAfterPut: true,
    deleteLocalAfterExport: false,
  };
}

// ---------- Offsite lifecycle / retention (owner-gated, OFF) ----------
export interface OffsiteRetentionPlan {
  /** Complete sets (object + sidecar + manifest) kept, newest first. */
  keptSets: string[];
  /** Object keys to delete: sets beyond `keep`, plus orphaned
   *  partial sets (see below). Empty when nothing is excess. */
  victimKeys: string[];
  /** Partial sets found (missing object/sidecar/manifest). */
  orphanSets: string[];
}

/** Pure retention plan over the offsite prefix listing. A set is the
 *  `.enc` object plus its `.sha256` sidecar and `.manifest.json`,
 *  grouped by base key and ordered by the Cairo stamp embedded in
 *  the file name (lexical fallback). Keep the newest `keep` COMPLETE
 *  sets; older complete sets are victims. Partial sets are upload
 *  orphans (a failed upload now rolls its own objects back, so these
 *  are pre-fix leftovers or a crash mid-upload): every partial set
 *  except the single newest one is a victim — the newest partial may
 *  be an upload still in flight and is never touched. Keys outside
 *  the `<prefix>/database/*.enc*` shape are ignored entirely (never
 *  deleted). This planner deletes nothing; execution is gated by
 *  BACKUP_OFFSITE_RETENTION_ENABLED (default OFF) in the service. */
export function offsiteRetentionPlan(
  keys: string[],
  keep: number,
): OffsiteRetentionPlan {
  const sets = new Map<string, Set<string>>();
  for (const key of keys) {
    const m = /^(.*\.enc)(\.sha256|\.manifest\.json)?$/.exec(key);
    if (!m || !key.includes('/database/')) continue;
    const baseKey = m[1];
    if (!sets.has(baseKey)) sets.set(baseKey, new Set());
    sets.get(baseKey)!.add(key);
  }
  const stampOf = (baseKey: string) =>
    /-(\d{8}-\d{6})-cairo-/.exec(baseKey)?.[1] ?? '';
  const ordered = [...sets.keys()].sort((a, b) => {
    const sa = stampOf(a);
    const sb = stampOf(b);
    if (sa !== sb) return sa < sb ? 1 : -1;
    return a < b ? 1 : -1;
  });
  const isComplete = (baseKey: string) => {
    const members = sets.get(baseKey)!;
    return (
      members.has(baseKey) &&
      members.has(`${baseKey}.sha256`) &&
      members.has(`${baseKey}.manifest.json`)
    );
  };
  const complete = ordered.filter(isComplete);
  const orphans = ordered.filter((k) => !isComplete(k));
  const keepN = Math.max(1, Math.floor(keep) || 1);
  const keptSets = complete.slice(0, keepN);
  const victimKeys: string[] = [];
  for (const baseKey of complete.slice(keepN))
    victimKeys.push(...[...sets.get(baseKey)!].sort());
  // Orphans: all but the newest partial set (possible in-flight).
  for (const baseKey of orphans.slice(1))
    victimKeys.push(...[...sets.get(baseKey)!].sort());
  return { keptSets, victimKeys, orphanSets: orphans };
}

// ---------- Alerting hooks (owner notify + optional webhook OFF) ----------
export type BackupAlertType =
  | 'backup_nightly_missing'
  | 'backup_quota'
  | 'backup_config_invalid'
  | 'backup_offsite_refused'
  | 'backup_offsite_failed'
  | 'backup_failed'
  | 'audit_chain_stale'
  | 'audit_chain_broken';
export interface BackupAlertEvent {
  type: BackupAlertType;
  /** Dedupe key (per Cairo day / per backup) — sinks must honour it. */
  dedupeKey: string;
  backupId?: string | null;
  /** Machine code only (e.g. 'quota-refused'); never raw error text. */
  reasonCode?: string;
}
export interface BackupAlertSinks {
  ownerNotify: (event: BackupAlertEvent) => Promise<void>;
  /** Injected for tests only. Without it the real send goes
   *  through fetchPinnedPublicUrl (sec-adv4 P2-2). Only called
   *  when the webhook is enabled AND https-configured. */
  fetchFn?: typeof fetch;
  /** Test seam for the pinned path's DNS (rebinding negatives). */
  lookupFn?: DnsLookupFn;
  webhookUrl?: string;
  timeoutMs?: number;
  nowMs?: number;
}
export interface BackupAlertResult {
  ownerNotified: boolean;
  webhook: 'disabled' | 'sent' | 'failed' | 'deduped';
}

/** Webhook dedupe state (adv3 P2-4): config-invalid/alert-missing
 *  used to POST every minute for the whole outage — the dedupeKey
 *  was only in the payload. Same type+dedupeKey now sends once per
 *  24h on success, retries at most every 15m on failure. Owner
 *  in-app notify already dedupes in the DB and always runs. */
const webhookDedupe = new Map<string, { at: number; ok: boolean }>();
/** Adv4 P2-6: in-flight sends — two concurrent dispatches of
 *  the same alert used to both POST before either recorded its
 *  result. The second now dedupes against the in-flight one. */
const webhookInFlight = new Set<string>();
export function clearBackupAlertDedupeForTests(): void {
  webhookDedupe.clear();
  webhookInFlight.clear();
}
/** Adv4 P2-6: prune expired dedupe entries on every dispatch —
 *  the map used to grow with daily/per-backup keys for the
 *  whole process lifetime. Entries older than the 24h success
 *  window can never dedupe again. (Per-replica dedupe remains:
 *  owner in-app notify dedupes in DB; the webhook may repeat
 *  once per replica per window — documented, bounded.) */
function pruneWebhookDedupe(nowMs: number): void {
  for (const [k, v] of webhookDedupe) {
    if (nowMs - v.at >= 24 * 3600_000) webhookDedupe.delete(k);
  }
}

/** Dispatch one alert. Owner in-app notify is the always-on sink
 *  (existing behaviour); the webhook is an OFF-by-default second sink.
 *  Payload is an allowlist (type/dedupe/backupId/reasonCode/time) —
 *  no file names, sizes, hashes, env values or error text leave.
 *  Alert failure never throws into the backup path. */
export async function dispatchBackupAlert(
  event: BackupAlertEvent,
  config: BackupAutomationConfig,
  sinks: BackupAlertSinks,
): Promise<BackupAlertResult> {
  let ownerNotified = false;
  try {
    await sinks.ownerNotify(event);
    ownerNotified = true;
  } catch {
    /* logged by sink */
  }
  if (
    !config.alerts.webhookEnabled ||
    !config.alerts.webhookConfigured ||
    !sinks.webhookUrl ||
    config.errors.length
  ) {
    return { ownerNotified, webhook: 'disabled' };
  }
  const dedupeId = `${event.type}:${event.dedupeKey}`;
  const nowMs = sinks.nowMs ?? Date.now();
  pruneWebhookDedupe(nowMs);
  const prior = webhookDedupe.get(dedupeId);
  if (prior && nowMs - prior.at < (prior.ok ? 24 * 3600_000 : 15 * 60_000)) {
    return { ownerNotified, webhook: 'deduped' };
  }
  if (webhookInFlight.has(dedupeId)) {
    return { ownerNotified, webhook: 'deduped' };
  }
  webhookInFlight.add(dedupeId);
  const payload = JSON.stringify({
    type: event.type,
    dedupeKey: event.dedupeKey,
    backupId: event.backupId ?? null,
    reasonCode: event.reasonCode ?? null,
    at: new Date().toISOString(),
  });
  try {
    let ok: boolean;
    if (sinks.fetchFn) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), sinks.timeoutMs ?? 5000);
      try {
        const res = await sinks.fetchFn(sinks.webhookUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: payload,
          signal: ctrl.signal,
          redirect: 'error',
        });
        ok = res.ok;
      } finally {
        clearTimeout(timer);
      }
    } else {
      // Sec-adv4 P2-2: the config check is literal-only, so a
      // public-shaped webhook host could rebind DNS to an internal
      // address and raw fetch would POST there. Same treatment as
      // the generic card gateway: resolve once, every answer
      // public, connect to the pinned IP, redirects never followed
      // (3xx = failed), default port only, body capped. Loopback
      // stays reachable only for an explicitly local target in a
      // local-dev env.
      let host = '';
      try {
        host = new URL(sinks.webhookUrl).hostname;
      } catch {
        host = '';
      }
      const res = await fetchPinnedPublicUrl(sinks.webhookUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: payload,
        timeoutMs: sinks.timeoutMs ?? 5000,
        maxBytes: 64 * 1024,
        allowLoopback: isLocalDevEnv() && isLoopbackHostLiteral(host),
        lookupFn: sinks.lookupFn,
      });
      ok = res.ok;
    }
    webhookDedupe.set(dedupeId, { at: nowMs, ok });
    return { ownerNotified, webhook: ok ? 'sent' : 'failed' };
  } catch {
    webhookDedupe.set(dedupeId, { at: nowMs, ok: false });
    return { ownerNotified, webhook: 'failed' };
  } finally {
    webhookInFlight.delete(dedupeId);
  }
}

/** BACKUP_OFFSITE_REQUIRED enforcement decision (audit
 *  2026-12-21): required + not-ok (refused/failed/skipped) is an
 *  explicit backup failure — never a silent 'ready'. */
export function offsiteRequiredFailure(outcome: {
  ok: boolean;
  required: boolean;
}): boolean {
  return outcome.required && !outcome.ok;
}
