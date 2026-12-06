// Diarb Negm backend e2e smoke spec (jest).
//
// Tests the REAL built API over HTTP (http://localhost:3000 by
// default, or $API_BASE) — the same surface the published app talks
// to. The local API must be running first (bash run-local-e2e.sh
// starts it, exactly like test-e2e.py requires).
//
// Why HTTP and not an in-process AppModule boot: the old spec booted
// the app in-process, but @nestjs/typeorm v11 ships ESM-only and
// jest 30 + ts-jest (CJS) cannot load it — the suite failed at the
// import before running a single test. Booting in-process adds no
// coverage here: the deep e2e suite is test-e2e.py (200+ real-HTTP
// checks); this spec is the fast public-surface smoke test.
const BASE = process.env.API_BASE || 'http://localhost:3000';

async function get(path: string) {
  const res = await fetch(BASE + path);
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

async function req(method: string, path: string, token?: string, payload?: unknown) {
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

// R35 (D-40) — the seed fallback is gone: OWNER_PASSWORD must be set
// (same value the backend was started with); fail fast instead of
// guessing a published password.
async function ownerToken(): Promise<string> {
  const ownerPassword = process.env.OWNER_PASSWORD;
  if (!ownerPassword) throw new Error('OWNER_PASSWORD env var is required (R35 D-40)');
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone: '01000000000',
    password: ownerPassword,
  });
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  return body.token as string;
}

// R35 (D-40) — every non-owner seed account shares SEED_DEFAULT_PASSWORD.
function seedPassword(): string {
  const pw = process.env.SEED_DEFAULT_PASSWORD;
  if (!pw) throw new Error('SEED_DEFAULT_PASSWORD env var is required (R35 D-40)');
  return pw;
}

let phoneSeq = 0;
async function freshCustomer() {
  // Unique 11-digit phone per run (ms clock + sequence, no collisions
  // across re-runs on the same DB).
  const phone = `010${String(Date.now()).slice(-8)}${phoneSeq++}`;
  // R35 D-01/D-69: register returns an activation code, NO token, and the
  // name must be 4 parts — verify the phone, then use the verify token.
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone, password: 'TestPass2026!', fullName: 'R11 test user عام',
  });
  expect(status).toBe(201);
  expect(body.code).toBeTruthy();
  expect(body.id).toBeTruthy();
  const v = await req('POST', '/auth/verify-phone', undefined, { phone, code: body.code });
  expect([200, 201]).toContain(v.status);
  expect(v.body.token).toBeTruthy();
  return { id: body.id as string, token: v.body.token as string };
}

async function seededServiceProduct() {
  // Mirror test-e2e.py R8: vendor «أبو يوسف — كهرباء وصيانة» + its
  // product «محمود السباك». Fix round 12: that product's kind is
  // 'service' in the seed (and healed on the live DB by the boot
  // backfill) — match by vendor + name, not by kind.
  const vendors = await get('/vendors');
  expect(vendors.status).toBe(200);
  const vendor = (vendors.body as any[]).find((v) => (v.nameAr as string).includes('أبو يوسف'));
  expect(vendor).toBeTruthy();
  const prods = await get(`/vendors/${vendor.id}/products`);
  expect(prods.status).toBe(200);
  const prod = (prods.body as any[]).find((p) => p.nameAr === 'محمود السباك');
  expect(prod).toBeTruthy();
  // R35 (D-48) — the seeded demo vendor has NO registered payment
  // details (the old phone-derived heal is gone), so a service booking
  // with vodafone_cash 400s ("Vendor does not offer this payment
  // method"). Register the vendor's own Vodafone wallet first, as the
  // vendor owner: demo catalog businesses belong to the documented
  // demo owners 01000000010/11/12 (seed.ts header), whose password is
  // the env seed password (R35 D-40 — never a hardcoded literal).
  // This is the test acting as the owner registering an explicit
  // detail — not the seed inventing one.
  await registerServiceVendorWallet(vendor.id as string);
  return { vendorId: vendor.id as string, productId: prod.id as string };
}

async function registerServiceVendorWallet(vendorId: string) {
  for (const phone of ['01000000010', '01000000011', '01000000012']) {
    const { status, body } = await req('POST', '/auth/login', undefined, { phone, password: seedPassword() });
    if (status !== 200 && status !== 201) continue;
    const pd = await req('PATCH', `/vendors/${vendorId}/payment-details`, body.token, {
      paymentDetails: { wallets: { vodafone: '01001234567' } },
    });
    if (pd.status === 200) return;
  }
  throw new Error('could not register a wallet for the service vendor');
}

function tomorrow(): string {
  return new Date(Date.now() + 86400000).toISOString().slice(0, 10);
}

async function createServiceBooking(token: string, vendorId: string, productId: string) {
  const { status, body } = await req('POST', '/bookings/service', token, {
    vendorId, productId, date: tomorrow(), timeSlot: 'morning',
    paymentMethod: 'vodafone_cash', notes: 'R11 regression probe',
  });
  expect(status).toBe(201);
  expect(body.id).toBeTruthy();
  return body.id as string;
}

describe('Diarb Negm API (e2e smoke)', () => {
  it('API is up (start it with: bash run-local-e2e.sh)', async () => {
    const { status, body } = await get('/health');
    expect(status).toBe(200);
    expect(body.status).toBe('ok');
    expect(body.db).toBe('postgresql');
  });

  it('GET / -> API info (not Hello World)', async () => {
    const { status, body } = await get('/');
    expect(status).toBe(200);
    expect(body.app).toMatch(/Diarb Negm/);
    expect(body.health).toBe('/health');
  });

  it('GET /categories -> public catalog list', async () => {
    const { status, body } = await get('/categories');
    expect(status).toBe(200);
    expect(Array.isArray(body)).toBe(true);
    expect(body.length).toBeGreaterThan(0);
  });

  it('GET /ads/active -> public active ads list', async () => {
    const { status, body } = await get('/ads/active');
    expect(status).toBe(200);
    expect(Array.isArray(body)).toBe(true);
  });

  it('GET /products -> every product carries kind service|product', async () => {
    const { status, body } = await get('/products');
    expect(status).toBe(200);
    expect(Array.isArray(body)).toBe(true);
    expect(body.length).toBeGreaterThan(0);
    for (const p of body) expect(['service', 'product']).toContain(p.kind);
    const maint = body.filter((p: any) => p.nameAr?.startsWith('صيانة سيارات'));
    expect(maint.length).toBe(4);
    for (const p of maint) expect(p.kind).toBe('service');
  });

  it('GET /delivery-fees -> fixed per-place fees', async () => {
    const { status, body } = await get('/delivery-fees');
    expect(status).toBe(200);
    expect(Array.isArray(body)).toBe(true);
    expect(body.length).toBeGreaterThan(0);
  });
});

// Fix round 11 — GET /public-settings (public by design) + the two
// booking-delete regressions behind the round-10 re-check. Runs in
// declaration order: (a) reads the fresh-DB default first, (b) flips
// the key and restores false at the end so a re-run on the same DB
// still starts from false.
describe('Round 11 — GET /public-settings + booking delete regressions', () => {
  it('(a) GET /public-settings with no token -> 200, {newsVisible:false} by default', async () => {
    const { status, body } = await get('/public-settings');
    expect(status).toBe(200);
    // R35 (S12-D-01/D-05): the payload also carries the owner-set city
    // (nulls when unset — the UI falls back to CITY_CONFIG), the ad
    // packages (spec defaults when unset) and the booking-notice texts.
    expect(body.newsVisible).toBe(false);
    expect(body.city).toEqual({ nameAr: null, nameEn: null, slogan: null, governorate: null, coverage: null, mapCenter: null, zoneKeywords: null });
    expect(body.adPackages).toEqual([
      { id: 'wk', name: 'أسبوعي', days: 7, price: 150 },
      { id: 'mo', name: 'شهري', days: 30, price: 500 },
    ]);
    expect(body.policyTexts).toEqual({ fieldCancel: null, tableCancel: null, orderRefund: null });
    expect(body.vendorVisibility).toBeNull();  });

  it('(b) owner sets news_visible=true -> public read true; set back to false -> public read false', async () => {
    const admin = await ownerToken();
    const set1 = await req('POST', '/admin/config', admin, {
      key: 'news_visible', value: { visible: true },
    });
    expect(set1.status).toBe(201);
    expect((await get('/public-settings')).body.newsVisible).toBe(true);
    expect((await get('/public-settings')).body.vendorVisibility).toBeNull();    const set2 = await req('POST', '/admin/config', admin, {
      key: 'news_visible', value: { visible: false },
    });
    expect(set2.status).toBe(201);
    expect((await get('/public-settings')).body.newsVisible).toBe(false);
    expect((await get('/public-settings')).body.vendorVisibility).toBeNull();  });

  it('(c) deleteUser cascade covers service bookings', async () => {
    const admin = await ownerToken();
    const { vendorId, productId } = await seededServiceProduct();
    const user = await freshCustomer();
    const bookingId = await createServiceBooking(user.token, vendorId, productId);
    const del = await req('DELETE', `/admin/users/${user.id}`, admin);
    expect(del.status).toBe(200);
    expect(del.body.deleted).toBe(true);
    const { status, body } = await req('GET', '/bookings', admin);
    expect(status).toBe(200);
    expect((body as any[]).some((b) => b.id === bookingId)).toBe(false);
  });

  it('(d) owner DELETE /bookings/:id works for a service booking', async () => {
    const admin = await ownerToken();
    const { vendorId, productId } = await seededServiceProduct();
    const user = await freshCustomer();
    const bookingId = await createServiceBooking(user.token, vendorId, productId);
    const del = await req('DELETE', `/bookings/${bookingId}`, admin);
    expect(del.status).toBe(200);
    expect(del.body.deleted).toBe(true);
    const list = await req('GET', '/bookings', admin);
    expect(list.status).toBe(200);
    expect((list.body as any[]).some((b) => b.id === bookingId)).toBe(false);
    const gone = await req('GET', `/bookings/${bookingId}`, admin);
    expect(gone.status).toBe(404);
    // Tidy up the probe account (the booking is already gone).
    const delUser = await req('DELETE', `/admin/users/${user.id}`, admin);
    expect(delUser.status).toBe(200);
  });
});

