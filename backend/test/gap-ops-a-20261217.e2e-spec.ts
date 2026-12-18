// Typed view of the JSON this spec reads back from the API: every
// field the assertions below touch, with the type they rely on.
type ApiBody = {
  [key: string]: unknown;
  body: ApiBody;
  bodyAr: string;
  code: string;
  courierId: string;
  data: ApiBody;
  deliveredAt: string;
  delivery: ApiBody;
  deliveryCode: string;
  deliveryFee: number;
  fee: number;
  groupOrderIds: string[];
  id: string;
  length: number;
  meal: string;
  nameAr: string;
  order: ApiBody;
  orderId: string;
  pharmacy: string;
  restaurant: string;
  status: string;
  title: string;
  titleAr: string;
  token: string;
  total: number;
  vendorTok: string;
  vitamin: string;
};

// find() can miss: fail loudly here instead of dereferencing undefined
// later (the specs assert these rows exist right after looking them up).
const must = <T>(value: T | undefined, label = 'expected row'): T => {
  if (value === undefined) throw new Error(`missing ${label}`);
  return value;
};
// Gap-ops A (2026-12-17) — delivery-job stage vs order-status gaps:
//  1) customer-cancel / vendor-refuse / PATCH-cancel after the job is
//     picked_up/on_way must be refused even when the ORDER status
//     still lags at confirmed (guards read order status only).
//  2) apologize/reassign return the job to pending AND put the order
//     back to its pre-assignment status (with_courier used to stick,
//     blocking every cancel path).
//  3) createDeliveryForOrder must not board a new group order onto a
//     picked_up/on_way job — it gets its own independent job.
//  4) PATCH delivered repeated is idempotent (no 2nd notification /
//     deliveredAt), and an invalid prepMinutes is rejected BEFORE
//     any change (it used to 400 after confirming + notifying).
//  5) vendor PATCH delivered over an on_way courier (incl. locked
//     delivery code) is 409; pickup with no courier still works.
//
// Real HTTP against $API_BASE (default http://localhost:3000), seeded
// DB, same pattern as fix-courier-jobcard-lock.e2e-spec.ts. Every
// test creates its own customer/courier/order.
const BASE = process.env.API_BASE || 'http://localhost:3000';

async function get(path: string, token?: string) {
  const res = await fetch(BASE + path, {
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  });
  const body = (await res.json().catch(() => ({}))) as ApiBody;
  return { status: res.status, body };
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
  const body = (await res.json().catch(() => ({}))) as ApiBody;
  return { status: res.status, body };
}

async function ownerToken(): Promise<string> {
  const ownerPassword = process.env.OWNER_PASSWORD;
  if (!ownerPassword)
    throw new Error('OWNER_PASSWORD env var is required (R35 D-40)');
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone: '01000000000',
    password: ownerPassword,
  });
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  return body.token;
}

function seedPassword(): string {
  const pw = process.env.SEED_DEFAULT_PASSWORD;
  if (!pw)
    throw new Error('SEED_DEFAULT_PASSWORD env var is required (R35 D-40)');
  return pw;
}

async function seedLogin(phone: string): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password: seedPassword(),
  });
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  return body.token;
}

let phoneSeq = 0;
async function freshCustomer() {
  const phone =
    `011${String(Date.now()).slice(-7)}${String(phoneSeq++).padStart(2, '0')}`.slice(
      0,
      11,
    );
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: 'اختبار فجوات التوصيل الأول',
  });
  expect(status).toBe(201);
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: body.code,
  });
  expect([200, 201]).toContain(v.status);
  expect(v.body.token).toBeTruthy();
  return { id: body.id, token: v.body.token, phone };
}

