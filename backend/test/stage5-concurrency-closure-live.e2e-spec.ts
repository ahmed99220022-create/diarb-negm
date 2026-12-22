// Stage5 NOT-RUN closure (2026-12-22): TRUE concurrent races +
// live e2e for the three fixed notes, on an isolated synthetic
// Postgres only (seeded throwaway DB; DATABASE_URL must name a
// diarbnegm_ci* database — asserted below, never production).
//  R1 partial-offer accept vs courier picked_up (fired together,
//     repeated): exactly one serial order is observable — accept
//     wins (offer accepted, item removed, pickup still lands) or
//     pickup wins (accept 400, offer pending, items intact).
//     Never accept-after-receipt, never 5xx/deadlock, order never
//     cancelled by the race.
//  R2 package replay vs cancelling one session (fired together):
//     the cancelled session stays cancelled, the live sessions are
//     NEVER cancelled by replay rollback, no duplicate sessions.
//  R3 delivery code: expired-code re-issue preserves the attempt
//     counter and locks over budget (live), legacy over-budget row
//     locks instead of re-issuing, concurrent wrong guesses never
//     reset/overshoot the counter, concurrent confirms on an
//     expired code never restore the budget.
//  N1 salon pool: typed no-resource (lesson), other-resource
//     (doctor) bookings and a notified waitlist hold on a doctor
//     resource do NOT close the salon chair (availability + real
//     chair booking); control: an unassigned untyped service
//     booking DOES close it. Legacy-shaped rows are seeded
//     synthetic in the throwaway DB (the API no longer creates
//     cross-type rows at one vendor); the asserted actions are
//     live HTTP.
//  N3 table reschedule guests>seats refuses 409, original slot
//     untouched; guests<=seats control reschedules fine.
type ApiRow = {
  [key: string]: unknown;
  body: ApiRow;
  code: string;
  hourFull: Record<string, boolean>;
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
jest.setTimeout(240000);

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
    `011${String(Date.now()).slice(-6)}${String(phoneSeq++).padStart(2, '0')}`.slice(
      0,
      11,
    );
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: seedPassword(),
    fullName: 'اختبار إغلاق التزامن والحجوزات',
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
      stock: 500,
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
function datePlus(days: number): string {
  return new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
}
async function categoryBySlug(slug: string) {
  const cats = await req('GET', '/categories');
  expect(cats.status).toBe(200);
  return must(
    asRows(cats.body).find((c) => c.slug === slug),
    `category ${slug}`,
  );
}
async function freshVendor(slug: string, label: string) {
  const admin = await ownerToken();
  const cat = await categoryBySlug(slug);
  const owner = await freshUser();
  const pending = await req('POST', '/vendors', owner.token, {
    nameAr: `${label} ${Date.now()}-${phoneSeq}`,
    categoryId: cat.id,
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
      categoryId: cat.id,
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
  return { vendorId: pending.body.id, categoryId: cat.id, owner, ownerTok };
}

describe('stage5 concurrency closure — races', () => {
  it('R1: partial accept vs picked_up fired together is deterministic-safe', async () => {
    const { vendor, product, product2, vTok } = await seededRestaurant();
    const outcomes: string[] = [];
    for (let i = 0; i < 6; i++) {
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
      const offer = await req(
        'POST',
        `/orders/${order.id}/partial-offer`,
        vTok,
        {
          items: [{ productId: product2.id, quantity: 1 }],
          note: 'الصنف ده خلص من المورد',
        },
      );
      expect([200, 201]).toContain(offer.status);
      const courier = await freshCourier();
      const acc = await req(
        'POST',
        `/deliveries/${delivery.id}/accept`,
        courier.token,
      );
      expect([200, 201]).toContain(acc.status);
      // TRUE concurrency: both requests in flight together.
      // First half: fired in the same tick. Second half: accept
      // fired first, pickup 30ms later — both still in flight
      // together, biasing the other serial order.
      const respondP = req(
        'POST',
        `/partial-offers/${offer.body.id}/respond`,
        customer.token,
        {
          accept: true,
        },
      );
      if (i >= 3) await new Promise((r) => setTimeout(r, 30));
      const pickupP = req(
        'PATCH',
        `/deliveries/${delivery.id}/status`,
        courier.token,
        {
          status: 'picked_up',
        },
      );
      const [respond, pickup] = await Promise.all([respondP, pickupP]);
      expect(pickup.status).toBeLessThan(300);
      expect(respond.status).toBeLessThan(500);
      const seen = await req(
        'GET',
        `/orders/${order.id}/partial-offer`,
        customer.token,
      );
      const after = await req('GET', `/orders/${order.id}`, customer.token);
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
    console.log('R1 outcomes:', outcomes.join(','));
  });

  it('R1b: propose partial vs picked_up fired together never lands after receipt', async () => {
    const { vendor, product, product2, vTok } = await seededRestaurant();
    for (let i = 0; i < 4; i++) {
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
      const courier = await freshCourier();
      const acc = await req(
        'POST',
        `/deliveries/${delivery.id}/accept`,
        courier.token,
      );
      expect([200, 201]).toContain(acc.status);
      const [propose, pickup] = await Promise.all([
        req('POST', `/orders/${order.id}/partial-offer`, vTok, {
          items: [{ productId: product2.id, quantity: 1 }],
        }),
        req('PATCH', `/deliveries/${delivery.id}/status`, courier.token, {
          status: 'picked_up',
        }),
      ]);
      expect(pickup.status).toBeLessThan(300);
      expect(propose.status).toBeLessThan(500);
      if (propose.status >= 300) {
        expect(propose.status).toBe(400);
        expect(String(propose.body.message ?? '')).toContain(
          'بعد ما المندوب استلمه',
        );
      }
      // Whatever serial order won, deciding it NOW (after receipt)
      // must refuse and leave items intact if it was proposed.
      const seen = await req(
        'GET',
        `/orders/${order.id}/partial-offer`,
        customer.token,
      );
      if (seen.body.offer?.id) {
        const respond = await req(
          'POST',
          `/partial-offers/${seen.body.offer.id}/respond`,
          customer.token,
          { accept: true },
        );
        expect(respond.status).toBe(400);
        const after = await req('GET', `/orders/${order.id}`, customer.token);
        expect(asRows(after.body.items).length).toBe(2);
        expect(after.body.status).not.toBe('cancelled');
      }
    }
  });
});

describe('stage5 concurrency closure — package replay race', () => {
  it('R2: replay vs cancel-session fired together never cancels live sessions', async () => {
    const { vendorId, categoryId, ownerTok } = await freshVendor(
      'education',
      'مركز سباق الباقة',
    );
    const prod = await req('POST', `/vendors/${vendorId}/products`, ownerTok, {
      description: 'حصة سباق باقة',
      nameAr: `حصة سباق ${Date.now()}`,
      categoryId,
      price: 80,
      stock: 100,
      kind: 'service',
    });
    expect([200, 201]).toContain(prod.status);
    const admin = await ownerToken();
    for (let i = 0; i < 3; i++) {
      const customer = await freshUser();
      const payload = {
        vendorId,
        productId: prod.body.id,
        date: datePlus(14),
        timeSlot: `${15 + i}:00`,
        paymentMethod: 'instapay',
        sessionsCount: 3,
        sessionIntervalDays: 7,
        idempotencyKey: `stage5-race-${Date.now()}-${i}`,
        notes: 'سباق إعادة إرسال باقة',
      };
      const made = await req(
        'POST',
        '/bookings/service',
        customer.token,
        payload,
      );
      expect([200, 201]).toContain(made.status);
      const sessions = asRows(made.body.sessions);
      expect(sessions.length).toBe(3);
      const [s1, s2, s3] = sessions;
      // TRUE concurrency: replay the whole package while cancelling
      // the middle session.
      const [replay, cancel] = await Promise.all([
        req('POST', '/bookings/service', customer.token, payload),
        req('POST', `/bookings/${s2.id}/cancel`, customer.token, {}),
      ]);
      expect(cancel.status).toBeLessThan(300);
      expect(replay.status).toBeLessThan(500);
      expect([200, 201, 409]).toContain(replay.status);
      for (const s of [s1, s3]) {
        const got = await req('GET', `/bookings/${s.id}`, admin);
        expect(got.status).toBe(200);
        expect(got.body.status).not.toBe('cancelled');
      }
      const got2 = await req('GET', `/bookings/${s2.id}`, admin);
      expect(got2.body.status).toBe('cancelled');
      // No duplicate sessions were created by the racing replay.
      const rows = await db<{ n: string }>(
        'SELECT count(*)::text AS n FROM bookings WHERE "vendorId" = $1 AND "userId" = $2',
        [vendorId, customer.id],
      );
      expect(Number(rows[0].n)).toBe(3);
      // Double replay after the cancel: both refuse, live stay live.
      const [rA, rB] = await Promise.all([
        req('POST', '/bookings/service', customer.token, payload),
        req('POST', '/bookings/service', customer.token, payload),
      ]);
      expect(rA.status).toBe(409);
      expect(rB.status).toBe(409);
      for (const s of [s1, s3]) {
        const got = await req('GET', `/bookings/${s.id}`, admin);
        expect(got.body.status).not.toBe('cancelled');
      }
    }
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
async function handoverJob() {
  const { vendor, product, vTok } = await seededRestaurant();
  const customer = await freshUser();
  const { order, delivery } = await confirmedCodOrder(
    customer.token,
    vendor.id,
    vTok,
    [{ productId: product.id, quantity: 1 }],
  );
  const courier = await freshCourier();
  for (const step of ['accept', 'picked_up', 'on_way', 'delivered']) {
    const r =
      step === 'accept'
        ? await req('POST', `/deliveries/${delivery.id}/accept`, courier.token)
        : await req(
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

describe('stage5 concurrency closure — delivery code budget', () => {
  it('N2/R3: expired re-issue preserves counter, next wrong locks; over-budget legacy locks', async () => {
    // Expired code with 4/5 attempts spent.
    const a = await handoverJob();
    await db(
      `UPDATE deliveries SET "deliveryCodeAttempts" = 4,
         "deliveryCodeExpiresAt" = now() - interval '1 hour' WHERE id = $1`,
      [a.delivery.id],
    );
    const reissue = await req(
      'POST',
      `/deliveries/${a.delivery.id}/confirm-code`,
      a.customer.token,
      { code: WRONG },
    );
    expect(reissue.status).toBe(400);
    let st = await codeState(a.delivery.id);
    expect(st.deliveryCodeAttempts).toBe(4); // NOT reset
    expect(st.deliveryCode).toBeTruthy(); // fresh code issued
    expect(st.deliveryCodeLockedAt).toBeNull();
    // One more wrong guess spends the last attempt and locks.
    const last = await req(
      'POST',
      `/deliveries/${a.delivery.id}/confirm-code`,
      a.customer.token,
      { code: WRONG },
    );
    expect(last.status).toBe(403);
    st = await codeState(a.delivery.id);
    expect(st.deliveryCodeAttempts).toBe(5);
    expect(st.deliveryCode).toBeNull();
    expect(st.deliveryCodeLockedAt).toBeTruthy();

    // Legacy row already over budget, no lock stamp, expired code:
    // must lock, never re-issue a fresh budget.
    const b = await handoverJob();
    await db(
      `UPDATE deliveries SET "deliveryCodeAttempts" = 5,
         "deliveryCodeLockedAt" = NULL,
         "deliveryCodeExpiresAt" = now() - interval '1 hour' WHERE id = $1`,
      [b.delivery.id],
    );
    const over = await req(
      'POST',
      `/deliveries/${b.delivery.id}/confirm-code`,
      b.customer.token,
      { code: WRONG },
    );
    expect(over.status).toBeLessThan(500);
    st = await codeState(b.delivery.id);
    expect(st.deliveryCodeAttempts).toBe(5);
    expect(st.deliveryCode).toBeNull();
    expect(st.deliveryCodeLockedAt).toBeTruthy();
    const after = await req(
      'POST',
      `/deliveries/${b.delivery.id}/confirm-code`,
      b.customer.token,
      { code: WRONG },
    );
    expect(after.status).toBe(403);
  });

  it('R3: concurrent wrong guesses never reset or overshoot the counter', async () => {
    const a = await handoverJob();
    await db('UPDATE deliveries SET "deliveryCodeAttempts" = 3 WHERE id = $1', [
      a.delivery.id,
    ]);
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        req(
          'POST',
          `/deliveries/${a.delivery.id}/confirm-code`,
          a.customer.token,
          {
            code: WRONG,
          },
        ),
      ),
    );
    for (const r of results) expect([400, 403]).toContain(r.status);
    const st = await codeState(a.delivery.id);
    expect(st.deliveryCodeAttempts).toBe(5); // exactly budget, no overshoot
    expect(st.deliveryCode).toBeNull();
    expect(st.deliveryCodeLockedAt).toBeTruthy();
  });

  it('R3b: concurrent confirms on an expired code never restore the budget', async () => {
    const a = await handoverJob();
    await db(
      `UPDATE deliveries SET "deliveryCodeAttempts" = 4,
         "deliveryCodeExpiresAt" = now() - interval '1 hour' WHERE id = $1`,
      [a.delivery.id],
    );
    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        req(
          'POST',
          `/deliveries/${a.delivery.id}/confirm-code`,
          a.customer.token,
          {
            code: WRONG,
          },
        ),
      ),
    );
    for (const r of results) expect(r.status).toBeLessThan(500);
    const st = await codeState(a.delivery.id);
    // Budget preserved: 4 (re-issued, no guess counted yet) or 5
    // (a racing guess landed on the fresh code and locked it).
    // Never 0..3 — expiry/re-issue must not hand back attempts.
    expect([4, 5]).toContain(st.deliveryCodeAttempts);
    if (st.deliveryCodeAttempts === 5) {
      expect(st.deliveryCodeLockedAt).toBeTruthy();
      expect(st.deliveryCode).toBeNull();
    } else {
      expect(st.deliveryCode).toBeTruthy();
    }
  });
});

describe('stage5 live notes — salon pool + table seats', () => {
  it('N1: typed/other-resource/waitlist rows do not close salon chairs; unassigned does', async () => {
    const { vendorId, categoryId, ownerTok } = await freshVendor(
      'home-services',
      'صالون إثبات المسبح',
    );
    const chair = await req('POST', `/resources/vendor/${vendorId}`, ownerTok, {
      categoryId,
      type: 'salon',
      nameAr: 'كرسي إثبات',
      pricePerUnit: 50,
      maxBookingsPerHalfHour: 1,
      maxBookingsPerHour: 1,
      workingHours: { from: '08:00', to: '22:00', slotMinutes: 30 },
    });
    expect([200, 201]).toContain(chair.status);
    const other = await freshUser();
    const date = datePlus(10);
    let seq = 0;
    const seedBooking = async (
      resourceId: string | null,
      resourceType: string | null,
      onDate: string,
    ) => {
      await db(
        `INSERT INTO bookings ("bookingNumber", "userId", "resourceId",
           "resourceType", "vendorId", date, "startTime", "endTime",
           "hoursCount", "durationMinutes", "totalPrice", status,
           "paymentMethod", "paymentStatus")
         VALUES ($1, $2, $3, $4, $5, $6, '10:00', '11:00', 1, 60, 50,
           'confirmed', 'instapay', 'paid')`,
        [
          `S5POOL-${Date.now()}-${seq++}`,
          other.id,
          resourceId,
          resourceType,
          vendorId,
          onDate,
        ],
      );
    };
    // Legacy-shaped synthetic rows at this vendor, same slot:
    // typed no-resource lesson + doctor-resource booking + a
    // notified waitlist hold on the doctor resource.
    const docRows = await db<{ id: string }>(
      `INSERT INTO bookable_resources (id, "vendorId", "categoryId", type,
         "nameAr", "pricePerUnit", "workingHours")
       VALUES (gen_random_uuid(), $1, $2, 'doctor', 'طبيب إثبات قديم', 100,
         '{"from":"08:00","to":"22:00","slotMinutes":60}'::jsonb)
       RETURNING id`,
      [vendorId, categoryId],
    );
    const doctorId = must(docRows[0], 'doctor resource').id;
    await seedBooking(null, 'lesson', date);
    await seedBooking(doctorId, 'doctor', date);
    await db(
      `INSERT INTO booking_waitlist ("userId", "vendorId", "resourceId",
         date, "startTime", "durationMinutes", status, "notifiedAt")
       VALUES ($1, $2, $3, $4, '10:00', 60, 'notified', now())`,
      [other.id, vendorId, doctorId, date],
    );
    const avail = await req(
      'GET',
      `/resources/${chair.body.id}/availability?date=${date}`,
    );
    expect(avail.status).toBe(200);
    expect(avail.body.hourFull['10']).toBe(false);
    // And the chair is really bookable at that slot.
    const customer = await freshUser();
    const booked = await req('POST', '/bookings', customer.token, {
      resourceId: chair.body.id,
      date,
      startTime: '10:00',
      durationMinutes: 60,
      paymentMethod: 'instapay',
    });
    expect([200, 201]).toContain(booked.status);

    // Control: an unassigned untyped service booking DOES close
    // the pool (documented ambiguity — it is salon-shaped work).
    const date2 = datePlus(11);
    await seedBooking(null, null, date2);
    const avail2 = await req(
      'GET',
      `/resources/${chair.body.id}/availability?date=${date2}`,
    );
    expect(avail2.status).toBe(200);
    expect(avail2.body.hourFull['10']).toBe(true);
    const customer2 = await freshUser();
    const refused = await req('POST', '/bookings', customer2.token, {
      resourceId: chair.body.id,
      date: date2,
      startTime: '10:00',
      durationMinutes: 60,
      paymentMethod: 'instapay',
    });
    expect(refused.status).toBe(409);
  });

  it('N3: table reschedule with guests>seats refuses 409, slot untouched', async () => {
    const { vendorId, categoryId, ownerTok } = await freshVendor(
      'restaurants',
      'مطعم إثبات الطاولة',
    );
    const table = await req('POST', `/resources/vendor/${vendorId}`, ownerTok, {
      categoryId,
      type: 'table',
      nameAr: 'طاولة إثبات',
      pricePerUnit: 0,
      seats: 8,
      depositAmount: 100,
      workingHours: { from: '10:00', to: '23:00', slotMinutes: 60 },
    });
    expect([200, 201]).toContain(table.status);
    const customer = await freshUser();
    const date = datePlus(12);
    const bk = await req('POST', '/bookings', customer.token, {
      resourceId: table.body.id,
      date,
      startTime: '19:00',
      hoursCount: 1,
      guests: 6,
      paymentMethod: 'instapay',
    });
    expect([200, 201]).toContain(bk.status);
    // Vendor shrinks the table below the party size.
    const shrink = await req('PATCH', `/resources/${table.body.id}`, ownerTok, {
      seats: 4,
    });
    expect([200, 201]).toContain(shrink.status);
    const move = await req(
      'POST',
      `/bookings/${bk.body.id}/reschedule`,
      ownerTok,
      { date: datePlus(13), startTime: '19:00' },
    );
    expect(move.status).toBe(409);
    expect(String(move.body.message ?? '')).toContain('سعة الطاولة');
    const admin = await ownerToken();
    const got = await req('GET', `/bookings/${bk.body.id}`, admin);
    expect(got.status).toBe(200);
    expect(String(got.body.date).slice(0, 10)).toBe(date);
    // Control: a party that fits reschedules fine.
    const customer2 = await freshUser();
    const bk2 = await req('POST', '/bookings', customer2.token, {
      resourceId: table.body.id,
      date,
      startTime: '20:00',
      hoursCount: 1,
      guests: 3,
      paymentMethod: 'instapay',
    });
    expect([200, 201]).toContain(bk2.status);
    const move2 = await req(
      'POST',
      `/bookings/${bk2.body.id}/reschedule`,
      ownerTok,
      { date: datePlus(13), startTime: '20:00' },
    );
    expect([200, 201]).toContain(move2.status);
  });
});
