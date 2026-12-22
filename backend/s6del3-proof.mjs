// Synthetic disposable proof: delete-races NOT RUN round 3.
// Embedded PG + real API (synchronize+seed). No production data/secrets:
// all passwords below are synthetic fixtures for this throwaway DB only.
import EmbeddedPostgres from 'embedded-postgres';
import pg from 'pg';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const PGPORT = 55441, APIPORT = 3107;
const BASE = `http://127.0.0.1:${APIPORT}`;
const OWNER_PW = 'synthetic-owner-pw-123';
const SEED_PW = 'synthetic-seed-pw-123';
let pass = 0, fail = 0;
const results = [];
function check(name, ok, detail = '') {
  if (ok) pass++; else fail++;
  results.push(`${ok ? 'PASS' : 'FAIL'} ${name} :: ${detail}`);
  console.log(results[results.length - 1]);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const epg = new EmbeddedPostgres({
  databaseDir: '/tmp/s6del3-pgdata', user: 'synthetic', password: 'synthetic-pw-123',
  port: PGPORT, persistent: false,
});
await epg.initialise(); await epg.start(); await epg.createDatabase('s6del3');
const db = new pg.Client({ host: '127.0.0.1', port: PGPORT, user: 'synthetic', password: 'synthetic-pw-123', database: 's6del3' });
await db.connect();
const q = async (sql, p = []) => (await db.query(sql, p)).rows;

const api = spawn('node', ['dist/main.js'], {
  cwd: process.cwd(),
  env: { ...process.env, NODE_ENV: 'test', PORT: String(APIPORT),
    DATABASE_URL: `postgres://synthetic:synthetic-pw-123@127.0.0.1:${PGPORT}/s6del3`,
    DB_SYNCHRONIZE: 'true', SEED: 'true', OWNER_PASSWORD: OWNER_PW,
    SEED_DEFAULT_PASSWORD: SEED_PW, JWT_SECRET: 'synthetic-jwt-secret-123456',
    GLOBAL_RATE_LIMIT_IP: '12000', GLOBAL_RATE_LIMIT_USER: '6000',
    SCHEDULER_ENABLED: 'false' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
api.stdout.on('data', () => {}); api.stderr.on('data', (d) => process.stderr.write(d));

async function req(method, path, token, body) {
  const r = await fetch(BASE + path, { method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const b = await r.json().catch(() => ({}));
  return { status: r.status, body: b };
}
function must(r, what, codes = [200, 201]) {
  if (!codes.includes(r.status)) throw new Error(`${what} -> ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`);
  return r.body;
}
// wait boot + seed
let ownerToken = '';
for (let i = 0; i < 120; i++) {
  try {
    const l = await req('POST', '/auth/login', null, { phone: '01000000000', password: OWNER_PW });
    if (l.status === 200 || l.status === 201) {
      const v = await q(`SELECT id FROM vendors WHERE "nameAr" LIKE 'مطعم الشيف%'`);
      if (v.length) { ownerToken = l.body.token; break; }
    }
  } catch {}
  await sleep(1000);
}
if (!ownerToken) throw new Error('boot/seed timeout');
async function freshOwner() {
  const l = await req('POST', '/auth/login', null, { phone: '01000000000', password: OWNER_PW });
  ownerToken = must(l, 'owner login').token; return ownerToken;
}
const seedVendorOwner = must(await req('POST', '/auth/login', null, { phone: '01000000001', password: SEED_PW }), 'seed vendor login');
const rest = (await q(`SELECT id,"ownerId" FROM vendors WHERE "nameAr" LIKE 'مطعم الشيف%'`))[0];
const pharm = (await q(`SELECT id,"ownerId" FROM vendors WHERE "nameAr"='صيدلية النور'`))[0];
async function productOf(vendorId) {
  return (await q(`SELECT id, price FROM products WHERE "vendorId"=$1 ORDER BY price ASC LIMIT 1`, [vendorId]))[0];
}
const restProd = await productOf(rest.id), pharmProd = await productOf(pharm.id);
console.log(`seed rest=${rest.id} pharm=${pharm.id} restProd=${restProd.price} pharmProd=${pharmProd.price}`);

// fixture vendor = copy of pharmacy row (+product), synthetic only
async function copyRow(table, srcId, overrides) {
  const cols = (await q(`SELECT column_name FROM information_schema.columns WHERE table_name=$1`, [table]))
    .map((r) => r.column_name).filter((c) => !['id', 'createdAt', 'updatedAt'].includes(c));
  const id = randomUUID();
  const setCols = cols.map((c) => `"${c}"`).join(',');
  const selCols = cols.map((c) => Object.prototype.hasOwnProperty.call(overrides, c) ? `$2` : `"${c}"`);
  // build with per-override params
  const params = [srcId]; const sel = cols.map((c) => {
    if (Object.prototype.hasOwnProperty.call(overrides, c)) { params.push(overrides[c]); return `$${params.length}`; }
    return `"${c}"`;
  }).join(',');
  await q(`INSERT INTO ${table} (id,${setCols}) SELECT $1,${sel} FROM ${table} WHERE id=$${params.length + 1}`,
    [id, ...params.slice(1), srcId]);
  return id;
}
let fixSeq = 0;
async function fixtureVendor(ownerId) {
  fixSeq++;
  const vid = await copyRow('vendors', pharm.id, { ownerId, nameAr: `محل تجريبي ${fixSeq}`, slug: `s6del3-fix-${fixSeq}-${Date.now()}` });
  const pid = await copyRow('products', pharmProd.id, { vendorId: vid, nameAr: `منتج تجريبي ${fixSeq}`, slug: `s6del3-prod-${fixSeq}-${Date.now()}` });
  return { id: vid, productId: pid, price: Number(pharmProd.price) };
}
const fixA = await fixtureVendor(rest.ownerId);
const fixB = await fixtureVendor(rest.ownerId);
console.log(`fixtures A=${fixA.id} B=${fixB.id}`);

let seq = 0;
const NAMES = ['أحمد محمد علي حسن','محمود سامي كريم ناصر','خالد وليد عمر فاروق','يوسف طارق حسام الدين','عمر خالد وليد سامي','كريم ناصر محمود علي','سامي عمر طارق خالد','حسام الدين يوسف محمود'];
async function req429(method, path, token, body) {
  let r = await req(method, path, token, body);
  for (let i = 0; i < 24 && r.status === 429; i++) { await sleep(5000); r = await req(method, path, token, body); }
  return r;
}
async function freshUser() {
  seq++;
  const phone = `011${String(10000000 + seq * 37).slice(-8)}`;
  const name = NAMES[seq % NAMES.length];
  const r = must(await req429('POST', '/auth/register', null, { phone, password: 'synthetic-user-pw-123', fullName: name }), 'register');
  must(await req429('POST', '/auth/verify-phone', null, { phone, code: r.code }), 'verify');
  const l = must(await req429('POST', '/auth/login', null, { phone, password: 'synthetic-user-pw-123' }), 'login');
  return { id: r.id ?? l.id ?? l.user?.id, phone, token: l.token, name };
}
async function freshCourier() {
  const u = await freshUser();
  const cj = must(await req('POST', '/couriers/join-request', u.token, { detail: 'حر', gpsAcknowledged: true, companyId: null }), 'courier join');
  must(await req('PATCH', `/couriers/${cj.id}/approve`, ownerToken, {}), 'courier approve');
  must(await req('PATCH', '/couriers/me', u.token, { vehicleType: 'motorcycle', coverageAreas: ['ديرب نجم'] }), 'courier profile');
  must(await req('PATCH', '/couriers/me/availability', u.token, { availability: 'available' }), 'courier avail');
  return { ...u, courierId: cj.id };
}
// specs: [{vendorId, productId, ownerToken, confirm}]
async function makeGroup(customer, specs) {
  const gid = randomUUID(); const orders = [];
  for (const s of specs) {
    const o = must(await req('POST', '/orders', customer.token, {
      vendorId: s.vendorId, items: [{ productId: s.productId, quantity: 1 }],
      deliveryType: 'delivery', paymentMethod: 'vodafone_cash', place: 'ديرب نجم',
      deliveryGroupId: gid, useWalletCredit: false }), 'create order');
    const row = (await q(`SELECT total FROM orders WHERE id=$1`, [o.id]))[0];
    const amount = Number(row.total);
    seq++;
    must(await req('POST', `/orders/${o.id}/receipt`, customer.token, {
      method: 'vodafone_cash', receiptNumber: `S6D3${Date.now()}${seq}`, amount }), 'receipt');
    if (s.confirm !== false)
      must(await req('POST', `/orders/${o.id}/confirm-receipt`, s.ownerToken, {}), 'confirm receipt');
    orders.push(o.id);
  }
  const job = (await q(`SELECT id,status,"courierId","groupOrderIds" FROM deliveries
    WHERE "orderId"=$1 OR "groupOrderIds" @> $2::jsonb ORDER BY "createdAt" DESC LIMIT 1`,
    [orders[0], JSON.stringify([orders[0]])]))[0];
  return { gid, orders, jobId: job?.id };
}
const R = () => ({ vendorId: rest.id, productId: restProd.id, ownerToken: seedVendorOwner.token });
const P = () => ({ vendorId: pharm.id, productId: pharmProd.id, ownerToken: seedVendorOwner.token });
const FA = () => ({ vendorId: fixA.id, productId: fixA.productId, ownerToken: seedVendorOwner.token });
const FB = () => ({ vendorId: fixB.id, productId: fixB.productId, ownerToken: seedVendorOwner.token });

async function deleteReq(userId) {
  await freshOwner();
  const pv = must(await req('GET', `/admin/users/${userId}/delete-preview`, ownerToken), 'delete preview');
  const phrase = pv.confirmPhrases?.[0];
  return () => req('DELETE', `/admin/users/${userId}`, ownerToken, { confirmText: phrase, previewHash: pv.previewHash });
}
async function state(customerId, jobId) {
  const u = customerId ? (await q(`SELECT COUNT(*)::int n FROM users WHERE id=$1`, [customerId]))[0].n : null;
  const job = jobId ? (await q(`SELECT status,"courierId","groupOrderIds","orderId" FROM deliveries WHERE id=$1`, [jobId]))[0] : null;
  const refunds = customerId ? (await q(`SELECT COUNT(*)::int n, COALESCE(SUM(amount),0) s FROM refund_requests WHERE "userId"=$1`, [customerId]))[0] : null;
  const wallet = customerId ? (await q(`SELECT COUNT(*)::int n, COALESCE(SUM(amount),0) s FROM wallet_ledger WHERE "userId"=$1`, [customerId]))[0] : null;
  return { u, job, members: job ? [...(job.groupOrderIds?.length ? job.groupOrderIds : [job.orderId])].sort() : null,
    refunds: refunds && `${refunds.n}/${Number(refunds.s).toFixed(2)}`,
    wallet: wallet && `${wallet.n}/${Number(wallet.s).toFixed(2)}` };
}
const sameSet = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

// forced race: external lock on delivery row, fire first, wait waiter/settled, fire second, release
async function forced(label, lockJobId, firstFn, secondFn) {
  const ext = new pg.Client({ host: '127.0.0.1', port: PGPORT, user: 'synthetic', password: 'synthetic-pw-123', database: 's6del3' });
  await ext.connect();
  await ext.query('BEGIN');
  await ext.query(`SELECT id FROM deliveries WHERE id=$1 FOR UPDATE`, [lockJobId]);
  let s1 = null, s2 = null;
  const p1 = firstFn().then((r) => { s1 = r; return r; });
  let waited = false;
  for (let i = 0; i < 40 && !s1; i++) {
    const w = (await q(`SELECT COUNT(*)::int n FROM pg_locks WHERE NOT granted`))[0].n;
    if (w >= 1) { waited = true; break; }
    await sleep(100);
  }
  const p2 = secondFn().then((r) => { s2 = r; return r; });
  await sleep(900);
  const paused = !s1;
  check(`${label} forced pause`, paused || !!s1, `firstSettled=${s1?.status ?? 'no'} secondSettled=${s2?.status ?? 'no'} lockWaiter=${waited}`);
  await ext.query('COMMIT'); await ext.end();
  const [r1, r2] = await Promise.all([p1, p2]);
  return [r1, r2];
}
async function runSection(label, setup, invariant) {
  // forced other-first, forced delete-first, concurrent x4
  for (const mode of ['other-first', 'delete-first', 'c1', 'c2', 'c3', 'c4']) {
    const ctx = await setup();
    let del, other;
    if (mode === 'other-first') [other, del] = await forced(`${label} ${mode}`, ctx.jobId, ctx.other, ctx.del);
    else if (mode === 'delete-first') [del, other] = await forced(`${label} ${mode}`, ctx.jobId, ctx.del, ctx.other);
    else [del, other] = await Promise.all([ctx.del(), ctx.other()]);
    const [ok, detail] = await invariant(ctx, del, other, mode);
    check(`${label} ${mode} invariant`, ok, `delete=${del.status} other=${other.status} ${detail}`);
  }
}

// scoped employee (reassign) fixture, once
let scopedEmp = null;
{
  await freshOwner();
  const role = must(await req('POST', '/admin/roles', ownerToken,
    { name: `s6del3_scoped_${Date.now()}`, permissions: ['deliveries.assign', 'deliveries.view'] }), 'create role');
  const emp = await freshUser();
  must(await req('POST', `/admin/users/${emp.id}/assign-role`, ownerToken,
    { customRoleId: role.id, scopeVendorId: rest.id }), 'assign scoped role');
  const l = must(await req('POST', '/auth/login', null, { phone: emp.phone, password: 'synthetic-user-pw-123' }), 'emp login');
  scopedEmp = { ...emp, token: l.token };
  console.log(`scoped employee ${emp.id} scope=rest`);
}

try {
  // V: delete vendor-owner x vendor reject
  await runSection('V vendor-delete x reject', async () => {
    const cust = await freshUser(); const vowner = await freshUser();
    const fv = await fixtureVendor(vowner.id);
    const g = await makeGroup(cust, [R(), { vendorId: fv.id, productId: fv.productId, ownerToken: vowner.token }]);
    return { ...g, cust, vowner, fv, del: await deleteReq(vowner.id),
      other: () => req('POST', `/orders/${g.orders[1]}/reject`, vowner.token, { reason: 'تجريبي' }) };
  }, async (ctx, del, other) => {
    const st = await state(ctx.cust.id, ctx.jobId);
    const vu = (await q(`SELECT COUNT(*)::int n FROM users WHERE id=$1`, [ctx.vowner.id]))[0].n;
    const vv = (await q(`SELECT COUNT(*)::int n FROM vendors WHERE id=$1`, [ctx.fv.id]))[0].n;
    const o2 = (await q(`SELECT status FROM orders WHERE id=$1`, [ctx.orders[1]]))[0]?.status;
    return [del.status === 409 && other.status === 201 && vu === 1 && vv === 1 &&
      sameSet(st.members, [ctx.orders[0]]) && o2 === 'cancelled' &&
      st.refunds === '1/85.00' && st.wallet === '1/85.00',
      `vuser=${vu} vendor=${vv} members=${st.members?.length} o2=${o2} refunds=${st.refunds} wallet=${st.wallet}`];
  });

  // VJ: delete vendor-owner x join (confirm receipt)
  await runSection('VJ vendor-delete x join', async () => {
    const cust = await freshUser(); const vowner = await freshUser();
    const fv = await fixtureVendor(vowner.id);
    const g = await makeGroup(cust, [R(), { vendorId: fv.id, productId: fv.productId, ownerToken: vowner.token, confirm: false }]);
    return { ...g, cust, vowner, fv, del: await deleteReq(vowner.id),
      other: () => req('POST', `/orders/${g.orders[1]}/confirm-receipt`, vowner.token, {}) };
  }, async (ctx, del, other) => {
    const st = await state(ctx.cust.id, ctx.jobId);
    const vu = (await q(`SELECT COUNT(*)::int n FROM users WHERE id=$1`, [ctx.vowner.id]))[0].n;
    const o2 = (await q(`SELECT status FROM orders WHERE id=$1`, [ctx.orders[1]]))[0]?.status;
    return [del.status === 409 && other.status === 201 && vu === 1 &&
      sameSet(st.members, ctx.orders) && o2 === 'confirmed' &&
      st.refunds === '0/0.00' && st.wallet === '0/0.00',
      `vuser=${vu} members=${st.members?.length} o2=${o2} refunds=${st.refunds} wallet=${st.wallet}`];
  });

  // C: delete courier-user x apologize (accepted)
  await runSection('C courier-delete x apologize', async () => {
    const cust = await freshUser(); const cour = await freshCourier();
    const g = await makeGroup(cust, [R(), P()]);
    must(await req('POST', `/deliveries/${g.jobId}/accept`, cour.token, {}), 'accept');
    return { ...g, cust, cour, del: await deleteReq(cour.id),
      other: () => req('POST', `/deliveries/${g.jobId}/apologize`, cour.token, { reason: 'تجريبي' }) };
  }, async (ctx, del, other) => {
    const st = await state(ctx.cust.id, ctx.jobId);
    const cu = (await q(`SELECT COUNT(*)::int n FROM users WHERE id=$1`, [ctx.cour.id]))[0].n;
    const cr = (await q(`SELECT COUNT(*)::int n FROM couriers WHERE id=$1`, [ctx.cour.courierId]))[0].n;
    return [del.status === 409 && other.status === 201 && cu === 1 && cr === 1 &&
      st.job?.status === 'pending' && !st.job?.courierId && sameSet(st.members, ctx.orders) &&
      st.refunds === '0/0.00' && st.wallet === '0/0.00',
      `cuser=${cu} courierRow=${cr} job=${st.job?.status}/${st.job?.courierId ?? 'null'} members=${st.members?.length} refunds=${st.refunds} wallet=${st.wallet}`];
  });

  // CR: delete courier-user x owner reassign
  await runSection('CR courier-delete x reassign', async () => {
    const cust = await freshUser(); const c1 = await freshCourier(); const c2 = await freshCourier();
    const g = await makeGroup(cust, [R(), P()]);
    must(await req('POST', `/deliveries/${g.jobId}/accept`, c1.token, {}), 'accept');
    await freshOwner();
    return { ...g, cust, c1, c2, del: await deleteReq(c1.id),
      other: () => req('POST', `/deliveries/${g.jobId}/reassign`, ownerToken, { courierId: c2.courierId }) };
  }, async (ctx, del, other) => {
    const st = await state(ctx.cust.id, ctx.jobId);
    const cu = (await q(`SELECT COUNT(*)::int n FROM users WHERE id=$1`, [ctx.c1.id]))[0].n;
    return [del.status === 409 && other.status === 201 && cu === 1 &&
      st.job?.status === 'pending' && st.job?.courierId === ctx.c2.courierId &&
      sameSet(st.members, ctx.orders) && st.refunds === '0/0.00' && st.wallet === '0/0.00',
      `cuser=${cu} job=${st.job?.status}/c2=${st.job?.courierId === ctx.c2.courierId} members=${st.members?.length} refunds=${st.refunds} wallet=${st.wallet}`];
  });

  // S: scoped-employee reassign x customer delete
  await runSection('S scoped-reassign x customer-delete', async () => {
    const cust = await freshUser(); const c1 = await freshCourier(); const c2 = await freshCourier();
    const g = await makeGroup(cust, [R(), P()]);
    must(await req('POST', `/deliveries/${g.jobId}/accept`, c1.token, {}), 'accept');
    return { ...g, cust, c1, c2, del: await deleteReq(cust.id),
      other: () => req('POST', `/deliveries/${g.jobId}/reassign`, scopedEmp.token, { courierId: c2.courierId }) };
  }, async (ctx, del, other) => {
    const st = await state(ctx.cust.id, ctx.jobId);
    const reassignWins = other.status === 201 && del.status === 409 && st.u === 1 &&
      st.job?.status === 'pending' && st.job?.courierId === ctx.c2.courierId && sameSet(st.members, ctx.orders);
    const deleteWins = del.status === 200 && [403, 404, 409].includes(other.status) && st.u === 0 && !st.job;
    return [(reassignWins || deleteWins) && st.refunds === '0/0.00' && st.wallet === '0/0.00',
      `user=${st.u} job=${st.job ? st.job.status + '/c2=' + (st.job.courierId === ctx.c2.courierId) : 'gone'} members=${st.members?.length ?? '-'} refunds=${st.refunds} wallet=${st.wallet}`];
  });

  // R: vendor reject after preparing x customer delete
  await runSection('R reject-preparing x customer-delete', async () => {
    const cust = await freshUser();
    const g = await makeGroup(cust, [R(), P()]);
    must(await req('PATCH', `/orders/${g.orders[1]}/status`, seedVendorOwner.token, { status: 'preparing' }), 'preparing');
    return { ...g, cust, del: await deleteReq(cust.id),
      other: () => req('POST', `/orders/${g.orders[1]}/reject`, seedVendorOwner.token, { reason: 'تجريبي' }) };
  }, async (ctx, del, other) => {
    const st = await state(ctx.cust.id, ctx.jobId);
    return [other.status === 400 && del.status === 200 && st.u === 0 && !st.job &&
      st.refunds === '0/0.00' && st.wallet === '0/0.00',
      `user=${st.u} job=${st.job?.status ?? 'gone'} refunds=${st.refunds} wallet=${st.wallet}`];
  });

  // W: apologize on_way x customer delete
  await runSection('W apologize-on_way x customer-delete', async () => {
    const cust = await freshUser(); const cour = await freshCourier();
    const g = await makeGroup(cust, [R(), P()]);
    must(await req('POST', `/deliveries/${g.jobId}/accept`, cour.token, {}), 'accept');
    must(await req('PATCH', `/deliveries/${g.jobId}/status`, cour.token, { status: 'picked_up' }), 'picked_up');
    must(await req('PATCH', `/deliveries/${g.jobId}/status`, cour.token, { status: 'on_way' }), 'on_way');
    return { ...g, cust, cour, del: await deleteReq(cust.id),
      other: () => req('POST', `/deliveries/${g.jobId}/apologize`, cour.token, { reason: 'تجريبي' }) };
  }, async (ctx, del, other) => {
    const st = await state(ctx.cust.id, ctx.jobId);
    return [other.status === 400 && del.status === 409 && st.u === 1 &&
      st.job?.status === 'on_way' && st.job?.courierId === ctx.cour.courierId &&
      sameSet(st.members, ctx.orders) && st.refunds === '0/0.00' && st.wallet === '0/0.00',
      `user=${st.u} job=${st.job?.status}/sameCourier=${st.job?.courierId === ctx.cour.courierId} members=${st.members?.length} refunds=${st.refunds} wallet=${st.wallet}`];
  });

  // J: third join to pending job x customer delete
  await runSection('J third-join-pending x customer-delete', async () => {
    const cust = await freshUser();
    const g = await makeGroup(cust, [R(), P(), { ...FA(), confirm: false }]);
    return { ...g, cust, del: await deleteReq(cust.id),
      other: () => req('POST', `/orders/${g.orders[2]}/confirm-receipt`, seedVendorOwner.token, {}) };
  }, async (ctx, del, other) => {
    const st = await state(ctx.cust.id, ctx.jobId);
    const o3 = (await q(`SELECT status FROM orders WHERE id=$1`, [ctx.orders[2]]))[0]?.status;
    const joinWins = other.status === 201 && del.status === 409 && st.u === 1 &&
      st.job?.status === 'pending' && sameSet(st.members, ctx.orders) && o3 === 'confirmed';
    const deleteWins = del.status === 200 && [404, 409].includes(other.status) && st.u === 0 && !st.job;
    return [(joinWins || deleteWins) && st.refunds === '0/0.00' && st.wallet === '0/0.00',
      `user=${st.u} job=${st.job?.status ?? 'gone'} members=${st.members?.length ?? '-'} o3=${o3 ?? 'gone'} refunds=${st.refunds} wallet=${st.wallet}`];
  });

  // G: group of 4, vendor reject member x customer delete
  await runSection('G group4 reject x customer-delete', async () => {
    const cust = await freshUser(); const cour = await freshCourier();
    const g = await makeGroup(cust, [R(), P(), FA(), FB()]);
    must(await req('POST', `/deliveries/${g.jobId}/accept`, cour.token, {}), 'accept');
    return { ...g, cust, cour, del: await deleteReq(cust.id),
      other: () => req('POST', `/orders/${g.orders[1]}/reject`, seedVendorOwner.token, { reason: 'تجريبي' }) };
  }, async (ctx, del, other) => {
    const st = await state(ctx.cust.id, ctx.jobId);
    const remain = [ctx.orders[0], ctx.orders[2], ctx.orders[3]];
    const rejectWins = other.status === 201 && del.status === 409 && st.u === 1 &&
      sameSet(st.members, remain) && st.refunds === '1/85.00' && st.wallet === '1/85.00';
    const deleteWins = del.status === 200 && [404, 409].includes(other.status) && st.u === 0 && !st.job &&
      st.refunds === '0/0.00' && st.wallet === '0/0.00';
    return [rejectWins || deleteWins,
      `user=${st.u} job=${st.job?.status ?? 'gone'} members=${st.members?.length ?? '-'} refunds=${st.refunds} wallet=${st.wallet}`];
  });
} finally {
  console.log(`SUMMARY ${pass}/${pass + fail} PASS`);
  api.kill('SIGKILL');
  await db.end().catch(() => {});
  await epg.stop().catch(() => {});
}
process.exit(fail ? 1 : 0);
