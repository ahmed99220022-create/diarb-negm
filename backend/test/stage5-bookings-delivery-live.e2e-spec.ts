// Stage5 bookings/delivery audit — LIVE proof of the two P1 doors
// on an isolated synthetic Postgres (seeded throwaway DB only):
//  1) a partial offer proposed before pickup cannot be decided
//     after the courier picked the goods up, and no new partial
//     offer can be proposed after picked_up (order still reads
//     'confirmed' — the lag the audit found);
//  2) re-sending a lesson package (same idempotency key) after one
//     session was cancelled fails 409 WITHOUT cancelling the live
//     replayed sessions (rollback must skip replays).
// Real HTTP against $API_BASE with a seeded DB, same pattern as
// gap-ops-a-20261217 / audit-r1-c. Synthetic data only.
type ApiRow = {
  [key: string]: unknown;
  body: ApiRow;
  code: string;
  id: string;
  items: ApiRow[];
  message: string;
  nameAr: string;
  offer: ApiRow;
  orderId: string;
  sessions: ApiRow[];
  slug: string;
  status: string;
  token: string;
};
const asRows = (v: unknown): ApiRow[] =>
  Array.isArray(v) ? (v as ApiRow[]) : [];
const must = <T>(v: T | undefined, label = 'row'): T => {
  if (v === undefined) throw new Error(`missing ${label}`);
  return v;
};
const BASE = process.env.API_BASE || 'http://localhost:3000';
jest.setTimeout(90000);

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
  const body = (await res.json().catch(() => ({}))) as ApiRow;
  return { status: res.status, body };
}
function seedPassword(): string {
  const pw = process.env.SEED_DEFAULT_PASSWORD;
  if (!pw) throw new Error('SEED_DEFAULT_PASSWORD env var is required');
  return pw;
}
async function ownerToken(): Promise<string> {
  const pw = process.env.OWNER_PASSWORD;
  if (!pw) throw new Error('OWNER_PASSWORD env var is required');
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone: '01000000000',
    password: pw,
  });
  expect([200, 201]).toContain(status);
  return body.token;
}
async function seedLogin(phone: string): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password: seedPassword(),
  });
  expect([200, 201]).toContain(status);
  return body.token;
}
let phoneSeq = 0;
async function freshUser() {
  const phone =
    `012${String(Date.now()).slice(-6)}${String(phoneSeq++).padStart(2, '0')}`.slice(
      0,
      11,
    );
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: seedPassword(),
    fullName: 'اختبار إثبات الحجوزات والتوصيل',
  });
  expect(status).toBe(201);
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: body.code,
  });
  expect([200, 201]).toContain(v.status);
  return { id: body.id, token: v.body.token, phone };
}
async function freshCourier() {
  const user = await freshUser();
  const admin = await ownerToken();
  const { status, body } = await req('POST', '/couriers/register', user.token, {
    vehicleType: 'motorcycle',
    coverageAreas: ['ديرب نجم'],
    gpsAcknowledged: true,
  });
  expect([200, 201]).toContain(status);
  const ap = await req('PATCH', `/couriers/${body.id}/approve`, admin, {});
  expect([200, 201]).toContain(ap.status);
  const av = await req('PATCH', '/couriers/me/availability', user.token, {
    availability: 'available',
  });
  expect([200, 201]).toContain(av.status);
  return { ...user, courierId: body.id };
}
async function seededRestaurant() {
  const vendors = await req('GET', '/vendors');
  expect(vendors.status).toBe(200);
  const vendor = must(
    asRows(vendors.body).find((v) => v.nameAr.includes('الشيف')),
    'restaurant',
  );
  const prods = await req('GET', `/vendors/${vendor.id}/products`);
  expect(prods.status).toBe(200);
  const sorted = [...asRows(prods.body)].sort(
    (a, b) => Number(b.stock ?? 0) - Number(a.stock ?? 0),
  );
  expect(sorted.length).toBeGreaterThanOrEqual(2);
  const vTok = await seedLogin('01000000001');
  for (const p of sorted.slice(0, 2)) {
    const restock = await req('PATCH', `/products/${p.id}`, vTok, {
      stock: 100,
    });
    expect([200, 201]).toContain(restock.status);
  }
  return { vendor, product: sorted[0], product2: sorted[1], vTok };
}
async function confirmedCodOrder(
  customerToken: string,
  vendorId: string,
  vTok: string,
  items: { productId: string; quantity: number }[],
) {
  const made = await req('POST', '/orders', customerToken, {
    vendorId,
    items,
    deliveryType: 'delivery',
    paymentMethod: 'cash_on_delivery',
    place: 'ديرب نجم',
  });
  expect([200, 201]).toContain(made.status);
  const order = made.body;
  const acc = await req('PATCH', `/orders/${order.id}/status`, vTok, {
    status: 'confirmed',
    prepMinutes: 0,
  });
  expect([200, 201]).toContain(acc.status);
  const admin = await ownerToken();
  const pool = await req('GET', '/deliveries/pool', admin);
  expect(pool.status).toBe(200);
  const delivery = must(
    asRows(pool.body).find((d) => d.orderId === order.id),
    'delivery',
  );
  return { order, delivery };
}
async function courierPickedUp(deliveryId: string, courierToken: string) {
  const acc = await req(
    'POST',
    `/deliveries/${deliveryId}/accept`,
    courierToken,
  );
  expect([200, 201]).toContain(acc.status);
  const stage = await req(
    'PATCH',
    `/deliveries/${deliveryId}/status`,
    courierToken,
    {
      status: 'picked_up',
    },
  );
  expect([200, 201]).toContain(stage.status);
  expect(stage.body.status).toBe('picked_up');
}

