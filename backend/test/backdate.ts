// Future-date sweeps are refused by design (P2-2: Cairo-today cap),
// so specs time-travel by backdating the fixture rows in the
// throwaway e2e DB instead of asking the API to run tomorrow's job.
import { Client } from 'pg';

type DbClient = {
  connect(): Promise<void>;
  end(): Promise<void>;
  query(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
};
const PgClient = Client as new (config: {
  connectionString?: string;
}) => DbClient;

async function update(sql: string, params: unknown[]): Promise<void> {
  const url = process.env.E2E_DB_URL || process.env.DATABASE_URL;
  if (!url) throw new Error('backdate: E2E_DB_URL is required');
  const client = new PgClient({ connectionString: url });
  await client.connect();
  try {
    const r = await client.query(sql, params);
    if (r.rowCount !== 1)
      throw new Error(`backdate: expected 1 row, got ${r.rowCount}`);
  } finally {
    await client.end();
  }
}

export const backdateVendorTrial = (vendorId: string, daysAgo: number) =>
  update(
    `UPDATE vendors SET "trialEndsAt" = (CURRENT_DATE - $2::int) WHERE id = $1`,
    [vendorId, daysAgo],
  );

export const backdatePendingTerms = (vendorId: string, daysAgo: number) =>
  update(
    `UPDATE vendors
        SET "pendingTerms" = jsonb_set(
          "pendingTerms", '{effectiveDate}',
          to_jsonb((CURRENT_DATE - $2::int)::text))
      WHERE id = $1 AND "pendingTerms" IS NOT NULL`,
    [vendorId, daysAgo],
  );

export const backdateStatement = (statementId: string, daysAgo: number) =>
  update(
    `UPDATE commission_statements
        SET "createdAt" = NOW() - ($2 || ' days')::interval
      WHERE id = $1`,
    [statementId, String(daysAgo)],
  );

export const backdateStatementExtended = (
  statementId: string,
  daysAgo: number,
) =>
  update(
    `UPDATE commission_statements
        SET "extendedUntil" = (CURRENT_DATE - $2::int)::text
      WHERE id = $1 AND "extendedUntil" IS NOT NULL`,
    [statementId, daysAgo],
  );
