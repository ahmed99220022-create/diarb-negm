/** DB hardening (ultimate-db-hardening) — synchronize resolution.
 *
 *  History: `synchronize: process.env.DB_SYNCHRONIZE !== 'false'` meant
 *  production silently auto-migrated the schema on every boot (the env
 *  var is unset on Railway), and — verified on a throwaway PG
 *  2026-12-12 — each synchronize boot DROPS any foreign key, CHECK
 *  constraint or index that is not declared in entity metadata, so
 *  SQL-migration hardening could never stick while it was on.
 *
 *  Resolution (fail-closed):
 *  - DB_SYNCHRONIZE=false            -> off (migrations own the schema)
 *  - DB_SYNCHRONIZE=true             -> on, EXCEPT in a production-like
 *    environment, where it additionally requires
 *    DB_ALLOW_PROD_SYNCHRONIZE=true (a deliberate, temporary escape
 *    hatch for a schema emergency — never a standing setting).
 *  - unset                           -> off in production-like envs,
 *    on elsewhere (local dev / CI / e2e harnesses).
 *  - any other value                 -> throw. A typo must not decide
 *    whether production DDL runs at boot.
 *
 *  Production-like = NODE_ENV=production, or Railway markers present
 *  (RAILWAY_DEPLOYMENT_ID / RAILWAY_ENVIRONMENT_NAME), so forgetting
 *  NODE_ENV on the platform cannot re-enable synchronize.
 *
 *  Rollback of the flip itself is one env var:
 *  DB_SYNCHRONIZE=true + DB_ALLOW_PROD_SYNCHRONIZE=true, restart —
 *  BUT since 2026-12-22 that opt-in is scoped to EMPTY /
 *  synchronize-managed databases only: synchronize-guard.ts probes
 *  the target read-only before any DDL and REFUSES the boot against
 *  a migrated DB (schema_migrations present, or FK/CHECK hardening
 *  fingerprint), with no env override, because one such boot was
 *  measured dropping FK 46->5 / CHECK 223->17 / indexes 435->396
 *  silently and run-all could not fully restore them. Since
 *  2026-12-22 the probe and the synchronize DDL also run under
 *  run-all.sh's own advisory lock, so concurrent replicas and a
 *  concurrent migration run serialize instead of racing DDL.
 *  See backend/migrations/README.md § "Synchronize-off workflow". */
export interface SynchronizeEnv {
  DB_SYNCHRONIZE?: string;
  DB_ALLOW_PROD_SYNCHRONIZE?: string;
  NODE_ENV?: string;
  RAILWAY_DEPLOYMENT_ID?: string;
  RAILWAY_ENVIRONMENT_NAME?: string;
  [key: string]: string | undefined;
}

// One production-detection rule for the whole backend (prod-env.ts):
// NODE_ENV=production OR any platform-injected Railway marker.
export { isProductionLike } from './prod-env';
import { isProductionLike } from './prod-env';

export interface DbSslEnv {
  DATABASE_URL?: string;
  DB_HOST?: string;
  DATABASE_SSL_CA?: string;
  [key: string]: string | undefined;
}

const LOCAL_DB_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/** DB TLS (auth remediation team 3): certificate verification is
 *  NEVER disabled. Every remote-Postgres connection (TypeORM pool,
 *  pre-boot raw pg clients, scheduler leader-lock) used to pass
 *  ssl with certificate verification off — encrypted but
 *  unauthenticated, so a MITM on the Railway->pooler path could
 *  impersonate the database and harvest credentials/session hashes.
 *  Now: a remote host always gets `rejectUnauthorized: true`
 *  (explicit ssl object also overrides any weaker sslmode in the
 *  URL — verified against pg/pg-connection-string). Providers with
 *  a private CA (e.g. Supabase's downloadable CA cert) are supported
 *  via DATABASE_SSL_CA (PEM; literal \n escapes accepted) — set it
 *  before deploying if the provider cert is not publicly chained.
 *  Localhost stays plain (local dev / throwaway PG has no TLS).
 *  `urlOverride` lets the leader-lock resolve TLS for its own
 *  SCHEDULER_LOCK_DATABASE_URL instead of DATABASE_URL. */
export function resolveDbSsl(
  env: DbSslEnv = process.env,
  urlOverride?: string,
): { rejectUnauthorized: true; ca?: string } | undefined {
  let host = '';
  const url = (urlOverride ?? env.DATABASE_URL ?? '').trim();
  if (url) {
    try {
      host = new URL(url).hostname.toLowerCase();
    } catch {
      host = '';
    }
  } else if (!urlOverride) {
    host = (env.DB_HOST ?? '').trim().toLowerCase();
  }
  if (!host || LOCAL_DB_HOSTS.has(host)) return undefined;
  const ca = (env.DATABASE_SSL_CA ?? '').trim();
  return ca
    ? { rejectUnauthorized: true, ca: ca.replace(/\\n/g, '\n') }
    : { rejectUnauthorized: true };
}

export function resolveSynchronize(env: SynchronizeEnv = process.env): boolean {
  const raw = env.DB_SYNCHRONIZE?.trim().toLowerCase();
  if (raw === 'false') return false;
  if (raw === 'true') {
    if (
      isProductionLike(env) &&
      env.DB_ALLOW_PROD_SYNCHRONIZE?.trim().toLowerCase() !== 'true'
    ) {
      throw new Error(
        'DB_SYNCHRONIZE=true in production requires DB_ALLOW_PROD_SYNCHRONIZE=true ' +
          '(deliberate temporary escape hatch, EMPTY/synchronize-managed ' +
          'databases only — synchronize-guard.ts refuses a migrated DB ' +
          'regardless). Production schema changes go through ' +
          'backend/migrations/run-all.sh — see backend/migrations/README.md.',
      );
    }
    return true;
  }
  if (raw !== undefined && raw !== '') {
    throw new Error(
      `DB_SYNCHRONIZE must be "true" or "false", got ${JSON.stringify(env.DB_SYNCHRONIZE)}`,
    );
  }
  return !isProductionLike(env);
}
