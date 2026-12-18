// Fix round 2 — COURIER + SUPPORT + AUTH slice (D3 + D4 + D10).
//
// Real HTTP against $API_BASE (default http://localhost:3000).
// The local API must be running with a seeded DB (SEED=true), exactly
// like app.e2e-spec.ts. Every test creates its own fresh customer /
// courier, so it is safe to run alongside the other e2e specs (the
// seed courier 01000000004 is only READ for the D10 phone-variant
// logins — his vehicle/coverage are never mutated here).
//
// D3 — PATCH /couriers/me (w3EditVehicle/w3SaveVehicle,
// w3EditCoverage/w3SaveCoverage) round-trips vehicle + coverage, and
// GET /couriers/me reads them back (what the profile card shows).
// The routing trap itself (view.page==='courier-setup' ignored by
// renderCourier) is a frontend-only fix, pinned by the static spec
// backend/src/fix-r2-courier-frontend.spec.ts.
// D4 — POST /tickets accepts the platform's own DN- order numbers
// (case-insensitive), keeps the legacy ORD- route, accepts BK- on the
// booking field, and still 400s garbage refs with a clear message.
// D10 — repeated admin reset -> login cycles with the returned temp
// password, plus phone-variant logins (spaces / +20 / 20 prefixes)
// after the login() normalisation fix.
// Typed view of the JSON bodies this suite reads over HTTP: each
// field it touches, in the shape it is used as. The index
// signature keeps untouched fields as plain JSON values.
interface ApiRow {
  [key: string]:
    string | number | boolean | null | ApiRow | ApiRow[] | string[];
  body: string;
  code: string;
  coverageAreas: string[];
  customer: string;
  e2e: string;
  id: string;
  mustChangePassword: boolean;
  nameAr: string;
  orderId: string;
  orderNumber: string;
  page: string;
  phone: string;
  spec: ApiRow;
  status: string;
  tempPassword: string;
  ticketNumber: string;
  token: string;
  ts: ApiRow;
  vehicleType: string;
}
const BASE = process.env.API_BASE || 'http://localhost:3000';