async function seedFixtures() {
  const vendors = await get('/vendors');
  expect(vendors.status).toBe(200);
  const restaurant = must(
    (vendors.body as unknown as ApiBody[]).find(
      (v) => v.nameAr === 'مطعم الشيف — ديرب نجم',
    ),
    'restaurant',
  );
  const pharmacy = must(
    (vendors.body as unknown as ApiBody[]).find(
      (v) => v.nameAr === 'صيدلية النور',
    ),
    'pharmacy',
  );
  expect(restaurant).toBeTruthy();
  expect(pharmacy).toBeTruthy();
  const meal = must(
    (
      (await get(`/vendors/${restaurant.id}/products`))
        .body as unknown as ApiBody[]
    ).find((p) => p.nameAr === 'وجبة فراخ مشوية'),
    'meal',
  );
  const vitamin = must(
    (
      (await get(`/vendors/${pharmacy.id}/products`))
        .body as unknown as ApiBody[]
    ).find((p) => p.nameAr === 'فيتامين سي 1000'),
    'vitamin',
  );
  expect(meal).toBeTruthy();
  expect(vitamin).toBeTruthy();
  return { restaurant, pharmacy, meal, vitamin };
}

async function freshCourier() {
  const customer = await freshCustomer();
  const admin = await ownerToken();
  const { status, body } = await req(
    'POST',
    '/couriers/register',
    customer.token,
    {
      vehicleType: 'motorcycle',
      coverageAreas: ['ديرب نجم'],
      gpsAcknowledged: true,
    },
  );
  expect([200, 201]).toContain(status);
  const ap = await req('PATCH', `/couriers/${body.id}/approve`, admin, {});
  expect([200, 201]).toContain(ap.status);
  const av = await req('PATCH', '/couriers/me/availability', customer.token, {
    availability: 'available',
  });
  expect([200, 201]).toContain(av.status);
  return { ...customer, courierId: body.id };
}

// COD order confirmed with prepMinutes 0 (pickup allowed at once);
// returns the order, its pool delivery and the vendor token. The
// ORDER status stays 'confirmed' through courier stages unless the
// vendor PATCHes it — exactly the lag gap 1 is about.
async function confirmedCod(
  customerToken: string,
  vendorId: string,
  productId: string,
) {
  const vendorTok = await seedLogin('01000000001');
  const made = await req('POST', '/orders', customerToken, {
    vendorId,
    items: [{ productId, quantity: 1 }],
    deliveryType: 'delivery',
    paymentMethod: 'cash_on_delivery',
    place: 'ديرب نجم',
  });
  expect([200, 201]).toContain(made.status);
  const order = made.body;
  const acc = await req('PATCH', `/orders/${order.id}/status`, vendorTok, {
    status: 'confirmed',
    prepMinutes: 0,
  });
  expect([200, 201]).toContain(acc.status);
  const admin = await ownerToken();
  const pool = await req('GET', '/deliveries/pool', admin);
  expect(pool.status).toBe(200);
  const delivery = must(
    (pool.body as unknown as ApiBody[]).find((d) => d.orderId === order.id),
    'delivery',
  );
  expect(delivery).toBeTruthy();
  return { order, delivery, vendorTok };
}

async function courierStage(
  deliveryId: string,
  courierToken: string,
  status: string,
) {
  const r = await req(
    'PATCH',
    `/deliveries/${deliveryId}/status`,
    courierToken,
    { status },
  );
  expect([200, 201]).toContain(r.status);
  return r.body;
}

async function orderStatus(orderId: string, token: string): Promise<string> {
  const r = await get(`/orders/${orderId}`, token);
  expect(r.status).toBe(200);
  return r.body.status;
}

async function myDelivery(customerToken: string, deliveryId: string) {
  const mine = await get('/deliveries/my-orders', customerToken);
  expect(mine.status).toBe(200);
  return must(
    (mine.body as unknown as ApiBody[]).find((d) => d.id === deliveryId),
  );
}

async function notificationsOf(token: string) {
  const r = await get('/notifications?limit=50', token);
  expect(r.status).toBe(200);
  return r.body as unknown as ApiBody[];
}

function notifText(
  n: Pick<ApiBody, 'body' | 'bodyAr' | 'title' | 'titleAr'>,
): string {
  return `${n.titleAr ?? n.title ?? ''} ${n.bodyAr ?? n.body ?? ''}`;
}

