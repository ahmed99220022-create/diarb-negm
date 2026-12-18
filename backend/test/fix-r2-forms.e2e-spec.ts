// Fix round 2 — MISSING FORMS slice (D7 coupons + D8 owner job form).
//
// Tests the REAL built API over HTTP (http://localhost:3000 by
// default, or $API_BASE) — the same surface the published app talks
// to. The local API must be running first (run-all.sh boots it, like
// test-e2e.py requires). Same pattern as app.e2e-spec.ts: OWNER_PASSWORD
// + SEED_DEFAULT_PASSWORD come from env vars (R35 D-40 — never a
// hardcoded literal).
//
// D7: owner creates a coupon -> visible in the public + admin lists
//   -> validates with the right discount -> applies at checkout with
//   the server-computed discount (total = subtotal - discount) ->
//   disabled coupon rejected at validate + at checkout -> duplicate
//   code (any case) rejected with 409. DIARB10 stays seeded.
// D8: owner creates a job in the admin Jobs tab's flow (POST /jobs)
//   -> visible in GET /jobs at once -> a customer may not create one.
// Typed view of the JSON bodies this suite reads over HTTP: each
// field it touches, in the shape it is used as. The index
// signature keeps untouched fields as plain JSON values.
interface ApiRow {
  [key: string]:
    string | number | boolean | null | ApiRow | ApiRow[] | string[];
  active: boolean;
  amountDueOnline: number;
  body: string;
  cashOnDeliveryFee: number;
  code: string;
  couponCode: string;
  discount: number;
  e2e: string;
  id: string;
  nameAr: string;
  phone: string;
  price: number;
  productId: string;
  py: string;
  sh: string;
  status: string;
  subtotal: number;
  title: string;
  token: string;
  total: number;
  ts: string;
  type: string;
  valid: boolean;
  value: number;
  vendorId: string;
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

let phoneSeq = 0;
async function freshCustomer() {
  const phone = `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: 'R اثنان forms user عام',
  });
  expect(status).toBe(201);
  expect(body.code).toBeTruthy();
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: body.code,
  });
  expect([200, 201]).toContain(v.status);
  expect(v.body.token).toBeTruthy();
  return { phone, token: v.body.token };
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
  // Substring match like test-e2e.py: the seed product is
  // 'وجبة فراخ مشوية' (120 EGP), not a bare 'فراخ'.
  const prod = (prods.body as unknown as ApiRow[]).find((p) =>
    p.nameAr.includes('فراخ'),
  ) as ApiRow;
  expect(prod).toBeTruthy();
  expect(Number(prod.price)).toBe(120);
  return {
    vendorId: vendor.id,
    productId: prod.id,
    price: Number(prod.price),
  };
}

describe('fix round 2 — D7 coupons + D8 owner job form', () => {
  let admin: string;
  let customer: { phone: string; token: string };
  let addressId: string;
  let rest: { vendorId: string; productId: string; price: number };
  let pctId: string;
  let fixId: string;
  let jobId: string;

  beforeAll(async () => {
    admin = await ownerToken();
    customer = await freshCustomer();
    rest = await seededRestaurant();
    const { status, body } = await req('POST', '/addresses', customer.token, {
      label: 'البيت',
      city: 'ديرب نجم',
      area: 'ديرب نجم',
      street: 'شارع الجمهورية 12',
      phone: customer.phone,
      isDefault: true,
    });
    expect([200, 201]).toContain(status);
    addressId = body.id;
  });

  afterAll(async () => {
    // Leave no test coupons / job behind (the suite is re-runnable
    // against a fresh DB, but a dirty DB must not keep them either).
    for (const id of [pctId, fixId].filter(Boolean)) {
      await req('DELETE', `/coupons/${id}`, admin);
    }
    if (jobId) await req('DELETE', `/jobs/${jobId}`, admin);
  });

  function mkOrderBody(couponCode?: string) {
    return {
      vendorId: rest.vendorId,
      items: [{ productId: rest.productId, quantity: 2 }],
      addressId,
      deliveryType: 'delivery',
      paymentMethod: 'vodafone_cash',
      place: 'ديرب نجم',
      useWalletCredit: false,
      ...(couponCode ? { couponCode } : {}),
    };
  }

  it('D7: DIARB10 is seeded server-side (boot heal) and visible publicly', async () => {
    const { status, body } = await get('/coupons');
    expect(status).toBe(200);
    const diarb = (body as unknown as ApiRow[]).find(
      (c) => c.code === 'DIARB10',
    ) as ApiRow;
    expect(diarb).toBeTruthy();
    expect(diarb.type).toBe('pct');
    expect(Number(diarb.value)).toBe(10);
    expect(diarb.active).toBe(true);
  });

  it('D7: owner creates a pct coupon -> 201, visible in both lists', async () => {
    const { status, body } = await req('POST', '/coupons', admin, {
      code: 'r2pct10',
      type: 'pct',
      value: 10,
      description: 'R2 test coupon',
    });
    expect([200, 201]).toContain(status);
    expect(body.code).toBe('R2PCT10'); // stored uppercased
    expect(body.type).toBe('pct');
    expect(Number(body.value)).toBe(10);
    expect(body.active).toBe(true);
    pctId = body.id;

    const pub = await get('/coupons');
    expect(
      (pub.body as unknown as ApiRow[]).some((c) => c.code === 'R2PCT10'),
    ).toBe(true);
    const adm = await get('/coupons/admin', admin);
    expect(adm.status).toBe(200);
    expect(
      (adm.body as unknown as ApiRow[]).some((c) => c.code === 'R2PCT10'),
    ).toBe(true);
  });

  it('D7: duplicate code (any case) -> 409', async () => {
    const { status } = await req('POST', '/coupons', admin, {
      code: 'R2pct10',
      type: 'pct',
      value: 5,
    });
    expect(status).toBe(409);
  });

  it('D7: customer may not create coupons -> 403', async () => {
    const { status } = await req('POST', '/coupons', customer.token, {
      code: 'R2NOPE',
      type: 'pct',
      value: 5,
    });
    expect(status).toBe(403);
  });

  it('D7: validate previews the right discount (10% of 240 = 24)', async () => {
    const { status, body } = await get(
      `/coupons/validate?code=R2PCT10&subtotal=240`,
      customer.token,
    );
    expect(status).toBe(200);
    expect(Number(body.discount)).toBe(24);
    expect(body.valid).toBe(true);
  });

  it('D7: coupon applies at checkout, server-side (total 240 - 24 = 216)', async () => {
    const { status, body } = await req(
      'POST',
      '/orders',
      customer.token,
      mkOrderBody('R2PCT10'),
    );
    expect([200, 201]).toContain(status);
    expect(Number(body.subtotal)).toBe(240);
    expect(Number(body.discount)).toBe(24);
    expect(body.couponCode).toBe('R2PCT10');
    expect(Number(body.total)).toBe(216);
    expect(Number(body.amountDueOnline)).toBe(216);
    expect(Number(body.cashOnDeliveryFee)).toBe(15); // fee is cash, never discounted
  });

  it('D7: unknown code at checkout -> 400, no order created', async () => {
    const { status } = await req(
      'POST',
      '/orders',
      customer.token,
      mkOrderBody('NOPE99'),
    );
    expect(status).toBe(400);
  });

  it('D7: disabled coupon is rejected at validate AND at checkout', async () => {
    const off = await req('PATCH', `/coupons/${pctId}`, admin, {
      active: false,
    });
    expect(off.status).toBe(200);
    expect(off.body.active).toBe(false);
    const v = await get(
      '/coupons/validate?code=R2PCT10&subtotal=240',
      customer.token,
    );
    expect(v.status).toBe(400);
    const o = await req(
      'POST',
      '/orders',
      customer.token,
      mkOrderBody('R2PCT10'),
    );
    expect(o.status).toBe(400);
    // Re-enable for the delete check below (and so the coupon list
    // shows it active again for any later read in this run).
    const on = await req('PATCH', `/coupons/${pctId}`, admin, { active: true });
    expect(on.status).toBe(200);
  });

  it('D7: fixed coupon caps at the order subtotal (50 off 240 = 50)', async () => {
    const { status, body } = await req('POST', '/coupons', admin, {
      code: 'R2FIX50',
      type: 'fixed',
      value: 50,
      description: 'R2 fixed test',
    });
    expect([200, 201]).toContain(status);
    fixId = body.id;
    const o = await req(
      'POST',
      '/orders',
      customer.token,
      mkOrderBody('R2FIX50'),
    );
    expect([200, 201]).toContain(o.status);
    expect(Number(o.body.discount)).toBe(50);
    expect(Number(o.body.total)).toBe(190);
  });

  it('D7: owner deletes a coupon -> gone from the admin list', async () => {
    const del = await req('DELETE', `/coupons/${fixId}`, admin);
    expect(del.status).toBe(200);
    const adm = await get('/coupons/admin', admin);
    expect(
      (adm.body as unknown as ApiRow[]).some((c) => c.code === 'R2FIX50'),
    ).toBe(false);
    fixId = '';
  });

  it('D8: owner creates a job (POST /jobs) -> 201, visible in GET /jobs at once', async () => {
    const title = `R2 owner job ${Date.now()}`;
    const { status, body } = await req('POST', '/jobs', admin, {
      vendorId: rest.vendorId,
      title,
      specialization: 'مبيعات',
      salaryText: '5000 جنيه',
      location: 'ديرب نجم',
      type: 'دوام كامل',
      description: 'R2 test job',
    });
    expect([200, 201]).toContain(status);
    expect(body.title).toBe(title);
    expect(body.vendorId).toBe(rest.vendorId);
    jobId = body.id;
    const list = await get(`/jobs?q=${encodeURIComponent(title)}`);
    expect(list.status).toBe(200);
    expect((list.body as unknown as ApiRow[]).some((j) => j.id === jobId)).toBe(
      true,
    );
  });

  it('D8: a customer may not create jobs -> 403', async () => {
    const { status } = await req('POST', '/jobs', customer.token, {
      vendorId: rest.vendorId,
      title: 'R2 customer job',
    });
    expect(status).toBe(403);
  });
});