async function get(path: string, token?: string) {
  const res = await fetch(BASE + path, {
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  });
  const body = (await res.json().catch(() => ({}))) as ApiRow;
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
  const body = (await res.json().catch(() => ({}))) as ApiRow;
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

let phoneSeq = 0;
async function freshCustomer() {
  const phone = `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: 'R واحد واحد test user عام',
  });
  expect(status).toBe(201);
  expect(body.code).toBeTruthy();
  expect(body.id).toBeTruthy();
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: body.code,
  });
  expect([200, 201]).toContain(v.status);
  expect(v.body.token).toBeTruthy();
  return { id: body.id, token: v.body.token, phone };
}

async function seededRestaurant() {
  const vendors = await get('/vendors');
  expect(vendors.status).toBe(200);
  const vendor = (vendors.body as unknown as ApiRow[]).find((v) =>
    v.nameAr.includes('الشيف'),
  ) as ApiRow;
  expect(vendor).toBeTruthy();
  const prods = await get(`/vendors/${vendor.id}/products`);
  expect(prods.status).toBe(200);
  const product = (prods.body as unknown as ApiRow[]).find((p) =>
    p.nameAr.includes('فراخ'),
  ) as ApiRow;
  expect(product).toBeTruthy();
  return { vendor, product };
}

async function makeOrder(token: string, vendorId: string, productId: string) {
  const { status, body } = await req('POST', '/orders', token, {
    vendorId,
    items: [{ productId, quantity: 1 }],
    deliveryType: 'delivery',
    paymentMethod: 'cash_on_delivery',
    place: 'ديرب نجم',
  });
  expect([200, 201]).toContain(status);
  expect(body.id).toBeTruthy();
  expect(body.orderNumber).toBeTruthy();
  expect(String(body.orderNumber)).toMatch(/^DN-/);
  return body;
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
  expect(body.id).toBeTruthy();
  const ap = await req('PATCH', `/couriers/${body.id}/approve`, admin, {});
  expect([200, 201]).toContain(ap.status);
  return { ...customer, courierId: body.id };
}

describe('Fix round 2 — D4 support-ticket order/booking refs', () => {
  it('D4(a): a ticket links the platform DN- order number', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const order = await makeOrder(customer.token, vendor.id, product.id);
    const { status, body } = await req('POST', '/tickets', customer.token, {
      type: 'order_issue',
      orderNumber: order.orderNumber,
      subject: 'D4 probe — DN- link',
      description: 'linking my DN- order',
      priority: 'medium',
    });
    expect([200, 201]).toContain(status);
    expect(String(body.ticketNumber || '')).toMatch(/^TK-/);
    expect(body.orderId).toBe(order.id);
  }, 30000);

  it('D4(b): a lower-case dn- number links too', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const order = await makeOrder(customer.token, vendor.id, product.id);
    const { status, body } = await req('POST', '/tickets', customer.token, {
      type: 'order_issue',
      orderNumber: String(order.orderNumber).toLowerCase(),
      subject: 'D4 probe — lowercase dn-',
      description: 'lower-case DN- link',
      priority: 'medium',
    });
    expect([200, 201]).toContain(status);
    expect(body.orderId).toBe(order.id);
  }, 30000);

  it('D4(c): a legacy ORD- code still reaches lookup (404, not 400)', async () => {
    const customer = await freshCustomer();
    const { status, body } = await req('POST', '/tickets', customer.token, {
      type: 'order_issue',
      orderNumber: 'ORD-899',
      subject: 'D4 probe — legacy ORD-',
      description: 'legacy code path',
      priority: 'medium',
    });
    expect(status).toBe(404);
    expect(JSON.stringify(body)).toMatch(/غير موجود/); // R4-D502: Arabic NotFound contract
  }, 30000);

  it('D4(d): a nonexistent DN- number is a clear 404', async () => {
    const customer = await freshCustomer();
    const { status, body } = await req('POST', '/tickets', customer.token, {
      type: 'order_issue',
      orderNumber: 'DN-XXXXNOTEXIST',
      subject: 'D4 probe — missing DN-',
      description: 'missing order',
      priority: 'medium',
    });
    expect(status).toBe(404);
    expect(JSON.stringify(body)).toMatch(/DN-XXXXNOTEXIST/);
  }, 30000);

  it('D4(e): garbage order refs still 400 with a clear DN- message', async () => {
    const customer = await freshCustomer();
    const { status, body } = await req('POST', '/tickets', customer.token, {
      type: 'order_issue',
      orderNumber: 'HELLO-WORLD',
      subject: 'D4 probe — garbage ref',
      description: 'garbage ref',
      priority: 'medium',
    });
    expect(status).toBe(400);
    expect(JSON.stringify(body)).toMatch(/DN-/);
  }, 30000);

  it('D4(f): BK- on the booking field reaches lookup (404), garbage 400s', async () => {
    const customer = await freshCustomer();
    const missing = await req('POST', '/tickets', customer.token, {
      type: 'booking_issue',
      bookingCode: 'BK-XXXXNOTEXIST',
      subject: 'D4 probe — missing BK-',
      description: 'missing booking',
      priority: 'medium',
    });
    expect(missing.status).toBe(404);
    expect(JSON.stringify(missing.body)).toMatch(/BK-XXXXNOTEXIST/);
    const garbage = await req('POST', '/tickets', customer.token, {
      type: 'booking_issue',
      bookingCode: 'HELLO-WORLD',
      subject: 'D4 probe — garbage booking ref',
      description: 'garbage ref',
      priority: 'medium',
    });
    expect(garbage.status).toBe(400);
    expect(JSON.stringify(garbage.body)).toMatch(/BK-/);
  }, 30000);
});

describe('Fix round 2 — D3 courier vehicle/coverage save round-trip', () => {
  it('D3(a): PATCH /couriers/me saves vehicle + coverage; GET reads them back', async () => {
    const courier = await freshCourier();
    const before = await get('/couriers/me', courier.token);
    expect(before.status).toBe(200);
    expect(before.body.vehicleType).toBe('motorcycle');
    expect(before.body.coverageAreas).toEqual(['ديرب نجم']);
    const saved = await req('PATCH', '/couriers/me', courier.token, {
      vehicleType: 'car',
      coverageAreas: ['صفط زريق', 'بهنيا'],
    });
    expect([200, 201]).toContain(saved.status);
    expect(saved.body.vehicleType).toBe('car');
    expect(saved.body.coverageAreas).toEqual(['صفط زريق', 'بهنيا']);
    // The profile card reads GET /couriers/me — it must show the saved
    // values immediately, never «—» after a save.
    const after = await get('/couriers/me', courier.token);
    expect(after.status).toBe(200);
    expect(after.body.vehicleType).toBe('car');
    expect(after.body.coverageAreas).toEqual(['صفط زريق', 'بهنيا']);
  }, 30000);

  it('D3(b): vehicle-only and coverage-only saves do not wipe the other field', async () => {
    const courier = await freshCourier();
    const v = await req('PATCH', '/couriers/me', courier.token, {
      vehicleType: 'bicycle',
    });
    expect([200, 201]).toContain(v.status);
    expect(v.body.vehicleType).toBe('bicycle');
    expect(v.body.coverageAreas).toEqual(['ديرب نجم']);
    const c = await req('PATCH', '/couriers/me', courier.token, {
      coverageAreas: ['عزبة النور'],
    });
    expect([200, 201]).toContain(c.status);
    expect(c.body.coverageAreas).toEqual(['عزبة النور']);
    expect(c.body.vehicleType).toBe('bicycle');
  }, 30000);

  it('D3(c): an unsupported vehicle type is a clear 400', async () => {
    const courier = await freshCourier();
    const { status, body } = await req('PATCH', '/couriers/me', courier.token, {
      vehicleType: 'spaceship',
    });
    expect(status).toBe(400);
    expect(JSON.stringify(body)).toMatch(
      /نوع المركبة غير مدعوم — اختر واحدًا من:/,
    );
  }, 30000);
});

describe('Fix round 2 — D10 temp-password reset/login cycles', () => {
  it('D10(a): 12 consecutive admin reset -> login cycles all succeed', async () => {
    const admin = await ownerToken();
    const customer = await freshCustomer();
    let ok = 0;
    for (let i = 0; i < 12; i++) {
      const reset = await req(
        'POST',
        `/admin/users/${customer.id}/reset-password`,
        admin,
        {},
      );
      expect([200, 201]).toContain(reset.status);
      const temp = reset.body.tempPassword;
      expect(typeof temp).toBe('string');
      expect(temp.length).toBeGreaterThan(0);
      const login = await req('POST', '/auth/login', undefined, {
        phone: customer.phone,
        password: temp,
      });
      expect([200, 201]).toContain(login.status);
      expect(login.body.token).toBeTruthy();
      expect(login.body.mustChangePassword).toBe(true);
      ok++;
    }
    expect(ok).toBe(12);
  }, 120000);

  it('D10(b): phone logins match however the number is typed', async () => {
    // The seed courier is verified and has a stable password, so the
    // only variable here is the phone spelling.
    const variants = [
      '01000000004',
      '+201000000004',
      '201000000004',
      '0100 000 0004',
      '0100-000-0004',
    ];
    for (const phone of variants) {
      const { status, body } = await req('POST', '/auth/login', undefined, {
        phone,
        password: seedPassword(),
      });
      expect([200, 201]).toContain(status);
      expect(body.token).toBeTruthy();
    }
  }, 60000);

  it('D10(c): a wrong temp password still 401s (no silent accept)', async () => {
    const customer = await freshCustomer();
    const { status } = await req('POST', '/auth/login', undefined, {
      phone: customer.phone,
      password: 'Diarb-Temp-0000',
    });
    expect(status).toBe(401);
  }, 30000);
});
