// Finish-line DATA slice — data-integrity guards (orphan subscriptions,
// orphan bookings, duplicate package names, legacy 0-fee delivery tasks,
// 35-vs-50 order amounts).
//
// Real HTTP against $API_BASE (default http://localhost:3000).
// The local API must be running with a seeded DB (SEED=true), exactly
// like app.e2e-spec.ts. No seed/reset calls here: every test creates
// its own fresh customer / plan / orders, so it is safe to run alongside
// the other e2e specs.
// Typed view of the JSON bodies this suite reads over HTTP: each
// field it touches, in the shape it is used as. The index
// signature keeps untouched fields as plain JSON values.
interface ApiRow {
  [key: string]:
    string | number | boolean | null | ApiRow | ApiRow[] | string[];
  body: string;
  bookingNumber: string;
  cashOnDeliveryFee: number;
  code: string;
  deliveryFee: number;
  deliveryType: string;
  discount: number;
  e2e: string;
  fee: number;
  id: string;
  isPickup: boolean;
  items: ApiRow[];
  itemsAmount: number;
  nameAr: string;
  orderNumber: string;
  payableTotal: number;
  rows: ApiRow[];
  status: string;
  subtotal: number;
  token: string;
  total: number;
  ts: ApiRow;
  type: string;
  vendorId: string;
}
const BASE = process.env.API_BASE || 'http://localhost:3000';

async function get(path: string) {
  const res = await fetch(BASE + path);
  const body = (await res.json().catch(() => ({}))) as ApiRow;
  return { status: res.status, body };
}

async function getAuth(path: string, token: string) {
  const res = await fetch(BASE + path, {
    headers: { Authorization: `Bearer ${token}` },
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

async function seedLogin(phone: string, password: string): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password,
  });
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  return body.token;
}
const vendorToken = () => seedLogin('01000000001', seedPassword());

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

async function makeOrder(
  token: string,
  vendorId: string,
  productId: string,
  deliveryType: string,
) {
  const { status, body } = await req('POST', '/orders', token, {
    vendorId,
    items: [{ productId, quantity: 1 }],
    deliveryType,
    paymentMethod: 'cash_on_delivery',
    ...(deliveryType === 'delivery' ? { place: 'ديرب نجم' } : {}),
  });
  expect([200, 201]).toContain(status);
  expect(body.id).toBeTruthy();
  expect(body.orderNumber).toBeTruthy();
  return body;
}

async function poolTasks(owner: string) {
  const { status, body } = await req('GET', '/deliveries/pool', owner);
  expect(status).toBe(200);
  const list = Array.isArray(body) ? body : (body.items ?? body.rows ?? []);
  expect(Array.isArray(list)).toBe(true);
  return list as unknown as ApiRow[];
}

function tomorrowStr(): string {
  const d = new Date(Date.now() + 24 * 60 * 60 * 1000);
  return d.toISOString().slice(0, 10);
}

