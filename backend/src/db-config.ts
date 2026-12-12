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
 *  DB_SYNCHRONIZE=true + DB_ALLOW_PROD_SYNCHRONIZE=true, restart.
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

export function resolveSynchronize(env: SynchronizeEnv = process.env): boolean {
  const raw = env.DB_SYNCHRONIZE?.trim().toLowerCase();
  if (raw === 'false') return false;
  if (raw === 'true') {
    if (isProductionLike(env) && env.DB_ALLOW_PROD_SYNCHRONIZE?.trim().toLowerCase() !== 'true') {
      throw new Error(
        'DB_SYNCHRONIZE=true in production requires DB_ALLOW_PROD_SYNCHRONIZE=true ' +
          '(deliberate temporary escape hatch). Production schema changes go through ' +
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
