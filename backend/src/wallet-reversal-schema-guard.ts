// Money-adv8 P1-3 — migration-order guard for
// wallet_ledger."reversesEntryId".
//
// Every wallet-spend reversal writes this column (reverseWalletSpendTx)
// and the partial unique index UQ_wallet_ledger_reverses_entry is the
// DB-level double-reversal bar. Production runs DB_SYNCHRONIZE=false,
// so the column/index exist ONLY after the migration chain runs
// (semantic2-wallet-reversal-link-20261221.sql, then the idempotent
// money-adv7-20261221.sql). Publishing the backend BEFORE the
// migration broke every reversal transaction (cancel / package
// rollback / expiry) — money trapped, refunds failing wholesale.
//
// LAUNCH ORDER (binding, also in backend/migrations/README.md):
//   1. Run the migration chain (run-all.sh) on production.
//   2. Verify column + index exist (this guard's query).
//   3. Only then publish the backend built from this code.
//   4. Smoke one wallet reversal on the migrated environment.
//
// This guard makes step-skipping loud instead of silent: in a
// production-like environment a missing column/index FAILS THE BOOT
// (crash-looping deploy is visible; silently broken refunds are
// not — same posture as the RLS boot gate). Local dev (synchronize
// on) logs and continues; synchronize creates both.
import { isProductionLike, type ProdEnv } from './prod-env';

export const WALLET_REVERSAL_MIGRATIONS = [
  'semantic2-wallet-reversal-link-20261221.sql',
  'money-adv7-20261221.sql',
] as const;

export interface WalletReversalSchemaState {
  tableExists: boolean;
  columnExists: boolean;
  indexExists: boolean;
  ok: boolean;
  missing: string[];
}

type QueryFn = (
  sql: string,
  params?: unknown[],
) => Promise<Array<Record<string, unknown>>>;

/** Read-only probe; never mutates. */
export async function checkWalletReversalSchema(
  query: QueryFn,
): Promise<WalletReversalSchemaState> {
  const rows = await query(
    `SELECT
       EXISTS (SELECT 1 FROM information_schema.tables
                WHERE table_schema = 'public'
                  AND table_name = 'wallet_ledger') AS table_exists,
       EXISTS (SELECT 1 FROM information_schema.columns
                WHERE table_schema = 'public'
                  AND table_name = 'wallet_ledger'
                  AND column_name = 'reversesEntryId') AS column_exists,
       EXISTS (SELECT 1 FROM pg_indexes
                WHERE schemaname = 'public'
                  AND tablename = 'wallet_ledger'
                  AND indexname = 'UQ_wallet_ledger_reverses_entry')
         AS index_exists`,
  );
  const r = rows[0] ?? {};
  const tableExists = r.table_exists === true;
  const columnExists = r.column_exists === true;
  const indexExists = r.index_exists === true;
  const missing: string[] = [];
  if (!tableExists) missing.push('wallet_ledger table');
  if (!columnExists) missing.push('wallet_ledger."reversesEntryId" column');
  if (!indexExists) missing.push('UQ_wallet_ledger_reverses_entry index');
  return {
    tableExists,
    columnExists,
    indexExists,
    ok: missing.length === 0,
    missing,
  };
}

/** Fail closed in production-like envs; log-only locally. */
export function assertWalletReversalSchemaForBoot(
  state: WalletReversalSchemaState,
  env: ProdEnv = process.env,
): void {
  if (state.ok) return;
  const msg =
    `[wallet-reversal-schema] missing ${state.missing.join(', ')} — ` +
    `run the migration chain (${WALLET_REVERSAL_MIGRATIONS.join(' + ')}) ` +
    `BEFORE publishing this backend; wallet reversals would fail ` +
    `on every cancel/rollback/expiry until then`;
  if (isProductionLike(env)) throw new Error(msg);
  console.error(msg);
}
