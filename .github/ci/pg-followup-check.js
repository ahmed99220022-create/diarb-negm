// Synthetic PG check for jobs/svcreq follow-up SQL (2026-12-22).
// Throwaway tables only; no production data, no app boot.
const { Client } = require('pg');
const RID = '66666666-6666-4666-8666-666666666666';
const VID = '44444444-4444-4444-8444-444444444444';
const VID2 = '44444444-4444-4444-8444-444444444445';
const PID = '77777777-7777-4777-8777-777777777777';
async function main() {
  const cfg = { host: '127.0.0.1', user: 'diarbnegm', database: 'postgres' };
  const c = new Client(cfg);
  await c.connect();
  await c.query('DROP TABLE IF EXISTS service_request_quotes, audit_log, service_requests');
  await c.query(`CREATE TABLE service_requests (id uuid PRIMARY KEY, status varchar)`);
  await c.query(`CREATE TABLE service_request_quotes (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    "requestId" uuid, "vendorId" uuid, "productId" uuid,
    price numeric, note text, status varchar, "createdAt" timestamptz)`);
  await c.query(`CREATE TABLE audit_log (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), action varchar,
    "resourceId" uuid, details jsonb, "createdAt" timestamptz DEFAULT now())`);
  await c.query('INSERT INTO service_requests VALUES ($1, $2)', [RID, 'open']);
  for (let i = 0; i < 299; i++) {
    await c.query(
      `INSERT INTO service_request_quotes ("requestId","vendorId","productId",price,status,"createdAt")
       VALUES ($1,$2,$3,$4,'withdrawn', now() - ($5 || ' minutes')::interval)`,
      [RID, VID2, PID, 100 + i, String(300 - i)],
    );
  }
  await c.query(
    `INSERT INTO service_request_quotes ("requestId","vendorId","productId",price,status,"createdAt")
     VALUES ($1,$2,$3,500,'open', now())`,
    [RID, VID, PID],
  );
  // Exact window-cap SQL shape from presentMany.
  const capped = await c.query(
    `SELECT id, "requestId", "vendorId", "productId", price, note,
            status, "createdAt"
       FROM (
         SELECT q.*,
                ROW_NUMBER() OVER (
                  PARTITION BY q."requestId"
                  ORDER BY (q."vendorId" = ANY($2::uuid[])) DESC,
                           (q.status = 'open') DESC,
                           q."createdAt" DESC
                ) AS rn
           FROM service_request_quotes q
          WHERE q."requestId" = ANY($1::uuid[])
       ) capped
      WHERE rn <= $3
      ORDER BY "createdAt" ASC`,
    [[RID], [VID], 100],
  );
  console.log('capped rows:', capped.rows.length);
  if (capped.rows.length !== 100) throw new Error('cap != 100');
  if (!capped.rows.some((r) => r.vendorId === VID && r.status === 'open'))
    throw new Error('viewer open quote crowded out');
  // Audit-ledger flood count SQL shape from updateQuote.
  const QID = capped.rows.find((r) => r.vendorId === VID).id;
  for (let i = 0; i < 5; i++) {
    await c.query(
      `INSERT INTO audit_log (action, "resourceId", details)
       VALUES ('service_request.quote_updated', $1, $2)`,
      [RID, JSON.stringify({ quoteId: QID })],
    );
  }
  const cnt = await c.query(
    `SELECT count(*)::int AS n FROM audit_log
      WHERE action = 'service_request.quote_updated'
        AND "resourceId" = $1
        AND details->>'quoteId' = $2
        AND "createdAt" >= now() - interval '24 hours'`,
    [RID, QID],
  );
  console.log('audit count:', cnt.rows[0].n);
  if (cnt.rows[0].n !== 5) throw new Error('audit count != 5');
  // Real concurrent row-lock race: tx1 (confirm) locks the request
  // row; tx2 (updateQuote) must block on the same lock, then see
  // the committed 'confirmed' status and refuse.
  const c2 = new Client(cfg);
  await c2.connect();
  await c.query('BEGIN');
  await c.query('SELECT id FROM service_requests WHERE id=$1 FOR UPDATE', [RID]);
  let tx2Done = false;
  const tx2 = (async () => {
    await c2.query('BEGIN');
    const r = await c2.query(
      'SELECT status FROM service_requests WHERE id=$1 FOR UPDATE',
      [RID],
    );
    tx2Done = true;
    await c2.query('ROLLBACK');
    return r.rows[0].status;
  })();
  await new Promise((r) => setTimeout(r, 700));
  console.log('tx2 blocked while tx1 holds lock:', !tx2Done);
  if (tx2Done) throw new Error('tx2 did not block on row lock');
  await c.query(`UPDATE service_requests SET status='confirmed' WHERE id=$1`, [RID]);
  await c.query('COMMIT');
  const seen = await tx2;
  console.log('tx2 sees after commit:', seen);
  if (seen !== 'confirmed') throw new Error('tx2 did not see confirmed');
  await c2.end();
  await c.end();
  console.log('PG FOLLOW-UP CHECK PASS');
}
main().catch((e) => {
  console.error('PG FOLLOW-UP CHECK FAIL', e.message);
  process.exit(1);
});
