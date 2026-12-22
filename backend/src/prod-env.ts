// Final production gate — ONE production-detection rule for the whole
// backend. Before this module, only db-config.ts knew about Railway
// markers; every other gate keyed off raw `NODE_ENV === 'production'`
// (or `LOCAL_DEV === 'true'`), so a Railway deploy that forgot
// NODE_ENV — or carried a stray LOCAL_DEV=true — silently re-enabled
// the test-code endpoint, phone-code return, mail file outbox,
// localhost CORS, loopback SSRF allowances and random-secret /
// random-seed-password fallbacks. Production-like now wins over
// every local-dev signal, everywhere, and test affordances require
// an explicit local-dev/test signal on a non-production-like env.
import {
  GLOBAL_RATE_LIMIT_IP_MAX,
  GLOBAL_RATE_LIMIT_USER_MAX,
} from './rate-limit-window';
import { REALTIME_SSE_MAX_CONNECTIONS_CEILING } from './push/realtime-capacity';
import { loadBackupKeysFromEnv } from './backup/backup-crypto';
import {
  BACKUP_BOOL_ENV_VARS,
  OPS_BOOL_ENV_VARS,
  parseEnvBool,
  parseOpsBool,
} from './env-bool';
import {
  parseBackupMaxMinutes,
  parseBackupQuotaBytes,
  parseRestoreGateMaxMinutes,
} from './backup/backup-math';
import { isPublicHostLiteral } from './ssrf-guard';

export type ProdEnv = Record<string, string | undefined>;

/** Platform-injected Railway markers (docs.railway.com/variables/
 *  reference). RAILWAY_API_TOKEN is deliberately NOT a marker: it is
 *  operator-set (hosting metrics) and may exist in a local shell. */
/** Platform-injected Render markers (render.com/docs/environment-variables).
 *  Render is the documented fallback host (render.yaml / MIGRATION-R50.md);
 *  a Render deploy that forgot NODE_ENV must be production-like too, or
 *  synchronize defaults ON and assertProductionConfig is skipped there.
 *  RENDER_EXTERNAL_URL is set for web services; RENDER=true is set on
 *  every Render service. Operator-set names are not markers. */
export const RENDER_MARKERS = [
  'RENDER',
  'RENDER_SERVICE_ID',
  'RENDER_EXTERNAL_URL',
  'RENDER_INSTANCE_ID',
] as const;

export const RAILWAY_MARKERS = [
  'RAILWAY_DEPLOYMENT_ID',
  'RAILWAY_ENVIRONMENT_NAME',
  'RAILWAY_ENVIRONMENT_ID',
  'RAILWAY_ENVIRONMENT',
  'RAILWAY_PROJECT_ID',
  'RAILWAY_SERVICE_ID',
  'RAILWAY_GIT_COMMIT_SHA',
] as const;

const norm = (v: string | undefined): string => (v ?? '').trim().toLowerCase();
const present = (v: string | undefined): boolean => (v ?? '').trim() !== '';

export function isProductionLike(env: ProdEnv = process.env): boolean {
  if (norm(env.NODE_ENV) === 'production') return true;
  return (
    RAILWAY_MARKERS.some((k) => present(env[k])) ||
    RENDER_MARKERS.some((k) => present(env[k]))
  );
}

/** Explicit local development / test, and NEVER production-like.
 *  NODE_ENV unset is not local dev: a bare `node dist/main.js` gets
 *  production behaviour for every test affordance (fail closed). */
export function isLocalDevEnv(env: ProdEnv = process.env): boolean {
  if (isProductionLike(env)) return false;
  const nodeEnv = norm(env.NODE_ENV);
  return (
    nodeEnv === 'development' ||
    nodeEnv === 'test' ||
    norm(env.LOCAL_DEV) === 'true'
  );
}

/** Test/debug affordances (_test/last-code, returned phone codes,
 *  mail file outbox, wipe pauses, loopback allowances) exist only
 *  here. In production-like envs they are absent, not just gated. */
export function testAffordancesAllowed(env: ProdEnv = process.env): boolean {
  return isLocalDevEnv(env);
}

const PLACEHOLDER_SECRETS = new Set([
  'change-me-to-a-long-random-secret',
  'ci-fake-jwt-secret-not-real',
]);

