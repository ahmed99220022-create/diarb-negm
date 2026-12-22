// ONE boolean-env rule for backup/ops switches (adversarial audit 2,
// 2026-12-21): the production boot gate normalized case ('TRUE'
// accepted) while runtime checks compared literally to 'true', so a
// Railway value of TRUE passed the gate and then silently disabled
// backups at runtime. Every backup/ops switch now parses through
// here: trim + case-insensitive, exactly 'true'/'false' when set,
// anything else is an explicit error naming the variable — never a
// silent false. Unset/blank = the caller's documented fallback.

export type EnvBoolParse =
  | { state: 'unset' }
  | { state: 'value'; value: boolean }
  | { state: 'invalid' };

export function parseEnvBool(raw: string | undefined): EnvBoolParse {
  const v = (raw ?? '').trim().toLowerCase();
  if (v === '') return { state: 'unset' };
  if (v === 'true') return { state: 'value', value: true };
  if (v === 'false') return { state: 'value', value: false };
  return { state: 'invalid' };
}

/** Parse one switch; invalid values throw a code+name error (never
 *  the value) so callers fail closed loudly instead of silently. */
export function envBool(
  env: Record<string, string | undefined>,
  name: string,
  fallback = false,
): boolean {
  const parsed = parseEnvBool(env[name]);
  if (parsed.state === 'invalid') {
    throw new Error(
      `backup-env-invalid:${name} must be exactly 'true' or 'false' (case-insensitive) when set`,
    );
  }
  return parsed.state === 'value' ? parsed.value : fallback;
}

/** Collecting variant for config parsers that report error codes:
 *  invalid pushes `invalid-<name>` and returns the fallback, so the
 *  caller can fail closed on the collected errors. */
export function envBoolCollect(
  env: Record<string, string | undefined>,
  name: string,
  errors: string[],
  fallback = false,
): boolean {
  const parsed = parseEnvBool(env[name]);
  if (parsed.state === 'invalid') {
    errors.push(`invalid-${name.toLowerCase()}`);
    return fallback;
  }
  return parsed.state === 'value' ? parsed.value : fallback;
}

/** All backup/ops boolean switches validated by the boot gate and
 *  the automation config parser — one list, no drift. */
export const BACKUP_BOOL_ENV_VARS = [
  'PLATFORM_BACKUP_ENABLED',
  'PLATFORM_BACKUP_NIGHTLY_DISABLED',
  'BACKUP_ENCRYPTION_REQUIRED',
  'BACKUP_OFFSITE_ENABLED',
  'BACKUP_OFFSITE_REQUIRED',
  'BACKUP_OFFSITE_FORCE_PATH_STYLE',
  'BACKUP_OFFSITE_RETENTION_ENABLED',
  // Adv8-backup P1-2: offsite deletion gate (default OFF,
  // pending Hassan/Ahmed approval) — boot-validated like the
  // other backup switches so a typo cannot silently flip it.
  'BACKUP_OFFSITE_DELETE_ENABLED',
  'BACKUP_RETENTION_TIERS_ENABLED',
  'BACKUP_ALERT_WEBHOOK_ENABLED',
] as const;

/** Wider ops switches that historically accepted 1/0/yes/no/on/off
 *  (SCHEDULER_ENABLED, SEED, MAIL_SECURE). One rule for them too
 *  (adversarial audit 3): trim + case-insensitive, exactly one of
 *  the eight spellings when set; anything else is 'invalid' and the
 *  production boot gate refuses it instead of silently flipping
 *  the switch (a SCHEDULER_ENABLED typo used to kill the nightly
 *  backup behind a green /health). */
export function parseOpsBool(raw: string | undefined): EnvBoolParse {
  const v = (raw ?? '').trim().toLowerCase();
  if (v === '') return { state: 'unset' };
  if (v === 'true' || v === '1' || v === 'yes' || v === 'on')
    return { state: 'value', value: true };
  if (v === 'false' || v === '0' || v === 'no' || v === 'off')
    return { state: 'value', value: false };
  return { state: 'invalid' };
}

export const OPS_BOOL_ENV_VARS = [
  'SCHEDULER_ENABLED',
  'SEED',
  'MAIL_SECURE',
  'OPS_ALERT_WEBHOOK_ENABLED',
] as const;

/** Ops switch with fallback; invalid throws naming the variable. */
export function opsBool(
  env: Record<string, string | undefined>,
  name: string,
  fallback = false,
): boolean {
  const parsed = parseOpsBool(env[name]);
  if (parsed.state === 'invalid') {
    throw new Error(
      `ops-env-invalid:${name} must be one of true/false/1/0/yes/no/on/off (case-insensitive) when set`,
    );
  }
  return parsed.state === 'value' ? parsed.value : fallback;
}

/** Coverage-seed S1/S2: demo seed + boot heals run ONLY on explicit
 *  SEED=true (default off; production boot refuses SEED=true). */
export function seedHealEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  try {
    return opsBool(env, 'SEED', false);
  } catch {
    return false;
  }
}
