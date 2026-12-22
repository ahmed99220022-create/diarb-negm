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
    "actorId" uuid,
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
  // Exact window-cap SQL shape from presentMany (ADV9-JS-R4
  // CAP+1 sentinel + option-B viewer totals + id tiebreak).
  const capped = await c.query(
    `SELECT id, "requestId", "vendorId", "productId", price, note,
            status, "createdAt", rn, "__totalAll", "__totalOwn"
       FROM (
         SELECT q.*,
                ROW_NUMBER() OVER (
                  PARTITION BY q."requestId"
                  ORDER BY (q."vendorId" = ANY($2::uuid[])) DESC,
                           (q.status = 'open') DESC,
                           q."createdAt" DESC, q.id DESC
                ) AS rn,
                COUNT(*) OVER (PARTITION BY q."requestId")
                  AS "__totalAll",
                SUM(CASE WHEN q."vendorId" = ANY($2::uuid[])
                         THEN 1 ELSE 0 END)
                  OVER (PARTITION BY q."requestId") AS "__totalOwn"
           FROM service_request_quotes q
          WHERE q."requestId" = ANY($1::uuid[])
       ) capped
      WHERE rn <= $3
      ORDER BY "createdAt" ASC`,
    [[RID], [VID], 101],
  );
  console.log('sentinel rows:', capped.rows.length);
  if (capped.rows.length !== 101) throw new Error('sentinel != 101');
  console.log('totals all/own:', capped.rows[0].__totalAll, capped.rows[0].__totalOwn);
  if (Number(capped.rows[0].__totalAll) !== 300) throw new Error('__totalAll != 300');
  if (Number(capped.rows[0].__totalOwn) !== 1) throw new Error('__totalOwn != 1');
  const ownVisible = capped.rows.filter((r) => r.vendorId === VID);
  console.log('vendor-visible in sentinel:', ownVisible.length);
  if (ownVisible.length > 100) throw new Error('vendor flag would lie');
  // Exactly-100 request: sentinel returns 100, flag must be false.
  const RID2 = '66666666-6666-4666-8666-666666666667';
  await c.query('INSERT INTO service_requests VALUES ($1, $2)', [RID2, 'open']);
  for (let i = 0; i < 100; i++) {
    await c.query(
      `INSERT INTO service_request_quotes ("requestId","vendorId","productId",price,status,"createdAt")
       VALUES ($1,$2,$3,$4,'open', now() - ($5 || ' minutes')::interval)`,
      [RID2, VID2, PID, 100 + i, String(100 - i)],
    );
  }
  const exact = await c.query(
    `SELECT id, rn FROM (
       SELECT q.*,
              ROW_NUMBER() OVER (
                PARTITION BY q."requestId"
                ORDER BY (q."vendorId" = ANY($2::uuid[])) DESC,
                         (q.status = 'open') DESC,
                         q."createdAt" DESC
              ) AS rn
         FROM service_request_quotes q
        WHERE q."requestId" = ANY($1::uuid[])
     ) capped WHERE rn <= $3`,
    [[RID2], [], 101],
  );
  console.log('exactly-100 sentinel rows:', exact.rows.length);
  if (exact.rows.length !== 100) throw new Error('exact100 != 100');
  const exactTotal = await c.query(
    `SELECT COUNT(*)::int AS n FROM service_request_quotes WHERE "requestId"=$1`,
    [RID2],
  );
  console.log('exactly-100 total:', exactTotal.rows[0].n);
  if (exactTotal.rows[0].n !== 100) throw new Error('exact100 total != 100');
  // listQuotes pagination SQL shape (open, newest, id) scoped:
  // vendor scope on RID sees only his 1; full scope pages 100+100+100.
  const scopedPage = await c.query(
    `SELECT id FROM service_request_quotes
      WHERE "requestId"=$1 AND "vendorId" IN ($2)
      ORDER BY CASE WHEN status='open' THEN 0 ELSE 1 END,
               "createdAt" DESC, id DESC LIMIT 100 OFFSET 0`,
    [RID, VID],
  );
  console.log('scoped endpoint rows:', scopedPage.rows.length);
  if (scopedPage.rows.length !== 1) throw new Error('scoped page != 1');
  const seenIds = new Set();
  for (const off of [0, 100, 200]) {
    const page = await c.query(
      `SELECT id FROM service_request_quotes WHERE "requestId"=$1
        ORDER BY CASE WHEN status='open' THEN 0 ELSE 1 END,
                 "createdAt" DESC, id DESC LIMIT 100 OFFSET $2`,
      [RID, off],
    );
    for (const row of page.rows) {
      if (seenIds.has(row.id)) throw new Error('endpoint page duplicate');
      seenIds.add(row.id);
    }
  }
  console.log('endpoint paged unique:', seenIds.size);
  if (seenIds.size !== 300) throw new Error('endpoint paged != 300');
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
  // Seeker-save cap ledger SQL shape from createSeeker
  // (remaining3): 10 saves in 24h for the actor; another actor
  // and a stale row must not count.
  const CUST = '11111111-1111-4111-8111-111111111111';
  for (let i = 0; i < 10; i++) {
    await c.query(
      `INSERT INTO audit_log (action, "actorId", "resourceId", details)
       VALUES ('seeker_profile.saved', $1, $2, '{"isNew":false}')`,
      [CUST, RID],
    );
  }
  await c.query(
    `INSERT INTO audit_log (action, "actorId", "resourceId", details, "createdAt")
     VALUES ('seeker_profile.saved', $1, $2, '{}', now() - interval '25 hours'),
            ('seeker_profile.saved', $3, $2, '{}', now())`,
    [CUST, RID, VID],
  );
  const seekerCnt = await c.query(
    `SELECT count(*)::int AS n FROM audit_log
      WHERE "actorId" = $1
        AND action = 'seeker_profile.saved'
        AND "createdAt" >= now() - interval '24 hours'`,
    [CUST],
  );
  console.log('seeker save count:', seekerCnt.rows[0].n);
  if (seekerCnt.rows[0].n !== 10) throw new Error('seeker count != 10');
  // Advisory-lock serialisation shape from createSeeker: a second
  // save for the same user blocks until the first tx commits, so
  // the ledger count cannot race past the cap.
  await c.query('BEGIN');
  await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
    `seeker-profile:${CUST}`,
  ]);
  let advDone = false;
  const adv = (async () => {
    await c2.query('BEGIN');
    await c2.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
      `seeker-profile:${CUST}`,
    ]);
    advDone = true;
    await c2.query('ROLLBACK');
  })();
  await new Promise((r) => setTimeout(r, 700));
  console.log('seeker tx2 blocked on advisory lock:', !advDone);
  if (advDone) throw new Error('seeker tx2 did not block');
  await c.query('COMMIT');
  await adv;
  console.log('seeker tx2 proceeded after commit:', advDone);
  await c2.end();
  await c.end();
  console.log('PG FOLLOW-UP CHECK PASS');
}
main().catch((e) => {
  console.error('PG FOLLOW-UP CHECK FAIL', e.message);
  process.exit(1);
});
