// bookings8 HTTP/PG race proof — synthetic isolated stack only.
// Env: API_BASE, OWNER_PASSWORD, SEED_DEFAULT_PASSWORD,
//      PG_HOST PG_PORT PG_USER PG_DB (defaults local isolated).
const { Client } = require('pg');
const BASE = process.env.API_BASE || 'http://127.0.0.1:3538';
const OWNER_PW = process.env.OWNER_PASSWORD;
const SEED_PW = process.env.SEED_DEFAULT_PASSWORD;
let seq = 0, httpCount = 0;
const results = [];
function check(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + String(detail).slice(0, 260) : ''}`);
  return !!cond;
}
async function req(method, path, token, payload) {
  httpCount++;
  const res = await fetch(BASE + path, {
    method, signal: AbortSignal.timeout(60000),
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}
const ok = (s) => s === 200 || s === 201;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const db = new Client({
  host: process.env.PG_HOST || '127.0.0.1',
  port: Number(process.env.PG_PORT || 5538),
  user: process.env.PG_USER || 'diarbnegm',
  password: process.env.PG_PASSWORD || undefined,
  database: process.env.PG_DB || 'bk8proof',
});
async function q(sql, params) { return (await db.query(sql, params)).rows; }
const uniq = (p) => `${p}-${Date.now()}-${seq++}`;
const freshPhone = () => `011${String(Date.now()).slice(-6)}${String(seq++).padStart(2, '0')}`.slice(0, 11);

let owner, vendorTok, clinicTok, restaurant, meal, customer, courier;
let waitlistTable = 'booking_waitlist';

async function freshCustomer(name = 'عميل إثبات حجوزات ثمانية') {
  const phone = freshPhone();
  const r = await req('POST', '/auth/register', undefined, { phone, password: 'Bk8ProofCust!2026', fullName: name });
  if (!ok(r.status)) throw new Error('register ' + r.status + JSON.stringify(r.body).slice(0, 200));
  const v = await req('POST', '/auth/verify-phone', undefined, { phone, code: r.body.code });
  if (!ok(v.status)) throw new Error('verify ' + v.status);
  return { id: r.body.id, token: v.body.token, phone };
}
async function freshCourier() {
  const c = await freshCustomer('مندوب إثبات حجوزات ثمانية');
  const r = await req('POST', '/couriers/register', c.token, { vehicleType: 'motorcycle', coverageAreas: ['ديرب نجم'], gpsAcknowledged: true });
  if (!ok(r.status)) throw new Error('courier register ' + r.status + JSON.stringify(r.body).slice(0, 200));
  const ap = await req('PATCH', `/couriers/${r.body.id}/approve`, owner, {});
  if (!ok(ap.status)) throw new Error('courier approve ' + ap.status);
  const av = await req('PATCH', '/couriers/me/availability', c.token, { availability: 'available' });
  if (!ok(av.status)) throw new Error('availability ' + av.status);
  return { ...c, courierId: r.body.id };
}
// Paid (instapay receipt confirmed) order; delivery job created on confirm.
async function paidOrder(opts = {}) {
  const made = await req('POST', '/orders', customer.token, {
    vendorId: restaurant.id,
    items: opts.items || [{ productId: meal.id, quantity: 1 }],
    deliveryType: 'delivery', paymentMethod: 'instapay', place: 'ديرب نجم', useWalletCredit: false,
    ...(opts.groupId ? { deliveryGroupId: opts.groupId } : {}),
  });
  if (!ok(made.status)) throw new Error('order ' + made.status + JSON.stringify(made.body).slice(0, 300));
  const order = made.body;
  const due = Number(order.amountDueOnline ?? order.total);
  const sub = await req('POST', `/orders/${order.id}/receipt`, customer.token, {
    method: 'instapay', receiptNumber: uniq('BK8R'), amount: due,
  });
  if (!ok(sub.status)) throw new Error('receipt ' + sub.status + JSON.stringify(sub.body).slice(0, 200));
  const conf = await req('POST', `/orders/${order.id}/confirm-receipt`, vendorTok, {});
  if (!ok(conf.status)) throw new Error('confirm-receipt ' + conf.status + JSON.stringify(conf.body).slice(0, 200));
  let delivery = (await q(
    `SELECT id,status,"groupOrderIds" FROM deliveries
      WHERE "orderId"=$1 OR "groupOrderIds" @> $2::jsonb ORDER BY "createdAt" DESC LIMIT 1`,
    [order.id, JSON.stringify([order.id])]))[0];
  if (!delivery) {
    const acc = await req('PATCH', `/orders/${order.id}/status`, vendorTok, { status: 'confirmed', prepMinutes: 0 });
    if (!ok(acc.status)) throw new Error('confirm ' + acc.status + JSON.stringify(acc.body).slice(0, 200));
    delivery = (await q('SELECT id,status,"groupOrderIds" FROM deliveries WHERE "orderId"=$1', [order.id]))[0];
  }
  if (!delivery) throw new Error('delivery not created for ' + order.id);
  const fresh = (await q('SELECT id,status,"paymentStatus",total::float AS total FROM orders WHERE id=$1', [order.id]))[0];
  return { order: { ...order, ...fresh }, delivery };
}
async function acceptJob(deliveryId) {
  const ac = await req('POST', `/deliveries/${deliveryId}/accept`, courier.token);
  if (!ok(ac.status)) throw new Error('accept ' + ac.status + JSON.stringify(ac.body).slice(0, 200));
  return ac;
}
const jobState = async (deliveryId) =>
  (await q('SELECT id,status,"courierId","orderId","groupOrderIds" FROM deliveries WHERE id=$1', [deliveryId]))[0] || null;
const orderState = async (orderId) =>
  (await q('SELECT id,status,"paymentStatus","stockRestored","refundAmount"::float AS "refundAmount" FROM orders WHERE id=$1', [orderId]))[0] || null;
const refundFull = (orderId) => req('POST', `/orders/${orderId}/refund`, owner, { reason: 'إثبات استرداد كلي', idempotencyKey: uniq('bk8full') });
const refundPart = (orderId, amount = 1) => req('POST', `/orders/${orderId}/refund`, owner, { amount, reason: 'إثبات استرداد جزئي', idempotencyKey: uniq('bk8part') });
// Fixture time control: seed vendor prep window would block pickup for
// ~30min; the readyAt gate is not under test here, so age the job.
const pickup = async (deliveryId) => {
  await q(`UPDATE deliveries SET "readyAt" = now() - interval '1 minute' WHERE id=$1`, [deliveryId]);
  return req('PATCH', `/deliveries/${deliveryId}/status`, courier.token, { status: 'picked_up' });
};
let vendor2 = null; // second seed vendor for multi-vendor group orders
async function codOrder(opts = {}) {
  const v = opts.vendor || vendor2;
  const made = await req('POST', '/orders', customer.token, {
    vendorId: v.id, items: [{ productId: v.productId, quantity: 1 }],
    deliveryType: 'delivery', paymentMethod: 'cash_on_delivery', place: 'ديرب نجم', useWalletCredit: false,
    ...(opts.groupId ? { deliveryGroupId: opts.groupId } : {}),
  });
  if (!ok(made.status)) throw new Error('cod order ' + made.status + JSON.stringify(made.body).slice(0, 300));
  const order = made.body;
  if (opts.confirm === false) return { order, delivery: null };
  const acc = await req('PATCH', `/orders/${order.id}/status`, v.token, { status: 'confirmed', prepMinutes: 0 });
  if (!ok(acc.status)) throw new Error('cod confirm ' + acc.status + JSON.stringify(acc.body).slice(0, 200));
  const delivery = (await q(
    `SELECT id,status,"groupOrderIds" FROM deliveries
      WHERE "orderId"=$1 OR "groupOrderIds" @> $2::jsonb ORDER BY "createdAt" DESC LIMIT 1`,
    [order.id, JSON.stringify([order.id])]))[0];
  if (!delivery) throw new Error('cod delivery not created for ' + order.id);
  return { order, delivery };
}
async function finishJob(deliveryId) {
  const rows = await q('SELECT status,"deliveryCode" FROM deliveries WHERE id=$1', [deliveryId]);
  const st = rows[0]?.status;
  if (st === 'picked_up') await req('PATCH', `/deliveries/${deliveryId}/status`, courier.token, { status: 'on_way' });
  if (st === 'picked_up' || st === 'on_way') {
    await req('PATCH', `/deliveries/${deliveryId}/status`, courier.token, { status: 'delivered' });
    const code = (await q('SELECT "deliveryCode" FROM deliveries WHERE id=$1', [deliveryId]))[0]?.deliveryCode;
    if (code) await req('POST', `/deliveries/${deliveryId}/confirm-code`, customer.token, { code });
  }
  await req('PATCH', '/couriers/me/availability', courier.token, { availability: 'available' });
}
function cairoDatePlus(days) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(new Date(Date.now() + days * 86400000));
  const get = (t) => parts.find((p) => p.type === t).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

(async () => {
  await db.connect();
  const wt = await q(`SELECT tablename FROM pg_tables WHERE tablename LIKE '%waitlist%'`);
  if (wt.length) waitlistTable = wt[0].tablename;
  owner = (await req('POST', '/auth/login', undefined, { phone: '01000000000', password: OWNER_PW })).body.token;
  vendorTok = (await req('POST', '/auth/login', undefined, { phone: '01000000001', password: SEED_PW })).body.token;
  clinicTok = (await req('POST', '/auth/login', undefined, { phone: '01000000005', password: SEED_PW })).body.token;
  check('setup logins', !!owner && !!vendorTok && !!clinicTok);
  const vendors = (await req('GET', '/vendors')).body;
  restaurant = vendors.find((v) => v.nameAr === 'مطعم الشيف — ديرب نجم');
  const products = (await req('GET', `/vendors/${restaurant.id}/products`)).body;
  meal = products.find((p) => p.nameAr === 'وجبة فراخ مشوية');
  check('setup seed fixtures', !!restaurant && !!meal, meal && meal.nameAr);
  await req('POST', `/subscriptions/vendor/${restaurant.id}/grant-trial`, owner, { days: 365 });
  // Discover a second seed vendor (multi-vendor group orders replay
  // same-vendor+group by design): approved, seed owner, sellable product.
  {
    const rows = await q(
      `SELECT v.id, v."nameAr", u.phone, p.id AS "productId"
         FROM vendors v JOIN users u ON u.id = v."ownerId"
         JOIN products p ON p."vendorId" = v.id
         JOIN categories c ON c.id::text = v."categoryId"
        WHERE v.status='approved' AND v.id <> $1
          AND c.slug IN ('restaurants','supermarkets','fashion','mobiles')
          AND u.phone LIKE '010000000%'
          AND COALESCE(p.kind,'product') <> 'service'
          AND p."isAvailable" = true
        ORDER BY v."createdAt" LIMIT 20`, [restaurant.id]);
    for (const r of rows) {
      const tok = (await req('POST', '/auth/login', undefined, { phone: r.phone, password: SEED_PW })).body.token;
      if (!tok) continue;
      await req('POST', `/subscriptions/vendor/${r.id}/grant-trial`, owner, { days: 365 });
      vendor2 = { ...r, token: tok };
      break;
    }
    check('setup second vendor for group orders', !!vendor2, vendor2 && `${vendor2.nameAr} ${vendor2.phone}`);
  }
  customer = await freshCustomer();
  courier = await freshCourier();
  check('setup customer+courier', !!customer.token && !!courier.courierId);

  // ---------- P1-1 A: picked_up/on_way/job-delivered refuse full, partial passes, no detach ----------
  {
    const { order, delivery } = await paidOrder();
    await acceptJob(delivery.id);
    const pk = await pickup(delivery.id);
    const full1 = await refundFull(order.id);
    let js = await jobState(delivery.id); let os = await orderState(order.id);
    check('P1-1 picked_up: full refund 409, job/order intact',
      ok(pk.status) && full1.status === 409 && js.status === 'picked_up' &&
      (js.groupOrderIds || []).includes(order.id) && os.status !== 'cancelled',
      `pickup=${pk.status} full=${full1.status} job=${js.status} order=${os.status} msg=${JSON.stringify(full1.body).slice(0, 120)}`);
    const part1 = await refundPart(order.id, 1);
    js = await jobState(delivery.id); os = await orderState(order.id);
    check('P1-1 picked_up: partial refund passes, no detach',
      ok(part1.status) && js.status === 'picked_up' && (js.groupOrderIds || []).includes(order.id) && os.status !== 'cancelled',
      `partial=${part1.status} job=${js.status} order=${os.status} refundAmount=${os.refundAmount}`);
    const ow = await req('PATCH', `/deliveries/${delivery.id}/status`, courier.token, { status: 'on_way' });
    const full2 = await refundFull(order.id);
    js = await jobState(delivery.id);
    check('P1-1 on_way: full refund 409',
      ok(ow.status) && full2.status === 409 && js.status === 'on_way',
      `on_way=${ow.status} full=${full2.status} job=${js.status}`);
    const dv = await req('PATCH', `/deliveries/${delivery.id}/status`, courier.token, { status: 'delivered' });
    const full3 = await refundFull(order.id);
    js = await jobState(delivery.id); os = await orderState(order.id);
    check('P1-1 courier delivered stage, order not yet delivered: full refund 409, partial passes',
      ok(dv.status) && full3.status === 409 && ['on_way', 'delivered'].includes(js.status) && os.status !== 'delivered' && os.status !== 'cancelled',
      `delivered=${dv.status} full=${full3.status} job=${js.status} order=${os.status}`);
    const part2 = await refundPart(order.id, 1);
    check('P1-1 job delivered: partial refund passes', ok(part2.status), `partial=${part2.status}`);
    const code = (await q('SELECT "deliveryCode" FROM deliveries WHERE id=$1', [delivery.id]))[0]?.deliveryCode;
    const cc = code ? await req('POST', `/deliveries/${delivery.id}/confirm-code`, customer.token, { code }) : { status: 0 };
    os = await orderState(order.id);
    const full4 = await refundFull(order.id);
    const os2 = await orderState(order.id);
    check('P1-1 order delivered: full remaining refund passes, order stays delivered (not cancelled)',
      ok(cc.status) && os.status === 'delivered' && ok(full4.status) && os2.status === 'delivered',
      `confirmCode=${cc.status} order=${os.status} full=${full4.status} after=${os2.status}`);
    await req('PATCH', '/couriers/me/availability', courier.token, { availability: 'available' });
  }

  // ---------- P1-1 B: before pickup full refund detaches + frees courier ----------
  {
    // group of two paid orders riding one job
    const gid = uniq('bk8grp');
    const a = await paidOrder({ groupId: gid });
    const b = await codOrder({ groupId: gid });
    let js = await jobState(a.delivery.id);
    check('P1-1 setup: two group orders ride one job',
      a.delivery.id === b.delivery.id && (js.groupOrderIds || []).length === 2,
      `job=${a.delivery.id === b.delivery.id} members=${JSON.stringify(js.groupOrderIds)}`);
    await acceptJob(a.delivery.id);
    const rf = await refundFull(a.order.id);
    js = await jobState(a.delivery.id);
    const osA = await orderState(a.order.id); const osB = await orderState(b.order.id);
    check('P1-1 before pickup: full refund cancels + detaches member, job survives for sibling',
      ok(rf.status) && osA.status === 'cancelled' && !(js.groupOrderIds || []).includes(a.order.id) &&
      (js.groupOrderIds || []).includes(b.order.id) && js.status === 'accepted' && osB.status !== 'cancelled',
      `refund=${rf.status} orderA=${osA.status} job=${js.status} members=${JSON.stringify(js.groupOrderIds)}`);
    // courier still holds sibling job: pickup + finish
    const pk = await pickup(a.delivery.id);
    check('P1-1 sibling pickup still works after detach', ok(pk.status), `pickup=${pk.status}`);
    await finishJob(a.delivery.id);
  }
  {
    // solo: full refund before pickup cancels job and frees courier
    const { order, delivery } = await paidOrder();
    await acceptJob(delivery.id);
    const rf = await refundFull(order.id);
    const js = await jobState(delivery.id); const os = await orderState(order.id);
    check('P1-1 solo before pickup: full refund cancels order+job',
      ok(rf.status) && os.status === 'cancelled' && js.status === 'cancelled',
      `refund=${rf.status} order=${os.status} job=${js.status}`);
    const next = await paidOrder();
    const ac = await req('POST', `/deliveries/${next.delivery.id}/accept`, courier.token);
    check('P1-1 courier freed: accepts a new job', ok(ac.status), `accept=${ac.status}`);
    const pk = await pickup(next.delivery.id);
    if (ok(pk.status)) await finishJob(next.delivery.id);
    else { // leave clean: cancel next order
      await req('POST', `/orders/${next.order.id}/cancel`, customer.token, { reason: 'تنظيف إثبات' });
    }
  }

  // ---------- P1-1 C: refund vs pickup race, exactly one winner ----------
  let refundWins = 0, pickupWins = 0;
  for (let i = 1; i <= 6; i++) {
    const { order, delivery } = await paidOrder();
    await acceptJob(delivery.id);
    await db.query('BEGIN');
    await db.query('SELECT id FROM orders WHERE id=$1 FOR UPDATE', [order.id]);
    let pRefund, pPick;
    if (i % 2 === 0) { pPick = pickup(delivery.id); await sleep(150); pRefund = refundFull(order.id); }
    else { pRefund = refundFull(order.id); pPick = pickup(delivery.id); }
    await sleep(400);
    await db.query('COMMIT');
    const [rf, pk] = await Promise.all([pRefund, pPick]);
    const js = await jobState(delivery.id); const os = await orderState(order.id);
    const oneWinner = ok(rf.status) !== ok(pk.status);
    let consistent = false;
    if (ok(rf.status)) { refundWins++; consistent = os.status === 'cancelled' && js.status === 'cancelled'; }
    if (ok(pk.status)) { pickupWins++; consistent = js.status === 'picked_up' && os.status !== 'cancelled' && rf.status === 409; }
    check(`P1-1 race refund vs pickup #${i}`, oneWinner && consistent,
      `refund=${rf.status} pickup=${pk.status} order=${os.status} job=${js.status}`);
    await finishJob(delivery.id);
  }
  console.log(`INFO P1-1 race winners refund=${refundWins} pickup=${pickupWins}`);

  // ---------- P1-4: createDeliveryForOrder life ----------
  {
    // cancelled order: deleting its cancelled job recreates nothing
    const { order, delivery } = await paidOrder();
    const cx = await req('POST', `/orders/${order.id}/cancel`, customer.token, { reason: 'إثبات إلغاء' });
    const del = await req('DELETE', `/deliveries/${delivery.id}`, owner);
    const rows = await q('SELECT id,status FROM deliveries WHERE "orderId"=$1', [order.id]);
    check('P1-4 cancelled order: deleteDelivery recreates no job',
      ok(cx.status) && ok(del.status) && !del.body.recreatedDeliveryId && rows.length === 0,
      `cancel=${cx.status} delete=${del.status} recreated=${del.body.recreatedDeliveryId} rows=${rows.length}`);
  }
  for (let i = 1; i <= 5; i++) {
    // deleteDelivery recreate window vs cancel
    const { order, delivery } = await paidOrder();
    await db.query('BEGIN');
    await db.query('SELECT id FROM orders WHERE id=$1 FOR UPDATE', [order.id]);
    const pDel = req('DELETE', `/deliveries/${delivery.id}`, owner);
    const pCancel = req('POST', `/orders/${order.id}/cancel`, customer.token, { reason: 'سباق حذف مهمة' });
    await sleep(400);
    await db.query('COMMIT');
    const [del, cx] = await Promise.all([pDel, pCancel]);
    const os = await orderState(order.id);
    const live = await q(
      `SELECT id,status FROM deliveries WHERE ("orderId"=$1 OR "groupOrderIds" @> $2::jsonb)
        AND status IN ('pending','accepted','picked_up','on_way')`,
      [order.id, JSON.stringify([order.id])]);
    check(`P1-4 race deleteDelivery-recreate vs cancel #${i}: no live job for cancelled order`,
      os.status === 'cancelled' && live.length === 0,
      `delete=${del.status} recreated=${del.body.recreatedDeliveryId || 'null'} cancel=${cx.status} order=${os.status} liveJobs=${live.length}`);
  }
  for (let i = 1; i <= 5; i++) {
    // group join vs cancel: cancelled member never boards the group job
    const gid = uniq('bk8join');
    const a = await paidOrder({ groupId: gid });
    // B created (COD, unconfirmed) in same group, then confirm races cancel
    const madeB = await codOrder({ groupId: gid, confirm: false });
    const bId = madeB.order.id;
    await db.query('BEGIN');
    await db.query('SELECT id FROM orders WHERE id=$1 FOR UPDATE', [bId]);
    const pConfirm = req('PATCH', `/orders/${bId}/status`, vendor2.token, { status: 'confirmed', prepMinutes: 0 });
    const pCancel = req('POST', `/orders/${bId}/cancel`, customer.token, { reason: 'سباق انضمام مجموعة' });
    await sleep(400);
    await db.query('COMMIT');
    const [cf, cx] = await Promise.all([pConfirm, pCancel]);
    const osB = await orderState(bId);
    const js = await jobState(a.delivery.id);
    const bJobs = await q(
      `SELECT id,status FROM deliveries WHERE ("orderId"=$1 OR "groupOrderIds" @> $2::jsonb)
        AND status IN ('pending','accepted','picked_up','on_way')`,
      [bId, JSON.stringify([bId])]);
    check(`P1-4 race group-join confirm vs cancel #${i}: cancelled order rides no live job`,
      osB.status === 'cancelled' && bJobs.length === 0 && !(js.groupOrderIds || []).includes(bId),
      `confirm=${cf.status} cancel=${cx.status} orderB=${osB.status} liveJobsB=${bJobs.length} group=${JSON.stringify(js.groupOrderIds)}`);
    // cleanup anchor
    await req('POST', `/orders/${a.order.id}/cancel`, customer.token, { reason: 'تنظيف إثبات' });
  }

  // ---------- P1-3: two sized lines, net delta ----------
  {
    const stamp = Date.now().toString().slice(-8);
    const mk = await req('POST', `/vendors/${restaurant.id}/products`, vendorTok, {
      nameAr: `صنف مقاسات إثبات ${stamp}`, description: 'منتج إثبات مقاسات',
      categoryId: restaurant.categoryId, price: 80, stock: 5, unit: 'piece',
      sizePrices: [{ size: 'صغير', price: 80 }, { size: 'كبير', price: 160 }],
    });
    if (!ok(mk.status)) throw new Error('sized product ' + mk.status + JSON.stringify(mk.body).slice(0, 300));
    const prod = mk.body;
    const stock = async () => Number((await q('SELECT stock::float AS stock FROM products WHERE id=$1', [prod.id]))[0].stock);
    const made = await req('POST', '/orders', customer.token, {
      vendorId: restaurant.id,
      items: [{ productId: prod.id, quantity: 2, size: 'صغير' }, { productId: prod.id, quantity: 2, size: 'كبير' }],
      deliveryType: 'delivery', paymentMethod: 'cash_on_delivery', place: 'ديرب نجم', useWalletCredit: false,
    });
    check('P1-3 create two sized lines 2+2 of stock 5', ok(made.status) && (await stock()) === 1,
      `create=${made.status} stock=${await stock()}`);
    const oid = made.body.id;
    const over = await req('POST', `/orders/${oid}/edit`, customer.token, {
      items: [{ productId: prod.id, quantity: 3, size: 'صغير' }, { productId: prod.id, quantity: 3, size: 'كبير' }],
    });
    check('P1-3 edit 3+3 (net +2 > stock 1) refused, stock/order unchanged',
      over.status === 400 && (await stock()) === 1,
      `edit=${over.status} stock=${await stock()} msg=${JSON.stringify(over.body).slice(0, 120)}`);
    const fit = await req('POST', `/orders/${oid}/edit`, customer.token, {
      items: [{ productId: prod.id, quantity: 3, size: 'صغير' }, { productId: prod.id, quantity: 2, size: 'كبير' }],
    });
    check('P1-3 edit 3+2 (net +1 = stock 1) passes, stock 0',
      ok(fit.status) && (await stock()) === 0, `edit=${fit.status} stock=${await stock()}`);
    const swap = await req('POST', `/orders/${oid}/edit`, customer.token, {
      items: [{ productId: prod.id, quantity: 2, size: 'صغير' }, { productId: prod.id, quantity: 3, size: 'كبير' }],
    });
    check('P1-3/P2-3 size swap 2+3 at stock 0 (net 0) passes',
      ok(swap.status) && (await stock()) === 0, `edit=${swap.status} stock=${await stock()}`);
    const drop = await req('POST', `/orders/${oid}/edit`, customer.token, {
      items: [{ productId: prod.id, quantity: 5, size: 'صغير' }],
    });
    check('P1-3 drop كبير line, صغير 5 (net 0) passes, stock 0',
      ok(drop.status) && (await stock()) === 0, `edit=${drop.status} stock=${await stock()}`);
    const over2 = await req('POST', `/orders/${oid}/edit`, customer.token, {
      items: [{ productId: prod.id, quantity: 5, size: 'صغير' }, { productId: prod.id, quantity: 1, size: 'كبير' }],
    });
    check('P1-3 edit 5+1 (net +1 > stock 0) refused',
      over2.status === 400 && (await stock()) === 0, `edit=${over2.status} stock=${await stock()}`);
    await req('POST', `/orders/${oid}/cancel`, customer.token, { reason: 'تنظيف إثبات' });
    check('P1-3 cancel restores stock 5', (await stock()) === 5, `stock=${await stock()}`);
  }

  // ---------- P1-2: freed seat emergency before general, no double offer ----------
  {
    const docA = (await q(
      `SELECT id,"vendorId","nameAr" FROM bookable_resources
        WHERE type='doctor' AND "isActive" = true
        ORDER BY ("nameAr" = 'عيادة د. أحمد — أطفال') DESC, "createdAt" LIMIT 1`))[0];
    if (!docA) throw new Error('no doctor resource in seed');
    const clinicId = docA.vendorId;
    await req('POST', `/subscriptions/vendor/${clinicId}/grant-trial`, owner, { days: 365 });
    await req('PATCH', `/resources/${docA.id}`, clinicTok, {
      workingHours: { from: '09:00', to: '17:00', slotMinutes: 60 },
      workingDays: [0, 1, 2, 3, 4, 5, 6], daysOff: [], disabledSlots: [],
    });
    const book = async (cust, date, startTime) => {
      const r = await req('POST', '/bookings', cust.token, {
        resourceId: docA.id, date, startTime, hoursCount: 1,
        paymentMethod: 'orange_cash', patientName: 'مريض إثبات انتظار حجوزات', patientPhone: cust.phone,
      });
      if (r.status === 409) { // resource snapshot changed (absence) — retry once
        const r2 = await req('POST', '/bookings', cust.token, {
          resourceId: docA.id, date, startTime, hoursCount: 1,
          paymentMethod: 'orange_cash', patientName: 'مريض إثبات انتظار حجوزات', patientPhone: cust.phone,
        });
        if (ok(r2.status)) return r2.body;
      }
      if (!ok(r.status)) throw new Error('booking ' + r.status + JSON.stringify(r.body).slice(0, 250));
      return r.body;
    };
    const emergencyState = async (bookingId) =>
      (await q('SELECT status,"emergencyRecovery" FROM bookings WHERE id=$1', [bookingId]))[0];
    const generalRow = async (id) =>
      (await q(`SELECT status,"notifiedAt","resourceId","startTime" FROM ${waitlistTable} WHERE id=$1`, [id]))[0];
    async function setupRound(dayOffset) {
      const D = cairoDatePlus(dayOffset);
      const holder10 = await freshCustomer('حاجز مقعد عشرة إثبات');
      const holder12 = await freshCustomer('حاجز مقعد اتناشر إثبات');
      const emerg = await freshCustomer('مريض طوارئ انتظار إثبات');
      const gen10 = await freshCustomer('منتظر عام عشرة إثبات');
      const gen12 = await freshCustomer('منتظر عام اتناشر إثبات');
      const b10 = await book(holder10, D, '10:00');
      const b12 = await book(holder12, D, '12:00');
      const bE = await book(emerg, D, '11:00');
      const abs = await req('POST', `/resources/${docA.id}/emergency-absence`, clinicTok, {
        startsAt: `${D}T09:00:00.000Z`, endsAt: `${D}T10:00:00.000Z`, reason: 'ظرف طارئ إثبات',
      });
      if (!ok(abs.status)) throw new Error('absence ' + abs.status + JSON.stringify(abs.body).slice(0, 250));
      const wl = await req('POST', `/bookings/${bE.id}/emergency-choice`, emerg.token, { choice: 'waitlist' });
      if (!ok(wl.status)) throw new Error('emergency waitlist ' + wl.status + JSON.stringify(wl.body).slice(0, 250));
      const join = async (cust, startTime) => {
        const r = await req('POST', '/bookings/waitlist', cust.token, {
          vendorId: clinicId, resourceId: docA.id, date: D, startTime, durationMinutes: 60,
        });
        if (!ok(r.status)) throw new Error('general waitlist ' + r.status + JSON.stringify(r.body).slice(0, 250));
        return r.body;
      };
      const g10 = await join(gen10, '10:00');
      const g12 = await join(gen12, '12:00');
      return { D, holder10, holder12, emerg, b10, b12, bE, g10, g12 };
    }
    // sequential: one freed seat -> emergency only
    {
      const s = await setupRound(30);
      const cx = await req('POST', `/bookings/${s.b10.id}/cancel`, s.holder10.token, { reason: 'إلغاء إثبات' });
      const es = await emergencyState(s.bE.id);
      const gr = await generalRow(s.g10.id);
      const offer = es.emergencyRecovery && es.emergencyRecovery.waitlistOffer;
      check('P1-2 freed seat goes to emergency before general (no double offer)',
        ok(cx.status) && offer && offer.date === s.D && offer.startTime === '10:00' &&
        gr.status === 'waiting' && !gr.notifiedAt,
        `cancel=${cx.status} offer=${JSON.stringify(offer)} general=${gr.status}/${gr.notifiedAt}`);
    }
    // concurrent: two seats freed at once -> emergency gets exactly one, general the other
    for (let i = 0; i < 3; i++) {
      const s = await setupRound(37 + i * 7);
      const [c1, c2] = await Promise.all([
        req('POST', `/bookings/${s.b10.id}/cancel`, s.holder10.token, { reason: 'إلغاء متزامن' }),
        req('POST', `/bookings/${s.b12.id}/cancel`, s.holder12.token, { reason: 'إلغاء متزامن' }),
      ]);
      const es = await emergencyState(s.bE.id);
      const offer = es.emergencyRecovery && es.emergencyRecovery.waitlistOffer;
      const g10 = await generalRow(s.g10.id);
      const g12 = await generalRow(s.g12.id);
      const notified = [g10, g12].filter((g) => g.status === 'notified');
      const seatClash = offer && notified.some((g) => g.startTime === offer.startTime);
      check(`P1-2 concurrent two freed seats #${i + 1}: emergency one seat, general the other, no clash`,
        ok(c1.status) && ok(c2.status) && !!offer && notified.length === 1 && !seatClash,
        `cancels=${c1.status}/${c2.status} offer=${offer && offer.startTime} generalNotified=${notified.map((g) => g.startTime).join(',')}`);
    }
  }

  const passed = results.filter((r) => r.pass).length;
  console.log(`\nSUMMARY checks=${results.length} pass=${passed} fail=${results.length - passed} http=${httpCount}`);
  await db.end();
  process.exit(passed === results.length ? 0 : 1);
})().catch(async (e) => { console.error('FATAL', e); try { await db.end(); } catch {} process.exit(2); });
