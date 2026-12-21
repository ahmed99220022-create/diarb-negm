// Bookings7 (adv7) HTTP proof — P1 courier-receipt races + targeted P2s.
// Runs against a live isolated synthetic stack (SEED=true) only:
//   API_BASE=http://127.0.0.1:3527 OWNER_PASSWORD=... SEED_DEFAULT_PASSWORD=...
//   PGHOST=127.0.0.1 PGPORT=5527 PGUSER=diarbnegm PGDATABASE=bk7proof
// Race method: hold the order row lock (SELECT ... FOR UPDATE) on a
// side connection, fire both HTTP requests so both transactions queue,
// then release — exactly one side must win and DB state must match the
// winner (order/delivery/stockRestored/refund_requests checked in DB).
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { Client } = require('pg');

const BASE = process.env.API_BASE || 'http://127.0.0.1:3527';
let seq = 700;
const results: Array<[string, boolean, string]> = [];
function check(name: string, cond: unknown, detail = '') {
  results.push([name, !!cond, String(detail)]);
  expect({ name, pass: !!cond, detail: String(detail) }).toEqual(
    expect.objectContaining({ pass: true }),
  );
}
async function req(
  method: string,
  path: string,
  token?: string,
  payload?: unknown,
) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}
const ok = (s: number) => s === 200 || s === 201;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const db = new Client({
  host: process.env.PGHOST || '127.0.0.1',
  port: Number(process.env.PGPORT || 5527),
  user: process.env.PGUSER || 'diarbnegm',
  database: process.env.PGDATABASE || 'bk7proof',
});
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const q = async (sql: string, p?: unknown[]): Promise<any[]> =>
  (await db.query(sql, p)).rows;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let owner: string,
  vendorTok: string,
  restaurant: any,
  meal: any,
  customer: any,
  courier: any;
const freshPhone = () =>
  `011${String(Date.now()).slice(-7)}${String(seq++).padStart(2, '0')}`.slice(
    0,
    11,
  );
async function freshCustomer() {
  const phone = freshPhone();
  const r = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'Bk7ProofCust!2026',
    fullName: 'عميل إثبات حجوزات ناجح',
  });
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: r.body.code,
  });
  return { id: r.body.id, token: v.body.token, phone };
}
async function acceptedOrder() {
  const made = await req('POST', '/orders', customer.token, {
    vendorId: restaurant.id,
    items: [{ productId: meal.id, quantity: 1 }],
    deliveryType: 'delivery',
    paymentMethod: 'cash_on_delivery',
    place: 'ديرب نجم',
  });
  const order = made.body;
  await req('PATCH', `/orders/${order.id}/status`, vendorTok, {
    status: 'confirmed',
    prepMinutes: 0,
  });
  const delivery = (
    await q('SELECT id FROM deliveries WHERE "orderId"=$1', [order.id])
  )[0];
  const ac = await req(
    'POST',
    `/deliveries/${delivery.id}/accept`,
    courier.token,
  );
  if (!ok(ac.status)) throw new Error('accept ' + ac.status);
  return { order, delivery };
}
async function finishJob(deliveryId: string) {
  const st = (
    await q('SELECT status FROM deliveries WHERE id=$1', [deliveryId])
  )[0]?.status;
  if (st === 'picked_up')
    await req('PATCH', `/deliveries/${deliveryId}/status`, courier.token, {
      status: 'on_way',
    });
  if (st === 'picked_up' || st === 'on_way') {
    await req('PATCH', `/deliveries/${deliveryId}/status`, courier.token, {
      status: 'delivered',
    });
    const code = (
      await q('SELECT "deliveryCode" FROM deliveries WHERE id=$1', [deliveryId])
    )[0]?.deliveryCode;
    if (code)
      await req(
        'POST',
        `/deliveries/${deliveryId}/confirm-code`,
        customer.token,
        {
          code,
        },
      );
  }
  await req('PATCH', '/couriers/me/availability', courier.token, {
    availability: 'available',
  });
}
async function state(orderId: string, deliveryId: string) {
  const o = await q('SELECT status,"stockRestored" FROM orders WHERE id=$1', [
    orderId,
  ]);
  const d = await q('SELECT status FROM deliveries WHERE id=$1', [deliveryId]);
  const rf = await q(
    'SELECT count(*)::int c FROM refund_requests WHERE "orderId"=$1',
    [orderId],
  );
  return { order: o[0] || null, delivery: d[0] || null, refunds: rf[0].c };
}
const pickup = (deliveryId: string) =>
  req('PATCH', `/deliveries/${deliveryId}/status`, courier.token, {
    status: 'picked_up',
  });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const doors: Record<string, (o: any) => Promise<any>> = {
  cancel: (o) =>
    req('POST', `/orders/${o.id}/cancel`, customer.token, {
      reason: 'إثبات سباق',
    }),
  delete: (o) => req('DELETE', `/orders/${o.id}`, owner),
  patchCancel: (o) =>
    req('PATCH', `/orders/${o.id}/status`, vendorTok, {
      status: 'cancelled',
      reason: 'إثبات سباق',
    }),
  patchDeliver: (o) =>
    req('PATCH', `/orders/${o.id}/status`, vendorTok, { status: 'delivered' }),
};
function invariant(
  name: string,
  doorName: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  doorRes: any,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  pickRes: any,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  st: any,
) {
  const doorWon = ok(doorRes.status);
  const pickWon = ok(pickRes.status);
  let good = doorWon !== pickWon;
  if (pickWon)
    good =
      good &&
      st.delivery?.status === 'picked_up' &&
      !!st.order &&
      !['cancelled', 'delivered'].includes(st.order.status) &&
      st.refunds === 0;
  else if (doorName === 'delete')
    good = good && !st.order && st.delivery?.status !== 'picked_up';
  else if (doorName === 'patchDeliver')
    good =
      good &&
      st.order?.status === 'delivered' &&
      st.delivery?.status !== 'picked_up';
  else
    good =
      good &&
      st.order?.status === 'cancelled' &&
      st.delivery?.status !== 'picked_up';
  check(
    name,
    good,
    `door=${doorRes.status} pickup=${pickRes.status} order=${st.order?.status ?? 'GONE'} delivery=${st.delivery?.status ?? 'GONE'} refunds=${st.refunds}`,
  );
}

