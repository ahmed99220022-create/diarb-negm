// Stage5 multi-instance race closure (2026-12-22): TWO backend
// processes (API_BASE + API_BASE_B, distinct ports) sharing ONE
// isolated synthetic Postgres (DATABASE_URL must name a
// diarbnegm_ci* throwaway DB — asserted below, never production).
// This closes the previous closure's NOT RUN: its concurrency was
// parallel HTTP against a single process; here every racing pair
// is split across the two instances, so only database row locks /
// CAS can guard the invariants (no in-process mutex can).
//  M0 both instances healthy, distinct, and share state (a user
//     registered on A logs in on B; same seeded vendor id on both).
//  M1 partial-offer accept (one instance) vs courier picked_up
//     (the other), 8 rounds, sides swapped each round: never
//     accept-after-receipt, never 5xx, order never cancelled.
//  M2 package replay (one instance) vs cancel-session (the other),
//     4 rounds, sides swapped: live sessions never cancelled by
//     replay rollback, no duplicates, double cross-instance replay
//     after the cancel refuses on both.
//  M3 delivery-code wrong guesses split across both instances:
//     counter 3 + 6 guesses (3+3) ends exactly 5/locked; fresh
//     counter + 8 guesses (4+4) ends exactly 5/locked (no reset,
//     no overshoot); expired code at 4/5 + 4 guesses (2+2) never
//     restores the budget (ends 4 or 5, never 0-3).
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
const A = process.env.API_BASE || '';
const B = process.env.API_BASE_B || '';
if (!A || !B || A === B)
  throw new Error('API_BASE and API_BASE_B must be set and distinct');
jest.setTimeout(300000);

// pg ships no types in this repo; slice of its client API used here.
type PgClient = {
  connect(): Promise<void>;
  end(): Promise<void>;
  query<T = Record<string, unknown>>(
    text: string,
    params?: unknown[],
  ): Promise<{ rows: T[]; rowCount: number | null }>;
};
type PgClientCtor = new (config: { connectionString?: string }) => PgClient;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { Client } = require('pg') as { Client: PgClientCtor };

async function db<T = Record<string, unknown>>(
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  const url = process.env.DATABASE_URL || '';
  // Synthetic-only guard: refuse anything but a CI throwaway DB.
  if (!/diarbnegm_ci/.test(url))
    throw new Error('DATABASE_URL must name a diarbnegm_ci* throwaway DB');
  const c = new Client({ connectionString: url });
  await c.connect();
  try {
    const r = await c.query<T>(sql, params);
    return r.rows;
  } finally {
    await c.end();
  }
}