/** Auth-extra P2-10: length alone is not entropy — 'aaaa…' (32) or a
 *  short repeated pattern passed the old >=32 check and is trivially
 *  guessable as an HS256 key. Reject secrets with too few distinct
 *  characters, low per-character Shannon entropy, or a short period
 *  repeated to fill the length. A random base64/hex secret (32+
 *  chars) passes comfortably; a long passphrase does too. */
export function isLowEntropySecret(secret: string): boolean {
  const s = secret.trim();
  if (s.length < 32) return true;
  const distinct = new Set(s).size;
  if (distinct < 12) return true;
  const freq = new Map<string, number>();
  for (const c of s) freq.set(c, (freq.get(c) ?? 0) + 1);
  let entropy = 0;
  for (const n of freq.values()) {
    const p = n / s.length;
    entropy -= p * Math.log2(p);
  }
  if (entropy < 3.0) return true;
  for (let period = 1; period <= 8; period++) {
    let repeated = true;
    for (let i = period; i < s.length; i++) {
      if (s[i] !== s[i % period]) {
        repeated = false;
        break;
      }
    }
    if (repeated) return true;
  }
  return false;
}

/** Fail closed at boot in production-like envs: required config must
 *  be present and sane, and test-only switches must be absent. Only
 *  variable NAMES are reported, never values. No-op outside
 *  production-like envs (local dev keeps its random fallbacks).
 *
 *  Required: a real JWT_SECRET (>= 32 chars, not a published
 *  placeholder); a database target (DATABASE_URL, or the full
 *  DB_HOST/DB_USER/DB_PASSWORD/DB_NAME set — no localhost/dev
 *  defaults); a real mail transport (full Gmail API trio or
 *  MAIL_HOST — the file outbox is not a transport). Partial
 *  credential sets (Gmail trio, Supabase pair) are misconfiguration,
 *  not a fallback. Seed passwords stay gated in seed.ts itself:
 *  they are only required when seeding an empty DB. */