describe('bookings7 adv7 HTTP proof', () => {
  jest.setTimeout(600000);
  beforeAll(async () => {
    await db.connect();
    owner = (
      await req('POST', '/auth/login', undefined, {
        phone: '01000000000',
        password: process.env.OWNER_PASSWORD,
      })
    ).body.token;
    vendorTok = (
      await req('POST', '/auth/login', undefined, {
        phone: '01000000001',
        password: process.env.SEED_DEFAULT_PASSWORD,
      })
    ).body.token;
    const vendors = (await req('GET', '/vendors')).body;
    restaurant = vendors.find(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (v: any) => v.nameAr === 'مطعم الشيف — ديرب نجم',
    );
    meal = (await req('GET', `/vendors/${restaurant.id}/products`)).body.find(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (p: any) => p.nameAr === 'وجبة فراخ مشوية',
    );
    customer = await freshCustomer();
    const c = await freshCustomer();
    const cr = await req('POST', '/couriers/register', c.token, {
      vehicleType: 'motorcycle',
      coverageAreas: ['ديرب نجم'],
      gpsAcknowledged: true,
    });
    await req('PATCH', `/couriers/${cr.body.id}/approve`, owner, {});
    await req('PATCH', '/couriers/me/availability', c.token, {
      availability: 'available',
    });
    courier = { ...c, courierId: cr.body.id };
    expect(owner && courier.courierId).toBeTruthy();
  });
  afterAll(async () => {
    await db.end();
  });

  it('P1 sequential both orders, all doors', async () => {
    for (const door of ['cancel', 'delete', 'patchCancel', 'patchDeliver']) {
      for (const doorFirst of [true, false]) {
        const { order, delivery } = await acceptedOrder();
        let doorRes, pickRes;
        if (doorFirst) {
          doorRes = await doors[door](order);
          pickRes = await pickup(delivery.id);
        } else {
          pickRes = await pickup(delivery.id);
          doorRes = await doors[door](order);
        }
        const st = await state(order.id, delivery.id);
        invariant(
          `seq ${doorFirst ? door + '→pickup' : 'pickup→' + door}`,
          door,
          doorRes,
          pickRes,
          st,
        );
        await finishJob(delivery.id);
      }
    }
  });

  it('P1 concurrent under row-lock contention, both fire orders', async () => {
    const conc: Record<string, number> = {
      cancel: 5,
      delete: 5,
      patchCancel: 5,
      patchDeliver: 3,
    };
    for (const [door, n] of Object.entries(conc)) {
      for (let i = 1; i <= n; i++) {
        const { order, delivery } = await acceptedOrder();
        await db.query('BEGIN');
        await db.query('SELECT id FROM orders WHERE id=$1 FOR UPDATE', [
          order.id,
        ]);
        const pDoor = doors[door](order);
        const pPick = pickup(delivery.id);
        await sleep(400);
        await db.query('COMMIT');
        const [doorRes, pickRes] = await Promise.all([pDoor, pPick]);
        invariant(
          `conc ${door} vs pickup #${i}`,
          door,
          doorRes,
          pickRes,
          await state(order.id, delivery.id),
        );
        await finishJob(delivery.id);
      }
    }
    for (const door of ['cancel', 'delete', 'patchCancel']) {
      for (let i = 1; i <= 2; i++) {
        const { order, delivery } = await acceptedOrder();
        await db.query('BEGIN');
        await db.query('SELECT id FROM orders WHERE id=$1 FOR UPDATE', [
          order.id,
        ]);
        const pPick = pickup(delivery.id);
        await sleep(150);
        const pDoor = doors[door](order);
        await sleep(400);
        await db.query('COMMIT');
        const [pickRes, doorRes] = await Promise.all([pPick, pDoor]);
        invariant(
          `conc pickup-first ${door} #${i}`,
          door,
          doorRes,
          pickRes,
          await state(order.id, delivery.id),
        );
        await finishJob(delivery.id);
      }
    }
  });

  it('P1 cancel vs on_way always loses after pickup', async () => {
    for (let i = 1; i <= 3; i++) {
      const { order, delivery } = await acceptedOrder();
      await pickup(delivery.id);
      const [cRes, wRes] = await Promise.all([
        doors.cancel(order),
        req('PATCH', `/deliveries/${delivery.id}/status`, courier.token, {
          status: 'on_way',
        }),
      ]);
      const st = await state(order.id, delivery.id);
      check(
        `cancel vs on_way #${i}`,
        !ok(cRes.status) &&
          ok(wRes.status) &&
          st.delivery?.status === 'on_way' &&
          st.order?.status !== 'cancelled',
        `cancel=${cRes.status} on_way=${wRes.status}`,
      );
      await finishJob(delivery.id);
    }
  });

  it('P2-11 delete pending delivery recreates job', async () => {
    const made = await req('POST', '/orders', customer.token, {
      vendorId: restaurant.id,
      items: [{ productId: meal.id, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'cash_on_delivery',
      place: 'ديرب نجم',
    });
    const order = made.body;
    await req('PATCH', `/orders/${order.id}/status`, vendorTok, {
      status: 'confirmed',
      prepMinutes: 0,
    });
    const delivery = (
      await q('SELECT id FROM deliveries WHERE "orderId"=$1', [order.id])
    )[0];
    const del = await req('DELETE', `/deliveries/${delivery.id}`, owner);
    const rows = await q(
      'SELECT id,status FROM deliveries WHERE "orderId"=$1',
      [order.id],
    );
    check(
      'P2-11 recreated',
      ok(del.status) &&
        !!del.body.recreatedDeliveryId &&
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        rows.some(
          (r: any) =>
            r.id === del.body.recreatedDeliveryId && r.status === 'pending',
        ) &&
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        !rows.some((r: any) => r.id === delivery.id),
      `status=${del.status} recreated=${del.body.recreatedDeliveryId}`,
    );
  });

  it('P2-10 GPS accuracy gates', async () => {
    const c = await freshCustomer();
    const cr = await req('POST', '/couriers/register', c.token, {
      vehicleType: 'motorcycle',
      coverageAreas: ['ديرب نجم'],
      gpsAcknowledged: true,
    });
    await req('PATCH', `/couriers/${cr.body.id}/approve`, owner, {});
    await req('PATCH', '/couriers/me/availability', c.token, {
      availability: 'available',
    });
    const loc = (payload: unknown) =>
      req('POST', '/couriers/me/location', c.token, payload);
    const noAcc = await loc({ lat: 30.75, lng: 31.45 });
    const bigAcc = await loc({ lat: 30.75, lng: 31.45, accuracy: 600 });
    const firstLoose = await loc({ lat: 30.75, lng: 31.45, accuracy: 200 });
    const firstTight = await loc({ lat: 30.75, lng: 31.45, accuracy: 50 });
    const laterLoose = await loc({ lat: 30.751, lng: 31.451, accuracy: 300 });
    const laterNoAcc = await loc({ lat: 30.751, lng: 31.451 });
    check(
      'P2-10 accuracy',
      noAcc.status === 400 &&
        bigAcc.status === 400 &&
        firstLoose.status === 400 &&
        ok(firstTight.status) &&
        ok(laterLoose.status) &&
        laterNoAcc.status === 400,
      `${noAcc.status}/${bigAcc.status}/${firstLoose.status}/${firstTight.status}/${laterLoose.status}/${laterNoAcc.status}`,
    );
  });

  it('P2-7 productIds replay content match', async () => {
    const svc = await q(
      `SELECT p.id,p."vendorId" FROM products p JOIN vendors v ON v.id=p."vendorId"
       WHERE p.kind='service' AND p."isAvailable"=true AND v.status='approved'
       ORDER BY p."vendorId"`,
    );
    const byVendor: Record<string, string[]> = {};
    for (const r of svc)
      (byVendor[r.vendorId] = byVendor[r.vendorId] || []).push(r.id);
    const entry = Object.entries(byVendor).find(([, v]) => v.length >= 3);
    expect(entry).toBeTruthy();
    const [vendorId, ids] = entry as [string, string[]];
    // Synthetic fixture: seed service vendors offer cash only, bookings
    // are prepaid-only — enable a direct method with a fake handle.
    await q(
      `UPDATE vendors SET "enabledPaymentMethods"='["instapay","cash_on_delivery"]'::jsonb,
       "paymentDetails"='{"instapay":"bk7proof@instapay"}'::jsonb WHERE id=$1`,
      [vendorId],
    );
    const date = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
    const base = {
      vendorId,
      productId: ids[0],
      date,
      timeSlot: '10:00',
      paymentMethod: 'instapay',
      idempotencyKey: `bk7proof-${Date.now()}`,
    };
    const first = await req('POST', '/bookings/service', customer.token, {
      ...base,
      productIds: [ids[1]],
    });
    const replaySame = await req('POST', '/bookings/service', customer.token, {
      ...base,
      productIds: [ids[1]],
    });
    const replayDiff = await req('POST', '/bookings/service', customer.token, {
      ...base,
      productIds: [ids[2]],
    });
    const replayNone = await req('POST', '/bookings/service', customer.token, {
      ...base,
    });
    const stored = first.body.id
      ? await q('SELECT "extraProductIds" FROM bookings WHERE id=$1', [
          first.body.id,
        ])
      : [];
    check(
      'P2-7 replay',
      ok(first.status) &&
        ok(replaySame.status) &&
        replaySame.body.id === first.body.id &&
        !ok(replayDiff.status) &&
        !ok(replayNone.status) &&
        JSON.stringify(stored[0]?.extraProductIds) === JSON.stringify([ids[1]]),
      `first=${first.status} same=${replaySame.status} diff=${replayDiff.status} none=${replayNone.status}`,
    );
  });

  it('P2-12 ads deep page beyond 10000', async () => {
    const adCount = (
      await q("SELECT count(*)::int c FROM ad_campaigns WHERE package='bk7p'")
    )[0].c;
    if (adCount < 10050)
      await q(
        `INSERT INTO ad_campaigns (id,"isDemo","vendorId",package,"titleAr",price,kind,"paymentStatus",status,"startsAt","endsAt",impressions,clicks,"paidAmount","createdAt","updatedAt")
         SELECT gen_random_uuid(), true, $1, 'bk7p', 'إعلان إثبات ' || g, 10, 'classified', 'paid', 'approved',
           CURRENT_DATE - 1, CURRENT_DATE + 30, 0, 0, 10, now() - (g || ' seconds')::interval, now()
         FROM generate_series(1, 10050) g`,
        [restaurant.id],
      );
    const deep = await req('GET', '/ads/active?limit=10&offset=10040', owner);
    const beyond = await req('GET', '/ads/active?limit=10&offset=10050', owner);
    const deepRows = Array.isArray(deep.body)
      ? deep.body
      : deep.body.items || [];
    const beyondRows = Array.isArray(beyond.body)
      ? beyond.body
      : beyond.body.items || [];
    check(
      'P2-12 deep page',
      deep.status === 200 && deepRows.length === 10 && beyondRows.length === 0,
      `deep=${deep.status}/${deepRows.length} beyond=${beyond.status}/${beyondRows.length}`,
    );
  });
});
