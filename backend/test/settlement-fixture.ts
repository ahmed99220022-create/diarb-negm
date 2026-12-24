// Settlement calc v2 fixture (2026-12-21 contract): a vendor
// settlement pays out ONLY platform-held card money — a settled
// card-gateway session on an earned (delivered) order. Specs that
// create settlements from vendor-collected sales must seed that
// held money explicitly instead of expecting the old netting.
// Synthetic rows only, on the throwaway e2e DB (E2E_DB_URL is
// passed to the jest process by run-e2e.sh; never to the backend).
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
import { randomUUID } from 'crypto';

export async function seedSettledCardOrder(
  orderId: string,
  customerId: string,
  amountEgp: number,
): Promise<void> {
  const url = process.env.E2E_DB_URL || process.env.DATABASE_URL;
  if (!url)
    throw new Error(
      'settlement-fixture: E2E_DB_URL is required (run-e2e.sh wiring)',
    );
  const client = new PgClient({ connectionString: url });
  await client.connect();
  try {
    // Earned gate: platform-held money is payable once delivered.
    await client.query(`UPDATE orders SET status = 'delivered' WHERE id = $1`, [
      orderId,
    ]);
    await client.query(
      `INSERT INTO card_gateway_checkout_sessions
         (id, "userId", purpose, "referenceId", "amountMinor", currency,
          status, provider, "idempotencyKey", "requestHash",
          "paidAt", "settlementStatus", "settledAt")
       VALUES ($1, $2, 'order', $3, $4, 'EGP', 'paid', 'test-fixture',
               $5, $6, NOW(), 'settled', NOW())`,
      [
        randomUUID(),
        customerId,
        orderId,
        Math.round(amountEgp * 100),
        `settlement-fixture-${randomUUID()}`,
        'fixture',
      ],
    );
  } finally {
    await client.end();
  }
}

export async function seedSettledCardBooking(
  bookingId: string,
  customerId: string,
  amountEgp: number,
): Promise<void> {
  const url = process.env.E2E_DB_URL || process.env.DATABASE_URL;
  if (!url)
    throw new Error(
      'settlement-fixture: E2E_DB_URL is required (run-e2e.sh wiring)',
    );
  const client = new PgClient({ connectionString: url });
  await client.connect();
  try {
    await client.query(
      `UPDATE bookings SET status = 'completed' WHERE id = $1`,
      [bookingId],
    );
    await client.query(
      `INSERT INTO card_gateway_checkout_sessions
         (id, "userId", purpose, "referenceId", "amountMinor", currency,
          status, provider, "idempotencyKey", "requestHash",
          "paidAt", "settlementStatus", "settledAt")
       VALUES ($1, $2, 'booking', $3, $4, 'EGP', 'paid', 'test-fixture',
               $5, $6, NOW(), 'settled', NOW())`,
      [
        randomUUID(),
        customerId,
        bookingId,
        Math.round(amountEgp * 100),
        `settlement-fixture-${randomUUID()}`,
        'fixture',
      ],
    );
  } finally {
    await client.end();
  }
}