// Fix round 12 — FLAG 8: the seeded plumber «محمود السباك» was
// stored with kind 'product', so the frontend's kind-only service
// filter hid him from the home-services section. The seed now marks
// all 21 home-service providers kind 'service' (same as the 4 car-
// maintenance services since round 10), and the boot heal in
// healRound8Catalog backfills the live rows from the seed list.
// These tests assert the seeded catalog as the frontend sees it:
// every product of both home-service vendors is a service, the
// plumber specifically, and the total service count — 36 rows on the
// R35 seed baseline (21 home + 4 car-maintenance + 5 mobile repair
// incl. the pre-R35 «صيانة موبايلات — فحص وإصلاح» + 3 transport +
// 3 events photo; 35 distinct names, «النور لنقل الأثاث» twice).
// DECISION 4 (R36): the expectation is the seed baseline 36, not the
// seed — so a future seed row that forgets kind fails here instead
// of silently vanishing from the section.
describe('Round 12 — home-service products are kind service (FLAG 8)', () => {
  async function homeServiceVendorProducts(vendorNamePart: string) {
    const vendors = await get('/vendors');
    expect(vendors.status).toBe(200);
    const vendor = (vendors.body as any[]).find((v) =>
      (v.nameAr as string).includes(vendorNamePart),
    );
    expect(vendor).toBeTruthy();
    const prods = await get(`/vendors/${vendor.id}/products`);
    expect(prods.status).toBe(200);
    return prods.body as any[];
  }

  it('(a) «محمود السباك» has kind service', async () => {
    const prods = await homeServiceVendorProducts('أبو يوسف');
    const plumber = prods.find((p) => p.nameAr === 'محمود السباك');
    expect(plumber).toBeTruthy();
    expect(plumber.kind).toBe('service');
    expect(Number(plumber.price)).toBe(200);
  });

  it('(b) all 21 home-service providers are kind service (9 + 12)', async () => {
    const hsv1 = await homeServiceVendorProducts('أبو يوسف');
    expect(hsv1.length).toBe(9);
    for (const p of hsv1) expect(p.kind).toBe('service');
    const hsv2 = await homeServiceVendorProducts('اللمسة للنظافة');
    expect(hsv2.length).toBe(12);
    for (const p of hsv2) expect(p.kind).toBe('service');
  });

  it("(c) total service-kind products is 36 (21 home + 4 car + 5 mobile repair + 3 transport + 3 events photo; seed baseline, R36 DECISION 4)", async () => {
    const { status, body } = await get('/products');
    expect(status).toBe(200);
    const services = (body as any[]).filter((p) => p.kind === 'service');
    expect(services.length).toBe(36);    const maint = services.filter((p: any) => p.nameAr?.startsWith('صيانة سيارات'));
    expect(maint.length).toBe(4);
    const mobRepair = services.filter((p: any) => p.nameAr?.startsWith('تغيير') || p.nameAr?.startsWith('إصلاح منفذ') || p.nameAr?.startsWith('صيانة برمجية'));
    expect(mobRepair.length).toBe(4);
  });
});