describe('Finish-line DATA — orphan rows, duplicate packages, fee-0 tasks, amounts', () => {
  it('orphan subscription: creating one for a vendor that does not exist 404s (never 201)', async () => {
    const admin = await ownerToken();
    const planName = `باقة اختبار DATA ${Date.now()}`;
    const created = await req('POST', '/subscriptions/plans', admin, {
      nameAr: planName,
      priceMonthly: 150,
    });
    expect([200, 201]).toContain(created.status);
    expect(created.body.id).toBeTruthy();
    const planId = created.body.id;
    // Unknown UUID vendor — the old code created the row (201).
    const ghost = await req(
      'POST',
      '/subscriptions/vendor/11111111-2222-3333-4444-555555555555',
      admin,
      { planId },
    );
    expect(ghost.status).toBe(404);
    // Non-UUID vendor id — also 404, never a row.
    const junk = await req(
      'POST',
      '/subscriptions/vendor/not-a-vendor',
      admin,
      { planId },
    );
    expect(junk.status).toBe(404);
    // And the plan list still holds exactly the one plan just created
    // under that name (no orphan subscription was smuggled in).
    // GET /subscriptions/plans is authed — the bare get() 401s.
    const plans = await getAuth('/subscriptions/plans', admin);
    expect(plans.status).toBe(200);
    const mine = (plans.body as unknown as ApiRow[]).filter(
      (p) => p.nameAr === planName,
    );
    expect(mine.length).toBe(1);
  }, 30000);

  it('duplicate package names: same name at another price 409s; rename onto a live name 409s', async () => {
    const admin = await ownerToken();
    const stamp = Date.now();
    const nameA = `باقة اختبار مكررة ${stamp}`;
    const first = await req('POST', '/subscriptions/plans', admin, {
      nameAr: nameA,
      priceMonthly: 300,
    });
    expect([200, 201]).toContain(first.status);
    expect(first.body.id).toBeTruthy();
    // Same name, different price — the live duplicate (0/300/500).
    const dupPrice = await req('POST', '/subscriptions/plans', admin, {
      nameAr: nameA,
      priceMonthly: 500,
    });
    expect(dupPrice.status).toBe(409);
    // Same name, same price — also a duplicate, not a second row.
    const dupSame = await req('POST', '/subscriptions/plans', admin, {
      nameAr: nameA,
      priceMonthly: 300,
    });
    expect(dupSame.status).toBe(409);
    // Same name with different casing/whitespace — still a duplicate.
    const dupCase = await req('POST', '/subscriptions/plans', admin, {
      nameAr: `  ${nameA}  `,
      priceMonthly: 0,
    });
    expect(dupCase.status).toBe(409);
    // A second, distinctly-named plan, then rename it onto the first.
    const nameB = `باقة اختبار أخرى ${stamp}`;
    const second = await req('POST', '/subscriptions/plans', admin, {
      nameAr: nameB,
      priceMonthly: 200,
    });
    expect([200, 201]).toContain(second.status);
    const rename = await req(
      'PATCH',
      `/subscriptions/plans/${second.body.id}`,
      admin,
      { nameAr: nameA },
    );
    expect(rename.status).toBe(409);
    // Renaming a plan onto its OWN name is fine (self-exclusion).
    const selfRename = await req(
      'PATCH',
      `/subscriptions/plans/${first.body.id}`,
      admin,
      { nameAr: nameA },
    );
    expect([200, 201]).toContain(selfRename.status);
  }, 30000);

  it('orphan booking: a resource booking is stamped with its vendorId', async () => {
    const customer = await freshCustomer();
    const vendors = await get('/vendors');
    expect(vendors.status).toBe(200);
    // The MAIN seed's field vendor (not the demo seed's «ملعب تجريبي»,
    // which only exists after POST /admin/seed-demo): «ملعب النجوم
    // الخماسي», 150/hr, working hours 09:00–23:00, Vodafone wallet set.
    const vendor = (vendors.body as unknown as ApiRow[]).find((v) =>
      v.nameAr.includes('ملعب النجوم'),
    ) as ApiRow;
    expect(vendor).toBeTruthy();
    const resources = await get(`/resources?vendorId=${vendor.id}`);
    expect(resources.status).toBe(200);
    const resource = (resources.body as unknown as ApiRow[]).find(
      (r) => r.type === 'field',
    ) as ApiRow;
    expect(resource).toBeTruthy();
    // 14:00 tomorrow: the seed's own bookings are dated today, so
    // tomorrow is free; working hours are 09:00–23:00.
    const created = await req('POST', '/bookings', customer.token, {
      resourceId: resource.id,
      date: tomorrowStr(),
      startTime: '14:00',
      hoursCount: 1,
      paymentMethod: 'vodafone_cash',
    });
    expect([200, 201]).toContain(created.status);
    expect(created.body.id).toBeTruthy();
    expect(created.body.bookingNumber).toBeTruthy();
    // The row itself carries its vendor now — no null-vendorId orphan.
    expect(created.body.vendorId).toBe(vendor.id);
    const read = await req(
      'GET',
      `/bookings/${created.body.id}`,
      customer.token,
    );
    expect(read.status).toBe(200);
    expect(read.body.vendorId).toBe(vendor.id);
  }, 30000);

  it('amounts: presentOrder carries payableTotal = total + cash fee and itemsAmount = subtotal', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const order = await makeOrder(
      customer.token,
      vendor.id,
      product.id,
      'delivery',
    );
    // Zone fee inside Diarb Negm is 15; the order is a delivery order.
    expect(Number(order.cashOnDeliveryFee ?? order.deliveryFee)).toBe(15);
    expect(Number(order.total)).toBeGreaterThan(0);
    // The canonical all-in payable — the same number the finance
    // report shows as the line amount (35-vs-50: total alone is 35,
    // the payable is 50).
    expect(Number(order.payableTotal)).toBe(Number(order.total) + 15);
    expect(Number(order.itemsAmount)).toBe(Number(order.subtotal));
    expect(Number(order.discount)).toBe(0);
    const vTok = await vendorToken();
    const conf = await req('PATCH', `/orders/${order.id}/status`, vTok, {
      status: 'confirmed',
    });
    expect([200, 201]).toContain(conf.status);
    const admin = await ownerToken();
    const tasks = await poolTasks(admin);
    const mine = tasks.filter((t) => t.orderNumber === order.orderNumber);
    expect(mine.length).toBe(1);
    expect(Number(mine[0].fee)).toBe(15);
    expect(mine[0].isPickup).toBe(false);
    expect(mine[0].deliveryType).toBe('delivery');
    expect(Number(mine[0].payableTotal)).toBe(Number(order.total) + 15);
    expect(mine[0].status).toBe('pending');
  }, 30000);

  it('legacy fee-0: the pool never contains a pickup task (isPickup rows are excluded)', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const vTok = await vendorToken();
    const admin = await ownerToken();
    // A pickup order creates no task at all (F17) — and no legacy
    // pickup row may leak into the pool either.
    const pickup = await makeOrder(
      customer.token,
      vendor.id,
      product.id,
      'pickup',
    );
    expect(Number(pickup.cashOnDeliveryFee ?? pickup.deliveryFee)).toBe(0);
    const conf = await req('PATCH', `/orders/${pickup.id}/status`, vTok, {
      status: 'confirmed',
    });
    expect([200, 201]).toContain(conf.status);
    const tasks = await poolTasks(admin);
    expect(
      tasks.filter((t) => t.orderNumber === pickup.orderNumber).length,
    ).toBe(0);
    expect(tasks.every((t) => t.isPickup !== true)).toBe(true);
    expect(tasks.every((t) => t.deliveryType !== 'pickup')).toBe(true);
  }, 30000);
});