describe('gap-ops A 2026-12-17', () => {
  jest.setTimeout(60000);

  it('1) customer-cancel, vendor-refuse and PATCH-cancel are refused after picked_up and on_way (order still confirmed)', async () => {
    const { restaurant, meal } = await seedFixtures();
    const customer = await freshCustomer();
    const courier = await freshCourier();
    const { order, delivery, vendorTok } = await confirmedCod(
      customer.token,
      restaurant.id,
      meal.id,
    );
    const acc = await req(
      'POST',
      `/deliveries/${delivery.id}/accept`,
      courier.token,
    );
    expect([200, 201]).toContain(acc.status);
    await courierStage(delivery.id, courier.token, 'picked_up');
    // The lag: order still reads confirmed while the courier holds it.
    expect(await orderStatus(order.id, customer.token)).toBe('confirmed');
    expect(
      (
        await req('POST', `/orders/${order.id}/cancel`, customer.token, {
          reason: 'غيرت رأيي',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await req('POST', `/orders/${order.id}/reject`, vendorTok, {
          reason: 'مش قادر',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await req('PATCH', `/orders/${order.id}/status`, vendorTok, {
          status: 'cancelled',
          reason: 'إلغاء',
        })
      ).status,
    ).toBe(400);
    expect(await orderStatus(order.id, customer.token)).toBe('confirmed');

    await courierStage(delivery.id, courier.token, 'on_way');
    expect(
      (
        await req('POST', `/orders/${order.id}/cancel`, customer.token, {
          reason: 'غيرت رأيي',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await req('POST', `/orders/${order.id}/reject`, vendorTok, {
          reason: 'مش قادر',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await req('PATCH', `/orders/${order.id}/status`, vendorTok, {
          status: 'cancelled',
          reason: 'إلغاء',
        })
      ).status,
    ).toBe(400);
    expect(await orderStatus(order.id, customer.token)).toBe('confirmed');
    expect((await myDelivery(customer.token, delivery.id))?.status).toBe(
      'on_way',
    );
  });

  it('2a) apologize puts the order back to confirmed (pre-assignment) and cancel works again', async () => {
    const { restaurant, meal } = await seedFixtures();
    const customer = await freshCustomer();
    const courier = await freshCourier();
    const { order, delivery, vendorTok } = await confirmedCod(
      customer.token,
      restaurant.id,
      meal.id,
    );
    await req('POST', `/deliveries/${delivery.id}/accept`, courier.token);
    const wc = await req('PATCH', `/orders/${order.id}/status`, vendorTok, {
      status: 'with_courier',
    });
    expect([200, 201]).toContain(wc.status);
    expect(await orderStatus(order.id, customer.token)).toBe('with_courier');
    const ap = await req(
      'POST',
      `/deliveries/${delivery.id}/apologize`,
      courier.token,
      { reason: 'ظرف' },
    );
    expect([200, 201]).toContain(ap.status);
    expect(ap.body.status).toBe('pending');
    // Not stuck at with_courier: back to what it was before assignment.
    expect(await orderStatus(order.id, customer.token)).toBe('confirmed');
    const cancel = await req(
      'POST',
      `/orders/${order.id}/cancel`,
      customer.token,
      { reason: 'خلاص' },
    );
    expect([200, 201]).toContain(cancel.status);
    expect(await orderStatus(order.id, customer.token)).toBe('cancelled');
  });

  it('2b) apologize after preparing restores preparing; reassign restores confirmed and refuse works', async () => {
    const { restaurant, meal } = await seedFixtures();
    // preparing variant
    const c1 = await freshCustomer();
    const courier1 = await freshCourier();
    const a = await confirmedCod(c1.token, restaurant.id, meal.id);
    const prep = await req(
      'PATCH',
      `/orders/${a.order.id}/status`,
      a.vendorTok,
      { status: 'preparing' },
    );
    expect([200, 201]).toContain(prep.status);
    await req('POST', `/deliveries/${a.delivery.id}/accept`, courier1.token);
    await req('PATCH', `/orders/${a.order.id}/status`, a.vendorTok, {
      status: 'with_courier',
    });
    const ap = await req(
      'POST',
      `/deliveries/${a.delivery.id}/apologize`,
      courier1.token,
      {},
    );
    expect([200, 201]).toContain(ap.status);
    expect(await orderStatus(a.order.id, c1.token)).toBe('preparing');

    // reassign variant
    const c2 = await freshCustomer();
    const courier2 = await freshCourier();
    const courier3 = await freshCourier();
    const admin = await ownerToken();
    const b = await confirmedCod(c2.token, restaurant.id, meal.id);
    await req('POST', `/deliveries/${b.delivery.id}/accept`, courier2.token);
    await req('PATCH', `/orders/${b.order.id}/status`, b.vendorTok, {
      status: 'with_courier',
    });
    expect(await orderStatus(b.order.id, c2.token)).toBe('with_courier');
    const re = await req(
      'POST',
      `/deliveries/${b.delivery.id}/reassign`,
      admin,
      { courierId: courier3.courierId, reason: 'تبديل' },
    );
    expect([200, 201]).toContain(re.status);
    expect(re.body.status).toBe('pending');
    expect(await orderStatus(b.order.id, c2.token)).toBe('confirmed');
    const refuse = await req(
      'POST',
      `/orders/${b.order.id}/reject`,
      b.vendorTok,
      { reason: 'مش قادر' },
    );
    expect([200, 201]).toContain(refuse.status);
    expect(await orderStatus(b.order.id, c2.token)).toBe('cancelled');
  });

  it('3) a late group order does not board a picked_up/on_way job — it gets its own job and keeps its fee', async () => {
    const { restaurant, pharmacy, meal, vitamin } = await seedFixtures();
    const vendorTok = await seedLogin('01000000001');
    // Instant readiness so the courier can pick up immediately.
    await req('PATCH', `/vendors/${restaurant.id}/prep`, vendorTok, {
      prepMinutes: 0,
      pickupWindowMinutes: 30,
    });
    try {
      for (const stage of ['picked_up', 'on_way'] as const) {
        const customer = await freshCustomer();
        const courier = await freshCourier();
        const groupId = `gap-ops-a-${stage}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
        const mk = async (vendorId: string, productId: string) => {
          const o = await req('POST', '/orders', customer.token, {
            vendorId,
            items: [{ productId, quantity: 1 }],
            paymentMethod: 'vodafone_cash',
            place: 'داخل مدينة ديرب نجم',
            deliveryType: 'delivery',
            deliveryGroupId: groupId,
          });
          expect(o.status).toBe(201);
          return o.body;
        };
        const o1 = await mk(restaurant.id, meal.id);
        const o2 = await mk(pharmacy.id, vitamin.id);
        const payConfirm = async (
          o: Pick<ApiBody, 'id' | 'total'>,
          no: string,
        ) => {
          await req('POST', `/orders/${o.id}/receipt`, customer.token, {
            method: 'vodafone_cash',
            receiptNumber: no,
            amount: o.total,
          });
          const cf = await req(
            'POST',
            `/orders/${o.id}/confirm-receipt`,
            vendorTok,
            {},
          );
          expect([200, 201]).toContain(cf.status);
        };
        await payConfirm(o1, `GAP-A-${stage}-1-${Date.now()}`);
        const admin = await ownerToken();
        const pool = await req('GET', '/deliveries/pool', admin);
        const job1 = must(
          (pool.body as unknown as ApiBody[]).find((d) => d.orderId === o1.id),
          'job1',
        );
        expect(job1).toBeTruthy();
        await req('POST', `/deliveries/${job1.id}/accept`, courier.token);
        await courierStage(job1.id, courier.token, 'picked_up');
        if (stage === 'on_way')
          await courierStage(job1.id, courier.token, 'on_way');
        // Second merchant confirms only now — its order must NOT join
        // the job already under way.
        await payConfirm(o2, `GAP-A-${stage}-2-${Date.now()}`);
        const mine = await get('/deliveries/my-orders', customer.token);
        const jobs = (mine.body as unknown as ApiBody[]).filter(
          (d) =>
            (d.groupOrderIds || []).includes(o1.id) ||
            (d.groupOrderIds || []).includes(o2.id),
        );
        expect(jobs.length).toBe(2);
        const first = must(
          jobs.find((d) => d.id === job1.id),
          'first',
        );
        expect(first.status).toBe(stage);
        expect(first.groupOrderIds).toEqual([o1.id]);
        const second = must(
          jobs.find((d) => d.id !== job1.id),
          'second',
        );
        expect(second.status).toBe('pending');
        expect(second.groupOrderIds).toEqual([o2.id]);
        // The independent job keeps its own fee (not zeroed as a joiner).
        const o2Now = await get(`/orders/${o2.id}`, customer.token);
        expect(Number(o2Now.body.deliveryFee)).toBeGreaterThan(0);
        expect(Number(second.fee)).toBeGreaterThan(0);
      }
    } finally {
      await req('PATCH', `/vendors/${restaurant.id}/prep`, vendorTok, {
        prepMinutes: 30,
        pickupWindowMinutes: 30,
      });
    }
  });

  it('4a) PATCH delivered repeated is idempotent: one notification, deliveredAt unchanged', async () => {
    const { restaurant, meal } = await seedFixtures();
    const customer = await freshCustomer();
    const { order, delivery, vendorTok } = await confirmedCod(
      customer.token,
      restaurant.id,
      meal.id,
    );
    const first = await req('PATCH', `/orders/${order.id}/status`, vendorTok, {
      status: 'delivered',
    });
    expect([200, 201]).toContain(first.status);
    expect(first.body.status).toBe('delivered');
    const dAfterFirst = await myDelivery(customer.token, delivery.id);
    expect(dAfterFirst.status).toBe('delivered');
    expect(dAfterFirst.deliveredAt).toBeTruthy();
    const notesAfterFirst = (await notificationsOf(customer.token)).filter(
      (n) =>
        String(n.data?.orderId ?? '') === order.id &&
        notifText(n).includes('تم توصيل'),
    );
    expect(notesAfterFirst.length).toBe(1);

    const second = await req('PATCH', `/orders/${order.id}/status`, vendorTok, {
      status: 'delivered',
    });
    expect([200, 201]).toContain(second.status);
    expect(second.body.status).toBe('delivered');
    const dAfterSecond = await myDelivery(customer.token, delivery.id);
    expect(dAfterSecond.deliveredAt).toBe(dAfterFirst.deliveredAt);
    const notesAfterSecond = (await notificationsOf(customer.token)).filter(
      (n) =>
        String(n.data?.orderId ?? '') === order.id &&
        notifText(n).includes('تم توصيل'),
    );
    expect(notesAfterSecond.length).toBe(1);
  });

  it('4b) invalid prepMinutes is rejected before any change (order stays new, no job, no confirm notice)', async () => {
    const { restaurant, meal } = await seedFixtures();
    const vendorTok = await seedLogin('01000000001');
    for (const bad of [999, -1, 1.5, 'soon']) {
      const customer = await freshCustomer();
      const made = await req('POST', '/orders', customer.token, {
        vendorId: restaurant.id,
        items: [{ productId: meal.id, quantity: 1 }],
        deliveryType: 'delivery',
        paymentMethod: 'cash_on_delivery',
        place: 'ديرب نجم',
      });
      expect([200, 201]).toContain(made.status);
      const order = made.body;
      const r = await req('PATCH', `/orders/${order.id}/status`, vendorTok, {
        status: 'confirmed',
        prepMinutes: bad,
      });
      expect(r.status).toBe(400);
      expect(await orderStatus(order.id, customer.token)).toBe('new');
      const admin = await ownerToken();
      const pool = await req('GET', '/deliveries/pool', admin);
      expect(
        (pool.body as unknown as ApiBody[]).some((d) => d.orderId === order.id),
      ).toBe(false);
      const notes = (await notificationsOf(customer.token)).filter(
        (n) =>
          String(n.data?.orderId ?? '') === order.id &&
          notifText(n).includes('تم تأكيد طلبك'),
      );
      expect(notes.length).toBe(0);
      // A valid confirm afterwards still works (nothing was half-done).
      const ok = await req('PATCH', `/orders/${order.id}/status`, vendorTok, {
        status: 'confirmed',
        prepMinutes: 0,
      });
      expect([200, 201]).toContain(ok.status);
      expect(ok.body.status).toBe('confirmed');
    }
  });

  it('5a) vendor PATCH delivered over an on_way courier is 409; locked code too; code confirm still completes', async () => {
    const { restaurant, meal } = await seedFixtures();
    const customer = await freshCustomer();
    const courier = await freshCourier();
    const admin = await ownerToken();
    const { order, delivery, vendorTok } = await confirmedCod(
      customer.token,
      restaurant.id,
      meal.id,
    );
    await req('POST', `/deliveries/${delivery.id}/accept`, courier.token);
    await courierStage(delivery.id, courier.token, 'picked_up');
    await courierStage(delivery.id, courier.token, 'on_way');
    const blocked = await req(
      'PATCH',
      `/orders/${order.id}/status`,
      vendorTok,
      { status: 'delivered' },
    );
    expect(blocked.status).toBe(409);
    expect(await orderStatus(order.id, customer.token)).toBe('confirmed');
    expect((await myDelivery(customer.token, delivery.id))?.status).toBe(
      'on_way',
    );

    // Lock the code with 5 wrong attempts; vendor delivered stays 409.
    await courierStage(delivery.id, courier.token, 'delivered'); // handover request
    const code = String(
      (await myDelivery(customer.token, delivery.id))?.deliveryCode,
    );
    expect(code).toMatch(/^[0-9]{6}$/);
    const wrongCode = code === '000000' ? '000001' : '000000';
    for (let i = 0; i < 5; i++) {
      await req(
        'POST',
        `/deliveries/${delivery.id}/confirm-code`,
        customer.token,
        { code: wrongCode },
      );
    }
    const blockedLocked = await req(
      'PATCH',
      `/orders/${order.id}/status`,
      vendorTok,
      { status: 'delivered' },
    );
    expect(blockedLocked.status).toBe(409);
    expect(await orderStatus(order.id, customer.token)).toBe('confirmed');

    // Owner unlocks; the customer's code confirmation completes it.
    const unlock = await req(
      'POST',
      `/deliveries/${delivery.id}/unlock-code`,
      admin,
      {},
    );
    expect([200, 201]).toContain(unlock.status);
    const fresh = String(
      (await myDelivery(customer.token, delivery.id))?.deliveryCode,
    );
    const ok = await req(
      'POST',
      `/deliveries/${delivery.id}/confirm-code`,
      customer.token,
      { code: fresh },
    );
    expect([200, 201]).toContain(ok.status);
    expect(await orderStatus(order.id, customer.token)).toBe('delivered');
  });

  it('5b) pickup order with no courier: vendor PATCH delivered still works', async () => {
    const { restaurant, meal } = await seedFixtures();
    const customer = await freshCustomer();
    const vendorTok = await seedLogin('01000000001');
    const made = await req('POST', '/orders', customer.token, {
      vendorId: restaurant.id,
      items: [{ productId: meal.id, quantity: 1 }],
      deliveryType: 'pickup',
      paymentMethod: 'cash_on_delivery',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(made.status);
    const order = made.body;
    const acc = await req('PATCH', `/orders/${order.id}/status`, vendorTok, {
      status: 'confirmed',
      prepMinutes: 0,
    });
    expect([200, 201]).toContain(acc.status);
    const del = await req('PATCH', `/orders/${order.id}/status`, vendorTok, {
      status: 'delivered',
    });
    expect([200, 201]).toContain(del.status);
    expect(del.body.status).toBe('delivered');
  });
});