// Fix round 14 (B1 — payments + receipts, notes 1 + 21 + 31): the
// receipt flow is the ONLY customer payment-confirmation path — the
// customer submits {method, receiptNumber, amount} after transferring
// to the vendor's registered details, the vendor sees customer name +
// phone + amount + receipt number + method and confirms (or rejects)
// receipt; the delivery fee is cash on delivery, never in the online
// payable total. The old mark-paid path is wired to the receipt
// flow (fix round 15, R-30: it requires + records the receipt
// number). These tests use the SEED logins (same as
// test-e2e.py: vendor 01000000001 / customer 01000000003) plus fresh
// customers for the 403 probes.
describe('Round 14 — payment receipts (notes 1 + 21 + 31)', () => {
  async function seedLogin(phone: string, password: string): Promise<string> {
    const { status, body } = await req('POST', '/auth/login', undefined, { phone, password });
    expect([200, 201]).toContain(status);
    expect(body.token).toBeTruthy();
    return body.token as string;
  }
  const vendorToken = () => seedLogin('01000000001', seedPassword());
  const customerToken = () => seedLogin('01000000003', seedPassword());
  // The field vendor «ملعب النجوم الخماسي» is owned by 01000000006
  // (seed), not by the restaurant owner — a booking receipt for the
  // field must be confirmed with the FIELD owner's token.
  const fieldOwnerToken = () => seedLogin('01000000006', seedPassword());

  async function seededRestaurant() {
    const vendors = await get('/vendors');
    expect(vendors.status).toBe(200);
    const vendor = (vendors.body as any[]).find((v) => (v.nameAr as string).includes('الشيف'));
    expect(vendor).toBeTruthy();
    const prods = await get(`/vendors/${vendor.id}/products`);
    expect(prods.status).toBe(200);
    const product = (prods.body as any[]).find((p) => p.nameAr.includes('فراخ'));
    expect(product).toBeTruthy();
    return { vendor, product };
  }
  async function seededPharmacy() {
    const vendors = await get('/vendors');
    expect(vendors.status).toBe(200);
    const vendor = (vendors.body as any[]).find((v) => (v.nameAr as string).includes('النور'));
    expect(vendor).toBeTruthy();
    const prods = await get(`/vendors/${vendor.id}/products`);
    expect(prods.status).toBe(200);
    expect((prods.body as any[]).length).toBeGreaterThan(0);
    return { vendor, product: (prods.body as any[])[0] };
  }
  let receiptSeq = 0;
  const receiptNo = () => `R14-${Date.now()}-${receiptSeq++}`;

  async function makeOrder(token: string, vendorId: string, productId: string, method: string, deliveryGroupId?: string) {
    const { status, body } = await req('POST', '/orders', token, {
      vendorId, items: [{ productId, quantity: 1 }],
      deliveryType: 'delivery', paymentMethod: method, place: 'ديرب نجم',
      ...(deliveryGroupId ? { deliveryGroupId } : {}),
    });
    expect([200, 201]).toContain(status);
    expect(body.id).toBeTruthy();
    return body;
  }

  // R35 (item 1): full payment values go only to the vendor OWNER, an
  // admin, or a customer with a live order/booking with the vendor —
  // a stranger gets method NAMES only.
  it('(a) GET /vendors/:id/payment-methods returns the FULL registered details to the owner, names only to a stranger', async () => {
    const { vendor } = await seededRestaurant();
    const token = await vendorToken();
    const { status, body } = await req('GET', `/vendors/${vendor.id}/payment-methods`, token);
    expect(status).toBe(200);
    expect(body.paymentMethods).toContain('instapay');
    expect(body.paymentMethods).toContain('bank_transfer');
    expect(body.paymentDetails?.wallets?.vodafone).toBe('01001234567');
    expect(body.paymentDetails?.wallets?.etisalat).toBe('01111234567');
    expect(body.paymentDetails?.instapay).toBe('chef@instapay');
    expect(String(body.paymentDetails?.bankAccount ?? '')).toMatch(/^EG00/);
    const byMethod = new Map((body.details as any[]).map((d) => [d.method, d.value]));
    expect(byMethod.get('vodafone_cash')).toBe('01001234567');
    expect(byMethod.get('etisalat_cash')).toBe('01111234567');
    expect(byMethod.get('instapay')).toBe('chef@instapay');
    expect(String(byMethod.get('bank_transfer') ?? '')).toMatch(/^EG00/);
    const alias = await req('GET', `/vendors/${vendor.id}/payment-details`, token);
    expect(alias.status).toBe(200);
    expect(alias.body.paymentDetails?.wallets?.vodafone).toBe('01001234567');
    // A fresh customer with no live order/booking with this vendor:
    // method names only, no values anywhere in the body.
    const stranger = await freshCustomer();
    const pub = await req('GET', `/vendors/${vendor.id}/payment-methods`, stranger.token);
    expect(pub.status).toBe(200);
    expect(pub.body.paymentMethods).toContain('instapay');
    expect(pub.body.paymentDetails).toEqual({});
    expect(pub.body.details).toEqual([]);
    expect(JSON.stringify(pub.body)).not.toContain('01001234567');
  });

  it('(b) order receipt: submit -> vendor sees name+phone+amount+receipt -> confirm -> paid + delivery in pool', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await customerToken();
    const vTok = await vendorToken();
    const order = await makeOrder(customer, vendor.id, product.id, 'instapay');
    expect(order.status).toBe('awaiting_payment_confirmation');
    expect(Number(order.cashOnDeliveryFee)).toBe(15);
    expect(Number(order.onlinePayableTotal)).toBe(Number(order.total));
    const rn = receiptNo();
    const sub = await req('POST', `/orders/${order.id}/receipt`, customer, {
      method: 'instapay', receiptNumber: rn, amount: Number(order.onlinePayableTotal),
    });
    expect([200, 201]).toContain(sub.status);
    expect(sub.body.paymentStatus).toBe('receipt_submitted');
    expect(sub.body.receiptStatus).toBe('pending');
    expect(sub.body.receiptNumber).toBe(rn);
    // Note 1, exact requirement: the merchant's order view carries the
    // customer (name + phone), the amount and the receipt number + method.
    const view = await req('GET', `/orders/${order.id}`, vTok);
    expect(view.status).toBe(200);
    expect(view.body.customerName).toBeTruthy();
    expect(view.body.customerPhone).toBe('01000000003');
    expect(view.body.receiptNumber).toBe(rn);
    expect(view.body.receiptMethod).toBe('instapay');
    expect(Number(view.body.receiptAmount)).toBe(Number(order.onlinePayableTotal));
    const pending = await req('GET', '/payments/pending-receipts', vTok);
    expect(pending.status).toBe(200);
    const row = (pending.body as any[]).find((r) => r.orderId === order.id);
    expect(row).toBeTruthy();
    expect(row.customerName).toBeTruthy();
    expect(row.customerPhone).toBe('01000000003');
    expect(row.receiptNumber).toBe(rn);
    expect(row.method).toBe('instapay');
    expect(Number(row.amount)).toBe(Number(order.onlinePayableTotal));
    const conf = await req('POST', `/orders/${order.id}/confirm-receipt`, vTok);
    expect([200, 201]).toContain(conf.status);
    expect(conf.body.status).toBe('confirmed');
    expect(conf.body.paymentStatus).toBe('paid');
    expect(conf.body.receiptStatus).toBe('confirmed');
    const admin = await ownerToken();
    const pool = await req('GET', '/deliveries/pool', admin);
    expect(pool.status).toBe(200);
    expect((pool.body as any[]).some((d) => d.orderId === order.id)).toBe(true);
  });

  it('(c) receipt guards: wrong amount 400, COD 400, second pending 409, stranger 403, customer confirm 403', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await customerToken();
    const vTok = await vendorToken();
    const other = await freshCustomer();
    const order = await makeOrder(customer, vendor.id, product.id, 'instapay');
    const wrong = await req('POST', `/orders/${order.id}/receipt`, customer, {
      method: 'instapay', receiptNumber: receiptNo(), amount: Number(order.onlinePayableTotal) + 10,
    });
    expect(wrong.status).toBe(400);
    const stranger = await req('POST', `/orders/${order.id}/receipt`, other.token, {
      method: 'instapay', receiptNumber: receiptNo(), amount: Number(order.onlinePayableTotal),
    });
    expect(stranger.status).toBe(403);
    const ok = await req('POST', `/orders/${order.id}/receipt`, customer, {
      method: 'instapay', receiptNumber: receiptNo(), amount: Number(order.onlinePayableTotal),
    });
    expect([200, 201]).toContain(ok.status);
    const dup = await req('POST', `/orders/${order.id}/receipt`, customer, {
      method: 'instapay', receiptNumber: receiptNo(), amount: Number(order.onlinePayableTotal),
    });
    expect(dup.status).toBe(409);
    const custConfirm = await req('POST', `/orders/${order.id}/confirm-receipt`, customer);
    expect(custConfirm.status).toBe(403);
    // COD orders have no receipt: pay the courier on delivery.
    const cod = await makeOrder(customer, vendor.id, product.id, 'cash_on_delivery');
    const codReceipt = await req('POST', `/orders/${cod.id}/receipt`, customer, {
      method: 'cash_on_delivery', receiptNumber: receiptNo(), amount: Number(cod.total),
    });
    expect(codReceipt.status).toBe(400);
    // Leave the pending receipt confirmed so the fixture order ends paid.
    const conf = await req('POST', `/orders/${order.id}/confirm-receipt`, vTok);
    expect([200, 201]).toContain(conf.status);
  });

  it('(d) vendor rejects a receipt -> order back to awaiting -> corrected resubmit -> confirm', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await customerToken();
    const vTok = await vendorToken();
    const order = await makeOrder(customer, vendor.id, product.id, 'vodafone_cash');
    const sub = await req('POST', `/orders/${order.id}/receipt`, customer, {
      method: 'vodafone_cash', receiptNumber: receiptNo(), amount: Number(order.onlinePayableTotal),
    });
    expect([200, 201]).toContain(sub.status);
    const rej = await req('POST', `/orders/${order.id}/reject-receipt`, vTok, { reason: 'رقم الإيصال غير واضح' });
    expect([200, 201]).toContain(rej.status);
    expect(rej.body.receiptStatus).toBe('rejected');
    expect(rej.body.paymentStatus).toBe('awaiting_payment_confirmation');
    const sub2 = await req('POST', `/orders/${order.id}/receipt`, customer, {
      method: 'vodafone_cash', receiptNumber: receiptNo(), amount: Number(order.onlinePayableTotal),
    });
    expect([200, 201]).toContain(sub2.status);
    expect(sub2.body.receiptStatus).toBe('pending');
    const conf = await req('POST', `/orders/${order.id}/confirm-receipt`, vTok);
    expect(conf.body.paymentStatus).toBe('paid');
  });

  it('(e) booking receipt: submit -> vendor confirm -> confirmed + paid', async () => {
    const customer = await customerToken();
    const vTok = await fieldOwnerToken();
    const resources = await get('/resources?type=field');
    expect(resources.status).toBe(200);
    const field = (resources.body as any[])[0];
    expect(field).toBeTruthy();
    const days = 100 + Math.floor(Math.random() * 50);
    const date = new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
    const startTime = ['10:00', '11:00', '12:00', '13:00', '14:00', '15:00', '16:00', '17:00'][Math.floor(Math.random() * 8)];
    const { status, body } = await req('POST', '/bookings', customer, {
      resourceId: field.id, date, startTime, hoursCount: 1, paymentMethod: 'vodafone_cash',
    });
    expect([200, 201]).toContain(status);
    expect(body.id).toBeTruthy();
    const rn = receiptNo();
    const sub = await req('POST', `/bookings/${body.id}/receipt`, customer, {
      method: 'vodafone_cash', receiptNumber: rn, amount: Number(body.totalPrice),
    });
    expect([200, 201]).toContain(sub.status);
    expect(sub.body.paymentStatus).toBe('receipt_submitted');
    expect(sub.body.receiptStatus).toBe('pending');
    const pending = await req('GET', '/payments/pending-receipts', vTok);
    expect(pending.status).toBe(200);
    const row = (pending.body as any[]).find((r) => r.bookingId === body.id);
    expect(row).toBeTruthy();
    expect(row.customerPhone).toBe('01000000003');
    expect(row.receiptNumber).toBe(rn);
    const conf = await req('POST', `/bookings/${body.id}/confirm-receipt`, vTok);
    expect([200, 201]).toContain(conf.status);
    expect(conf.body.status).toBe('confirmed');
    expect(conf.body.paymentStatus).toBe('paid');
    expect(conf.body.receiptStatus).toBe('confirmed');
  });

  it('(f) multi-merchant legs: one deliveryGroupId, each leg its own method + receipt + vendor', async () => {
    const rest = await seededRestaurant();
    const pharm = await seededPharmacy();
    const customer = await customerToken();
    const vTok = await vendorToken();
    const groupId = `r14-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    const leg1 = await makeOrder(customer, rest.vendor.id, rest.product.id, 'instapay', groupId);
    // Attach the group id via a second leg created with the same group:
    // createOrder accepts deliveryGroupId, so both legs share one checkout.
    const leg2res = await req('POST', '/orders', customer, {
      vendorId: pharm.vendor.id, items: [{ productId: pharm.product.id, quantity: 1 }],
      deliveryType: 'delivery', paymentMethod: 'vodafone_cash', place: 'ديرب نجم',
      deliveryGroupId: groupId,
    });
    expect([200, 201]).toContain(leg2res.status);
    const leg2 = leg2res.body;
    expect(leg2.vendorId).toBe(pharm.vendor.id);
    expect(leg2.paymentMethod).toBe('vodafone_cash');
    expect(Number(leg2.cashOnDeliveryFee)).toBeGreaterThanOrEqual(0);
    // Each leg pays its own merchant, with its own receipt number.
    const rn1 = receiptNo();
    const rn2 = receiptNo();
    expect(rn1).not.toBe(rn2);
    const s1 = await req('POST', `/orders/${leg1.id}/receipt`, customer, {
      method: 'instapay', receiptNumber: rn1, amount: Number(leg1.onlinePayableTotal),
    });
    expect([200, 201]).toContain(s1.status);
    const s2 = await req('POST', `/orders/${leg2.id}/receipt`, customer, {
      method: 'vodafone_cash', receiptNumber: rn2, amount: Number(leg2.onlinePayableTotal),
    });
    expect([200, 201]).toContain(s2.status);
    const pending = await req('GET', '/payments/pending-receipts', vTok);
    const rows = (pending.body as any[]).filter((r) => r.orderId === leg1.id || r.orderId === leg2.id);
    expect(rows.length).toBe(2);
    expect(new Set(rows.map((r) => r.receiptNumber)).size).toBe(2);
    const c1 = await req('POST', `/orders/${leg1.id}/confirm-receipt`, vTok);
    expect(c1.body.paymentStatus).toBe('paid');
    const c2 = await req('POST', `/orders/${leg2.id}/confirm-receipt`, vTok);
    expect(c2.body.paymentStatus).toBe('paid');
  });

  // R60 — receipt photo (number AND/OR photo): a fake-but-URL-shaped
  // Supabase public URL stands in for the real POST /uploads/photo
  // kind 'receipt' upload (the two-call flow: upload first, then
  // submit the URL). The upload kind itself is covered by the
  // uploads.service.spec.ts accept-'receipt' case.
  const photoUrl = (tag: string) =>
    `https://example.supabase.co/storage/v1/object/public/photos/receipt/test-user/r60-${tag}.jpg`;

  it('(g) R60 photo-only order receipt: submit -> vendor sees photo + no number -> confirm -> customer hears «وجاري تجهيز طلبك»', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await customerToken();
    const vTok = await vendorToken();
    const order = await makeOrder(customer, vendor.id, product.id, 'instapay');
    const photo = photoUrl(`g-${Date.now()}`);
    const sub = await req('POST', `/orders/${order.id}/receipt`, customer, {
      method: 'instapay', receiptPhotoUrl: photo, amount: Number(order.onlinePayableTotal),
    });
    expect([200, 201]).toContain(sub.status);
    expect(sub.body.paymentStatus).toBe('receipt_submitted');
    expect(sub.body.receiptStatus).toBe('pending');
    expect(sub.body.receiptPhotoUrl).toBe(photo);
    expect(sub.body.receiptNumber).toBeNull();
    const view = await req('GET', `/orders/${order.id}`, vTok);
    expect(view.status).toBe(200);
    expect(view.body.receiptPhotoUrl).toBe(photo);
    expect(view.body.receiptNumber).toBeNull();
    expect(view.body.customerPhone).toBe('01000000003');
    const pending = await req('GET', '/payments/pending-receipts', vTok);
    expect(pending.status).toBe(200);
    const row = (pending.body as any[]).find((r) => r.orderId === order.id);
    expect(row).toBeTruthy();
    expect(row.receiptPhotoUrl).toBe(photo);
    expect(row.receiptNumber).toBeNull();
    // The vendor's bell carries the photo URL and never renders
    // «إيصال رقم undefined» for a photo-only receipt.
    const bell = await req('GET', '/notifications?limit=100', vTok);
    expect(bell.status).toBe(200);
    const note = (bell.body as any[]).find((n) => n.data?.orderId === order.id && n.titleAr === 'إيصال دفع جديد');
    expect(note).toBeTruthy();
    expect(note.data.receiptPhotoUrl).toBe(photo);
    expect(note.bodyAr).toContain('صورة الإيصال');
    expect(note.bodyAr).not.toContain('undefined');
    expect(note.bodyAr).not.toContain('إيصال رقم');
    const conf = await req('POST', `/orders/${order.id}/confirm-receipt`, vTok);
    expect([200, 201]).toContain(conf.status);
    expect(conf.body.status).toBe('confirmed');
    expect(conf.body.paymentStatus).toBe('paid');
    // D2: product-order confirm wording — money received AND the
    // order is being prepared.
    const cbell = await req('GET', '/notifications?limit=100', customer);
    expect(cbell.status).toBe(200);
    const cnote = (cbell.body as any[]).find((n) => n.data?.orderId === order.id && n.titleAr === 'تم تأكيد الدفع');
    expect(cnote).toBeTruthy();
    expect(cnote.bodyAr).toContain('استلم مبلغ الطلب');
    expect(cnote.bodyAr).toContain('وجاري تجهيز طلبك');
  });

  it('(h) R60 number + photo together: both stored and echoed, confirm works', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await customerToken();
    const vTok = await vendorToken();
    const order = await makeOrder(customer, vendor.id, product.id, 'instapay');
    const rn = receiptNo();
    const photo = photoUrl(`h-${Date.now()}`);
    const sub = await req('POST', `/orders/${order.id}/receipt`, customer, {
      method: 'instapay', receiptNumber: rn, receiptPhotoUrl: photo, amount: Number(order.onlinePayableTotal),
    });
    expect([200, 201]).toContain(sub.status);
    expect(sub.body.receiptNumber).toBe(rn);
    expect(sub.body.receiptPhotoUrl).toBe(photo);
    const pending = await req('GET', '/payments/pending-receipts', vTok);
    const row = (pending.body as any[]).find((r) => r.orderId === order.id);
    expect(row).toBeTruthy();
    expect(row.receiptNumber).toBe(rn);
    expect(row.receiptPhotoUrl).toBe(photo);
    const bell = await req('GET', '/notifications?limit=100', vTok);
    const note = (bell.body as any[]).find((n) => n.data?.orderId === order.id && n.titleAr === 'إيصال دفع جديد');
    expect(note).toBeTruthy();
    expect(note.bodyAr).toContain(`إيصال رقم ${rn}`);
    expect(note.bodyAr).toContain('صورة الإيصال');
    const conf = await req('POST', `/orders/${order.id}/confirm-receipt`, vTok);
    expect(conf.body.paymentStatus).toBe('paid');
  });

  it('(i) R60 photo-only on a wallet order (vodafone_cash): same receipt path, confirm works', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await customerToken();
    const vTok = await vendorToken();
    const order = await makeOrder(customer, vendor.id, product.id, 'vodafone_cash');
    const photo = photoUrl(`i-${Date.now()}`);
    const sub = await req('POST', `/orders/${order.id}/receipt`, customer, {
      method: 'vodafone_cash', receiptPhotoUrl: photo, amount: Number(order.onlinePayableTotal),
    });
    expect([200, 201]).toContain(sub.status);
    expect(sub.body.paymentStatus).toBe('receipt_submitted');
    expect(sub.body.receiptPhotoUrl).toBe(photo);
    const conf = await req('POST', `/orders/${order.id}/confirm-receipt`, vTok);
    expect(conf.body.paymentStatus).toBe('paid');
  });

  it('(j) R60 neither number nor photo -> 400; non-URL photo -> 400; rejected photo is cleared on resubmit', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await customerToken();
    const vTok = await vendorToken();
    const order = await makeOrder(customer, vendor.id, product.id, 'instapay');
    const neither = await req('POST', `/orders/${order.id}/receipt`, customer, {
      method: 'instapay', amount: Number(order.onlinePayableTotal),
    });
    expect(neither.status).toBe(400);
    const badUrl = await req('POST', `/orders/${order.id}/receipt`, customer, {
      method: 'instapay', receiptPhotoUrl: 'not-a-url', amount: Number(order.onlinePayableTotal),
    });
    expect(badUrl.status).toBe(400);
    // Photo submitted, vendor rejects it, customer resubmits with a
    // NUMBER only — the rejected photo URL must not stay attached.
    const photo = photoUrl(`j-${Date.now()}`);
    const sub = await req('POST', `/orders/${order.id}/receipt`, customer, {
      method: 'instapay', receiptPhotoUrl: photo, amount: Number(order.onlinePayableTotal),
    });
    expect([200, 201]).toContain(sub.status);
    expect(sub.body.receiptPhotoUrl).toBe(photo);
    const rej = await req('POST', `/orders/${order.id}/reject-receipt`, vTok, { reason: 'الصورة غير واضحة' });
    expect([200, 201]).toContain(rej.status);
    expect(rej.body.receiptStatus).toBe('rejected');
    const rn = receiptNo();
    const sub2 = await req('POST', `/orders/${order.id}/receipt`, customer, {
      method: 'instapay', receiptNumber: rn, amount: Number(order.onlinePayableTotal),
    });
    expect([200, 201]).toContain(sub2.status);
    expect(sub2.body.receiptNumber).toBe(rn);
    expect(sub2.body.receiptPhotoUrl).toBeNull();
    const conf = await req('POST', `/orders/${order.id}/confirm-receipt`, vTok);
    expect(conf.body.paymentStatus).toBe('paid');
  });

  it('(k) R60 booking photo-only receipt: submit -> vendor confirm -> neutral wording, never «التجهيز والتوصيل»', async () => {
    const customer = await customerToken();
    const vTok = await fieldOwnerToken();
    const resources = await get('/resources?type=field');
    expect(resources.status).toBe(200);
    const field = (resources.body as any[])[0];
    expect(field).toBeTruthy();
    const days = 100 + Math.floor(Math.random() * 50);
    const date = new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
    const startTime = ['10:00', '11:00', '12:00', '13:00', '14:00', '15:00', '16:00', '17:00'][Math.floor(Math.random() * 8)];
    const { status, body } = await req('POST', '/bookings', customer, {
      resourceId: field.id, date, startTime, hoursCount: 1, paymentMethod: 'vodafone_cash',
    });
    expect([200, 201]).toContain(status);
    expect(body.id).toBeTruthy();
    const photo = photoUrl(`k-${Date.now()}`);
    const sub = await req('POST', `/bookings/${body.id}/receipt`, customer, {
      method: 'vodafone_cash', receiptPhotoUrl: photo, amount: Number(body.totalPrice),
    });
    expect([200, 201]).toContain(sub.status);
    expect(sub.body.paymentStatus).toBe('receipt_submitted');
    expect(sub.body.receiptPhotoUrl).toBe(photo);
    expect(sub.body.receiptNumber).toBeNull();
    const pending = await req('GET', '/payments/pending-receipts', vTok);
    const row = (pending.body as any[]).find((r) => r.bookingId === body.id);
    expect(row).toBeTruthy();
    expect(row.receiptPhotoUrl).toBe(photo);
    const conf = await req('POST', `/bookings/${body.id}/confirm-receipt`, vTok);
    expect([200, 201]).toContain(conf.status);
    expect(conf.body.status).toBe('confirmed');
    expect(conf.body.paymentStatus).toBe('paid');
    // D2: bookings are neutral — «حجزك مؤكد», never preparation/delivery wording.
    const cbell = await req('GET', '/notifications?limit=100', customer);
    expect(cbell.status).toBe(200);
    const cnote = (cbell.body as any[]).find((n) => n.data?.bookingId === body.id && n.titleAr === 'تم تأكيد الحجز');
    expect(cnote).toBeTruthy();
    expect(cnote.bodyAr).toContain('استلم المبلغ');
    expect(cnote.bodyAr).toContain('حجزك');
    expect(cnote.bodyAr).toContain('مؤكد');
    expect(cnote.bodyAr).not.toContain('التجهيز');
    expect(cnote.bodyAr).not.toContain('التوصيل');
  });
});