describe('stage5 bookings/delivery P1 live proof', () => {
  it('P1-1: partial offer cannot be decided or proposed after picked_up', async () => {
    const { vendor, product, product2, vTok } = await seededRestaurant();
    // Door A: offer pending, courier picks up, customer tries to accept.
    const customer = await freshUser();
    const { order, delivery } = await confirmedCodOrder(
      customer.token,
      vendor.id,
      vTok,
      [
        { productId: product.id, quantity: 1 },
        { productId: product2.id, quantity: 1 },
      ],
    );
    const offer = await req('POST', `/orders/${order.id}/partial-offer`, vTok, {
      items: [{ productId: product2.id, quantity: 1 }],
      note: 'الصنف ده خلص من المورد',
    });
    expect([200, 201]).toContain(offer.status);
    expect(offer.body.status).toBe('pending');
    const courier = await freshCourier();
    await courierPickedUp(delivery.id, courier.token);
    const respond = await req(
      'POST',
      `/partial-offers/${offer.body.id}/respond`,
      customer.token,
      { accept: true },
    );
    expect(respond.status).toBe(400);
    expect(String(respond.body.message ?? '')).toContain(
      'بعد ما المندوب استلمه',
    );
    // Offer still pending (not claimed), order untouched.
    const seen = await req(
      'GET',
      `/orders/${order.id}/partial-offer`,
      customer.token,
    );
    expect(seen.status).toBe(200);
    expect(seen.body.offer?.status).toBe('pending');
    const after = await req('GET', `/orders/${order.id}`, customer.token);
    expect(after.status).toBe(200);
    expect(after.body.status).not.toBe('cancelled');
    expect(asRows(after.body.items).length).toBe(2);

    // Door B: no offer yet, courier picks up, vendor tries to propose.
    const customer2 = await freshUser();
    const second = await confirmedCodOrder(customer2.token, vendor.id, vTok, [
      { productId: product.id, quantity: 1 },
      { productId: product2.id, quantity: 1 },
    ]);
    const courier2 = await freshCourier();
    await courierPickedUp(second.delivery.id, courier2.token);
    const propose = await req(
      'POST',
      `/orders/${second.order.id}/partial-offer`,
      vTok,
      { items: [{ productId: product2.id, quantity: 1 }] },
    );
    expect(propose.status).toBe(400);
    expect(String(propose.body.message ?? '')).toContain(
      'بعد ما المندوب استلمه',
    );
  });

  it('P1-2: package replay after cancelling one session keeps live sessions', async () => {
    const admin = await ownerToken();
    const cats = await req('GET', '/categories');
    expect(cats.status).toBe(200);
    const edu = must(
      asRows(cats.body).find((c) => c.slug === 'education'),
      'education category',
    );
    const owner = await freshUser();
    const pending = await req('POST', '/vendors', owner.token, {
      nameAr: `مركز إثبات الباقة ${Date.now()}`,
      categoryId: edu.id,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
    });
    expect([200, 201]).toContain(pending.status);
    const approved = await req(
      'POST',
      `/vendors/${pending.body.id}/approve`,
      admin,
      {
        ownerId: owner.id,
        amountMonthly: 0,
        commissionPercent: 0,
        categoryId: edu.id,
      },
    );
    expect([200, 201]).toContain(approved.status);
    const ownerTok = await seedLogin(owner.phone);
    const pd = await req(
      'PATCH',
      `/vendors/${pending.body.id}/payment-details`,
      ownerTok,
      {
        paymentDetails: {
          instapay: 'proof@instapay',
          instapayName: 'محمد أحمد علي حسن',
          wallets: { vodafone: '01001234567' },
          walletNames: { vodafone: 'محمد أحمد علي حسن' },
        },
      },
    );
    expect(pd.status).toBe(200);
    const prod = await req(
      'POST',
      `/vendors/${pending.body.id}/products`,
      ownerTok,
      {
        description: 'حصة إثبات باقة',
        nameAr: `حصة إثبات ${Date.now()}`,
        categoryId: edu.id,
        price: 80,
        stock: 100,
        kind: 'service',
      },
    );
    if (![200, 201].includes(prod.status))
      throw new Error(
        `product create ${prod.status}: ${JSON.stringify(prod.body)}`,
      );

    const customer = await freshUser();
    const date = new Date(Date.now() + 14 * 86400000)
      .toISOString()
      .slice(0, 10);
    const payload = {
      vendorId: pending.body.id,
      productId: prod.body.id,
      date,
      timeSlot: '15:00',
      paymentMethod: 'instapay',
      sessionsCount: 3,
      sessionIntervalDays: 7,
      idempotencyKey: `stage5-proof-${Date.now()}`,
      notes: 'إثبات إعادة إرسال باقة',
    };
    const made = await req(
      'POST',
      '/bookings/service',
      customer.token,
      payload,
    );
    if (![200, 201].includes(made.status))
      throw new Error(
        `package create ${made.status}: ${JSON.stringify(made.body)}`,
      );
    const sessions = asRows(made.body.sessions);
    expect(sessions.length).toBe(3);
    const [s1, s2, s3] = sessions;
    // Cancel the middle session, then replay the whole package.
    const cancelled = await req(
      'POST',
      `/bookings/${s2.id}/cancel`,
      customer.token,
      {},
    );
    expect([200, 201]).toContain(cancelled.status);
    const replay = await req(
      'POST',
      '/bookings/service',
      customer.token,
      payload,
    );
    expect(replay.status).toBe(409);
    // The live replayed sessions must NOT have been rolled back.
    for (const s of [s1, s3]) {
      const got = await req('GET', `/bookings/${s.id}`, admin);
      expect(got.status).toBe(200);
      expect(got.body.status).not.toBe('cancelled');
    }
    const got2 = await req('GET', `/bookings/${s2.id}`, admin);
    expect(got2.body.status).toBe('cancelled');
  });
});