async function req(
  base: string,
  method: string,
  path: string,
  token?: string,
  payload?: unknown,
) {
  const res = await fetch(base + path, {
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
async function ownerToken(base: string): Promise<string> {
  const pw = process.env.OWNER_PASSWORD;
  if (!pw) throw new Error('OWNER_PASSWORD env var is required');
  const { status, body } = await req(base, 'POST', '/auth/login', undefined, {
    phone: '01000000000',
    password: pw,
  });
  expect([200, 201]).toContain(status);
  return body.token;
}
async function seedLogin(base: string, phone: string): Promise<string> {
  const { status, body } = await req(base, 'POST', '/auth/login', undefined, {
    phone,
    password: seedPassword(),
  });
  expect([200, 201]).toContain(status);
  return body.token;
}
let phoneSeq = 0;
async function freshUser(base: string) {
  const phone =
    `011${String(Date.now()).slice(-6)}${String(phoneSeq++).padStart(2, '0')}`.slice(
      0,
      11,
    );
  const { status, body } = await req(
    base,
    'POST',
    '/auth/register',
    undefined,
    {
      phone,
      password: seedPassword(),
      fullName: 'اختبار سباق النسختين المتزامن',
    },
  );
  if (status !== 201)
    throw new Error(`register ${status}: ${String(body.message ?? '')}`);
  const v = await req(base, 'POST', '/auth/verify-phone', undefined, {
    phone,
    code: body.code,
  });
  expect([200, 201]).toContain(v.status);
  return { id: body.id, token: v.body.token, phone };
}
async function freshCourier(base: string) {
  const user = await freshUser(base);
  const admin = await ownerToken(base);
  const { status, body } = await req(
    base,
    'POST',
    '/couriers/register',
    user.token,
    {
      vehicleType: 'motorcycle',
      coverageAreas: ['ديرب نجم'],
      gpsAcknowledged: true,
    },
  );
  expect([200, 201]).toContain(status);
  const ap = await req(
    base,
    'PATCH',
    `/couriers/${body.id}/approve`,
    admin,
    {},
  );
  expect([200, 201]).toContain(ap.status);
  const av = await req(base, 'PATCH', '/couriers/me/availability', user.token, {
    availability: 'available',
  });
  expect([200, 201]).toContain(av.status);
  return { ...user, courierId: body.id };
}
async function seededRestaurant(base: string) {
  const vendors = await req(base, 'GET', '/vendors');
  expect(vendors.status).toBe(200);
  const vendor = must(
    asRows(vendors.body).find((v) => v.nameAr.includes('الشيف')),
    'restaurant',
  );
  const prods = await req(base, 'GET', `/vendors/${vendor.id}/products`);
  expect(prods.status).toBe(200);
  const sorted = [...asRows(prods.body)].sort(
    (a, b) => Number(b.stock ?? 0) - Number(a.stock ?? 0),
  );
  expect(sorted.length).toBeGreaterThanOrEqual(2);
  const vTok = await seedLogin(base, '01000000001');
  for (const p of sorted.slice(0, 2)) {
    const restock = await req(base, 'PATCH', `/products/${p.id}`, vTok, {
      stock: 500,
    });
    expect([200, 201]).toContain(restock.status);
  }
  return { vendor, product: sorted[0], product2: sorted[1], vTok };
}
async function confirmedCodOrder(
  base: string,
  customerToken: string,
  vendorId: string,
  vTok: string,
  items: { productId: string; quantity: number }[],
) {
  const made = await req(base, 'POST', '/orders', customerToken, {
    vendorId,
    items,
    deliveryType: 'delivery',
    paymentMethod: 'cash_on_delivery',
    place: 'ديرب نجم',
  });
  expect([200, 201]).toContain(made.status);
  const order = made.body;
  const acc = await req(base, 'PATCH', `/orders/${order.id}/status`, vTok, {
    status: 'confirmed',
    prepMinutes: 0,
  });
  expect([200, 201]).toContain(acc.status);
  const admin = await ownerToken(base);
  const pool = await req(base, 'GET', '/deliveries/pool', admin);
  expect(pool.status).toBe(200);
  const delivery = must(
    asRows(pool.body).find((d) => d.orderId === order.id),
    'delivery',
  );
  return { order, delivery };
}
function datePlus(days: number): string {
  return new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
}
async function freshVendor(base: string, slug: string, label: string) {
  const admin = await ownerToken(base);
  const cats = await req(base, 'GET', '/categories');
  expect(cats.status).toBe(200);
  const cat = must(
    asRows(cats.body).find((c) => c.slug === slug),
    `category ${slug}`,
  );
  const owner = await freshUser(base);
  const pending = await req(base, 'POST', '/vendors', owner.token, {
    nameAr: `${label} ${Date.now()}-${phoneSeq}`,
    categoryId: cat.id,
    city: 'ديرب نجم',
    area: 'وسط البلد',
    lat: 30.751545,
    lng: 31.457491,
  });
  expect([200, 201]).toContain(pending.status);
  const approved = await req(
    base,
    'POST',
    `/vendors/${pending.body.id}/approve`,
    admin,
    {
      ownerId: owner.id,
      amountMonthly: 0,
      commissionPercent: 0,
      categoryId: cat.id,
    },
  );
  expect([200, 201]).toContain(approved.status);
  const ownerTok = await seedLogin(base, owner.phone);
  const pd = await req(
    base,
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
  return { vendorId: pending.body.id, categoryId: cat.id, owner, ownerTok };
}

describe('stage5 multi-instance — shared state proof', () => {
  it('M0: both instances healthy, distinct, one shared DB', async () => {
    for (const base of [A, B]) {
      const h = await req(base, 'GET', '/health');
      expect(h.status).toBe(200);
    }
    // Same seeded vendor id visible from both instances.
    const va = await req(A, 'GET', '/vendors');
    const vb = await req(B, 'GET', '/vendors');
    const chefA = must(
      asRows(va.body).find((v) => v.nameAr.includes('الشيف')),
      'chef on A',
    );
    const chefB = must(
      asRows(vb.body).find((v) => v.nameAr.includes('الشيف')),
      'chef on B',
    );
    expect(chefB.id).toBe(chefA.id);
    // User registered on A logs in on B (shared users table), and
    // the B-issued token is accepted back on A.
    const user = await freshUser(A);
    const tokB = await seedLogin(B, user.phone);
    const mine = await req(A, 'GET', '/orders/mine', tokB);
    expect(mine.status).toBe(200);
    console.log(`M0 shared-state ok A=${A} B=${B}`);
  });
});

describe('stage5 multi-instance — accept vs picked_up', () => {
  it('M1: cross-instance accept/pickup race never accepts after receipt', async () => {
    const { vendor, product, product2, vTok } = await seededRestaurant(A);
    const outcomes: string[] = [];
    for (let i = 0; i < 8; i++) {
      // Swap which instance takes which side every round.
      const acceptBase = i % 2 === 0 ? A : B;
      const pickupBase = i % 2 === 0 ? B : A;
      const customer = await freshUser(acceptBase);
      const { order, delivery } = await confirmedCodOrder(
        pickupBase,
        customer.token,
        vendor.id,
        vTok,
        [
          { productId: product.id, quantity: 1 },
          { productId: product2.id, quantity: 1 },
        ],
      );
      const offer = await req(
        pickupBase,
        'POST',
        `/orders/${order.id}/partial-offer`,
        vTok,
        {
          items: [{ productId: product2.id, quantity: 1 }],
          note: 'الصنف ده خلص من المورد',
        },
      );
      expect([200, 201]).toContain(offer.status);
      const courier = await freshCourier(pickupBase);
      const acc = await req(
        pickupBase,
        'POST',
        `/deliveries/${delivery.id}/accept`,
        courier.token,
      );
      expect([200, 201]).toContain(acc.status);
      // TRUE cross-instance concurrency: accept on one process,
      // picked_up on the other, both in flight together. Rounds
      // 0-3 same tick; rounds 4-7 accept fired first, pickup 30ms
      // later (both still in flight), biasing the other order.
      const respondP = req(
        acceptBase,
        'POST',
        `/partial-offers/${offer.body.id}/respond`,
        customer.token,
        { accept: true },
      );
      if (i >= 4) await new Promise((r) => setTimeout(r, 30));
      const pickupP = req(
        pickupBase,
        'PATCH',
        `/deliveries/${delivery.id}/status`,
        courier.token,
        { status: 'picked_up' },
      );
      const [respond, pickup] = await Promise.all([respondP, pickupP]);
      expect(pickup.status).toBeLessThan(300);
      expect(respond.status).toBeLessThan(500);
      const seen = await req(
        pickupBase,
        'GET',
        `/orders/${order.id}/partial-offer`,
        customer.token,
      );
      const after = await req(
        acceptBase,
        'GET',
        `/orders/${order.id}`,
        customer.token,
      );
      expect(after.body.status).not.toBe('cancelled');
      if (respond.status < 300) {
        outcomes.push('accept-first');
        expect(seen.body.offer?.status).toBe('accepted');
        expect(asRows(after.body.items).length).toBe(1);
      } else {
        outcomes.push('pickup-first');
        expect(respond.status).toBe(400);
        expect(String(respond.body.message ?? '')).toContain(
          'بعد ما المندوب استلمه',
        );
        expect(seen.body.offer?.status).toBe('pending');
        expect(asRows(after.body.items).length).toBe(2);
      }
    }
    console.log('M1 outcomes:', outcomes.join(','));
  });
});

describe('stage5 multi-instance — package replay vs cancel', () => {
  it('M2: cross-instance replay/cancel never cancels live sessions', async () => {
    const { vendorId, categoryId, ownerTok } = await freshVendor(
      A,
      'education',
      'مركز سباق النسختين',
    );
    const prod = await req(
      A,
      'POST',
      `/vendors/${vendorId}/products`,
      ownerTok,
      {
        description: 'حصة سباق نسختين',
        nameAr: `حصة نسختين ${Date.now()}`,
        categoryId,
        price: 80,
        stock: 100,
        kind: 'service',
      },
    );
    expect([200, 201]).toContain(prod.status);
    const admin = await ownerToken(B);
    for (let i = 0; i < 4; i++) {
      const replayBase = i % 2 === 0 ? A : B;
      const cancelBase = i % 2 === 0 ? B : A;
      const customer = await freshUser(replayBase);
      const payload = {
        vendorId,
        productId: prod.body.id,
        date: datePlus(14),
        timeSlot: `${14 + i}:00`,
        paymentMethod: 'instapay',
        sessionsCount: 3,
        sessionIntervalDays: 7,
        idempotencyKey: `stage5-multi-${Date.now()}-${i}`,
        notes: 'سباق إعادة إرسال باقة نسختين',
      };
      const made = await req(
        replayBase,
        'POST',
        '/bookings/service',
        customer.token,
        payload,
      );
      expect([200, 201]).toContain(made.status);
      const sessions = asRows(made.body.sessions);
      expect(sessions.length).toBe(3);
      const [s1, s2, s3] = sessions;
      const [replay, cancel] = await Promise.all([
        req(replayBase, 'POST', '/bookings/service', customer.token, payload),
        req(
          cancelBase,
          'POST',
          `/bookings/${s2.id}/cancel`,
          customer.token,
          {},
        ),
      ]);
      expect(cancel.status).toBeLessThan(300);
      expect(replay.status).toBeLessThan(500);
      expect([200, 201, 409]).toContain(replay.status);
      for (const s of [s1, s3]) {
        const got = await req(cancelBase, 'GET', `/bookings/${s.id}`, admin);
        expect(got.status).toBe(200);
        expect(got.body.status).not.toBe('cancelled');
      }
      const got2 = await req(replayBase, 'GET', `/bookings/${s2.id}`, admin);
      expect(got2.body.status).toBe('cancelled');
      const rows = await db<{ n: string }>(
        'SELECT count(*)::text AS n FROM bookings WHERE "vendorId" = $1 AND "userId" = $2',
        [vendorId, customer.id],
      );
      expect(Number(rows[0].n)).toBe(3);
      // Double replay split across both instances after the cancel:
      // both refuse, live sessions stay live.
      const [rA, rB] = await Promise.all([
        req(A, 'POST', '/bookings/service', customer.token, payload),
        req(B, 'POST', '/bookings/service', customer.token, payload),
      ]);
      expect(rA.status).toBe(409);
      expect(rB.status).toBe(409);
      for (const s of [s1, s3]) {
        const got = await req(A, 'GET', `/bookings/${s.id}`, admin);
        expect(got.body.status).not.toBe('cancelled');
      }
    }
    console.log('M2 rounds=4 all invariants held');
  });
});

type CodeRow = {
  deliveryCode: string | null;
  deliveryCodeAttempts: number;
  deliveryCodeLockedAt: string | null;
  deliveryCodeExpiresAt: string | null;
};
async function codeState(deliveryId: string): Promise<CodeRow> {
  const rows = await db<CodeRow>(
    'SELECT "deliveryCode", "deliveryCodeAttempts", "deliveryCodeLockedAt", "deliveryCodeExpiresAt" FROM deliveries WHERE id = $1',
    [deliveryId],
  );
  return must(rows[0], 'delivery row');
}
async function handoverJob(base: string) {
  const { vendor, product, vTok } = await seededRestaurant(base);
  const customer = await freshUser(base);
  const { order, delivery } = await confirmedCodOrder(
    base,
    customer.token,
    vendor.id,
    vTok,
    [{ productId: product.id, quantity: 1 }],
  );
  const courier = await freshCourier(base);
  for (const step of ['accept', 'picked_up', 'on_way', 'delivered']) {
    const r =
      step === 'accept'
        ? await req(
            base,
            'POST',
            `/deliveries/${delivery.id}/accept`,
            courier.token,
          )
        : await req(
            base,
            'PATCH',
            `/deliveries/${delivery.id}/status`,
            courier.token,
            {
              status: step,
            },
          );
    expect([200, 201]).toContain(r.status);
  }
  return { customer, courier, order, delivery };
}
const WRONG = '000000'; // makeDeliveryCode never issues below 100000
function splitGuesses(deliveryId: string, token: string, perInstance: number) {
  const calls: Promise<{ status: number; body: ApiRow }>[] = [];
  for (let i = 0; i < perInstance; i++) {
    calls.push(
      req(A, 'POST', `/deliveries/${deliveryId}/confirm-code`, token, {
        code: WRONG,
      }),
      req(B, 'POST', `/deliveries/${deliveryId}/confirm-code`, token, {
        code: WRONG,
      }),
    );
  }
  return Promise.all(calls);
}

describe('stage5 multi-instance — delivery code budget', () => {
  it('M3a: counter 3 + 6 guesses split 3+3 ends exactly 5 locked', async () => {
    const a = await handoverJob(A);
    await db('UPDATE deliveries SET "deliveryCodeAttempts" = 3 WHERE id = $1', [
      a.delivery.id,
    ]);
    const results = await splitGuesses(a.delivery.id, a.customer.token, 3);
    for (const r of results) expect([400, 403]).toContain(r.status);
    const st = await codeState(a.delivery.id);
    expect(st.deliveryCodeAttempts).toBe(5);
    expect(st.deliveryCode).toBeNull();
    expect(st.deliveryCodeLockedAt).toBeTruthy();
  });

  it('M3b: fresh counter + 8 guesses split 4+4 ends exactly 5 locked', async () => {
    const a = await handoverJob(B);
    const before = await codeState(a.delivery.id);
    expect(before.deliveryCodeAttempts).toBe(0);
    const results = await splitGuesses(a.delivery.id, a.customer.token, 4);
    for (const r of results) expect([400, 403]).toContain(r.status);
    const st = await codeState(a.delivery.id);
    expect(st.deliveryCodeAttempts).toBe(5); // no reset, no overshoot
    expect(st.deliveryCode).toBeNull();
    expect(st.deliveryCodeLockedAt).toBeTruthy();
  });

  it('M3c: expired code at 4/5 + 4 guesses split 2+2 never restores budget', async () => {
    const a = await handoverJob(A);
    await db(
      `UPDATE deliveries SET "deliveryCodeAttempts" = 4,
         "deliveryCodeExpiresAt" = now() - interval '1 hour' WHERE id = $1`,
      [a.delivery.id],
    );
    const results = await splitGuesses(a.delivery.id, a.customer.token, 2);
    for (const r of results) expect(r.status).toBeLessThan(500);
    const st = await codeState(a.delivery.id);
    expect([4, 5]).toContain(st.deliveryCodeAttempts); // never 0-3
    if (st.deliveryCodeAttempts === 5) {
      expect(st.deliveryCodeLockedAt).toBeTruthy();
      expect(st.deliveryCode).toBeNull();
    } else {
      expect(st.deliveryCode).toBeTruthy();
    }
    console.log(`M3c final attempts=${st.deliveryCodeAttempts}`);
  });
});
