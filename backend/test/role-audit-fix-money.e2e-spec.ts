// Role-audit fix round — MONEY & DATA slice (F17, F18).
//
// Real HTTP against $API_BASE (default http://localhost:3000).
// The local API must be running with a seeded DB (SEED=true), exactly
// like app.e2e-spec.ts. No seed/reset calls here: every test creates
// its own fresh customer + orders, so it is safe to run alongside the
// other e2e specs.
//
// F17 — a confirmed delivery order creates a courier-pool task carrying
// the zone fee (15 EGP inside Diarb Negm) at creation; a confirmed
// pickup order creates NO task at all (it used to create a 0-fee task,
// which is where the audit's seven 0-fee pool tasks came from).
// F18 — a refund request stays listed (with its order-number snapshot
// and orderDeleted=true) after its order is hard-deleted by the owner.
const BASE = process.env.API_BASE || 'http://localhost:3000';

async function get(path: string) {
  const res = await fetch(BASE + path);
  const body = await res.json().catch(() => ({}));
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
  const body = await res.json().catch(() => ({}));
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
  return body.token as string;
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
  return { id: body.id as string, token: v.body.token as string, phone };
}

async function seedLogin(phone: string, password: string): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password,
  });
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  return body.token as string;
}
const vendorToken = () => seedLogin('01000000001', seedPassword());

async function seededRestaurant() {
  const vendors = await get('/vendors');
  expect(vendors.status).toBe(200);
  const vendor = (vendors.body as any[]).find((v) =>
    (v.nameAr as string).includes('الشيف'),
  );
  expect(vendor).toBeTruthy();
  const prods = await get(`/vendors/${vendor.id}/products`);
  expect(prods.status).toBe(200);
  const product = (prods.body as any[]).find((p) => p.nameAr.includes('فراخ'));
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
  return list as any[];
}

describe('Role-audit fix round — F17 delivery fee / F18 refund survival', () => {
  it('F17(a): confirming a COD delivery order creates a pool task with fee 15', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const vTok = await vendorToken();
    const admin = await ownerToken();
    const order = await makeOrder(
      customer.token,
      vendor.id,
      product.id,
      'delivery',
    );
    // The zone fee is quoted at order creation (15 inside Diarb Negm).
    expect(Number(order.cashOnDeliveryFee ?? order.deliveryFee)).toBe(15);
    const conf = await req('PATCH', `/orders/${order.id}/status`, vTok, {
      status: 'confirmed',
    });
    expect([200, 201]).toContain(conf.status);
    const tasks = await poolTasks(admin);
    const mine = tasks.filter((t) => t.orderNumber === order.orderNumber);
    expect(mine.length).toBe(1);
    expect(Number(mine[0].fee)).toBe(15);
    expect(mine[0].status).toBe('pending');
  }, 30000);

  it('F17(b): confirming a COD pickup order creates NO delivery task', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const vTok = await vendorToken();
    const admin = await ownerToken();
    const order = await makeOrder(
      customer.token,
      vendor.id,
      product.id,
      'pickup',
    );
    expect(Number(order.cashOnDeliveryFee ?? order.deliveryFee)).toBe(0);
    const conf = await req('PATCH', `/orders/${order.id}/status`, vTok, {
      status: 'confirmed',
    });
    expect([200, 201]).toContain(conf.status);
    const tasks = await poolTasks(admin);
    const mine = tasks.filter((t) => t.orderNumber === order.orderNumber);
    expect(mine.length).toBe(0);
  }, 30000);

  it('F18: a refund stays listed (snapshot number + orderDeleted) after its order is deleted', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const admin = await ownerToken();
    const order = await makeOrder(
      customer.token,
      vendor.id,
      product.id,
      'delivery',
    );
    // Cancelling an unpaid COD order auto-creates a rejected 0-amount
    // refund request linked to it.
    const cancel = await req(
      'POST',
      `/orders/${order.id}/cancel`,
      customer.token,
      { reason: 'F18 regression probe' },
    );
    expect([200, 201]).toContain(cancel.status);
    const mineBefore = await req('GET', '/refunds/mine', customer.token);
    expect(mineBefore.status).toBe(200);
    const mineList = Array.isArray(mineBefore.body)
      ? mineBefore.body
      : (mineBefore.body.items ?? []);
    const rf = mineList.find((r: any) => r.orderId === order.id);
    expect(rf).toBeTruthy();
    expect(rf.orderNumber).toBe(order.orderNumber);
    expect(rf.orderDeleted).toBe(false);
    // The owner hard-deletes the order (the audit's case: the refund
    // used to vanish with it).
    const del = await req('DELETE', `/orders/${order.id}`, admin);
    expect([200, 201]).toContain(del.status);
    const all = await req('GET', '/refunds', admin);
    expect(all.status).toBe(200);
    const allList = Array.isArray(all.body) ? all.body : (all.body.items ?? []);
    const kept = allList.find((r: any) => r.requestNumber === rf.requestNumber);
    expect(kept).toBeTruthy();
    expect(kept.orderNumber).toBe(order.orderNumber);
    expect(kept.orderDeleted).toBe(true);
    // The customer still sees it in their own list too.
    const mineAfter = await req('GET', '/refunds/mine', customer.token);
    expect(mineAfter.status).toBe(200);
    const mineAfterList = Array.isArray(mineAfter.body)
      ? mineAfter.body
      : (mineAfter.body.items ?? []);
    expect(
      mineAfterList.some((r: any) => r.requestNumber === rf.requestNumber),
    ).toBe(true);
  }, 30000);
});