export function assertProductionConfig(env: ProdEnv = process.env): void {
  if (!isProductionLike(env)) return;
  const problems: string[] = [];

  const jwt = (env.JWT_SECRET ?? '').trim();
  if (!jwt) problems.push('JWT_SECRET is not set');
  else if (
    jwt.length < 32 ||
    PLACEHOLDER_SECRETS.has(jwt) ||
    isLowEntropySecret(jwt)
  ) {
    problems.push(
      'JWT_SECRET is too short, a published placeholder, or low-entropy (need >= 32 random chars)',
    );
  }

  if (present(env.DATABASE_URL)) {
    let ok = false;
    try {
      const u = new URL(env.DATABASE_URL!.trim());
      ok =
        (u.protocol === 'postgres:' || u.protocol === 'postgresql:') &&
        !!u.hostname;
    } catch {
      ok = false;
    }
    if (!ok) problems.push('DATABASE_URL is not a valid postgres:// URL');
  } else {
    const parts = ['DB_HOST', 'DB_USER', 'DB_PASSWORD', 'DB_NAME'].filter(
      (k) => !present(env[k]),
    );
    if (parts.length) {
      problems.push(
        `DATABASE_URL is not set and discrete DB config is incomplete (missing ${parts.join(', ')})`,
      );
    } else if (env.DB_PASSWORD!.trim() === 'diarbnegm_dev') {
      problems.push('DB_PASSWORD is the published local-dev default');
    }
  }

  // TLS verification must never be disabled in production
  // (auth remediation team 3): NODE_TLS_REJECT_UNAUTHORIZED=0 turns
  // off certificate checks process-wide, and a weak sslmode in a DB
  // URL can downgrade/fallback the database connection. The code
  // always passes an explicit verifying ssl object for remote DBs
  // (resolveDbSsl); refusing these env values makes a latent
  // misconfiguration visible instead of silently relying on that.
  if (norm(env.NODE_TLS_REJECT_UNAUTHORIZED) === '0') {
    problems.push(
      'NODE_TLS_REJECT_UNAUTHORIZED=0 is forbidden in production (disables TLS verification)',
    );
  }
  for (const key of ['DATABASE_URL', 'SCHEDULER_LOCK_DATABASE_URL']) {
    if (!present(env[key])) continue;
    try {
      const sslmode = new URL(env[key]!.trim()).searchParams
        .get('sslmode')
        ?.toLowerCase();
      if (
        sslmode &&
        !['require', 'verify-ca', 'verify-full'].includes(sslmode)
      ) {
        problems.push(
          `${key} sslmode=${sslmode} is forbidden in production (use sslmode=verify-full)`,
        );
      }
    } catch {
      /* invalid DATABASE_URL already reported above */
    }
  }

  const gmail = [
    'GMAIL_CLIENT_ID',
    'GMAIL_CLIENT_SECRET',
    'GMAIL_REFRESH_TOKEN',
  ];
  const gmailSet = gmail.filter((k) => present(env[k]));
  if (gmailSet.length > 0 && gmailSet.length < gmail.length) {
    problems.push(
      `partial Gmail API config (set: ${gmailSet.join(', ')}; need all three or none)`,
    );
  }
  if (gmailSet.length === 0 && !present(env.MAIL_HOST)) {
    problems.push(
      'no mail transport configured (need the Gmail API trio or MAIL_HOST)',
    );
  }

  const supa = ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'];
  const supaSet = supa.filter((k) => present(env[k]));
  if (supaSet.length === 1) {
    problems.push(
      `partial Supabase config (set: ${supaSet.join(', ')}; need both or neither)`,
    );
  }
  // Audit-api-edge (LOW): the service-role key is sent to whatever
  // SUPABASE_URL names — in production it must be an https origin
  // with no credentials/path, never plain http or an internal host.
  if (present(env.SUPABASE_URL)) {
    let ok = false;
    try {
      const u = new URL(env.SUPABASE_URL!.trim());
      ok =
        u.protocol === 'https:' &&
        !!u.hostname &&
        !u.username &&
        !u.password &&
        (u.pathname === '/' || u.pathname === '');
    } catch {
      ok = false;
    }
    if (!ok)
      problems.push(
        'SUPABASE_URL must be an https:// origin (no credentials, no path) in production',
      );
  }

  for (const origin of (env.CORS_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)) {
    let ok = false;
    try {
      ok = new URL(origin).protocol === 'https:';
    } catch {
      ok = false;
    }
    if (!ok)
      problems.push(
        'CORS_ORIGINS must contain only https:// origins in production',
      );
  }

  // Test-only switches must never ride along into production. The
  // gates already ignore them when production-like; refusing to boot
  // makes the misconfiguration visible instead of silently latent.
  if (norm(env.LOCAL_DEV) === 'true')
    problems.push('LOCAL_DEV=true is forbidden in production');
  if (norm(env.ALLOW_LOOPBACK_RECEIPT_PHOTOS) === '1') {
    problems.push('ALLOW_LOOPBACK_RECEIPT_PHOTOS=1 is forbidden in production');
  }
  if (norm(env.DB_LOGGING) === 'true')
    problems.push('DB_LOGGING=true is forbidden in production (SQL logs)');
  for (const k of Object.keys(env)) {
    if (
      k.startsWith('WIPE_TEST_PAUSE_') &&
      present(env[k]) &&
      Number(env[k]) > 0
    ) {
      problems.push(
        `${k} is a test-only switch and is forbidden in production`,
      );
    }
  }

  // Launch-gate audit: the global flood cap is env-tunable for local
  // test harnesses, so a harness value (huge / Infinity) or a
  // disabling/invalid one (0, negative, fractional, non-numeric)
  // must never ride into production. The resolver clamps as defence
  // in depth; here the misconfiguration refuses the boot instead of
  // being silently corrected. Unset/blank = the built-in defaults.
  for (const [k, max] of [
    ['GLOBAL_RATE_LIMIT_IP', GLOBAL_RATE_LIMIT_IP_MAX],
    ['GLOBAL_RATE_LIMIT_USER', GLOBAL_RATE_LIMIT_USER_MAX],
  ] as const) {
    if (!present(env[k])) continue;
    const raw = env[k]!.trim();
    const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(n) || n < 1 || n > max) {
      problems.push(
        `${k} must be an integer between 1 and ${max} in production ` +
          '(values above the ceiling effectively disable the global rate limit)',
      );
    }
  }

  // D-2: same rule for the global per-process SSE ceiling — an
  // invalid or above-ceiling REALTIME_SSE_MAX_CONNECTIONS would
  // silently disable admission shedding in production. The
  // resolver clamps as defence in depth; here it refuses boot.
  // Unset/blank = the built-in safe default.
  if (present(env.REALTIME_SSE_MAX_CONNECTIONS)) {
    const raw = env.REALTIME_SSE_MAX_CONNECTIONS!.trim();
    const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (
      !Number.isSafeInteger(n) ||
      n < 1 ||
      n > REALTIME_SSE_MAX_CONNECTIONS_CEILING
    ) {
      problems.push(
        'REALTIME_SSE_MAX_CONNECTIONS must be an integer between 1 and ' +
          `${REALTIME_SSE_MAX_CONNECTIONS_CEILING} in production ` +
          '(values above the ceiling effectively disable SSE admission shedding)',
      );
    }
  }

  // Scale flags (Phase3 Team C): flags OFF = no requirement (the
  // shipped default). But an operator who flips SCALE_REDIS_ENABLED
  // in production must get a real, encrypted Redis: plaintext
  // redis:// to a remote host sends the AUTH password and every
  // queued push payload / SSE event in cleartext, and a missing/
  // invalid URL would silently degrade to per-replica behaviour
  // while the operator believes replicas share state.
  // Phase7-B: a Redis sub-flag without the master flag silently
  // degraded to per-replica behaviour in production (warning only
  // in resolveScaleConfig) while the operator believed replicas
  // shared SSE/limiters/cache — the exact multi-instance failure
  // the flags exist to prevent. Refuse boot, naming each orphan.
  // SCALE_QUEUE_ENABLED is exempt: in-process queue is a documented
  // mode (bounded, per-replica, warned at boot in scale-config).
  for (const sub of [
    'SCALE_CACHE_ENABLED',
    'SCALE_RATE_LIMIT_REDIS',
    'SCALE_SSE_REDIS',
  ]) {
    if (
      ['true', '1', 'yes', 'on'].includes(norm(env[sub])) &&
      !['true', '1', 'yes', 'on'].includes(norm(env.SCALE_REDIS_ENABLED))
    ) {
      problems.push(
        `${sub}=true requires SCALE_REDIS_ENABLED=true in production (otherwise it silently falls back to per-replica behaviour)`,
      );
    }
  }
  if (['true', '1', 'yes', 'on'].includes(norm(env.SCALE_REDIS_ENABLED))) {
    const raw = (env.REDIS_URL ?? '').trim();
    let ok = false;
    let remotePlaintext = false;
    try {
      const u = new URL(raw);
      const loopback = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(
        u.hostname.toLowerCase(),
      );
      ok =
        (u.protocol === 'redis:' || u.protocol === 'rediss:') && !!u.hostname;
      remotePlaintext = ok && u.protocol === 'redis:' && !loopback;
    } catch {
      ok = false;
    }
    if (!ok) {
      problems.push(
        'SCALE_REDIS_ENABLED=true requires a valid REDIS_URL (redis:// or rediss://) in production',
      );
    } else if (remotePlaintext) {
      problems.push(
        'REDIS_URL must use rediss:// (TLS) for a remote Redis in production — plaintext sends AUTH and payloads in cleartext',
      );
    }
  }

  // Observability (Phase6 Team D): /metrics is OFF by default and
  // fail-closed at the route; an operator who enables it in
  // production must also set a strong scrape token, otherwise the
  // endpoint silently stays 404 while dashboards look 'configured'.
  if (
    ['true', '1', 'yes', 'on'].includes(
      norm(env.OBSERVABILITY_METRICS_ENABLED),
    ) &&
    (env.OBSERVABILITY_METRICS_TOKEN ?? '').trim().length < 32
  ) {
    problems.push(
      'OBSERVABILITY_METRICS_ENABLED=true requires OBSERVABILITY_METRICS_TOKEN of at least 32 characters in production',
    );
  }

  // Ops switches + numeric backup env (adversarial audit 3,
  // 2026-12-21): SCHEDULER_ENABLED typo silently killed the nightly
  // backup + every sweep behind a green /health; SEED=FALSE seeded
  // anyway; MAIL_SECURE=TRUE downgraded TLS; DB_POOL_MODE typo fell
  // back to session (unsafe advisory locks through a transaction
  // pooler); BACKUP_MAX_MINUTES/BACKUP_DB_QUOTA_BYTES typos timed
  // out every backup or disabled the quota guard. All refuse boot
  // naming the variable. SCHEDULER_ENABLED=false itself stays legal
  // (API-only replica) — /health reports scheduler state and the
  // backup watchdog alerts if no replica runs it.
  // Coverage-seed S1: demo seed must never run in production — a
  // fresh/restored empty production DB would receive approved demo
  // vendors with payment destinations. SEED=true refuses boot.
  const seedParsed = parseOpsBool(env.SEED);
  if (seedParsed.state === 'value' && seedParsed.value) {
    problems.push('SEED=true is forbidden in production (demo seed creates approved demo vendors) — set SEED=false');
  }
  for (const k of OPS_BOOL_ENV_VARS) {
    if (parseOpsBool(env[k]).state === 'invalid') {
      problems.push(
        `${k} must be one of true/false/1/0/yes/no/on/off (case-insensitive) in production — a typo silently flips the switch (SCHEDULER_ENABLED typo = no nightly backup)`,
      );
    }
  }
  if (
    present(env.DB_POOL_MODE) &&
    !['session', 'transaction'].includes(norm(env.DB_POOL_MODE))
  ) {
    problems.push(
      'DB_POOL_MODE must be exactly session or transaction in production (a typo falls back to session, unsafe through a transaction pooler)',
    );
  }
  for (const [k, parse] of [
    ['BACKUP_MAX_MINUTES', parseBackupMaxMinutes],
    ['BACKUP_DB_QUOTA_BYTES', parseBackupQuotaBytes],
    ['RESTORE_GATE_MAX_MINUTES', parseRestoreGateMaxMinutes],
  ] as const) {
    if (!present(env[k])) continue;
    try {
      parse(env[k]);
    } catch {
      problems.push(
        `${k} is invalid in production (see backup-math.ts ranges) — a typo disables or breaks backups silently`,
      );
    }
  }

  // Backup/encryption boot gate (adversarial audit 2026-12-21):
  // a typo in PLATFORM_BACKUP_ENABLED used to mean NO backups
  // silently, and in BACKUP_ENCRYPTION_REQUIRED plaintext backups
  // silently. Production must run with backups ON, encryption
  // REQUIRED, and a valid key configured (exactly one of inline /
  // 0600 file — validated by the same loader the backup service
  // uses, values never reported). Boolean switches must be exactly
  // 'true'/'false' when present; offsite, when enabled/required,
  // must be completely configured. Local dev/test is unaffected
  // (this whole function is production-like only).
  // REQUIRED BEFORE PUBLISH: PLATFORM_BACKUP_ENABLED=true,
  // BACKUP_ENCRYPTION_REQUIRED=true, BACKUP_ENCRYPTION_KEY (44-char
  // base64 / 64-char hex) XOR BACKUP_ENCRYPTION_KEY_FILE (0600).
  // If BACKUP_OFFSITE_REQUIRED=true also: BACKUP_OFFSITE_ENABLED=true
  // + BACKUP_OFFSITE_ENDPOINT/BUCKET/REGION/ACCESS_KEY_ID/
  // SECRET_ACCESS_KEY.
  // Same normalization as runtime (env-bool.ts): 'TRUE'/'True'
  // accepted everywhere; any other value refuses boot naming the
  // variable instead of silently disabling the protection.
  for (const k of BACKUP_BOOL_ENV_VARS) {
    if (parseEnvBool(env[k]).state === 'invalid') {
      problems.push(
        `${k} must be exactly 'true' or 'false' (case-insensitive) in production — fix it in Railway before publishing (a typo silently disables the protection)`,
      );
    }
  }
  const backupBool = (k: string): boolean => {
    const parsed = parseEnvBool(env[k]);
    return parsed.state === 'value' && parsed.value;
  };
  if (!backupBool('PLATFORM_BACKUP_ENABLED')) {
    problems.push(
      'PLATFORM_BACKUP_ENABLED=true is required in production (backups must not be silently off) — set it in Railway before publishing',
    );
  }
  if (!backupBool('BACKUP_ENCRYPTION_REQUIRED')) {
    problems.push(
      'BACKUP_ENCRYPTION_REQUIRED=true is required in production (plaintext backups are forbidden) — set it in Railway before publishing',
    );
  } else {
    try {
      // Validates current key AND the decrypt-only OLD key when set
      // (exactly one source each, OLD != current, OLD needs current).
      loadBackupKeysFromEnv(env, { required: true });
    } catch {
      problems.push(
        'backup encryption key is missing/invalid in production (set exactly one of BACKUP_ENCRYPTION_KEY as 44-char base64/64-char hex, or BACKUP_ENCRYPTION_KEY_FILE pointing at a 0600 file; optional decrypt-only BACKUP_ENCRYPTION_KEY_OLD/_OLD_FILE must be valid and differ from the current key)',
      );
    }
  }
  const offsiteEnabled = backupBool('BACKUP_OFFSITE_ENABLED');
  const offsiteRequired = backupBool('BACKUP_OFFSITE_REQUIRED');
  if (offsiteRequired && !offsiteEnabled) {
    problems.push(
      'BACKUP_OFFSITE_REQUIRED=true requires BACKUP_OFFSITE_ENABLED=true in production',
    );
  }
  if (offsiteEnabled) {
    const missing = [
      'BACKUP_OFFSITE_ENDPOINT',
      'BACKUP_OFFSITE_BUCKET',
      'BACKUP_OFFSITE_REGION',
      'BACKUP_OFFSITE_ACCESS_KEY_ID',
      'BACKUP_OFFSITE_SECRET_ACCESS_KEY',
    ].filter((k) => !present(env[k]));
    if (missing.length) {
      problems.push(
        `BACKUP_OFFSITE_ENABLED=true requires complete offsite config in production (missing ${missing.join(', ')})`,
      );
    } else {
      // Adv3 P2-5: a dev-copied loopback/internal endpoint would
      // send the encrypted backup + SigV4 signatures + retention
      // DELETEs to an internal service while reporting 'enabled'.
      let ok = false;
      try {
        const u = new URL(env.BACKUP_OFFSITE_ENDPOINT!.trim());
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
      if (!ok)
        problems.push(
          'BACKUP_OFFSITE_ENDPOINT must be a public https:// origin (no credentials, path, query, loopback or internal host) in production',
        );
    }
  }
  // P2-8: OPS pair gets the same production gate as BACKUP —
  // credential/internal URLs must refuse boot, not fail silently
  // per alert behind dedupe. Pair integrity (no OPS-URL x
  // BACKUP-enable mixing) lives in reliability.externalAlertConfig.
  if (backupBool('OPS_ALERT_WEBHOOK_ENABLED')) {
    let ok = false;
    try {
      const u = new URL((env.OPS_ALERT_WEBHOOK_URL ?? '').trim());
      ok =
        u.protocol === 'https:' &&
        isPublicHostLiteral(u.hostname) &&
        !u.username &&
        !u.password;
    } catch {
      ok = false;
    }
    if (!ok)
      problems.push(
        'OPS_ALERT_WEBHOOK_URL must be a public https:// URL (no credentials, loopback or internal host) in production',
      );
  }
  if (backupBool('BACKUP_ALERT_WEBHOOK_ENABLED')) {
    let ok = false;
    try {
      const u = new URL((env.BACKUP_ALERT_WEBHOOK_URL ?? '').trim());
      ok =
        u.protocol === 'https:' &&
        isPublicHostLiteral(u.hostname) &&
        !u.username &&
        !u.password;
    } catch {
      ok = false;
    }
    if (!ok)
      problems.push(
        'BACKUP_ALERT_WEBHOOK_URL must be a public https:// URL (no credentials, loopback or internal host) in production',
      );
  }

  if (problems.length) {
    const backupHint = problems.some((p) => /BACKUP|PLATFORM_BACKUP/.test(p))
      ? '\nRequired in Railway before publishing: PLATFORM_BACKUP_ENABLED=true, BACKUP_ENCRYPTION_REQUIRED=true, exactly one of BACKUP_ENCRYPTION_KEY / BACKUP_ENCRYPTION_KEY_FILE; if BACKUP_OFFSITE_REQUIRED=true also BACKUP_OFFSITE_ENABLED=true + BACKUP_OFFSITE_ENDPOINT/BUCKET/REGION/ACCESS_KEY_ID/SECRET_ACCESS_KEY. Optional: BACKUP_ENCRYPTION_KEY_OLD (decrypt-only, after rotation).'
      : '';
    throw new Error(
      'Refusing to boot in production with missing/unsafe config:\n - ' +
        problems.join('\n - ') +
        backupHint,
    );
  }
}