describe('Round 14 — refunds-only wallet + refund rules (B2, notes 4–7/15/18)', () => {
  async function seedLogin(phone: string, password: string): Promise<string> {
    const { status, body } = await req('POST', '/auth/login', undefined, { phone, password });
    expect([200, 201]).toContain(status);
    expect(body.token).toBeTruthy();
    return body.token as string;
  }
  const vendorTok = () => seedLogin('01000000001', seedPassword());

  async function seededRestaurant() {
    const vendors = await get('/vendors');
    expect(vendors.status).toBe(200);
    const vendor = (vendors.body as any[]).find((v) => (v.nameAr as string).includes('الشيف'));
    expect(vendor).toBeTruthy();
    const prods = await get(`/vendors/${vendor.id}/products`);
    expect(prods.status).toBe(200);
    const product = (prods.body as any[]).find((p) => p.nameAr.includes('فراخ'));
    expect(product).toBeTruthy();
    return { vendor, product };
  }

  async function wallet(token: string) {
    const { status, body } = await req('GET', '/wallet/mine', token);
    expect(status).toBe(200);
    return body;
  }

  it('(a) GET /refunds/policy carries Ahmed’s corrected wording and noTopUp', async () => {
    const customer = await freshCustomer();
    const { status, body } = await req('GET', '/refunds/policy', customer.token);
    expect(status).toBe(200);
    expect(body.noTopUp).toBe(true);
    const text = JSON.stringify(body);
    expect(text).toContain('صاحب النشاط');
    expect(text).not.toContain('يرفضه النشاط');
  });

  it('(b) no top-up endpoint exists anywhere (POST /wallet/topup -> 404)', async () => {
    const customer = await freshCustomer();
    const { status } = await req('POST', '/wallet/topup', customer.token, { amount: 100 });
    expect(status).toBe(404);
  });

  it('(c) cancelling a paid order creates a full refund request; admin approval credits the wallet', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const vTok = await vendorTok();
    const owner = await ownerToken();
    const order = await req('POST', '/orders', customer.token, {
      vendorId: vendor.id, items: [{ productId: product.id, quantity: 1 }],
      deliveryType: 'delivery', paymentMethod: 'vodafone_cash', place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(order.status);
    const total = Number(order.body.total);
    expect(total).toBeGreaterThan(0);
    // R15 (R-30): receipt first — confirm-payment is receipt-gated.
    const receipt = await req('POST', `/orders/${order.body.id}/receipt`, customer.token, {
      method: 'vodafone_cash', receiptNumber: `RCPT-JEST-C-${Date.now()}`, amount: total,
    });
    expect([200, 201]).toContain(receipt.status);
    const paid = await req('POST', `/orders/${order.body.id}/confirm-payment`, vTok);
    expect(paid.body.paymentStatus).toBe('paid');
    const cancelled = await req('POST', `/orders/${order.body.id}/cancel`, customer.token, { reason: 'غيرت رأيي' });
    expect(cancelled.body.status).toBe('cancelled');
    expect(Number(cancelled.body.refund.amount)).toBe(total);
    expect(cancelled.body.refund.rule).toBe('order_preparing_full');
    expect(cancelled.body.refund.status).toBe('pending');
    const requestId = cancelled.body.refund.refundRequestId as string;
    expect(requestId).toBeTruthy();
    // No money moves before admin approval (note 18: the wallet is empty until then).
    expect(Number((await wallet(customer.token)).totalBalance)).toBe(0);
    const approved = await req('POST', `/refunds/${requestId}/approve`, owner);
    expect(approved.status).toBe(201);
    expect(approved.body.status).toBe('approved');
    const w = await wallet(customer.token);
    expect(Number(w.totalBalance)).toBe(total);
    const perVendor = (w.perVendor as any[]).find((p) => p.vendorId === vendor.id);
    expect(perVendor).toBeTruthy();
    expect(Number(perVendor.balance)).toBe(total);
    // Idempotent re-approval: no second credit.
    await req('POST', `/refunds/${requestId}/approve`, owner);
    expect(Number((await wallet(customer.token)).totalBalance)).toBe(total);
    return { customer, vendor, product, total, requestId };
  });

  it('(d) the refund balance is auto-spent on the next order from the same business', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const vTok = await vendorTok();
    const owner = await ownerToken();
    const order = await req('POST', '/orders', customer.token, {
      vendorId: vendor.id, items: [{ productId: product.id, quantity: 1 }],
      deliveryType: 'delivery', paymentMethod: 'vodafone_cash', place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(order.status);
    const total = Number(order.body.total);
    // R15 (R-30): receipt first — confirm-payment is receipt-gated.
    const receipt = await req('POST', `/orders/${order.body.id}/receipt`, customer.token, {
      method: 'vodafone_cash', receiptNumber: `RCPT-JEST-D-${Date.now()}`, amount: total,
    });
    expect([200, 201]).toContain(receipt.status);
    await req('POST', `/orders/${order.body.id}/confirm-payment`, vTok);
    const cancelled = await req('POST', `/orders/${order.body.id}/cancel`, customer.token, {});
    const requestId = cancelled.body.refund.refundRequestId as string;
    await req('POST', `/refunds/${requestId}/approve`, owner);
    expect(Number((await wallet(customer.token)).totalBalance)).toBe(total);
    const next = await req('POST', '/orders', customer.token, {
      vendorId: vendor.id, items: [{ productId: product.id, quantity: 1 }],
      deliveryType: 'delivery', paymentMethod: 'vodafone_cash', place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(next.status);
    expect(Number(next.body.walletCreditApplied)).toBe(total);
    expect(Number(next.body.amountDueOnline)).toBe(0);
    // R15 (R-06): the fully-covered order auto-confirms at creation.
    expect(next.body.status).toBe('confirmed');
    expect(next.body.paymentStatus).toBe('paid');
    expect(next.body.paidAt).toBeTruthy();
    expect(Number((await wallet(customer.token)).totalBalance)).toBe(0);
    const got = await req('GET', `/refunds/${requestId}`, customer.token);
    expect(got.body.status).toBe('settled_wallet');
  });

  it('(e) field booking cancelled >48h out refunds 100% (note 15)', async () => {
    const customer = await freshCustomer();
    const owner = await ownerToken();
    const resources = await get('/resources?type=field');
    expect(resources.status).toBe(200);
    const field = (resources.body as any[])[0];
    expect(field).toBeTruthy();
    const date = new Date(Date.now() + 60 * 86400000).toISOString().slice(0, 10);
    const booking = await req('POST', '/bookings', customer.token, {
      resourceId: field.id, date, startTime: '10:00', hoursCount: 1, paymentMethod: 'vodafone_cash',
    });
    expect([200, 201]).toContain(booking.status);
    const totalPrice = Number(booking.body.totalPrice);
    expect(totalPrice).toBeGreaterThan(0);
    // R35 (S9-D12 / D-39): customer mark-paid only DECLARES the
    // transfer — it sets paymentStatus='receipt_submitted', never
    // 'paid'. Only the vendor/owner confirming the receipt (the
    // confirm-payment endpoint) moves it to 'paid', and only then
    // does a cancel refund the full amount.
    const paid = await req('POST', `/bookings/${booking.body.id}/mark-paid`, customer.token, {
      receiptNumber: `RCPT-JEST-E-${Date.now()}`, amount: totalPrice,
    });
    expect(paid.body.paymentStatus).toBe('receipt_submitted');
    const confirmed = await req('POST', `/bookings/${booking.body.id}/confirm-payment`, owner);
    expect(confirmed.body.paymentStatus).toBe('paid');
    const cancelled = await req('POST', `/bookings/${booking.body.id}/cancel`, customer.token);
    expect(cancelled.body.status).toBe('cancelled');
    expect(Number(cancelled.body.refund.amount)).toBe(totalPrice);
    expect(cancelled.body.refund.rule).toBe('field_full_48h');
    const requestId = cancelled.body.refund.refundRequestId as string;
    await req('POST', `/refunds/${requestId}/approve`, owner);
    const w = await wallet(customer.token);
    const perVendor = (w.perVendor as any[]).find((p) => p.vendorId === field.vendorId);
    expect(perVendor).toBeTruthy();
    expect(Number(perVendor.balance)).toBe(totalPrice);
  });
});

// Fix round 14 — doctors (Ahmed notes 19/20/37): consultation price,
// working days/hours, days off, per-follow-up prices on the doctor
// profile; four-part patient name; «كشف جديد» vs «إعادة». These are
// read-only + validation checks only — no booking row is created
// (the 400s fail before the insert), so they are safe to run after
// test-e2e.py on the same DB.
describe('Round 14 — doctors: follow-up defaults, availability settings, booking validation', () => {
  async function firstDoctor() {
    const { status, body } = await get('/resources?type=doctor');
    expect(status).toBe(200);
    expect(Array.isArray(body)).toBe(true);
    expect(body.length).toBeGreaterThan(0);
    return body[0] as any;
  }

  it('(a) seeded doctor carries follow-up defaults (count 2, prices [0, 50])', async () => {
    const doc = await firstDoctor();
    expect(doc.followUpCount).toBe(2);
    expect(doc.followUpPrices.map(Number)).toEqual([0, 50]);
  });

  it('(b) availability exposes doctorSettings (consultation price, dayOff/workingDay)', async () => {
    const doc = await firstDoctor();
    const { status, body } = await get(`/resources/${doc.id}/availability?date=${tomorrow()}`);
    expect(status).toBe(200);
    expect(body.doctorSettings).toBeTruthy();
    expect(Number(body.doctorSettings.consultationPrice)).toBe(Number(doc.pricePerUnit));
    expect(body.doctorSettings.followUpCount).toBe(2);
    expect(body.dayOff).toBe(false);
    expect(body.workingDay).toBe(true);
  });

  it('(c) doctor booking with a 2-part patient name -> 400 patient_name_four_parts_required', async () => {
    const doc = await firstDoctor();
    const user = await freshCustomer();
    const { status, body } = await req('POST', '/bookings', user.token, {
      resourceId: doc.id, date: tomorrow(), startTime: '10:00',
      paymentMethod: 'instapay', patientName: 'أحمد محمد',
    });
    expect(status).toBe(400);
    expect(body.reason).toBe('patient_name_four_parts_required');
    const delUser = await req('DELETE', `/admin/users/${user.id}`, await ownerToken());
    expect(delUser.status).toBe(200);
  });

  it('(d) doctor booking with an invalid visitReason -> 400', async () => {
    const doc = await firstDoctor();
    const user = await freshCustomer();
    const { status } = await req('POST', '/bookings', user.token, {
      resourceId: doc.id, date: tomorrow(), startTime: '10:00',
      paymentMethod: 'instapay', patientName: 'أحمد محمد علي حسن', visitReason: 'bogus',
    });
    expect(status).toBe(400);
    const delUser = await req('DELETE', `/admin/users/${user.id}`, await ownerToken());
    expect(delUser.status).toBe(200);
  });

  it('(e) doctor settings on a non-doctor resource -> 400', async () => {
    const admin = await ownerToken();
    const { status, body } = await get('/resources?type=field');
    expect(status).toBe(200);
    const field = (body as any[])[0];
    expect(field).toBeTruthy();
    const patched = await req('PATCH', `/resources/${field.id}`, admin, { followUpCount: 2 });
    expect(patched.status).toBe(400);
  });
});

// Fix round 15 (R-07) — the followUpCount vs followupCount casing
// mismatch: the UI reads/writes the lowercase spelling, the backend
// only spoke the canonical one, and GET /resources/:id/followups did
// not exist. Read-only checks on the seeded doctor (no rows created),
// order-independent: they assert the two casings agree and the new
// endpoint mirrors the resource, never a value only one run order
// produces.
describe('Round 15 — doctors: dual-casing follow-ups + GET /resources/:id/followups', () => {
  async function firstDoctor() {
    const { status, body } = await get('/resources?type=doctor');
    expect(status).toBe(200);
    expect(Array.isArray(body)).toBe(true);
    expect(body.length).toBeGreaterThan(0);
    return body[0] as any;
  }

  it('(a) resource reads return BOTH follow-up casings with identical values', async () => {
    const doc = await firstDoctor();
    expect(doc.followUpCount).toBe(doc.followupCount);
    expect(doc.followUpPrices.map(Number)).toEqual(doc.followupPrices.map(Number));
    const { status, body } = await get(`/resources/${doc.id}`);
    expect(status).toBe(200);
    expect(body.followUpCount).toBe(body.followupCount);
    expect(body.followUpPrices.map(Number)).toEqual(body.followupPrices.map(Number));
  });

  it('(b) GET /resources/:id/followups returns the config in both casings, patient null without a name', async () => {
    const doc = await firstDoctor();
    const { status, body } = await get(`/resources/${doc.id}/followups`);
    expect(status).toBe(200);
    expect(body.followUpCount).toBe(doc.followUpCount);
    expect(body.followupCount).toBe(doc.followupCount);
    expect(body.followUpPrices.map(Number)).toEqual(doc.followUpPrices.map(Number));
    expect(body.followupPrices.map(Number)).toEqual(doc.followUpPrices.map(Number));
    expect(body.patient).toBeNull();
    expect(body.followUps.length).toBe(body.followUpCount);
    expect(body.followUps.map((f: any) => Number(f.price))).toEqual(doc.followUpPrices.map(Number));
  });

  it('(c) GET followups?patientName (fresh patient): used 0, remaining == allowed, not exhausted', async () => {
    const doc = await firstDoctor();
    const name = encodeURIComponent('مريض اختبار جديد أحمد');
    const { status, body } = await get(`/resources/${doc.id}/followups?patientName=${name}`);
    expect(status).toBe(200);
    expect(body.patient).toBeTruthy();
    expect(body.patient.followUpsUsed).toBe(0);
    expect(body.patient.followUpsAllowed).toBe(body.followUpCount);
    expect(body.patient.followUpsRemaining).toBe(body.followUpCount);
    expect(body.patient.exhausted).toBe(false);
    expect(body.patient.nextFollowUpOrdinal).toBe(1);
  });

  it('(d) availability doctorSettings carries both casings', async () => {
    const doc = await firstDoctor();
    const { status, body } = await get(`/resources/${doc.id}/availability?date=${tomorrow()}`);
    expect(status).toBe(200);
    expect(body.doctorSettings.followUpCount).toBe(body.doctorSettings.followupCount);
    expect(body.doctorSettings.followUpPrices.map(Number))
      .toEqual(body.doctorSettings.followupPrices.map(Number));
  });

  it('(e) GET followups on a non-doctor resource -> 400', async () => {
    const { status, body } = await get('/resources?type=field');
    expect(status).toBe(200);
    const field = (body as any[])[0];
    expect(field).toBeTruthy();
    const res = await get(`/resources/${field.id}/followups`);
    expect(res.status).toBe(400);
  });
});

// Fix round 14 (B4 — notes 22, 23, 25, 26, 12, 36): hall pricing
// matrix, viewing hours/requests, and the ONE merged ads section.
// These tests are deliberately order-independent: they pass whether
// test-e2e.py ran first on the same DB (matrix + viewing hours set)
// or not (defaults) — they assert the shape and the rules (Thursday
// premium applied, «الكل» first, 20+ types), never a value only one
// order produces.
describe('Round 14 — halls/ads (B4)', () => {
  function nextWeekday(from: Date, wd: number): Date {
    const d = new Date(from);
    while (d.getUTCDay() !== wd) d.setUTCDate(d.getUTCDate() + 1);
    return d;
  }
  async function hallResource() {
    const { status, body } = await get('/resources?type=hall');
    expect(status).toBe(200);
    const hall = (body as any[])[0];
    expect(hall).toBeTruthy();
    return hall;
  }

  it('(a) GET /ads/types is public: 20+ general types', async () => {
    const { status, body } = await get('/ads/types');
    expect(status).toBe(200);
    expect((body as any).count).toBeGreaterThanOrEqual(20);
    for (const t of ['بيع', 'شراء', 'إيجار', 'حيوانات', 'مفقودات', 'عقارات']) {
      expect((body as any).types).toContain(t);
    }
  });

  it('(b) GET /ads/areas is public: «الكل» first, then city + villages', async () => {
    const { status, body } = await get('/ads/areas');
    expect(status).toBe(200);
    const areas = (body as any).areas as string[];
    expect(areas[0]).toBe('الكل');
    for (const a of ['ديرب نجم', 'بهنيا', 'المناحريت', 'طحا المرج', 'العصايد', 'صفط زريق', 'كفر الجنيدي']) {
      expect(areas).toContain(a);
    }
  });

  it('(c) GET /ads/unified is public: one merged section', async () => {
    const { status, body } = await get('/ads/unified');
    expect(status).toBe(200);
    expect((body as any).section).toBe('unified');
    // Fix round 15, R-18 — the single merged section is now named
    // «الإعلانات المبوبة» (was «إعلانات أهالي ديرب» in round 14).
    expect((body as any).sectionNameAr).toBe('الإعلانات المبوبة');
    expect(Array.isArray((body as any).ads)).toBe(true);
  });

  it('(d) hall price quote: Thursday costs more (premium applied)', async () => {
    const hall = await hallResource();
    const dec1 = new Date();
    dec1.setUTCFullYear(dec1.getUTCMonth() < 11 ? dec1.getUTCFullYear() : dec1.getUTCFullYear() + 1, 11, 1);
    const thu = nextWeekday(dec1, 4); // Thursday (JS: 4)
    const date = thu.toISOString().slice(0, 10);
    const { status, body } = await get(`/resources/${hall.id}/hall-price?date=${date}&timeOfDay=night`);
    expect(status).toBe(200);
    expect((body as any).season).toBe('winter');
    expect((body as any).isThursday).toBe(true);
    expect(Number((body as any).thursdayPremiumPercent)).toBeGreaterThan(0);
    expect(Number((body as any).price)).toBe(
      Math.round(Number((body as any).basePrice) * (1 + Number((body as any).thursdayPremiumPercent) / 100)),
    );
    expect(Number((body as any).price)).toBeGreaterThan(Number((body as any).basePrice));
    const noDate = await get(`/resources/${hall.id}/hall-price?timeOfDay=night`);
    expect(noDate.status).toBe(400);
  });

  it('(e) viewing hours read is public and shaped', async () => {
    const vendors = await get('/vendors');
    expect(vendors.status).toBe(200);
    const hallVendor = (vendors.body as any[]).find((v) => (v.nameAr as string).includes('ليالينا'));
    expect(hallVendor).toBeTruthy();
    const { status, body } = await get(`/vendors/${hallVendor.id}/viewing-hours`);
    expect(status).toBe(200);
    expect((body as any).vendorId).toBe(hallVendor.id);
    // Unset (defaults) or set by the E2E run (Fri+Sat 10:00-18:00) — both are valid states.
    if ((body as any).set === false) {
      expect((body as any).fromTime).toBeNull();
    } else {
      expect((body as any).fromTime).toBe('10:00');
      expect((body as any).days).toEqual(expect.arrayContaining([5, 6]));
    }
  });
});

describe('Round 14 B6 — admin backend (notes 39-49)', () => {
  it('(a) owner self-delete is 403 (the owner cannot delete himself)', async () => {
    const admin = await ownerToken();
    const me = await req('GET', '/auth/me', admin);
    expect(me.status).toBe(200);
    const { status } = await req('DELETE', `/admin/users/${(me.body as any).id}`, admin);
    expect(status).toBe(403);
  });

  it('(b) plan edit rejects a negative price (400) and an unknown plan (404)', async () => {
    const admin = await ownerToken();
    const plans = await req('GET', '/subscriptions/plans', admin);
    expect(plans.status).toBe(200);
    const planId = ((plans.body as any[])[0] as any).id as string;
    const bad = await req('PATCH', `/subscriptions/plans/${planId}`, admin, { priceMonthly: -5 });
    expect(bad.status).toBe(400);
    const missing = await req('PATCH', '/subscriptions/plans/00000000-0000-0000-0000-000000000000', admin, { priceMonthly: 5 });
    expect(missing.status).toBe(404);
  });

  it('(c) reports future date range returns empty rows + zero totals', async () => {
    const admin = await ownerToken();
    const { status, body } = await req('GET', '/admin/reports/bookings-counts?from=2100-01-01&to=2100-12-31', admin);
    expect(status).toBe(200);
    expect((body as any).rows).toEqual([]);
    // R35 (D-3) — totals carry the second refund number too
    // (`refundsOwed`, still-owed on approved requests), 0 here.
    expect((body as any).totals).toEqual({ bookings: 0, orders: 0, revenue: 0, commissions: 0, refunds: 0, refundsOwed: 0 });
  });

  it('(d) merchant / employee search with no match returns empty', async () => {
    const admin = await ownerToken();
    const v = await req('GET', '/vendors?q=zzz-no-such-vendor', admin);
    expect(v.status).toBe(200);
    expect(v.body).toEqual([]);
    const e = await req('GET', '/admin/employees?q=zzz-no-such-employee', admin);
    expect(e.status).toBe(200);
    expect(e.body).toEqual([]);
  });

  it('(e) cleanup-orphans runs for the owner and reports counts', async () => {
    const admin = await ownerToken();
    const { status, body } = await req('POST', '/notifications/cleanup-orphans', admin);
    expect([200, 201]).toContain(status);
    expect((body as any).deleted).toBeDefined();
    expect((body as any).deletedVendors).toBeDefined();
    expect((body as any).deletedTickets).toBeDefined();
  });

  it('(f) approving a non-existent vendor is 404', async () => {
    const admin = await ownerToken();
    const { status } = await req('POST', '/vendors/00000000-0000-0000-0000-000000000000/approve', admin, {});
    expect(status).toBe(404);
  });
});

describe('Round 18 — vendor payments, courier suspend/availability, notifications pagination, revenue, owner deliveries', () => {
  it('(a) GET /payments/vendor: missing vendorId 400, unknown 404', async () => {
    const admin = await ownerToken();
    const missing = await req('GET', '/payments/vendor', admin);
    expect(missing.status).toBe(400);
    const unknown = await req('GET', '/payments/vendor?vendorId=00000000-0000-0000-0000-000000000000', admin);
    expect(unknown.status).toBe(404);
  });

  it('(b) GET /admin/reports/revenue: owner 200 with today/week/all; vendor 403', async () => {
    const admin = await ownerToken();
    const { status, body } = await req('GET', '/admin/reports/revenue', admin);
    expect(status).toBe(200);
    for (const w of ['today', 'week', 'all']) {
      expect((body as any)[w].revenue).toBeDefined();
      expect((body as any)[w].orders).toBeDefined();
      expect((body as any)[w].bookings).toBeDefined();
    }
    const vendorLogin = await req('POST', '/auth/login', undefined, { phone: '01000000001', password: seedPassword() });
    expect([200, 201]).toContain(vendorLogin.status);
    const denied = await req('GET', '/admin/reports/revenue', vendorLogin.body.token as string);
    expect(denied.status).toBe(403);
  });

  it('(c) GET /notifications pagination: limit=1 returns 1, garbage before is 400', async () => {
    const admin = await ownerToken();
    const one = await req('GET', '/notifications?limit=1', admin);
    expect(one.status).toBe(200);
    expect(Array.isArray(one.body)).toBe(true);
    expect((one.body as any[]).length).toBeLessThanOrEqual(1);
    const bad = await req('GET', '/notifications?before=not-a-date', admin);
    expect(bad.status).toBe(400);
  });

  it('(d) courier suspend/unsuspend + availability: unknown ids are 404', async () => {
    const admin = await ownerToken();
    const nil = '00000000-0000-0000-0000-000000000000';
    expect((await req('PATCH', `/couriers/${nil}/suspend`, admin)).status).toBe(404);
    expect((await req('PATCH', `/couriers/${nil}/unsuspend`, admin)).status).toBe(404);
    expect((await req('PATCH', `/couriers/${nil}/availability`, admin, { availability: 'busy' })).status).toBe(404);
  });

  it('(e) GET /deliveries: owner 200 array; vendor 403', async () => {
    const admin = await ownerToken();
    const { status, body } = await req('GET', '/deliveries', admin);
    expect(status).toBe(200);
    expect(Array.isArray(body)).toBe(true);
    const vendorLogin = await req('POST', '/auth/login', undefined, { phone: '01000000001', password: seedPassword() });
    const denied = await req('GET', '/deliveries', vendorLogin.body.token as string);
    expect(denied.status).toBe(403);
  });
});

// Round 47 (a) — ticket category is server-persisted: the creator's
// «تذاكري» and the admin «الدعم» list must agree. Before R47 the label
// lived only in the creator's in-memory frontend ticketMeta, so any other
// session (admin included) fell back to «شكوى» for an «اقتراح» ticket.
describe('Round 47 (a) — ticket category persisted on the server', () => {
  it('(a) POST /tickets with category suggestion stores it; owner list reads it back', async () => {
    const cust = await freshCustomer();
    const created = await req('POST', '/tickets', cust.token, {
      type: 'other', category: 'suggestion', subject: 'R47 suggestion ticket',
      description: 'Suggestion: add a vegetables section.', priority: 'medium',
    });
    expect([200, 201]).toContain(created.status);
    expect((created.body as any).category).toBe('suggestion');
    expect((created.body as any).type).toBe('other');
    const admin = await ownerToken();
    const list = await req('GET', '/tickets', admin);
    expect(list.status).toBe(200);
    const found = (list.body as any[]).find((t) => t.id === (created.body as any).id);
    expect(found).toBeTruthy();
    expect(found.category).toBe('suggestion');
    const detail = await req('GET', `/tickets/${(created.body as any).id}`, admin);
    expect(detail.status).toBe(200);
    expect((detail.body as any).category).toBe('suggestion');
  });

  it('(b) POST /tickets without category stores null (pre-R47 rows stay unlabelled)', async () => {
    const cust = await freshCustomer();
    const created = await req('POST', '/tickets', cust.token, {
      type: 'order_issue', subject: 'R47 no-category ticket',
      description: 'Order issue without a category.', priority: 'medium',
    });
    expect([200, 201]).toContain(created.status);
    expect((created.body as any).category == null).toBe(true);
  });

  it('(c) POST /tickets with an invalid category is 400', async () => {
    const cust = await freshCustomer();
    const bad = await req('POST', '/tickets', cust.token, {
      type: 'other', category: 'complainty', subject: 'R47 bad category',
      description: 'Invalid category value.', priority: 'medium',
    });
    expect(bad.status).toBe(400);
  });

  it('(d) type synonym suggestion alone is read as the category (old callers)', async () => {
    const cust = await freshCustomer();
    const created = await req('POST', '/tickets', cust.token, {
      type: 'suggestion', subject: 'R47 synonym ticket',
      description: 'Sent only type suggestion, no category field.', priority: 'medium',
    });
    expect([200, 201]).toContain(created.status);
    expect((created.body as any).type).toBe('other');
    expect((created.body as any).category).toBe('suggestion');
  });
});

describe('Round 48 — owner activation of pending accounts (live blocker 2026-12-04)', () => {
  let emailSeq = 0;
  async function freshEmailAccount() {
    // R61: email registration now REQUIRES a phone (unique Egyptian mobile
    // per account). The account still starts pending — no activation email
    // can be delivered while outbound mail is suspended, so it stays
    // pending until the owner vouches for it.
    const stamp = Date.now();
    const seq = emailSeq++;
    const email = `r48-${stamp}-${seq}@example.test`;
    // R61: phone must be unique per account AND per run (the suite is
    // re-runnable against the same DB) — derive it from the same stamp as
    // the email, with the per-call seq as the last digit. 015 is unused
    // by every seed/suite fixture, so it can never hit a seed phone.
    const phone = '015' + String(stamp % 10000000).padStart(7, '0') + String(seq);
    const reg = await req('POST', '/auth/register-email', undefined, {
      fullName: 'عميل اختبار تفعيل عام', email, password: 'TestPass2026!', phone,
    });
    expect([200, 201]).toContain(reg.status);
    expect((reg.body as any).sent).toBe(true);
    expect((reg.body as any).token).toBeFalsy();
    return { id: (reg.body as any).id as string, email, phone };
  }

  it('(a) email account with phone is pending: login refused, directory + details show pending, phone stored', async () => {
    const acc = await freshEmailAccount();
    const login = await req('POST', '/auth/login-email', undefined, { email: acc.email, password: 'TestPass2026!' });
    expect(login.status).toBe(401);
    expect(String((login.body as any).message || '')).toMatch(/not activated/i);
    const owner = await ownerToken();
    const pending = await req('GET', '/admin/users?pending=true', owner);
    expect(pending.status).toBe(200);
    const row = (pending.body as any[]).find((u: any) => u.id === acc.id);
    expect(row).toBeTruthy();
    expect(row.activationStatus).toBe('pending');
    expect(row.phone).toBe(acc.phone);
    const det = await req('GET', `/admin/users/${acc.id}/details`, owner);
    expect(det.status).toBe(200);
    expect((det.body as any).user.activationStatus).toBe('pending');
  });

  it('(b) owner POST /admin/users/:id/activate flips the flag — login works right after', async () => {
    const acc = await freshEmailAccount();
    const owner = await ownerToken();
    const act = await req('POST', `/admin/users/${acc.id}/activate`, owner, {});
    expect([200, 201]).toContain(act.status);
    expect((act.body as any).activated).toBe(true);
    expect((act.body as any).wasPending).toBe(true);
    expect((act.body as any).activationStatus).toBe('active');
    const login = await req('POST', '/auth/login-email', undefined, { email: acc.email, password: 'TestPass2026!' });
    expect([200, 201]).toContain(login.status);
    expect((login.body as any).token).toBeTruthy();
    const det = await req('GET', `/admin/users/${acc.id}/details`, owner);
    expect((det.body as any).user.activationStatus).toBe('active');
  });

  it('(c) activate is owner-only: customer 403, anonymous 401', async () => {
    const acc = await freshEmailAccount();
    const cust = await freshCustomer();
    const asCust = await req('POST', `/admin/users/${acc.id}/activate`, cust.token, {});
    expect(asCust.status).toBe(403);
    const anon = await req('POST', `/admin/users/${acc.id}/activate`, undefined, {});
    expect(anon.status).toBe(401);
    // Still pending after the refused attempts.
    const owner = await ownerToken();
    const det = await req('GET', `/admin/users/${acc.id}/details`, owner);
    expect((det.body as any).user.activationStatus).toBe('pending');
  });

  it('(d) activate is idempotent on an already-active account', async () => {
    const acc = await freshEmailAccount();
    const owner = await ownerToken();
    const first = await req('POST', `/admin/users/${acc.id}/activate`, owner, {});
    expect((first.body as any).activated).toBe(true);
    const second = await req('POST', `/admin/users/${acc.id}/activate`, owner, {});
    expect([200, 201]).toContain(second.status);
    expect((second.body as any).activated).toBe(true);
    expect((second.body as any).wasPending).toBe(false);
    const login = await req('POST', '/auth/login-email', undefined, { email: acc.email, password: 'TestPass2026!' });
    expect([200, 201]).toContain(login.status);
  });

  it('(e) reset parity (R48): owner reset ALSO activates an email account — temp login works', async () => {
    const acc = await freshEmailAccount();
    const owner = await ownerToken();
    const reset = await req('POST', `/admin/users/${acc.id}/reset-password`, owner, {});
    expect([200, 201]).toContain(reset.status);
    expect((reset.body as any).tempPassword).toBeTruthy();
    expect((reset.body as any).activated).toBe(true);
    const login = await req('POST', '/auth/login-email', undefined, { email: acc.email, password: (reset.body as any).tempPassword });
    expect([200, 201]).toContain(login.status);
    expect((login.body as any).token).toBeTruthy();
  });

  it('(f) activate of an unknown user is 404', async () => {
    const owner = await ownerToken();
    const res = await req('POST', '/admin/users/00000000-0000-0000-0000-000000000000/activate', owner, {});
    expect(res.status).toBe(404);
  });

  it('(g) activation is audit-logged as user.activated', async () => {
    const acc = await freshEmailAccount();
    const owner = await ownerToken();
    await req('POST', `/admin/users/${acc.id}/activate`, owner, {});
    const audit = await req('GET', '/admin/audit-log', owner);
    expect(audit.status).toBe(200);
    const row = (audit.body as any[]).find((a: any) => a.action === 'user.activated' && a.resourceId === acc.id);
    expect(row).toBeTruthy();
  });
});

describe('R56 F8 — vendor imageUrl (D-V1b-1)', () => {
  const IMG = 'https://example.com/r56-vendor-photo.jpg';

  it('POST /vendors persists imageUrl (the whitelist must not strip it)', async () => {
    const me = await freshCustomer();
    const cats = await get('/categories');
    expect(cats.status).toBe(200);
    const food = (cats.body as any[]).find((c: any) => c.slug === 'food') || (cats.body as any[])[0];
    expect(food).toBeTruthy();
    const name = 'نشاط صورة R56 F8 ' + Date.now();
    const { status, body } = await req('POST', '/vendors', me.token, {
      nameAr: name, categoryId: food.id, imageUrl: IMG,
    });
    expect([200, 201]).toContain(status);
    expect((body as any).imageUrl).toBe(IMG);
    const again = await req('GET', `/vendors/${(body as any).id}`, me.token);
    expect(again.status).toBe(200);
    expect((again.body as any).imageUrl).toBe(IMG);
  });

  it('PATCH /vendors/:id persists imageUrl, and a later PATCH without it leaves it untouched', async () => {
    const owner = await ownerToken();
    const vendors = await get('/vendors');
    expect(vendors.status).toBe(200);
    const vendor = (vendors.body as any[]).find((v) => (v.nameAr as string).includes('أبو يوسف'));
    expect(vendor).toBeTruthy();
    const patched = await req('PATCH', `/vendors/${vendor.id}`, owner, { imageUrl: IMG });
    expect(patched.status).toBe(200);
    expect((patched.body as any).imageUrl).toBe(IMG);
    // A PATCH that does not mention imageUrl must not wipe it.
    const untouched = await req('PATCH', `/vendors/${vendor.id}`, owner, {});
    expect(untouched.status).toBe(200);
    expect((untouched.body as any).imageUrl).toBe(IMG);
    const again = await req('GET', `/vendors/${vendor.id}`, owner);
    expect(again.status).toBe(200);
    expect((again.body as any).imageUrl).toBe(IMG);
    // Restore the shared e2e DB to its seed shape.
    const cleared = await req('PATCH', `/vendors/${vendor.id}`, owner, { imageUrl: null });
    expect(cleared.status).toBe(200);
    expect((cleared.body as any).imageUrl).toBeNull();
  });
});

// R63 — per-vendor payment methods (DESIGN.md, decisions D1–D12).
// Fresh vendors per test (own numbers, own product) so no seeded
// fixture is ever mutated — except (e)'s cash-only booking half,
// which uses the seeded field vendor and restores it to legacy
// derive mode (enabledPaymentMethods: null) in a finally, and
// resets it first so a crashed earlier run cannot poison this one.
describe('Round 63 — per-vendor payment methods', () => {
  async function seedLogin(phone: string, password: string): Promise<string> {
    const { status, body } = await req('POST', '/auth/login', undefined, { phone, password });
    expect([200, 201]).toContain(status);
    expect(body.token).toBeTruthy();
    return body.token as string;
  }
  const customerToken = () => seedLogin('01000000003', seedPassword());
  const fieldOwnerToken = () => seedLogin('01000000006', seedPassword());

  const R63_DETAILS = {
    bankAccount: 'EG001234567890123456789',
    wallets: { vodafone: '01001234567', etisalat: '01111234567' },
    instapay: 'chef@instapay',
  };

  async function makeR63Vendor(owner: { id: string; token: string }, tag: string) {
    const cats = await get('/categories');
    expect(cats.status).toBe(200);
    const rest = (cats.body as any[]).find((c: any) => c.slug === 'restaurants');
    expect(rest).toBeTruthy();
    const name = `نشاط R63 ${tag} ` + Date.now();
    const { status, body } = await req('POST', '/vendors', owner.token, {
      nameAr: name, categoryId: rest.id, city: 'ديرب نجم', area: 'وسط البلد',
    });
    expect([200, 201]).toContain(status);
    const vendorId = body.id as string;
    const admin = await ownerToken();
    const ap = await req('POST', `/vendors/${vendorId}/approve`, admin, {
      amountMonthly: 500, commissionPercent: 10,
    });
    expect([200, 201]).toContain(ap.status);
    const pd = await req('PATCH', `/vendors/${vendorId}/payment-details`, owner.token, {
      paymentDetails: R63_DETAILS,
    });
    expect(pd.status).toBe(200);
    const prod = await req('POST', `/vendors/${vendorId}/products`, owner.token, {
      nameAr: 'منتج اختبار R63', categoryId: rest.id, price: 50, stock: 100000,
    });
    expect([200, 201]).toContain(prod.status);
    return { vendorId, productId: prod.body.id as string };
  }

  async function setMethods(vendorId: string, token: string, enabled: string[] | null, details: any = R63_DETAILS) {
    return req('PATCH', `/vendors/${vendorId}/payment-details`, token, {
      paymentDetails: details,
      ...(enabled === undefined ? {} : { enabledPaymentMethods: enabled }),
    });
  }
  async function listMethods(vendorId: string, token: string) {
    const r = await req('GET', `/vendors/${vendorId}/payment-methods`, token);
    expect(r.status).toBe(200);
    return r.body.paymentMethods as string[];
  }
  async function orderAs(token: string, vendorId: string, productId: string, method: string, groupId?: string) {
    return req('POST', '/orders', token, {
      vendorId, items: [{ productId, quantity: 1 }],
      deliveryType: 'delivery', paymentMethod: method, place: 'ديرب نجم',
      ...(groupId ? { deliveryGroupId: groupId } : {}),
    });
  }
  let r63Seq = 0;
  const r63ReceiptNo = () => `R63-${Date.now()}-${r63Seq++}`;

  it('(a) enable/disable is reflected in the list; disabled method 400s, enabled method succeeds', async () => {
    const owner = await freshCustomer();
    const { vendorId, productId } = await makeR63Vendor(owner, 'a');
    const customer = await customerToken();
    // Legacy mode first: the vendor's own full read reports null.
    const before = await req('GET', `/vendors/${vendorId}`, owner.token);
    expect(before.status).toBe(200);
    expect((before.body as any).enabledPaymentMethods).toBeNull();
    const set = await setMethods(vendorId, owner.token, ['cash_on_delivery', 'vodafone_cash', 'instapay']);
    expect(set.status).toBe(200);
    expect((set.body as any).enabledPaymentMethods).toEqual(['cash_on_delivery', 'vodafone_cash', 'instapay']);
    const stranger = await freshCustomer();
    expect(await listMethods(vendorId, stranger.token)).toEqual([
      'cash_on_delivery', 'vodafone_cash', 'instapay',
    ]);
    // Disable InstaPay: the list drops it, orders with it 400.
    const dis = await setMethods(vendorId, owner.token, ['cash_on_delivery', 'vodafone_cash']);
    expect(dis.status).toBe(200);
    expect(await listMethods(vendorId, stranger.token)).toEqual(['cash_on_delivery', 'vodafone_cash']);
    const bad = await orderAs(customer, vendorId, productId, 'instapay');
    expect(bad.status).toBe(400);
    expect(String((bad.body as any).message ?? '')).toMatch(/does not offer this payment method/);
    const ok = await orderAs(customer, vendorId, productId, 'vodafone_cash');
    expect([200, 201]).toContain(ok.status);
    expect(ok.body.id).toBeTruthy();
  });

  it('(b) a method without a number cannot be enabled; save validation 400s (empty list, unknown code, duplicate, cash_on_site, bad format)', async () => {
    const owner = await freshCustomer();
    const { vendorId } = await makeR63Vendor(owner, 'b');
    const noNumber = await setMethods(vendorId, owner.token, ['cash_on_delivery', 'vodafone_cash', 'orange_cash']);
    expect(noNumber.status).toBe(400);
    expect(String((noNumber.body as any).message ?? '')).toMatch(/orange_cash.*requires a registered number/);
    const stranger = await freshCustomer();
    expect(await listMethods(vendorId, stranger.token)).not.toContain('orange_cash');
    expect((await setMethods(vendorId, owner.token, [])).status).toBe(400);
    expect((await setMethods(vendorId, owner.token, ['fawry'] as any)).status).toBe(400);
    expect((await setMethods(vendorId, owner.token, ['visa'] as any)).status).toBe(400);
    expect((await setMethods(vendorId, owner.token, ['cash_on_site'] as any)).status).toBe(400);
    expect((await setMethods(vendorId, owner.token, ['vodafone_cash', 'vodafone_cash'])).status).toBe(400);
    const badFormat = await setMethods(vendorId, owner.token, ['vodafone_cash'],
      { wallets: { vodafone: '12345' } });
    expect(badFormat.status).toBe(400);
    expect(String((badFormat.body as any).message ?? '')).toMatch(/Invalid number.*vodafone_cash/);
    // A valid save still works after the rejections.
    const ok = await setMethods(vendorId, owner.token, ['cash_on_delivery', 'vodafone_cash']);
    expect(ok.status).toBe(200);
  });

  it('(c) owner edits another vendor’s methods (audit row, no values) while a vendor editing another vendor’s -> 403', async () => {
    const owner = await freshCustomer();
    const { vendorId } = await makeR63Vendor(owner, 'c');
    const admin = await ownerToken();
    const edited = await setMethods(vendorId, admin, ['cash_on_delivery', 'vodafone_cash']);
    expect(edited.status).toBe(200);
    // The audit row exists, carries names + editedBy, never the numbers.
    const log = await req('GET', '/admin/audit-log', admin);
    expect(log.status).toBe(200);
    const row = (log.body as any[]).find((r) => r.action === 'vendor.payment_methods_updated' && r.resourceId === vendorId);
    expect(row).toBeTruthy();
    expect(row.details.enabled).toContain('vodafone_cash');
    expect(row.details.editedBy).toBe('owner');
    expect(JSON.stringify(row)).not.toContain('01001234567');
    expect(JSON.stringify(row)).not.toContain('EG001234567890123456789');
    // The vendor's own edit is audited as editedBy 'vendor'.
    const own = await setMethods(vendorId, owner.token, ['cash_on_delivery', 'vodafone_cash', 'instapay']);
    expect(own.status).toBe(200);
    const log2 = await req('GET', '/admin/audit-log', admin);
    const row2 = (log2.body as any[]).find((r) => r.action === 'vendor.payment_methods_updated' && r.resourceId === vendorId);
    expect(row2).toBeTruthy();
    expect(row2.details.editedBy).toBe('vendor');
    // A different vendor's owner — and a plain customer — both 403.
    const otherVendorOwner = await fieldOwnerToken();
    expect((await setMethods(vendorId, otherVendorOwner, ['cash_on_delivery'])).status).toBe(403);
    const stranger = await freshCustomer();
    expect((await setMethods(vendorId, stranger.token, ['cash_on_delivery'])).status).toBe(403);
  });

  it('(d) multi-vendor cart: shared deliveryGroupId, each vendor accepts only its own methods', async () => {
    const owner1 = await freshCustomer();
    const owner2 = await freshCustomer();
    const v1 = await makeR63Vendor(owner1, 'd1');
    const v2 = await makeR63Vendor(owner2, 'd2');
    expect((await setMethods(v1.vendorId, owner1.token, ['cash_on_delivery', 'vodafone_cash'])).status).toBe(200);
    expect((await setMethods(v2.vendorId, owner2.token, ['cash_on_delivery', 'instapay'])).status).toBe(200);
    const customer = await customerToken();
    const groupId = `r63-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    expect((await orderAs(customer, v1.vendorId, v1.productId, 'instapay', groupId)).status).toBe(400);
    const leg1 = await orderAs(customer, v1.vendorId, v1.productId, 'vodafone_cash', groupId);
    expect([200, 201]).toContain(leg1.status);
    expect(leg1.body.deliveryGroupId).toBe(groupId);
    expect((await orderAs(customer, v2.vendorId, v2.productId, 'vodafone_cash', groupId)).status).toBe(400);
    const leg2 = await orderAs(customer, v2.vendorId, v2.productId, 'instapay', groupId);
    expect([200, 201]).toContain(leg2.status);
    expect(leg2.body.deliveryGroupId).toBe(groupId);
    expect(leg2.body.vendorId).toBe(v2.vendorId);
  });

  it('(e) cash disabled -> COD 400, cash enabled -> success; cash-only vendor booking -> 400', async () => {
    const owner = await freshCustomer();
    const { vendorId, productId } = await makeR63Vendor(owner, 'e');
    const customer = await customerToken();
    expect((await setMethods(vendorId, owner.token, ['vodafone_cash'])).status).toBe(200);
    expect((await orderAs(customer, vendorId, productId, 'cash_on_delivery')).status).toBe(400);
    expect((await setMethods(vendorId, owner.token, ['vodafone_cash', 'cash_on_delivery'])).status).toBe(200);
    const cod = await orderAs(customer, vendorId, productId, 'cash_on_delivery');
    expect([200, 201]).toContain(cod.status);
    // Cash-only field vendor: prepaid-only bookings refuse cash AND
    // refuse the (disabled) direct method — both 400.
    const fieldTok = await fieldOwnerToken();
    const vendors = await get('/vendors');
    const field = (vendors.body as any[]).find((v) => (v.nameAr as string).includes('ملعب النجوم'));
    expect(field).toBeTruthy();
    const full = await req('GET', `/vendors/${field.id}/payment-methods`, fieldTok);
    expect(full.status).toBe(200);
    const fieldDetails = full.body.paymentDetails;
    // Reset first: a crashed earlier run must not leave the field cash-only.
    expect((await setMethods(field.id, fieldTok, null, fieldDetails)).status).toBe(200);
    try {
      expect((await setMethods(field.id, fieldTok, ['cash_on_delivery'], fieldDetails)).status).toBe(200);
      const resources = await get('/resources?type=field');
      expect(resources.status).toBe(200);
      const res = (resources.body as any[])[0];
      expect(res).toBeTruthy();
      const date = new Date(Date.now() + 300 * 86400000).toISOString().slice(0, 10);
      const cashBk = await req('POST', '/bookings', customer, {
        resourceId: res.id, date, startTime: '10:00', hoursCount: 1, paymentMethod: 'cash_on_delivery',
      });
      expect(cashBk.status).toBe(400);
      const directBk = await req('POST', '/bookings', customer, {
        resourceId: res.id, date, startTime: '10:00', hoursCount: 1, paymentMethod: 'vodafone_cash',
      });
      expect(directBk.status).toBe(400);
      expect(String((directBk.body as any).message ?? '')).toMatch(/does not offer this payment method/);
    } finally {
      // Restore the seeded field vendor to legacy derive mode.
      const back = await setMethods(field.id, fieldTok, null, fieldDetails);
      expect(back.status).toBe(200);
    }
  });

  it('(f) cash stays receipt-less: COD order receipt -> 400 (R60 regression)', async () => {
    const owner = await freshCustomer();
    const { vendorId, productId } = await makeR63Vendor(owner, 'f');
    const customer = await customerToken();
    const cod = await orderAs(customer, vendorId, productId, 'cash_on_delivery');
    expect([200, 201]).toContain(cod.status);
    const receipt = await req('POST', `/orders/${cod.body.id}/receipt`, customer, {
      method: 'cash_on_delivery', receiptNumber: r63ReceiptNo(), amount: Number(cod.body.total),
    });
    expect(receipt.status).toBe(400);
  });

  it('(g) in-flight order survives disable: receipt + vendor confirm still succeed on the stored method', async () => {
    const owner = await freshCustomer();
    const { vendorId, productId } = await makeR63Vendor(owner, 'g');
    const customer = await customerToken();
    const order = await orderAs(customer, vendorId, productId, 'instapay');
    expect([200, 201]).toContain(order.status);
    expect(order.body.status).toBe('awaiting_payment_confirmation');
    expect((await setMethods(vendorId, owner.token, ['cash_on_delivery', 'vodafone_cash'])).status).toBe(200);
    const rn = r63ReceiptNo();
    const sub = await req('POST', `/orders/${order.body.id}/receipt`, customer, {
      method: 'instapay', receiptNumber: rn, amount: Number(order.body.onlinePayableTotal),
    });
    expect([200, 201]).toContain(sub.status);
    expect(sub.body.paymentStatus).toBe('receipt_submitted');
    const conf = await req('POST', `/orders/${order.body.id}/confirm-receipt`, owner.token);
    expect([200, 201]).toContain(conf.status);
    expect(conf.body.paymentStatus).toBe('paid');
  });

  it('(h) disabling keeps the number: re-enable offers the method again without re-typing', async () => {
    const owner = await freshCustomer();
    const { vendorId, productId } = await makeR63Vendor(owner, 'h');
    const customer = await customerToken();
    expect((await setMethods(vendorId, owner.token, ['cash_on_delivery', 'instapay'])).status).toBe(200);
    // The number is still stored (owner full read) but not offered.
    const full = await req('GET', `/vendors/${vendorId}/payment-methods`, owner.token);
    expect(full.status).toBe(200);
    expect(full.body.paymentDetails?.wallets?.vodafone).toBe('01001234567');
    expect(full.body.paymentMethods).not.toContain('vodafone_cash');
    // Re-enable with the SAME paymentDetails — no re-typing.
    expect((await setMethods(vendorId, owner.token, ['cash_on_delivery', 'vodafone_cash', 'instapay'])).status).toBe(200);
    const stranger = await freshCustomer();
    expect(await listMethods(vendorId, stranger.token)).toContain('vodafone_cash');
    const ok = await orderAs(customer, vendorId, productId, 'vodafone_cash');
    expect([200, 201]).toContain(ok.status);
  });
});
