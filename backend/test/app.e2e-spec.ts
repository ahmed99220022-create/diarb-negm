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

// Legacy destructive-confirm contract: DELETE /admin/users/:id and
// POST /admin/reset require {confirmText: 'احذف', previewHash} where
// previewHash comes from the matching preview GET with the same token
// (wrong phrase -> 400, stale/wrong hash -> 409 PREVIEW_STALE).
// Check order: owner-only -> step-up -> phrase ->
// uuid/existence/protection -> hash. So non-owner probes stay
// phrase-less (403 fires first), while owner self/protected/unknown
// probes send the correct phrase with a dummy hash (existence/
// protection refuse before the hash is compared, and a real preview
// may itself refuse those targets).
const CONFIRM_PHRASE_ONLY = {
  confirmText: 'احذف',
  previewHash: '0'.repeat(64),
};
type ReqFn = (
  method: string,
  path: string,
  token?: string,
  payload?: unknown,
) => Promise<{ status: number; body: ApiRow }>;
async function deleteUserPreviewed(call: ReqFn, id: string, token: string) {
  const pv = await call('GET', `/admin/users/${id}/delete-preview`, token);
  expect(pv.status).toBe(200);
  expect(pv.body.previewHash).toBeTruthy();
  return call('DELETE', `/admin/users/${id}`, token, {
    confirmText: 'احذف',
    previewHash: pv.body.previewHash,
  });
}
// Same legacy destructive-confirm contract for the vendor hard-delete
// (2026-12-21): DELETE /vendors/:id requires {confirmText: 'احذف',
// previewHash} from GET /vendors/:id/delete-preview (actor-bound,
// expiring). Check order in deleteVendor: owner-only -> step-up ->
// phrase (400) -> uuid/existence (404) -> previewHash (409
// PREVIEW_STALE) -> manager/protected-identity (403) -> cascade
// guards (409). So a bare DELETE is a 400 before any guard, and a
// protected/D3 probe must preview first to reach the guard it pins.
async function deleteVendorPreviewed(call: ReqFn, id: string, token: string) {
  const pv = await call('GET', `/vendors/${id}/delete-preview`, token);
  expect(pv.status).toBe(200);
  expect(pv.body.previewHash).toBeTruthy();
  return call('DELETE', `/vendors/${id}`, token, {
    confirmText: 'احذف',
    previewHash: pv.body.previewHash,
  });
}

// R35 (D-40) — the seed fallback is gone: OWNER_PASSWORD must be set
// (same value the backend was started with); fail fast instead of
// guessing a published password.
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

// R35 (D-40) — every non-owner seed account shares SEED_DEFAULT_PASSWORD.
function seedPassword(): string {
  const pw = process.env.SEED_DEFAULT_PASSWORD;
  if (!pw)
    throw new Error('SEED_DEFAULT_PASSWORD env var is required (R35 D-40)');
  return pw;
}

let phoneSeq = 0;
async function freshCustomer(): Promise<ApiRow> {
  // Unique 11-digit phone per run (ms clock + sequence, no collisions
  // across re-runs on the same DB).
  const phone = `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
  // R35 D-01/D-69: register returns an activation code, NO token, and the
  // name must be 4 parts — verify the phone, then use the verify token.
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
  return { id: body.id, token: v.body.token } as ApiRow;
}

async function seededServiceProduct() {
  // Mirror test-e2e.py R8: vendor «أبو يوسف — كهرباء وصيانة» + its
  // product «محمود السباك». Fix round 12: that product's kind is
  // 'service' in the seed (and healed on the live DB by the boot
  // backfill) — match by vendor + name, not by kind.
  const vendors = await get('/vendors');
  expect(vendors.status).toBe(200);
  const vendor = mustRow(
    asRows(asRows(vendors.body)).find((v) =>
      String(v.nameAr).includes('أبو يوسف'),
    ),
  );
  expect(vendor).toBeTruthy();
  const prods = await get(`/vendors/${vendor.id}/products`);
  expect(prods.status).toBe(200);
  const prod = mustRow(
    asRows(asRows(prods.body)).find((p) => p.nameAr === 'محمود السباك'),
  );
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
  await registerServiceVendorWallet(vendor.id);
  return { vendorId: vendor.id, productId: prod.id };
}

async function registerServiceVendorWallet(vendorId: string) {
  for (const phone of ['01000000010', '01000000011', '01000000012']) {
    const { status, body } = await req('POST', '/auth/login', undefined, {
      phone,
      password: seedPassword(),
    });
    if (status !== 200 && status !== 201) continue;
    const pd = await req(
      'PATCH',
      `/vendors/${vendorId}/payment-details`,
      body.token,
      {
        paymentDetails: {
          wallets: { vodafone: '01001234567' },
          walletNames: { vodafone: 'محمد أحمد علي حسن' },
        },
      },
    );
    if (pd.status === 200) return;
  }
  throw new Error('could not register a wallet for the service vendor');
}

function tomorrow(): string {
  return new Date(Date.now() + 86400000).toISOString().slice(0, 10);
}

async function createServiceBooking(
  token: string,
  vendorId: string,
  productId: string,
) {
  const { status, body } = await req('POST', '/bookings/service', token, {
    vendorId,
    productId,
    date: tomorrow(),
    timeSlot: 'morning',
    paymentMethod: 'vodafone_cash',
    notes: 'R11 regression probe',
  });
  expect(status).toBe(201);
  expect(body.id).toBeTruthy();
  return body.id;
}

describe('Diarb Negm API (e2e smoke)', () => {
  it('API is up (start it with: bash run-local-e2e.sh)', async () => {
    const { status, body } = await get('/health');
    expect(status).toBe(200);
    expect(body.status).toBe('ok');
    expect(body.commit).toBeTruthy(); // minimal public disclosure (Team Q)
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
    for (const p of asRows(body))
      expect(['service', 'product']).toContain(p.kind);
    const maint = asRows(body).filter((p: ApiRow) =>
      p.nameAr?.startsWith('صيانة سيارات'),
    );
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
    expect(body.city).toEqual({
      nameAr: null,
      nameEn: null,
      slogan: null,
      governorate: null,
      coverage: null,
      mapCenter: null,
      zoneKeywords: null,
    });
    expect(body.adPackages).toEqual([
      { id: 'mo', name: 'شهري', days: 30, price: 200 },
    ] as ApiRow[]);
    expect(body.policyTexts).toEqual({
      fieldCancel: null,
      tableCancel: null,
      orderRefund: null,
    });
    expect(body.vendorVisibility).toBeNull();
  });

  it('(b) owner sets news_visible=true -> public read true; set back to false -> public read false', async () => {
    const admin = await ownerToken();
    const set1 = await req('POST', '/admin/config', admin, {
      key: 'news_visible',
      value: { visible: true },
    });
    expect(set1.status).toBe(201);
    expect((await get('/public-settings')).body.newsVisible).toBe(true);
    expect((await get('/public-settings')).body.vendorVisibility).toBeNull();
    const set2 = await req('POST', '/admin/config', admin, {
      key: 'news_visible',
      value: { visible: false },
    });
    expect(set2.status).toBe(201);
    expect((await get('/public-settings')).body.newsVisible).toBe(false);
    expect((await get('/public-settings')).body.vendorVisibility).toBeNull();
  });

  it('(c) deleteUser cascade covers service bookings', async () => {
    const admin = await ownerToken();
    const { vendorId, productId } = await seededServiceProduct();
    const user = await freshCustomer();
    const bookingId = await createServiceBooking(
      user.token,
      vendorId,
      productId,
    );
    const del = await deleteUserPreviewed(req, user.id, admin);
    expect(del.status).toBe(200);
    expect(del.body.deleted).toBe(true);
    const { status, body } = await req('GET', '/bookings', admin);
    expect(status).toBe(200);
    expect(asRows(asRows(body)).some((b) => b.id === bookingId)).toBe(false);
  });

  it('(d) owner DELETE /bookings/:id works for a service booking', async () => {
    const admin = await ownerToken();
    const { vendorId, productId } = await seededServiceProduct();
    const user = await freshCustomer();
    const bookingId = await createServiceBooking(
      user.token,
      vendorId,
      productId,
    );
    const del = await req('DELETE', `/bookings/${bookingId}`, admin);
    expect(del.status).toBe(200);
    expect(del.body.deleted).toBe(true);
    const list = await req('GET', '/bookings', admin);
    expect(list.status).toBe(200);
    expect(asRows(asRows(list.body)).some((b) => b.id === bookingId)).toBe(
      false,
    );
    const gone = await req('GET', `/bookings/${bookingId}`, admin);
    expect(gone.status).toBe(404);
    // Tidy up the probe account (the booking is already gone).
    const delUser = await deleteUserPreviewed(req, user.id, admin);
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
    const vendor = mustRow(
      asRows(asRows(vendors.body)).find((v) =>
        String(v.nameAr).includes(vendorNamePart),
      ),
    );
    expect(vendor).toBeTruthy();
    const prods = await get(`/vendors/${vendor.id}/products`);
    expect(prods.status).toBe(200);
    return asRows(prods.body);
  }

  it('(a) «محمود السباك» has kind service', async () => {
    const prods = await homeServiceVendorProducts('أبو يوسف');
    const plumber = mustRow(prods.find((p) => p.nameAr === 'محمود السباك'));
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

  it('(c) total service-kind products is 36 (21 home + 4 car + 5 mobile repair + 3 transport + 3 events photo; seed baseline, R36 DECISION 4)', async () => {
    const { status, body } = await get('/products');
    expect(status).toBe(200);
    const services = asRows(asRows(body)).filter((p) => p.kind === 'service');
    expect(services.length).toBe(36);
    const maint = services.filter((p: ApiRow) =>
      p.nameAr?.startsWith('صيانة سيارات'),
    );
    expect(maint.length).toBe(4);
    const mobRepair = services.filter(
      (p: ApiRow) =>
        p.nameAr?.startsWith('تغيير') ||
        p.nameAr?.startsWith('إصلاح منفذ') ||
        p.nameAr?.startsWith('صيانة برمجية'),
    );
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
    const { status, body } = await req('POST', '/auth/login', undefined, {
      phone,
      password,
    });
    expect([200, 201]).toContain(status);
    expect(body.token).toBeTruthy();
    return body.token;
  }
  const vendorToken = () => seedLogin('01000000001', String(seedPassword()));
  const customerToken = () => seedLogin('01000000003', String(seedPassword()));
  // The field vendor «ملعب النجوم الخماسي» is owned by 01000000006
  // (seed), not by the restaurant owner — a booking receipt for the
  // field must be confirmed with the FIELD owner's token.
  const fieldOwnerToken = () =>
    seedLogin('01000000006', String(seedPassword()));

  async function seededRestaurant(): Promise<ApiRow> {
    const vendors = await get('/vendors');
    expect(vendors.status).toBe(200);
    const vendor = mustRow(
      asRows(asRows(vendors.body)).find((v) =>
        String(v.nameAr).includes('الشيف'),
      ),
    );
    expect(vendor).toBeTruthy();
    const prods = await get(`/vendors/${vendor.id}/products`);
    expect(prods.status).toBe(200);
    const product = mustRow(
      asRows(asRows(prods.body)).find((p) => String(p.nameAr).includes('فراخ')),
    );
    expect(product).toBeTruthy();
    return { vendor, product } as ApiRow;
  }
  async function seededPharmacy(): Promise<ApiRow> {
    const vendors = await get('/vendors');
    expect(vendors.status).toBe(200);
    const vendor = mustRow(
      asRows(asRows(vendors.body)).find((v) =>
        String(v.nameAr).includes('النور'),
      ),
    );
    expect(vendor).toBeTruthy();
    const prods = await get(`/vendors/${vendor.id}/products`);
    expect(prods.status).toBe(200);
    expect(asRows(prods.body).length).toBeGreaterThan(0);
    return { vendor, product: asRows(asRows(prods.body))[0] } as ApiRow;
  }
  let receiptSeq = 0;
  const receiptNo = () => `R14-${Date.now()}-${receiptSeq++}`;

  async function makeOrder(
    token: string,
    vendorId: string,
    productId: string,
    method: string,
    deliveryGroupId?: string,
  ) {
    const { status, body } = await req('POST', '/orders', token, {
      vendorId,
      items: [{ productId, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: method,
      place: 'ديرب نجم',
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
    const { status, body } = await req(
      'GET',
      `/vendors/${vendor.id}/payment-methods`,
      token,
    );
    expect(status).toBe(200);
    expect(body.paymentMethods).toContain('instapay');
    expect(body.paymentMethods).toContain('bank_transfer');
    expect(body.paymentDetails?.wallets?.vodafone).toBe('01001234567');
    expect(body.paymentDetails?.wallets?.etisalat).toBe('01111234567');
    expect(body.paymentDetails?.instapay).toBe('chef@instapay');
    expect(String(body.paymentDetails?.bankAccount ?? '')).toMatch(/^EG00/);
    const byMethod = new Map(
      asRows(asRows(body.details)).map((d) => [d.method, d.value] as const),
    );
    expect(byMethod.get('vodafone_cash')).toBe('01001234567');
    expect(byMethod.get('etisalat_cash')).toBe('01111234567');
    expect(byMethod.get('instapay')).toBe('chef@instapay');
    expect(String(byMethod.get('bank_transfer') ?? '')).toMatch(/^EG00/);
    const alias = await req(
      'GET',
      `/vendors/${vendor.id}/payment-details`,
      token,
    );
    expect(alias.status).toBe(200);
    expect(alias.body.paymentDetails?.wallets?.vodafone).toBe('01001234567');
    // A fresh customer with no live order/booking with this vendor:
    // method names only, no values anywhere in the body.
    const stranger = await freshCustomer();
    const pub = await req(
      'GET',
      `/vendors/${vendor.id}/payment-methods`,
      stranger.token,
    );
    expect(pub.status).toBe(200);
    expect(pub.body.paymentMethods).toContain('instapay');
    expect(pub.body.paymentDetails).toEqual({} as ApiRow);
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
      method: 'instapay',
      receiptNumber: rn,
      amount: Number(order.onlinePayableTotal),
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
    expect(Number(view.body.receiptAmount)).toBe(
      Number(order.onlinePayableTotal),
    );
    const pending = await req('GET', '/payments/pending-receipts', vTok);
    expect(pending.status).toBe(200);
    const row = mustRow(
      asRows(asRows(pending.body)).find((r) => r.orderId === order.id),
    );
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
    expect(asRows(asRows(pool.body)).some((d) => d.orderId === order.id)).toBe(
      true,
    );
  });

  it('(c) receipt guards: wrong amount 400, COD 400, second pending 409, stranger 403, customer confirm 403', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await customerToken();
    const vTok = await vendorToken();
    const other = await freshCustomer();
    const order = await makeOrder(customer, vendor.id, product.id, 'instapay');
    const wrong = await req('POST', `/orders/${order.id}/receipt`, customer, {
      method: 'instapay',
      receiptNumber: receiptNo(),
      amount: Number(order.onlinePayableTotal) + 10,
    });
    expect(wrong.status).toBe(400);
    const stranger = await req(
      'POST',
      `/orders/${order.id}/receipt`,
      other.token,
      {
        method: 'instapay',
        receiptNumber: receiptNo(),
        amount: Number(order.onlinePayableTotal),
      },
    );
    expect(stranger.status).toBe(403);
    const ok = await req('POST', `/orders/${order.id}/receipt`, customer, {
      method: 'instapay',
      receiptNumber: receiptNo(),
      amount: Number(order.onlinePayableTotal),
    });
    expect([200, 201]).toContain(ok.status);
    const dup = await req('POST', `/orders/${order.id}/receipt`, customer, {
      method: 'instapay',
      receiptNumber: receiptNo(),
      amount: Number(order.onlinePayableTotal),
    });
    expect(dup.status).toBe(409);
    const custConfirm = await req(
      'POST',
      `/orders/${order.id}/confirm-receipt`,
      customer,
    );
    expect(custConfirm.status).toBe(403);
    // COD orders have no receipt: pay the courier on delivery.
    const cod = await makeOrder(
      customer,
      vendor.id,
      product.id,
      'cash_on_delivery',
    );
    const codReceipt = await req(
      'POST',
      `/orders/${cod.id}/receipt`,
      customer,
      {
        method: 'cash_on_delivery',
        receiptNumber: receiptNo(),
        amount: Number(cod.total),
      },
    );
    expect(codReceipt.status).toBe(400);
    // Leave the pending receipt confirmed so the fixture order ends paid.
    const conf = await req('POST', `/orders/${order.id}/confirm-receipt`, vTok);
    expect([200, 201]).toContain(conf.status);
  });

  // جولة إصلاح تدقيق الأدوار (F32): مهمة التوصيل تُنشأ عند تأكيد
  // الطلب فقط، لا عند إنشائه؛ وطلب الاستلام (pickup) لا مهمة له أبدًا.
  // (الحي: طلب DN-MXDESE7R-1POO بحالة «جديد» لم يظهر في المجمّع،
  // بينما الطلب المؤكد DN-MXDDNXTB-AX92 ظهر — وهذا هو السلوك الصحيح.)
  it('(F32) delivery task is created only on confirmation, never for pickup', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await customerToken();
    const vTok = await vendorToken();
    const admin = await ownerToken();
    const inPool = async (orderId: string) => {
      const pool = await req('GET', '/deliveries/pool', admin);
      expect(pool.status).toBe(200);
      return asRows(asRows(pool.body)).find((d) => d.orderId === orderId);
    };
    // 1) COD delivery order, still new: no task in the pool.
    const cod = await makeOrder(
      customer,
      vendor.id,
      product.id,
      'cash_on_delivery',
    );
    expect(cod.status).toBe('new');
    expect(await inPool(cod.id)).toBeUndefined();
    // 2) Vendor accepts it (confirmed): the task appears, fee 15.
    const acc = await req('PATCH', `/orders/${cod.id}/status`, vTok, {
      status: 'confirmed',
    });
    expect([200, 201]).toContain(acc.status);
    expect(acc.body.status).toBe('confirmed');
    const task = mustRow(await inPool(cod.id));
    expect(task).toBeTruthy();
    expect(Number(task.fee)).toBe(15);
    // 3) Pickup order, confirmed: still no task — the customer collects it.
    const { status: pStatus, body: pick } = await req(
      'POST',
      '/orders',
      customer,
      {
        vendorId: vendor.id,
        items: [{ productId: product.id, quantity: 1 }],
        deliveryType: 'pickup',
        paymentMethod: 'cash_on_delivery',
        place: 'ديرب نجم',
      },
    );
    expect([200, 201]).toContain(pStatus);
    expect(pick.id).toBeTruthy();
    expect(await inPool(pick.id)).toBeUndefined();
    const pAcc = await req('PATCH', `/orders/${pick.id}/status`, vTok, {
      status: 'confirmed',
    });
    expect([200, 201]).toContain(pAcc.status);
    expect(await inPool(pick.id)).toBeUndefined();
  });

  it('(d) vendor rejects a receipt -> order back to awaiting -> corrected resubmit -> confirm', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await customerToken();
    const vTok = await vendorToken();
    const order = await makeOrder(
      customer,
      vendor.id,
      product.id,
      'vodafone_cash',
    );
    const sub = await req('POST', `/orders/${order.id}/receipt`, customer, {
      method: 'vodafone_cash',
      receiptNumber: receiptNo(),
      amount: Number(order.onlinePayableTotal),
    });
    expect([200, 201]).toContain(sub.status);
    const rej = await req('POST', `/orders/${order.id}/reject-receipt`, vTok, {
      reason: 'رقم الإيصال غير واضح',
    });
    expect([200, 201]).toContain(rej.status);
    expect(rej.body.receiptStatus).toBe('rejected');
    expect(rej.body.paymentStatus).toBe('awaiting_payment_confirmation');
    const sub2 = await req('POST', `/orders/${order.id}/receipt`, customer, {
      method: 'vodafone_cash',
      receiptNumber: receiptNo(),
      amount: Number(order.onlinePayableTotal),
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
    const field = asRows(asRows(resources.body))[0];
    expect(field).toBeTruthy();
    const days = 100 + Math.floor(Math.random() * 50);
    const date = new Date(Date.now() + days * 86400000)
      .toISOString()
      .slice(0, 10);
    const startTime = [
      '10:00',
      '11:00',
      '12:00',
      '13:00',
      '14:00',
      '15:00',
      '16:00',
      '17:00',
    ][Math.floor(Math.random() * 8)];
    const { status, body } = await req('POST', '/bookings', customer, {
      resourceId: field.id,
      date,
      startTime,
      hoursCount: 1,
      paymentMethod: 'vodafone_cash',
    });
    expect([200, 201]).toContain(status);
    expect(body.id).toBeTruthy();
    const rn = receiptNo();
    const sub = await req('POST', `/bookings/${body.id}/receipt`, customer, {
      method: 'vodafone_cash',
      receiptNumber: rn,
      amount: Number(body.totalPrice),
    });
    expect([200, 201]).toContain(sub.status);
    expect(sub.body.paymentStatus).toBe('receipt_submitted');
    expect(sub.body.receiptStatus).toBe('pending');
    const pending = await req('GET', '/payments/pending-receipts', vTok);
    expect(pending.status).toBe(200);
    const row = mustRow(
      asRows(asRows(pending.body)).find((r) => r.bookingId === body.id),
    );
    expect(row).toBeTruthy();
    expect(row.customerPhone).toBe('01000000003');
    expect(row.receiptNumber).toBe(rn);
    const conf = await req(
      'POST',
      `/bookings/${body.id}/confirm-receipt`,
      vTok,
    );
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
    const leg1 = await makeOrder(
      customer,
      rest.vendor.id,
      rest.product.id,
      'instapay',
      groupId,
    );
    // Attach the group id via a second leg created with the same group:
    // createOrder accepts deliveryGroupId, so both legs share one checkout.
    const leg2res = await req('POST', '/orders', customer, {
      vendorId: pharm.vendor.id,
      items: [{ productId: pharm.product.id, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'vodafone_cash',
      place: 'ديرب نجم',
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
      method: 'instapay',
      receiptNumber: rn1,
      amount: Number(leg1.onlinePayableTotal),
    });
    expect([200, 201]).toContain(s1.status);
    const s2 = await req('POST', `/orders/${leg2.id}/receipt`, customer, {
      method: 'vodafone_cash',
      receiptNumber: rn2,
      amount: Number(leg2.onlinePayableTotal),
    });
    expect([200, 201]).toContain(s2.status);
    const pending = await req('GET', '/payments/pending-receipts', vTok);
    const rows = asRows(asRows(pending.body)).filter(
      (r) => r.orderId === leg1.id || r.orderId === leg2.id,
    );
    expect(rows.length).toBe(2);
    expect(Number(new Set(rows.map((r) => r.receiptNumber)).size)).toBe(2);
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
  const photoUrl = (tag: string, token: string) => {
    // Audit-api-edge H1: the owner segment must be the submitter.
    const sub = (
      JSON.parse(
        Buffer.from(token.split('.')[1], 'base64url').toString(),
      ) as ApiRow
    ).sub;
    void tag;
    return `http://127.0.0.1:${FAKE_STORAGE_PORT}/storage/v1/object/photos-private/receipt/${sub}/${crypto.randomUUID()}.jpg`; // P2-1: app-issued private ref shape
  };
  // audit-security: sensitive receipt photos are never echoed as public
  // URLs — responses carry a short-lived signed /uploads/private URL
  // for the same object path.
  const expectSignedReceiptPhoto = (actual: unknown, photo: string) => {
    const file = photo.split('/').pop();
    expect(typeof actual).toBe('string');
    expect(actual as string).toContain(`/uploads/private/receipt/`);
    expect(actual as string).toContain(`/${file}?b=photos-private&`);
    expect(actual as string).toContain('&sig=');
    expect(actual as string).not.toContain('/object/public/');
  };

  it('(g) R60 photo-only order receipt: submit -> vendor sees photo + no number -> confirm -> customer hears «وجاري تجهيز طلبك»', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await customerToken();
    const vTok = await vendorToken();
    const order = await makeOrder(customer, vendor.id, product.id, 'instapay');
    const photo = photoUrl(`g-${Date.now()}`, customer);
    const sub = await req('POST', `/orders/${order.id}/receipt`, customer, {
      method: 'instapay',
      receiptPhotoUrl: photo,
      amount: Number(order.onlinePayableTotal),
    });
    expect([200, 201]).toContain(sub.status);
    expect(sub.body.paymentStatus).toBe('receipt_submitted');
    expect(sub.body.receiptStatus).toBe('pending');
    expectSignedReceiptPhoto(sub.body.receiptPhotoUrl, photo);
    expect(sub.body.receiptNumber).toBeNull();
    const view = await req('GET', `/orders/${order.id}`, vTok);
    expect(view.status).toBe(200);
    expectSignedReceiptPhoto(view.body.receiptPhotoUrl, photo);
    expect(view.body.receiptNumber).toBeNull();
    expect(view.body.customerPhone).toBe('01000000003');
    const pending = await req('GET', '/payments/pending-receipts', vTok);
    expect(pending.status).toBe(200);
    const row = mustRow(
      asRows(asRows(pending.body)).find((r) => r.orderId === order.id),
    );
    expect(row).toBeTruthy();
    expectSignedReceiptPhoto(row.receiptPhotoUrl, photo);
    expect(row.receiptNumber).toBeNull();
    // The vendor's bell carries the photo URL and never renders
    // «إيصال رقم undefined» for a photo-only receipt.
    const bell = await req('GET', '/notifications?limit=100', vTok);
    expect(bell.status).toBe(200);
    const note = mustRow(
      asRows(asRows(bell.body)).find(
        (n) =>
          n.data?.orderId === order.id && n.titleAr === 'إيصال دفع جديد لطلب',
      ),
    );
    expect(note).toBeTruthy();
    expectSignedReceiptPhoto(note.data.receiptPhotoUrl, photo);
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
    const cnote = mustRow(
      asRows(asRows(cbell.body)).find(
        (n) => n.data?.orderId === order.id && n.titleAr === 'تم تأكيد الدفع',
      ),
    );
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
    const photo = photoUrl(`h-${Date.now()}`, customer);
    const sub = await req('POST', `/orders/${order.id}/receipt`, customer, {
      method: 'instapay',
      receiptNumber: rn,
      receiptPhotoUrl: photo,
      amount: Number(order.onlinePayableTotal),
    });
    expect([200, 201]).toContain(sub.status);
    expect(sub.body.receiptNumber).toBe(rn);
    expectSignedReceiptPhoto(sub.body.receiptPhotoUrl, photo);
    const pending = await req('GET', '/payments/pending-receipts', vTok);
    const row = mustRow(
      asRows(asRows(pending.body)).find((r) => r.orderId === order.id),
    );
    expect(row).toBeTruthy();
    expect(row.receiptNumber).toBe(rn);
    expectSignedReceiptPhoto(row.receiptPhotoUrl, photo);
    const bell = await req('GET', '/notifications?limit=100', vTok);
    const note = mustRow(
      asRows(asRows(bell.body)).find(
        (n) =>
          n.data?.orderId === order.id && n.titleAr === 'إيصال دفع جديد لطلب',
      ),
    );
    expect(note).toBeTruthy();
    expect(note.bodyAr).toContain('إيصال رقم');
    expect(note.bodyAr).toContain(rn);
    expect(note.bodyAr).toContain('صورة الإيصال');
    const conf = await req('POST', `/orders/${order.id}/confirm-receipt`, vTok);
    expect(conf.body.paymentStatus).toBe('paid');
  });

  it('(i) R60 photo-only on a wallet order (vodafone_cash): same receipt path, confirm works', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await customerToken();
    const vTok = await vendorToken();
    const order = await makeOrder(
      customer,
      vendor.id,
      product.id,
      'vodafone_cash',
    );
    const photo = photoUrl(`i-${Date.now()}`, customer);
    const sub = await req('POST', `/orders/${order.id}/receipt`, customer, {
      method: 'vodafone_cash',
      receiptPhotoUrl: photo,
      amount: Number(order.onlinePayableTotal),
    });
    expect([200, 201]).toContain(sub.status);
    expect(sub.body.paymentStatus).toBe('receipt_submitted');
    expectSignedReceiptPhoto(sub.body.receiptPhotoUrl, photo);
    const conf = await req('POST', `/orders/${order.id}/confirm-receipt`, vTok);
    expect(conf.body.paymentStatus).toBe('paid');
  });

  it('(j) R60 neither number nor photo -> 400; non-URL photo -> 400; rejected photo is cleared on resubmit', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await customerToken();
    const vTok = await vendorToken();
    const order = await makeOrder(customer, vendor.id, product.id, 'instapay');
    const neither = await req('POST', `/orders/${order.id}/receipt`, customer, {
      method: 'instapay',
      amount: Number(order.onlinePayableTotal),
    });
    expect(neither.status).toBe(400);
    const badUrl = await req('POST', `/orders/${order.id}/receipt`, customer, {
      method: 'instapay',
      receiptPhotoUrl: 'not-a-url',
      amount: Number(order.onlinePayableTotal),
    });
    expect(badUrl.status).toBe(400);
    // Photo submitted, vendor rejects it, customer resubmits with a
    // NUMBER only — the rejected photo URL must not stay attached.
    const photo = photoUrl(`j-${Date.now()}`, customer);
    const sub = await req('POST', `/orders/${order.id}/receipt`, customer, {
      method: 'instapay',
      receiptPhotoUrl: photo,
      amount: Number(order.onlinePayableTotal),
    });
    expect([200, 201]).toContain(sub.status);
    expectSignedReceiptPhoto(sub.body.receiptPhotoUrl, photo);
    const rej = await req('POST', `/orders/${order.id}/reject-receipt`, vTok, {
      reason: 'الصورة غير واضحة',
    });
    expect([200, 201]).toContain(rej.status);
    expect(rej.body.receiptStatus).toBe('rejected');
    const rn = receiptNo();
    const sub2 = await req('POST', `/orders/${order.id}/receipt`, customer, {
      method: 'instapay',
      receiptNumber: rn,
      amount: Number(order.onlinePayableTotal),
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
    const field = asRows(asRows(resources.body))[0];
    expect(field).toBeTruthy();
    const days = 100 + Math.floor(Math.random() * 50);
    const date = new Date(Date.now() + days * 86400000)
      .toISOString()
      .slice(0, 10);
    const startTime = [
      '10:00',
      '11:00',
      '12:00',
      '13:00',
      '14:00',
      '15:00',
      '16:00',
      '17:00',
    ][Math.floor(Math.random() * 8)];
    const { status, body } = await req('POST', '/bookings', customer, {
      resourceId: field.id,
      date,
      startTime,
      hoursCount: 1,
      paymentMethod: 'vodafone_cash',
    });
    expect([200, 201]).toContain(status);
    expect(body.id).toBeTruthy();
    const photo = photoUrl(`k-${Date.now()}`, customer);
    const sub = await req('POST', `/bookings/${body.id}/receipt`, customer, {
      method: 'vodafone_cash',
      receiptPhotoUrl: photo,
      amount: Number(body.totalPrice),
    });
    expect([200, 201]).toContain(sub.status);
    expect(sub.body.paymentStatus).toBe('receipt_submitted');
    expectSignedReceiptPhoto(sub.body.receiptPhotoUrl, photo);
    expect(sub.body.receiptNumber).toBeNull();
    const pending = await req('GET', '/payments/pending-receipts', vTok);
    const row = mustRow(
      asRows(asRows(pending.body)).find((r) => r.bookingId === body.id),
    );
    expect(row).toBeTruthy();
    expectSignedReceiptPhoto(row.receiptPhotoUrl, photo);
    const conf = await req(
      'POST',
      `/bookings/${body.id}/confirm-receipt`,
      vTok,
    );
    expect([200, 201]).toContain(conf.status);
    expect(conf.body.status).toBe('confirmed');
    expect(conf.body.paymentStatus).toBe('paid');
    // D2: bookings are neutral — «حجزك مؤكد», never preparation/delivery wording.
    const cbell = await req('GET', '/notifications?limit=100', customer);
    expect(cbell.status).toBe(200);
    const cnote = mustRow(
      asRows(asRows(cbell.body)).find(
        (n) => n.data?.bookingId === body.id && n.titleAr === 'تم تأكيد الحجز',
      ),
    );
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
    const { status, body } = await req('POST', '/auth/login', undefined, {
      phone,
      password,
    });
    expect([200, 201]).toContain(status);
    expect(body.token).toBeTruthy();
    return body.token;
  }
  const vendorTok = () => seedLogin('01000000001', String(seedPassword()));

  async function seededRestaurant() {
    const vendors = await get('/vendors');
    expect(vendors.status).toBe(200);
    const vendor = mustRow(
      asRows(asRows(vendors.body)).find((v) =>
        String(v.nameAr).includes('الشيف'),
      ),
    );
    expect(vendor).toBeTruthy();
    const prods = await get(`/vendors/${vendor.id}/products`);
    expect(prods.status).toBe(200);
    const product = mustRow(
      asRows(asRows(prods.body)).find((p) => String(p.nameAr).includes('فراخ')),
    );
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
    const { status, body } = await req(
      'GET',
      '/refunds/policy',
      customer.token,
    );
    expect(status).toBe(200);
    expect(body.noTopUp).toBe(true);
    const text = JSON.stringify(body);
    expect(text).toContain('صاحب النشاط');
    expect(text).not.toContain('يرفضه النشاط');
  });

  it('(b) no top-up endpoint exists anywhere (POST /wallet/topup -> 404)', async () => {
    const customer = await freshCustomer();
    const { status } = await req('POST', '/wallet/topup', customer.token, {
      amount: 100,
    });
    expect(status).toBe(404);
  });

  it('(c) cancelling a paid order creates a full refund request; admin approval credits the wallet', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const vTok = await vendorTok();
    const owner = await ownerToken();
    const order = await req('POST', '/orders', customer.token, {
      vendorId: vendor.id,
      items: [{ productId: product.id, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'vodafone_cash',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(order.status);
    const total = Number(order.body.total);
    expect(total).toBeGreaterThan(0);
    // R15 (R-30): receipt first — confirm-payment is receipt-gated.
    const receipt = await req(
      'POST',
      `/orders/${order.body.id}/receipt`,
      customer.token,
      {
        method: 'vodafone_cash',
        receiptNumber: `RCPT-JEST-C-${Date.now()}`,
        amount: total,
      },
    );
    expect([200, 201]).toContain(receipt.status);
    const paid = await req(
      'POST',
      `/orders/${order.body.id}/confirm-payment`,
      vTok,
    );
    expect(paid.body.paymentStatus).toBe('paid');
    const cancelled = await req(
      'POST',
      `/orders/${order.body.id}/cancel`,
      customer.token,
      { reason: 'غيرت رأيي' },
    );
    expect(cancelled.body.status).toBe('cancelled');
    expect(Number(cancelled.body.refund.amount)).toBe(total);
    expect(cancelled.body.refund.rule).toBe('order_preparing_full');
    expect(cancelled.body.refund.status).toBe('pending');
    const requestId = cancelled.body.refund.refundRequestId;
    expect(requestId).toBeTruthy();
    // No money moves before admin approval (note 18: the wallet is empty until then).
    expect(Number((await wallet(customer.token)).totalBalance)).toBe(0);
    const approved = await req('POST', `/refunds/${requestId}/approve`, owner);
    expect(approved.status).toBe(201);
    expect(approved.body.status).toBe('approved');
    const w = await wallet(customer.token);
    expect(Number(w.totalBalance)).toBe(total);
    const perVendor = mustRow(
      w.perVendor.find((p) => p.vendorId === vendor.id),
    );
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
      vendorId: vendor.id,
      items: [{ productId: product.id, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'vodafone_cash',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(order.status);
    const total = Number(order.body.total);
    // R15 (R-30): receipt first — confirm-payment is receipt-gated.
    const receipt = await req(
      'POST',
      `/orders/${order.body.id}/receipt`,
      customer.token,
      {
        method: 'vodafone_cash',
        receiptNumber: `RCPT-JEST-D-${Date.now()}`,
        amount: total,
      },
    );
    expect([200, 201]).toContain(receipt.status);
    await req('POST', `/orders/${order.body.id}/confirm-payment`, vTok);
    const cancelled = await req(
      'POST',
      `/orders/${order.body.id}/cancel`,
      customer.token,
      {},
    );
    const requestId = cancelled.body.refund.refundRequestId;
    await req('POST', `/refunds/${requestId}/approve`, owner);
    expect(Number((await wallet(customer.token)).totalBalance)).toBe(total);
    const next = await req('POST', '/orders', customer.token, {
      vendorId: vendor.id,
      items: [{ productId: product.id, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'vodafone_cash',
      place: 'ديرب نجم',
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
    const field = asRows(asRows(resources.body))[0];
    expect(field).toBeTruthy();
    const date = new Date(Date.now() + 60 * 86400000)
      .toISOString()
      .slice(0, 10);
    const booking = await req('POST', '/bookings', customer.token, {
      resourceId: field.id,
      date,
      startTime: '10:00',
      hoursCount: 1,
      paymentMethod: 'vodafone_cash',
    });
    expect([200, 201]).toContain(booking.status);
    const totalPrice = Number(booking.body.totalPrice);
    expect(totalPrice).toBeGreaterThan(0);
    // R35 (S9-D12 / D-39): customer mark-paid only DECLARES the
    // transfer — it sets paymentStatus='receipt_submitted', never
    // 'paid'. Only the vendor/owner confirming the receipt (the
    // confirm-payment endpoint) moves it to 'paid', and only then
    // does a cancel refund the full amount.
    const paid = await req(
      'POST',
      `/bookings/${booking.body.id}/mark-paid`,
      customer.token,
      {
        receiptNumber: `RCPT-JEST-E-${Date.now()}`,
        amount: totalPrice,
      },
    );
    expect(paid.body.paymentStatus).toBe('receipt_submitted');
    const confirmed = await req(
      'POST',
      `/bookings/${booking.body.id}/confirm-payment`,
      owner,
    );
    expect(confirmed.body.paymentStatus).toBe('paid');
    const cancelled = await req(
      'POST',
      `/bookings/${booking.body.id}/cancel`,
      customer.token,
    );
    expect(cancelled.body.status).toBe('cancelled');
    expect(Number(cancelled.body.refund.amount)).toBe(totalPrice);
    expect(cancelled.body.refund.rule).toBe('field_full_48h');
    const requestId = cancelled.body.refund.refundRequestId;
    await req('POST', `/refunds/${requestId}/approve`, owner);
    const w = await wallet(customer.token);
    const perVendor = mustRow(
      w.perVendor.find((p) => p.vendorId === field.vendorId),
    );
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
    return mustRow(asRows(body)[0]);
  }

  it('(a) seeded doctor carries follow-up defaults (count 2, prices [0, 50])', async () => {
    const doc = await firstDoctor();
    expect(doc.followUpCount).toBe(2);
    expect(doc.followUpPrices.map(Number)).toEqual([0, 50]);
  });

  it('(b) availability exposes doctorSettings (consultation price, dayOff/workingDay)', async () => {
    const doc = await firstDoctor();
    const { status, body } = await get(
      `/resources/${doc.id}/availability?date=${tomorrow()}`,
    );
    expect(status).toBe(200);
    expect(body.doctorSettings).toBeTruthy();
    expect(Number(body.doctorSettings.consultationPrice)).toBe(
      Number(doc.pricePerUnit),
    );
    expect(body.doctorSettings.followUpCount).toBe(2);
    expect(body.dayOff).toBe(false);
    expect(body.workingDay).toBe(true);
  });

  it('(c) doctor booking with a 2-part patient name -> 400 patient_name_four_parts_required', async () => {
    const doc = await firstDoctor();
    const user = await freshCustomer();
    const { status, body } = await req('POST', '/bookings', user.token, {
      resourceId: doc.id,
      date: tomorrow(),
      startTime: '10:00',
      paymentMethod: 'instapay',
      patientName: 'أحمد محمد',
    });
    expect(status).toBe(400);
    expect(body.reason).toBe('patient_name_four_parts_required');
    const delUser = await deleteUserPreviewed(req, user.id, await ownerToken());
    expect(delUser.status).toBe(200);
  });

  it('(d) doctor booking with an invalid visitReason -> 400', async () => {
    const doc = await firstDoctor();
    const user = await freshCustomer();
    const { status } = await req('POST', '/bookings', user.token, {
      resourceId: doc.id,
      date: tomorrow(),
      startTime: '10:00',
      paymentMethod: 'instapay',
      patientName: 'أحمد محمد علي حسن',
      visitReason: 'bogus',
    });
    expect(status).toBe(400);
    const delUser = await deleteUserPreviewed(req, user.id, await ownerToken());
    expect(delUser.status).toBe(200);
  });

  it('(e) doctor settings on a non-doctor resource -> 400', async () => {
    const admin = await ownerToken();
    const { status, body } = await get('/resources?type=field');
    expect(status).toBe(200);
    const field = asRows(asRows(body))[0];
    expect(field).toBeTruthy();
    const patched = await req('PATCH', `/resources/${field.id}`, admin, {
      followUpCount: 2,
    });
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
    return mustRow(asRows(body)[0]);
  }

  it('(a) resource reads return BOTH follow-up casings with identical values', async () => {
    const doc = await firstDoctor();
    expect(doc.followUpCount).toBe(doc.followupCount);
    expect(doc.followUpPrices.map(Number)).toEqual(
      doc.followupPrices.map(Number),
    );
    const { status, body } = await get(`/resources/${doc.id}`);
    expect(status).toBe(200);
    expect(body.followUpCount).toBe(body.followupCount);
    expect(body.followUpPrices.map(Number)).toEqual(
      body.followupPrices.map(Number),
    );
  });

  it('(b) GET /resources/:id/followups returns the config in both casings, patient null without a name', async () => {
    const doc = await firstDoctor();
    const { status, body } = await get(`/resources/${doc.id}/followups`);
    expect(status).toBe(200);
    expect(body.followUpCount).toBe(doc.followUpCount);
    expect(body.followupCount).toBe(doc.followupCount);
    expect(body.followUpPrices.map(Number)).toEqual(
      doc.followUpPrices.map(Number),
    );
    expect(body.followupPrices.map(Number)).toEqual(
      doc.followUpPrices.map(Number),
    );
    expect(body.patient).toBeNull();
    expect(body.followUps.length).toBe(body.followUpCount);
    expect(body.followUps.map((f: ApiRow) => Number(f.price))).toEqual(
      doc.followUpPrices.map(Number),
    );
  });

  it('(c) GET followups?patientName as GUEST: config only, patient state withheld', async () => {
    // fix-category-gates: حالة متابعات مريض بالاسم ليست للضيف —
    // الإعدادات بس وpatient=null (الحالة للمريض/الحاجز/المالك،
    // مغطاة في fix-category-gates.e2e-spec).
    const doc = await firstDoctor();
    const name = encodeURIComponent('مريض اختبار جديد أحمد');
    const { status, body } = await get(
      `/resources/${doc.id}/followups?patientName=${name}`,
    );
    expect(status).toBe(200);
    expect(body.patient).toBeNull();
    expect(body.followUpCount).toBe(doc.followUpCount);
  });

  it('(d) availability doctorSettings carries both casings', async () => {
    const doc = await firstDoctor();
    const { status, body } = await get(
      `/resources/${doc.id}/availability?date=${tomorrow()}`,
    );
    expect(status).toBe(200);
    expect(body.doctorSettings.followUpCount).toBe(
      body.doctorSettings.followupCount,
    );
    expect(body.doctorSettings.followUpPrices.map(Number)).toEqual(
      body.doctorSettings.followupPrices.map(Number),
    );
  });

  it('(e) GET followups on a non-doctor resource -> 400', async () => {
    const { status, body } = await get('/resources?type=field');
    expect(status).toBe(200);
    const field = asRows(asRows(body))[0];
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
    const hall = asRows(asRows(body))[0];
    expect(hall).toBeTruthy();
    return hall;
  }

  it('(a) GET /ads/types is public: 20+ general types', async () => {
    const { status, body } = await get('/ads/types');
    expect(status).toBe(200);
    expect(body.count).toBeGreaterThanOrEqual(20);
    for (const t of ['بيع', 'شراء', 'إيجار', 'حيوانات', 'مفقودات', 'عقارات']) {
      expect(body.types).toContain(t);
    }
  });

  it('(b) GET /ads/areas is public: «الكل» first, then city + villages', async () => {
    const { status, body } = await get('/ads/areas');
    expect(status).toBe(200);
    const areas = body.areas;
    expect(areas[0]).toBe('الكل');
    for (const a of [
      'ديرب نجم',
      'بهنيا',
      'المناحريت',
      'طحا المرج',
      'العصايد',
      'صفط زريق',
      'كفر الجنيدي',
    ]) {
      expect(areas).toContain(a);
    }
  });

  it('(c) GET /ads/unified is public: one merged section', async () => {
    const { status, body } = await get('/ads/unified');
    expect(status).toBe(200);
    expect(body.section).toBe('unified');
    // Fix round 15, R-18 — the single merged section is now named
    // «الإعلانات المبوبة» (was «إعلانات أهالي ديرب» in round 14).
    expect(body.sectionNameAr).toBe('الإعلانات المبوبة');
    expect(Array.isArray(body.ads)).toBe(true);
  });

  it('(d) hall price quote: Thursday costs more (premium applied)', async () => {
    const hall = await hallResource();
    const dec1 = new Date();
    dec1.setUTCFullYear(
      dec1.getUTCMonth() < 11
        ? dec1.getUTCFullYear()
        : dec1.getUTCFullYear() + 1,
      11,
      1,
    );
    const thu = nextWeekday(dec1, 4); // Thursday (JS: 4)
    const date = thu.toISOString().slice(0, 10);
    const { status, body } = await get(
      `/resources/${hall.id}/hall-price?date=${date}&timeOfDay=night`,
    );
    expect(status).toBe(200);
    expect(body.season).toBe('winter');
    expect(body.isThursday).toBe(true);
    expect(Number(body.thursdayPremiumPercent)).toBeGreaterThan(0);
    expect(Number(body.price)).toBe(
      Math.round(
        Number(body.basePrice) *
          (1 + Number(body.thursdayPremiumPercent) / 100),
      ),
    );
    expect(Number(body.price)).toBeGreaterThan(Number(body.basePrice));
    const noDate = await get(
      `/resources/${hall.id}/hall-price?timeOfDay=night`,
    );
    expect(noDate.status).toBe(400);
  });

  it('(e) viewing hours read is public and shaped', async () => {
    const vendors = await get('/vendors');
    expect(vendors.status).toBe(200);
    const hallVendor = mustRow(
      asRows(asRows(vendors.body)).find((v) =>
        String(v.nameAr).includes('ليالينا'),
      ),
    );
    expect(hallVendor).toBeTruthy();
    const { status, body } = await get(
      `/vendors/${hallVendor.id}/viewing-hours`,
    );
    expect(status).toBe(200);
    expect(body.vendorId).toBe(hallVendor.id);
    // Unset (defaults) or set by the E2E run (Fri+Sat 10:00-18:00) — both are valid states.
    if (body.set === false) {
      expect(body.fromTime).toBeNull();
    } else {
      expect(body.fromTime).toBe('10:00');
      expect(body.days).toEqual(expect.arrayContaining([5, 6]));
    }
  });
});

describe('Round 14 B6 — admin backend (notes 39-49)', () => {
  it('(a) owner self-delete is 403 (the owner cannot delete himself)', async () => {
    const admin = await ownerToken();
    const me = await req('GET', '/auth/me', admin);
    expect(me.status).toBe(200);
    const { status } = await req(
      'DELETE',
      `/admin/users/${me.body.id}`,
      admin,
      CONFIRM_PHRASE_ONLY,
    );
    expect(status).toBe(403);
  });

  it('(b) plan edit rejects a negative price (400) and an unknown plan (404)', async () => {
    const admin = await ownerToken();
    const plans = await req('GET', '/subscriptions/plans', admin);
    expect(plans.status).toBe(200);
    const planId = asRows(asRows(plans.body))[0].id;
    const bad = await req('PATCH', `/subscriptions/plans/${planId}`, admin, {
      priceMonthly: -5,
    });
    expect(bad.status).toBe(400);
    const missing = await req(
      'PATCH',
      '/subscriptions/plans/00000000-0000-0000-0000-000000000000',
      admin,
      { priceMonthly: 5 },
    );
    expect(missing.status).toBe(404);
  });

  it('(c) reports future date range returns empty rows + zero totals', async () => {
    const admin = await ownerToken();
    const { status, body } = await req(
      'GET',
      '/admin/reports/bookings-counts?from=2100-01-01&to=2100-12-31',
      admin,
    );
    expect(status).toBe(200);
    expect(body.rows).toEqual([]);
    // R35 (D-3) — totals carry the second refund number too
    // (`refundsOwed`, still-owed on approved requests), 0 here.
    // audit-decisions-6 (F-A3): pendingOwed سطر منفصل جديد — صفر
    // هنا لأنه لا توجد طلبات استرداد معلّقة في هذه القاعدة.
    expect(body.totals).toEqual({
      bookings: 0,
      orders: 0,
      revenue: 0,
      commissions: 0,
      refunds: 0,
      refundsOwed: 0,
      pendingOwed: 0,
    } as ApiRow);
  });

  it('(d) merchant / employee search with no match returns empty', async () => {
    const admin = await ownerToken();
    const v = await req('GET', '/vendors?q=zzz-no-such-vendor', admin);
    expect(v.status).toBe(200);
    expect(v.body).toEqual([]);
    const e = await req(
      'GET',
      '/admin/employees?q=zzz-no-such-employee',
      admin,
    );
    expect(e.status).toBe(200);
    expect(e.body).toEqual([]);
  });

  it('(e) cleanup-orphans runs for the owner and reports counts', async () => {
    const admin = await ownerToken();
    const { status, body } = await req(
      'POST',
      '/notifications/cleanup-orphans',
      admin,
    );
    expect([200, 201]).toContain(status);
    expect(body.deleted).toBeDefined();
    expect(body.deletedVendors).toBeDefined();
    expect(body.deletedTickets).toBeDefined();
  });

  it('(f) approving a non-existent vendor is 404', async () => {
    const admin = await ownerToken();
    const { status } = await req(
      'POST',
      '/vendors/00000000-0000-0000-0000-000000000000/approve',
      admin,
      {},
    );
    expect(status).toBe(404);
  });
});

describe('Round 18 — vendor payments, courier suspend/availability, notifications pagination, revenue, owner deliveries', () => {
  it('(a) GET /payments/vendor: missing vendorId 400, unknown 404', async () => {
    const admin = await ownerToken();
    const missing = await req('GET', '/payments/vendor', admin);
    expect(missing.status).toBe(400);
    const unknown = await req(
      'GET',
      '/payments/vendor?vendorId=00000000-0000-0000-0000-000000000000',
      admin,
    );
    expect(unknown.status).toBe(404);
  });

  it('(b) GET /admin/reports/revenue: owner 200 with today/week/all; vendor 403', async () => {
    const admin = await ownerToken();
    const { status, body } = await req('GET', '/admin/reports/revenue', admin);
    expect(status).toBe(200);
    for (const w of ['today', 'week', 'all']) {
      expect(asRow(body[w]).revenue).toBeDefined();
      expect(asRow(body[w]).orders).toBeDefined();
      expect(asRow(body[w]).bookings).toBeDefined();
    }
    const vendorLogin = await req('POST', '/auth/login', undefined, {
      phone: '01000000001',
      password: seedPassword(),
    });
    expect([200, 201]).toContain(vendorLogin.status);
    const denied = await req(
      'GET',
      '/admin/reports/revenue',
      vendorLogin.body.token,
    );
    expect(denied.status).toBe(403);
  });

  it('(c) GET /notifications pagination: limit=1 returns 1, garbage before is 400', async () => {
    const admin = await ownerToken();
    const one = await req('GET', '/notifications?limit=1', admin);
    expect(one.status).toBe(200);
    expect(Array.isArray(one.body)).toBe(true);
    expect(asRows(one.body).length).toBeLessThanOrEqual(1);
    const bad = await req('GET', '/notifications?before=not-a-date', admin);
    expect(bad.status).toBe(400);
  });

  it('(d) courier suspend/unsuspend + availability: unknown ids are 404', async () => {
    const admin = await ownerToken();
    const nil = '00000000-0000-0000-0000-000000000000';
    expect((await req('PATCH', `/couriers/${nil}/suspend`, admin)).status).toBe(
      404,
    );
    expect(
      (await req('PATCH', `/couriers/${nil}/unsuspend`, admin)).status,
    ).toBe(404);
    expect(
      (
        await req('PATCH', `/couriers/${nil}/availability`, admin, {
          availability: 'busy',
        })
      ).status,
    ).toBe(404);
  });

  it('(e) GET /deliveries: owner 200 array; vendor 403', async () => {
    const admin = await ownerToken();
    const { status, body } = await req('GET', '/deliveries', admin);
    expect(status).toBe(200);
    expect(Array.isArray(body)).toBe(true);
    const vendorLogin = await req('POST', '/auth/login', undefined, {
      phone: '01000000001',
      password: seedPassword(),
    });
    const denied = await req('GET', '/deliveries', vendorLogin.body.token);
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
      type: 'other',
      category: 'suggestion',
      subject: 'R47 suggestion ticket',
      description: 'Suggestion: add a vegetables section.',
      priority: 'medium',
    });
    expect([200, 201]).toContain(created.status);
    expect(created.body.category).toBe('suggestion');
    expect(created.body.type).toBe('other');
    const admin = await ownerToken();
    const list = await req('GET', '/tickets', admin);
    expect(list.status).toBe(200);
    const found = mustRow(
      asRows(asRows(list.body)).find((t) => t.id === created.body.id),
    );
    expect(found).toBeTruthy();
    expect(found.category).toBe('suggestion');
    const detail = await req('GET', `/tickets/${created.body.id}`, admin);
    expect(detail.status).toBe(200);
    expect(detail.body.category).toBe('suggestion');
  });

  it('(b) POST /tickets without category stores null (pre-R47 rows stay unlabelled)', async () => {
    const cust = await freshCustomer();
    const created = await req('POST', '/tickets', cust.token, {
      type: 'order_issue',
      subject: 'R47 no-category ticket',
      description: 'Order issue without a category.',
      priority: 'medium',
    });
    expect([200, 201]).toContain(created.status);
    expect(created.body.category == null).toBe(true);
  });

  it('(c) POST /tickets with an invalid category is 400', async () => {
    const cust = await freshCustomer();
    const bad = await req('POST', '/tickets', cust.token, {
      type: 'other',
      category: 'complainty',
      subject: 'R47 bad category',
      description: 'Invalid category value.',
      priority: 'medium',
    });
    expect(bad.status).toBe(400);
  });

  it('(d) type synonym suggestion alone is read as the category (old callers)', async () => {
    const cust = await freshCustomer();
    const created = await req('POST', '/tickets', cust.token, {
      type: 'suggestion',
      subject: 'R47 synonym ticket',
      description: 'Sent only type suggestion, no category field.',
      priority: 'medium',
    });
    expect([200, 201]).toContain(created.status);
    expect(created.body.type).toBe('other');
    expect(created.body.category).toBe('suggestion');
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
    const phone =
      '015' + String(stamp % 10000000).padStart(7, '0') + String(seq);
    const reg = await req('POST', '/auth/register-email', undefined, {
      fullName: 'عميل اختبار تفعيل عام',
      email,
      password: 'TestPass2026!',
      phone,
    });
    expect([200, 201]).toContain(reg.status);
    expect(reg.body.sent).toBe(true);
    expect(reg.body.token).toBeFalsy();
    return { id: reg.body.id, email, phone };
  }

  it('(a) email account with phone is pending: login refused, directory + details show pending, phone stored', async () => {
    const acc = await freshEmailAccount();
    const login = await req('POST', '/auth/login-email', undefined, {
      email: acc.email,
      password: 'TestPass2026!',
    });
    expect(login.status).toBe(401);
    expect(String(login.body.message || '')).toMatch(/غير مفعّل/);
    const owner = await ownerToken();
    const pending = await req('GET', '/admin/users?pending=true', owner);
    expect(pending.status).toBe(200);
    const row = mustRow(
      asRows(asRows(pending.body)).find((u: ApiRow) => u.id === acc.id),
    );
    expect(row).toBeTruthy();
    expect(row.activationStatus).toBe('pending');
    expect(row.phone).toBe(acc.phone);
    const det = await req('GET', `/admin/users/${acc.id}/details`, owner);
    expect(det.status).toBe(200);
    expect(det.body.user.activationStatus).toBe('pending');
  });

  it('(b) owner POST /admin/users/:id/activate flips the flag — login works right after', async () => {
    const acc = await freshEmailAccount();
    const owner = await ownerToken();
    const act = await req('POST', `/admin/users/${acc.id}/activate`, owner, {});
    expect([200, 201]).toContain(act.status);
    expect(act.body.activated).toBe(true);
    expect(act.body.wasPending).toBe(true);
    expect(act.body.activationStatus).toBe('active');
    const login = await req('POST', '/auth/login-email', undefined, {
      email: acc.email,
      password: 'TestPass2026!',
    });
    expect([200, 201]).toContain(login.status);
    expect(login.body.token).toBeTruthy();
    const det = await req('GET', `/admin/users/${acc.id}/details`, owner);
    expect(det.body.user.activationStatus).toBe('active');
  });

  it('(c) activate is owner-only: customer 403, anonymous 401', async () => {
    const acc = await freshEmailAccount();
    const cust = await freshCustomer();
    const asCust = await req(
      'POST',
      `/admin/users/${acc.id}/activate`,
      cust.token,
      {},
    );
    expect(asCust.status).toBe(403);
    const anon = await req(
      'POST',
      `/admin/users/${acc.id}/activate`,
      undefined,
      {},
    );
    expect(anon.status).toBe(401);
    // Still pending after the refused attempts.
    const owner = await ownerToken();
    const det = await req('GET', `/admin/users/${acc.id}/details`, owner);
    expect(det.body.user.activationStatus).toBe('pending');
  });

  it('(d) activate is idempotent on an already-active account', async () => {
    const acc = await freshEmailAccount();
    const owner = await ownerToken();
    const first = await req(
      'POST',
      `/admin/users/${acc.id}/activate`,
      owner,
      {},
    );
    expect(first.body.activated).toBe(true);
    const second = await req(
      'POST',
      `/admin/users/${acc.id}/activate`,
      owner,
      {},
    );
    expect([200, 201]).toContain(second.status);
    expect(second.body.activated).toBe(true);
    expect(second.body.wasPending).toBe(false);
    const login = await req('POST', '/auth/login-email', undefined, {
      email: acc.email,
      password: 'TestPass2026!',
    });
    expect([200, 201]).toContain(login.status);
  });

  it('(e) reset parity (R48): owner reset ALSO activates an email account — temp login works', async () => {
    const acc = await freshEmailAccount();
    const owner = await ownerToken();
    const reset = await req(
      'POST',
      `/admin/users/${acc.id}/reset-password`,
      owner,
      {},
    );
    expect([200, 201]).toContain(reset.status);
    expect(reset.body.tempPassword).toBeTruthy();
    expect(reset.body.activated).toBe(true);
    const login = await req('POST', '/auth/login-email', undefined, {
      email: acc.email,
      password: reset.body.tempPassword,
    });
    expect([200, 201]).toContain(login.status);
    expect(login.body.token).toBeTruthy();
  });

  it('(f) activate of an unknown user is 404', async () => {
    const owner = await ownerToken();
    const res = await req(
      'POST',
      '/admin/users/00000000-0000-0000-0000-000000000000/activate',
      owner,
      {},
    );
    expect(res.status).toBe(404);
  });

  it('(g) activation is audit-logged as user.activated', async () => {
    const acc = await freshEmailAccount();
    const owner = await ownerToken();
    await req('POST', `/admin/users/${acc.id}/activate`, owner, {});
    const audit = await req('GET', '/admin/audit-log', owner);
    expect(audit.status).toBe(200);
    const row = mustRow(
      asRows(asRows(audit.body)).find(
        (a: ApiRow) => a.action === 'user.activated' && a.resourceId === acc.id,
      ),
    );
    expect(row).toBeTruthy();
  });
});

describe('R56 F8 — vendor imageUrl (D-V1b-1)', () => {
  const IMG = 'https://example.com/r56-vendor-photo.jpg';

  it('POST /vendors persists imageUrl (the whitelist must not strip it)', async () => {
    const me = await freshCustomer();
    const cats = await get('/categories');
    expect(cats.status).toBe(200);
    const food =
      asRows(asRows(cats.body)).find((c: ApiRow) => c.slug === 'food') ||
      asRows(asRows(cats.body))[0];
    expect(food).toBeTruthy();
    const name = 'نشاط صورة R56 F8 ' + Date.now();
    const { status, body } = await req('POST', '/vendors', me.token, {
      nameAr: name,
      categoryId: food.id,
      imageUrl: IMG,
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
    });
    expect([200, 201]).toContain(status);
    expect(body.imageUrl).toBe(IMG);
    const again = await req('GET', `/vendors/${body.id}`, me.token);
    expect(again.status).toBe(200);
    expect(again.body.imageUrl).toBe(IMG);
  });

  it('PATCH /vendors/:id persists imageUrl, and a later PATCH without it leaves it untouched', async () => {
    const owner = await ownerToken();
    const vendors = await get('/vendors');
    expect(vendors.status).toBe(200);
    const vendor = mustRow(
      asRows(asRows(vendors.body)).find((v) =>
        String(v.nameAr).includes('أبو يوسف'),
      ),
    );
    expect(vendor).toBeTruthy();
    const patched = await req('PATCH', `/vendors/${vendor.id}`, owner, {
      imageUrl: IMG,
    });
    expect(patched.status).toBe(200);
    expect(patched.body.imageUrl).toBe(IMG);
    // A PATCH that does not mention imageUrl must not wipe it.
    const untouched = await req('PATCH', `/vendors/${vendor.id}`, owner, {});
    expect(untouched.status).toBe(200);
    expect(untouched.body.imageUrl).toBe(IMG);
    const again = await req('GET', `/vendors/${vendor.id}`, owner);
    expect(again.status).toBe(200);
    expect(again.body.imageUrl).toBe(IMG);
    // Restore the shared e2e DB to its seed shape.
    const cleared = await req('PATCH', `/vendors/${vendor.id}`, owner, {
      imageUrl: null,
    });
    expect(cleared.status).toBe(200);
    expect(cleared.body.imageUrl).toBeNull();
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
    const { status, body } = await req('POST', '/auth/login', undefined, {
      phone,
      password,
    });
    expect([200, 201]).toContain(status);
    expect(body.token).toBeTruthy();
    return body.token;
  }
  const customerToken = () => seedLogin('01000000003', String(seedPassword()));
  const fieldOwnerToken = () =>
    seedLogin('01000000006', String(seedPassword()));

  // S4b — a name is now mandatory with every number (the OCR payee
  // check compares against it), so the fixture carries names too.
  const R63_DETAILS = {
    bankAccount: 'EG001234567890123456789',
    bankAccountName: 'محمد أحمد علي حسن',
    bankName: 'البنك الأهلي المصري',
    wallets: { vodafone: '01001234567', etisalat: '01111234567' },
    walletNames: {
      vodafone: 'محمد أحمد علي حسن',
      etisalat: 'محمد أحمد علي حسن',
    },
    instapay: 'chef@instapay',
    instapayName: 'محمد أحمد علي حسن',
  };

  async function makeR63Vendor(
    owner: { id: string; token: string },
    tag: string,
  ) {
    const cats = await get('/categories');
    expect(cats.status).toBe(200);
    const rest = mustRow(
      asRows(asRows(cats.body)).find((c: ApiRow) => c.slug === 'restaurants'),
    );
    expect(rest).toBeTruthy();
    const name = `نشاط R63 ${tag} ` + Date.now();
    const { status, body } = await req('POST', '/vendors', owner.token, {
      nameAr: name,
      categoryId: rest.id,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
    });
    expect([200, 201]).toContain(status);
    const vendorId = body.id;
    const admin = await ownerToken();
    const ap = await req('POST', `/vendors/${vendorId}/approve`, admin, {
      amountMonthly: 500,
      commissionPercent: 10,
    });
    expect([200, 201]).toContain(ap.status);
    // «ادفع الاشتراك الأول قبل النشر» (أحمد 2026-12-09): تاجر
    // الاختبار معتمَد باشتراك ولم يدفع بعد — المالك يسمح له بالنشر
    // الأول عشان اختبارات طرق الدفع تختبر الدفع مش البوابة.
    const allow = await req(
      'POST',
      `/subscriptions/vendor/${vendorId}/grant-trial`,
      admin,
      { days: 365 },
    );
    expect([200, 201]).toContain(allow.status);
    const pd = await req(
      'PATCH',
      `/vendors/${vendorId}/payment-details`,
      owner.token,
      {
        paymentDetails: R63_DETAILS,
      },
    );
    expect(pd.status).toBe(200);
    const prod = await req(
      'POST',
      `/vendors/${vendorId}/products`,
      owner.token,
      {
        description: 'وصف منتج اختبار',
        nameAr: 'منتج اختبار R63',
        categoryId: rest.id,
        price: 50,
        stock: 100000,
      },
    );
    expect([200, 201]).toContain(prod.status);
    return { vendorId, productId: prod.body.id };
  }

  async function setMethods(
    vendorId: string,
    token: string,
    enabled: string[] | null,
    details: Record<string, unknown> = R63_DETAILS,
  ) {
    return req('PATCH', `/vendors/${vendorId}/payment-details`, token, {
      paymentDetails: details,
      ...(enabled === undefined ? {} : { enabledPaymentMethods: enabled }),
    });
  }
  async function listMethods(vendorId: string, token: string) {
    const r = await req('GET', `/vendors/${vendorId}/payment-methods`, token);
    expect(r.status).toBe(200);
    return r.body.paymentMethods;
  }
  async function orderAs(
    token: string,
    vendorId: string,
    productId: string,
    method: string,
    groupId?: string,
  ) {
    return req('POST', '/orders', token, {
      vendorId,
      items: [{ productId, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: method,
      place: 'ديرب نجم',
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
    expect(before.body.enabledPaymentMethods).toBeNull();
    const set = await setMethods(vendorId, owner.token, [
      'cash_on_delivery',
      'vodafone_cash',
      'instapay',
    ]);
    expect(set.status).toBe(200);
    expect(set.body.enabledPaymentMethods).toEqual([
      'cash_on_delivery',
      'vodafone_cash',
      'instapay',
    ]);
    const stranger = await freshCustomer();
    expect(await listMethods(vendorId, stranger.token)).toEqual([
      'cash_on_delivery',
      'vodafone_cash',
      'instapay',
    ]);
    // Disable InstaPay: the list drops it, orders with it 400.
    const dis = await setMethods(vendorId, owner.token, [
      'cash_on_delivery',
      'vodafone_cash',
    ]);
    expect(dis.status).toBe(200);
    expect(await listMethods(vendorId, stranger.token)).toEqual([
      'cash_on_delivery',
      'vodafone_cash',
    ]);
    const bad = await orderAs(customer, vendorId, productId, 'instapay');
    expect(bad.status).toBe(400);
    expect(String(bad.body.message ?? '')).toMatch(/مش بيوفّر طريقة الدفع دي/);
    const ok = await orderAs(customer, vendorId, productId, 'vodafone_cash');
    expect([200, 201]).toContain(ok.status);
    expect(ok.body.id).toBeTruthy();
  });

  it('(b) a method without a number cannot be enabled; save validation 400s (empty list, unknown code, duplicate, cash_on_site, bad format)', async () => {
    const owner = await freshCustomer();
    const { vendorId } = await makeR63Vendor(owner, 'b');
    const noNumber = await setMethods(vendorId, owner.token, [
      'cash_on_delivery',
      'vodafone_cash',
      'orange_cash',
    ]);
    expect(noNumber.status).toBe(400);
    expect(String(noNumber.body.message ?? '')).toMatch(
      /orange_cash.*تحتاج رقمًا مسجلًا/,
    );
    const stranger = await freshCustomer();
    expect(await listMethods(vendorId, stranger.token)).not.toContain(
      'orange_cash',
    );
    expect((await setMethods(vendorId, owner.token, [])).status).toBe(400);
    expect((await setMethods(vendorId, owner.token, ['fawry'])).status).toBe(
      400,
    );
    expect((await setMethods(vendorId, owner.token, ['visa'])).status).toBe(
      400,
    );
    expect(
      (await setMethods(vendorId, owner.token, ['cash_on_site'])).status,
    ).toBe(400);
    expect(
      (
        await setMethods(vendorId, owner.token, [
          'vodafone_cash',
          'vodafone_cash',
        ])
      ).status,
    ).toBe(400);
    const badFormat = await setMethods(
      vendorId,
      owner.token,
      ['vodafone_cash'],
      { wallets: { vodafone: '12345' } },
    );
    expect(badFormat.status).toBe(400);
    expect(String(badFormat.body.message ?? '')).toMatch(
      /الرقم المسجل.*vodafone_cash/,
    );
    // A valid save still works after the rejections.
    const ok = await setMethods(vendorId, owner.token, [
      'cash_on_delivery',
      'vodafone_cash',
    ]);
    expect(ok.status).toBe(200);
  });

  it('(c) owner edits another vendor’s methods (audit row, no values) while a vendor editing another vendor’s -> 403', async () => {
    const owner = await freshCustomer();
    const { vendorId } = await makeR63Vendor(owner, 'c');
    const admin = await ownerToken();
    const edited = await setMethods(vendorId, admin, [
      'cash_on_delivery',
      'vodafone_cash',
    ]);
    expect(edited.status).toBe(200);
    // The audit row exists, carries names + editedBy, never the numbers.
    const log = await req('GET', '/admin/audit-log', admin);
    expect(log.status).toBe(200);
    const row = mustRow(
      asRows(asRows(log.body)).find(
        (r) =>
          r.action === 'vendor.payment_methods_updated' &&
          r.resourceId === vendorId,
      ),
    );
    expect(row).toBeTruthy();
    expect(asRow(row.details).enabled).toContain('vodafone_cash');
    expect(asRow(row.details).editedBy).toBe('owner');
    expect(JSON.stringify(row)).not.toContain('01001234567');
    expect(JSON.stringify(row)).not.toContain('EG001234567890123456789');
    // The vendor's own edit is audited as editedBy 'vendor'.
    const own = await setMethods(vendorId, owner.token, [
      'cash_on_delivery',
      'vodafone_cash',
      'instapay',
    ]);
    expect(own.status).toBe(200);
    const log2 = await req('GET', '/admin/audit-log', admin);
    const row2 = mustRow(
      asRows(asRows(log2.body)).find(
        (r) =>
          r.action === 'vendor.payment_methods_updated' &&
          r.resourceId === vendorId,
      ),
    );
    expect(row2).toBeTruthy();
    expect(asRow(row2.details).editedBy).toBe('vendor');
    // A different vendor's owner — and a plain customer — both 403.
    const otherVendorOwner = await fieldOwnerToken();
    expect(
      (await setMethods(vendorId, otherVendorOwner, ['cash_on_delivery']))
        .status,
    ).toBe(403);
    const stranger = await freshCustomer();
    expect(
      (await setMethods(vendorId, stranger.token, ['cash_on_delivery'])).status,
    ).toBe(403);
  });

  it('(d) multi-vendor cart: shared deliveryGroupId, each vendor accepts only its own methods', async () => {
    const owner1 = await freshCustomer();
    const owner2 = await freshCustomer();
    const v1 = await makeR63Vendor(owner1, 'd1');
    const v2 = await makeR63Vendor(owner2, 'd2');
    expect(
      (
        await setMethods(v1.vendorId, owner1.token, [
          'cash_on_delivery',
          'vodafone_cash',
        ])
      ).status,
    ).toBe(200);
    expect(
      (
        await setMethods(v2.vendorId, owner2.token, [
          'cash_on_delivery',
          'instapay',
        ])
      ).status,
    ).toBe(200);
    const customer = await customerToken();
    const groupId = `r63-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    expect(
      (await orderAs(customer, v1.vendorId, v1.productId, 'instapay', groupId))
        .status,
    ).toBe(400);
    const leg1 = await orderAs(
      customer,
      v1.vendorId,
      v1.productId,
      'vodafone_cash',
      groupId,
    );
    expect([200, 201]).toContain(leg1.status);
    expect(leg1.body.deliveryGroupId).toBe(groupId);
    expect(
      (
        await orderAs(
          customer,
          v2.vendorId,
          v2.productId,
          'vodafone_cash',
          groupId,
        )
      ).status,
    ).toBe(400);
    const leg2 = await orderAs(
      customer,
      v2.vendorId,
      v2.productId,
      'instapay',
      groupId,
    );
    expect([200, 201]).toContain(leg2.status);
    expect(leg2.body.deliveryGroupId).toBe(groupId);
    expect(leg2.body.vendorId).toBe(v2.vendorId);
  });

  it('(e) cash disabled -> COD 400, cash enabled -> success; cash-only vendor booking -> 400', async () => {
    const owner = await freshCustomer();
    const { vendorId, productId } = await makeR63Vendor(owner, 'e');
    const customer = await customerToken();
    expect(
      (await setMethods(vendorId, owner.token, ['vodafone_cash'])).status,
    ).toBe(200);
    expect(
      (await orderAs(customer, vendorId, productId, 'cash_on_delivery')).status,
    ).toBe(400);
    expect(
      (
        await setMethods(vendorId, owner.token, [
          'vodafone_cash',
          'cash_on_delivery',
        ])
      ).status,
    ).toBe(200);
    const cod = await orderAs(
      customer,
      vendorId,
      productId,
      'cash_on_delivery',
    );
    expect([200, 201]).toContain(cod.status);
    // Cash-only field vendor: prepaid-only bookings refuse cash AND
    // refuse the (disabled) direct method — both 400.
    const fieldTok = await fieldOwnerToken();
    const vendors = await get('/vendors');
    const field = mustRow(
      asRows(asRows(vendors.body)).find((v) =>
        String(v.nameAr).includes('ملعب النجوم'),
      ),
    );
    expect(field).toBeTruthy();
    const full = await req(
      'GET',
      `/vendors/${field.id}/payment-methods`,
      fieldTok,
    );
    expect(full.status).toBe(200);
    const fieldDetails = full.body.paymentDetails;
    // Reset first: a crashed earlier run must not leave the field cash-only.
    expect(
      (await setMethods(field.id, fieldTok, null, fieldDetails)).status,
    ).toBe(200);
    try {
      expect(
        (
          await setMethods(
            field.id,
            fieldTok,
            ['cash_on_delivery'],
            fieldDetails,
          )
        ).status,
      ).toBe(200);
      const resources = await get('/resources?type=field');
      expect(resources.status).toBe(200);
      const res = asRows(asRows(resources.body))[0];
      expect(res).toBeTruthy();
      const date = new Date(Date.now() + 300 * 86400000)
        .toISOString()
        .slice(0, 10);
      const cashBk = await req('POST', '/bookings', customer, {
        resourceId: res.id,
        date,
        startTime: '10:00',
        hoursCount: 1,
        paymentMethod: 'cash_on_delivery',
      });
      expect(cashBk.status).toBe(400);
      const directBk = await req('POST', '/bookings', customer, {
        resourceId: res.id,
        date,
        startTime: '10:00',
        hoursCount: 1,
        paymentMethod: 'vodafone_cash',
      });
      expect(directBk.status).toBe(400);
      expect(String(directBk.body.message ?? '')).toMatch(
        /مش بيوفّر طريقة الدفع دي/,
      );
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
    const cod = await orderAs(
      customer,
      vendorId,
      productId,
      'cash_on_delivery',
    );
    expect([200, 201]).toContain(cod.status);
    const receipt = await req(
      'POST',
      `/orders/${cod.body.id}/receipt`,
      customer,
      {
        method: 'cash_on_delivery',
        receiptNumber: r63ReceiptNo(),
        amount: Number(cod.body.total),
      },
    );
    expect(receipt.status).toBe(400);
  });

  it('(g) in-flight order survives disable: receipt + vendor confirm still succeed on the stored method', async () => {
    const owner = await freshCustomer();
    const { vendorId, productId } = await makeR63Vendor(owner, 'g');
    const customer = await customerToken();
    const order = await orderAs(customer, vendorId, productId, 'instapay');
    expect([200, 201]).toContain(order.status);
    expect(order.body.status).toBe('awaiting_payment_confirmation');
    expect(
      (
        await setMethods(vendorId, owner.token, [
          'cash_on_delivery',
          'vodafone_cash',
        ])
      ).status,
    ).toBe(200);
    const rn = r63ReceiptNo();
    const sub = await req(
      'POST',
      `/orders/${order.body.id}/receipt`,
      customer,
      {
        method: 'instapay',
        receiptNumber: rn,
        amount: Number(order.body.onlinePayableTotal),
      },
    );
    expect([200, 201]).toContain(sub.status);
    expect(sub.body.paymentStatus).toBe('receipt_submitted');
    const conf = await req(
      'POST',
      `/orders/${order.body.id}/confirm-receipt`,
      owner.token,
    );
    expect([200, 201]).toContain(conf.status);
    expect(conf.body.paymentStatus).toBe('paid');
  });

  it('(h) disabling keeps the number: re-enable offers the method again without re-typing', async () => {
    const owner = await freshCustomer();
    const { vendorId, productId } = await makeR63Vendor(owner, 'h');
    const customer = await customerToken();
    expect(
      (
        await setMethods(vendorId, owner.token, [
          'cash_on_delivery',
          'instapay',
        ])
      ).status,
    ).toBe(200);
    // The number is still stored (owner full read) but not offered.
    const full = await req(
      'GET',
      `/vendors/${vendorId}/payment-methods`,
      owner.token,
    );
    expect(full.status).toBe(200);
    expect(full.body.paymentDetails?.wallets?.vodafone).toBe('01001234567');
    expect(full.body.paymentMethods).not.toContain('vodafone_cash');
    // Re-enable with the SAME paymentDetails — no re-typing.
    expect(
      (
        await setMethods(vendorId, owner.token, [
          'cash_on_delivery',
          'vodafone_cash',
          'instapay',
        ])
      ).status,
    ).toBe(200);
    const stranger = await freshCustomer();
    expect(await listMethods(vendorId, stranger.token)).toContain(
      'vodafone_cash',
    );
    const ok = await orderAs(customer, vendorId, productId, 'vodafone_cash');
    expect([200, 201]).toContain(ok.status);
  });
});

// R64 follow-up W2 — issue 3 (owner sees ALL products in GET
// /products) + issue 4 (bookingsCounts ordersCancelled). Runs on the
// main API ($API_BASE) BEFORE the R64 describe: it creates a vendor /
// product / order but wipes nothing, so the seed fixtures stay intact
// for the suites after it.
describe('R64 follow-up W2 — admin product list + ordersCancelled', () => {
  async function makeW2Vendor(
    owner: { id: string; token: string },
    tag: string,
  ) {
    const cats = await get('/categories');
    expect(cats.status).toBe(200);
    const rest = mustRow(
      asRows(asRows(cats.body)).find((c: ApiRow) => c.slug === 'restaurants'),
    );
    expect(rest).toBeTruthy();
    const name = `نشاط R64f-W2 ${tag} ` + Date.now();
    const { status, body } = await req('POST', '/vendors', owner.token, {
      nameAr: name,
      categoryId: rest.id,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
    });
    expect([200, 201]).toContain(status);
    const vendorId = body.id;
    const admin = await ownerToken();
    const ap = await req('POST', `/vendors/${vendorId}/approve`, admin, {
      amountMonthly: 500,
      commissionPercent: 10,
    });
    expect([200, 201]).toContain(ap.status);
    // «ادفع الاشتراك الأول قبل النشر» (أحمد 2026-12-09): تاجر
    // الاختبار معتمَد باشتراك ولم يدفع بعد — المالك يسمح له بالنشر
    // الأول عشان اختبارات R64-W2 تختبر القايمة مش البوابة.
    const allow = await req(
      'POST',
      `/subscriptions/vendor/${vendorId}/grant-trial`,
      admin,
      { days: 365 },
    );
    expect([200, 201]).toContain(allow.status);
    const prod = await req(
      'POST',
      `/vendors/${vendorId}/products`,
      owner.token,
      {
        description: 'وصف منتج اختبار',
        nameAr: 'منتج اختبار R64f-W2',
        categoryId: rest.id,
        price: 50,
        stock: 100000,
      },
    );
    expect([200, 201]).toContain(prod.status);
    return {
      vendorId,
      productId: prod.body.id,
      categoryId: rest.id,
    };
  }

  it('(issue 3) a rejected vendor’s product is hidden publicly but visible to the owner', async () => {
    const owner = await freshCustomer();
    const { vendorId, productId } = await makeW2Vendor(owner, 'rej');
    const admin = await ownerToken();
    // Reject the vendor (owner-only status flip); the product row stays.
    const rej = await req('PATCH', `/vendors/${vendorId}/status`, admin, {
      status: 'rejected',
    });
    expect(rej.status).toBe(200);
    const v = await req('GET', `/vendors/${vendorId}`, admin);
    expect(v.status).toBe(200);
    expect(v.body.status).toBe('rejected');
    const inList = (arr: ApiRow[]) => arr.some((p) => p.id === productId);
    // Public (logged out) and a stranger still see approved-only.
    const pub = await get('/products');
    expect(pub.status).toBe(200);
    expect(inList(asRows(pub.body))).toBe(false);
    const stranger = await freshCustomer();
    const asStranger = await req('GET', '/products', stranger.token);
    expect(asStranger.status).toBe(200);
    expect(inList(asRows(asStranger.body))).toBe(false);
    // The vendor's owner still sees his own pending/rejected product…
    const asOwner = await req(
      'GET',
      `/products?vendorId=${vendorId}`,
      owner.token,
    );
    expect(asOwner.status).toBe(200);
    expect(inList(asRows(asOwner.body))).toBe(true);
    // …and the platform owner now sees it too (the fix: before, the
    // admin list applied the same approved-only filter as the public).
    const asAdmin = await req('GET', '/products', admin);
    expect(asAdmin.status).toBe(200);
    expect(inList(asRows(asAdmin.body))).toBe(true);
    const asAdminFiltered = await req(
      'GET',
      `/products?vendorId=${vendorId}`,
      admin,
    );
    expect(asAdminFiltered.status).toBe(200);
    expect(inList(asRows(asAdminFiltered.body))).toBe(true);
    // The per-vendor and by-id reads already treated admin as
    // privileged — unchanged behaviour, asserted so a regression shows.
    const byVendor = await req('GET', `/vendors/${vendorId}/products`, admin);
    expect(byVendor.status).toBe(200);
    expect(inList(asRows(byVendor.body))).toBe(true);
    const byId = await req('GET', `/products/${productId}`, admin);
    expect(byId.status).toBe(200);
    expect(byId.body.id).toBe(productId);
    const byIdPublic = await get(`/products/${productId}`);
    expect(byIdPublic.status).toBe(404);
  });

  it('(issue 4) bookingsCounts returns ordersCancelled; total + cancelled == every order', async () => {
    const admin = await ownerToken();
    const counts = await req('GET', '/admin/reports/bookings-counts', admin);
    expect(counts.status).toBe(200);
    expect(typeof counts.body.ordersTotal).toBe('number');
    expect(typeof counts.body.ordersCancelled).toBe('number');
    const orders = await req('GET', '/orders', admin);
    expect(orders.status).toBe(200);
    expect(counts.body.ordersTotal + counts.body.ordersCancelled).toBe(
      asRows(orders.body).length,
    );
    // Cancelling one order moves exactly one row from ordersTotal to
    // ordersCancelled; the sum (the dashboard headline) does not move.
    const owner = await freshCustomer();
    const { vendorId, productId } = await makeW2Vendor(owner, 'cx');
    const buyer = await freshCustomer();
    const created = await req('POST', '/orders', buyer.token, {
      vendorId,
      items: [{ productId, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'cash_on_delivery',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(created.status);
    expect(created.body.status).not.toBe('cancelled');
    const afterCreate = await req(
      'GET',
      '/admin/reports/bookings-counts',
      admin,
    );
    expect(afterCreate.body.ordersTotal).toBe(counts.body.ordersTotal + 1);
    expect(afterCreate.body.ordersCancelled).toBe(counts.body.ordersCancelled);
    const cx = await req(
      'POST',
      `/orders/${created.body.id}/cancel`,
      buyer.token,
      { reason: 'إلغاء اختبار W2' },
    );
    expect([200, 201]).toContain(cx.status);
    const afterCancel = await req(
      'GET',
      '/admin/reports/bookings-counts',
      admin,
    );
    expect(afterCancel.body.ordersTotal).toBe(counts.body.ordersTotal);
    expect(afterCancel.body.ordersCancelled).toBe(
      counts.body.ordersCancelled + 1,
    );
    expect(
      afterCancel.body.ordersTotal + afterCancel.body.ordersCancelled,
    ).toBe(counts.body.ordersTotal + counts.body.ordersCancelled + 1);
    // X1 consistency is untouched: ordersTotal still equals the
    // details-table TOTAL and windows.all.orders.
    expect(afterCancel.body.ordersTotal).toBe(
      asRow(afterCancel.body.totals || {}).orders,
    );
    expect(afterCancel.body.ordersTotal).toBe(
      asRow(asRow(afterCancel.body.windows || {}).all || {}).orders,
    );
  });
});

// Round 64 — owner deletes (D0–D5) + reset modes (D25–D33).
// Runs LAST in this file: the reset-modes describe WIPES the test
// DB (demo re-seeds, factory empties it) — nothing after it may
// depend on seed data. The API under test runs on $API_BASE.
// The bucket-failure tests need a second API on $API_BASE_FAIL
// booted with SUPABASE_URL pointing at the fake storage server
// this file starts (port 3999); they skip when API_BASE_FAIL is
// unset.
import * as http from 'http';
import * as fs from 'fs';
import * as path from 'path';

type ApiRow = {
  [key: string]: unknown;
  sub: string;
  action: string;
  activated: boolean;
  activationStatus: string;
  addressId: string;
  adPackages: ApiRow[];
  ads: ApiRow[];
  amount: number;
  amountDueOnline: number;
  app: string;
  approveBody: ApiRow;
  area: string;
  areas: string[];
  balance: number;
  bankAccount: string;
  basePrice: number;
  body: string;
  bodyAr: string;
  booking: ApiRow;
  bookingId: string;
  bookings: number;
  bucketPath: string;
  cashOnDeliveryFee: number;
  category: string;
  categoryId: string;
  checkedByDefault: unknown;
  city: ApiRow;
  code: string;
  commissions: number;
  commit: unknown;
  company: ApiRow;
  configured: unknown;
  consultationPrice: number;
  count: number;
  courier: ApiRow;
  couriers: ApiRow[];
  coverage: number | null;
  createdAt: string;
  customer: ApiRow;
  customerFee: number;
  customerName: string;
  customerPhone: string;
  data: ApiRow;
  dayOff: boolean;
  days: number;
  defaultDeliveryFee: number;
  deleted: boolean | number;
  deletedTickets: ApiRow[];
  deletedVendors: ApiRow[];
  deliveries: ApiRow[];
  deliveryGroupId: string;
  details: ApiRow[] | ApiRow;
  doctor: ApiRow;
  doctorSettings: ApiRow;
  editedBy: string;
  email: string;
  employee: ApiRow;
  enabled: string;
  enabledPaymentMethods: string[];
  entries: ApiRow[];
  errors: ApiRow[];
  etisalat: string;
  extras: ApiRow[];
  failed: ApiRow[];
  fee: number;
  followupCount: number;
  followUpCount: number;
  followupPrices: ApiRow[];
  followUpPrices: ApiRow[];
  followUps: ApiRow[];
  fromTime: string;
  governorate: string | null;
  groupOrderIds: string[];
  health: string;
  id: string;
  idempotentReplay: boolean;
  imageUrl: string;
  instapay: string;
  isThursday: boolean;
  kind: string;
  label: string;
  length: number;
  message: string;
  method: string;
  mode: string;
  name: string;
  nameAr: string | null;
  nameEn: string | null;
  net: number;
  newsVisible: boolean;
  no: string;
  noTopUp: boolean;
  offers: ApiRow[];
  onlinePayableTotal: number;
  openIssues: ApiRow;
  orange: string;
  order: ApiRow;
  orderDeleted: boolean;
  orderId: string;
  orderNumber: string;
  orders: number;
  ordersCancelled: number;
  ordersTotal: number;
  owed: number;
  owner: ApiRow;
  OWNER_PASSWORD: string;
  ownerToken: string;
  paidAt: string;
  path: unknown;
  patient: ApiRow;
  paymentDetails: ApiRow;
  paymentMethod: string;
  paymentMethods: string[];
  paymentStatus: string;
  pendingOwed: number;
  perVendor: ApiRow[];
  phone: string;
  place: string;
  placeName: string;
  plans: unknown;
  policyTexts: ApiRow;
  price: number;
  pricePerUnit: string;
  product: ApiRow;
  productId: string;
  quotes: ApiRow[];
  reachable: unknown;
  reason: string;
  receiptAmount: number;
  receiptMethod: string;
  receiptNumber: string;
  receiptPhotoUrl: string;
  receipts: ApiRow[];
  receiptStatus: string;
  refund: ApiRow;
  refundRequestId: string;
  refunds: number;
  refundsOwed: number;
  requestId: string;
  reset: boolean;
  resourceId: string;
  revenue: number;
  review: unknown;
  rows: ApiRow[];
  rule: string;
  season: string;
  section: string;
  sectionNameAr: string;
  seeded: ApiRow;
  seedError: string;
  sent: boolean;
  skip: unknown;
  slug: string;
  spared: ApiRow;
  stage: unknown;
  stars: number;
  status: string;
  storage: ApiRow;
  storageFailed: number;
  storageFailedPaths: string[];
  subscription: ApiRow;
  teamMemberships: ApiRow[];
  tempPassword: string;
  thursdayPremiumPercent: number;
  tickets: ApiRow[];
  titleAr: string;
  token: string;
  total: number;
  totalBalance: number;
  totalPrice: number;
  totals: ApiRow;
  transport: unknown;
  type: string;
  types: unknown;
  url: string;
  user: ApiRow;
  users: string[];
  value: number | string;
  vendor: ApiRow;
  vendorId: string;
  vendors: number | ApiRow[];
  vendorVisibility: unknown;
  vodafone: string;
  walletCreditApplied: number;
  walletNames: ApiRow;
  wallets: ApiRow;
  wasPending: boolean;
  we: string;
  windows: ApiRow;
  workingDay: boolean;
  writeHead: unknown;
  zoneId: string;
};
function asRows(value: unknown): ApiRow[] {
  return Array.isArray(value) ? (value as ApiRow[]) : [];
}
function asRow(value: unknown): ApiRow {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as ApiRow)
    : ({} as ApiRow);
}
function mustRow<T>(row: T | undefined): T {
  if (!row) throw new Error('expected API row to exist');
  return row;
}
type TestGlobals = {
  __d6AddrId?: string;
  __d6Place?: string;
  __d6SafatAddr2Id?: string;
  __d6SafatAddrId?: string;
  __d6SafatOrderId?: string;
  __s3OrderId?: string;
};

// R64 tests run against a SECOND API ($API_BASE_FAIL, own DB): the
// reset tests WIPE their database, so they must never share the main
// API's DB with the other suites in this file (a factory reset would
// delete the seed fixtures the other suites need). Skipped unless
// API_BASE_FAIL is set — boot the second API first (see REPORT-backend.md).
const FAIL_BASE = process.env.API_BASE_FAIL || '';
const r64Describe = FAIL_BASE ? describe : describe.skip;
async function reqB(
  method: string,
  path: string,
  token?: string,
  payload?: unknown,
) {
  const res = await fetch(FAIL_BASE + path, {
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
async function getB(path: string) {
  const res = await fetch(FAIL_BASE + path);
  const body = (await res.json().catch(() => ({}))) as ApiRow;
  return { status: res.status, body };
}
async function ownerTokenB(): Promise<string> {
  const ownerPassword = process.env.OWNER_PASSWORD;
  if (!ownerPassword)
    throw new Error('OWNER_PASSWORD env var is required (R35 D-40)');
  const { status, body } = await reqB('POST', '/auth/login', undefined, {
    phone: '01000000000',
    password: ownerPassword,
  });
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  return body.token;
}
let phoneSeqB = 0;
async function freshCustomerB(): Promise<ApiRow> {
  const phone = `010${String(Date.now()).slice(-8, -1)}${phoneSeqB++ % 10}`;
  const { status, body } = await reqB('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: 'R واحد واحد test user عام',
  });
  expect(status).toBe(201);
  expect(body.code).toBeTruthy();
  expect(body.id).toBeTruthy();
  const v = await reqB('POST', '/auth/verify-phone', undefined, {
    phone,
    code: body.code,
  });
  expect([200, 201]).toContain(v.status);
  expect(v.body.token).toBeTruthy();
  return { id: body.id, token: v.body.token } as ApiRow;
}

r64Describe('Round 64 — owner deletes (D0–D5)', () => {
  jest.setTimeout(120000);
  async function seedLoginB(phone: string, password: string): Promise<string> {
    const { status, body } = await reqB('POST', '/auth/login', undefined, {
      phone,
      password,
    });
    expect([200, 201]).toContain(status);
    expect(body.token).toBeTruthy();
    return body.token;
  }
  const customerToken = () => seedLoginB('01000000003', String(seedPassword()));
  const courierToken = () => seedLoginB('01000000004', String(seedPassword()));
  // S4b — names mandatory with numbers (see R63_DETAILS above).
  const R64_DETAILS = {
    bankAccount: 'EG001234567890123456789',
    bankAccountName: 'محمد أحمد علي حسن',
    bankName: 'البنك الأهلي المصري',
    wallets: { vodafone: '01001234567', etisalat: '01111234567' },
    walletNames: {
      vodafone: 'محمد أحمد علي حسن',
      etisalat: 'محمد أحمد علي حسن',
    },
    instapay: 'chef@instapay',
    instapayName: 'محمد أحمد علي حسن',
  };
  async function makeR64Vendor(
    owner: { id: string; token: string },
    tag: string,
    nameAr?: string,
  ) {
    const cats = await getB('/categories');
    expect(cats.status).toBe(200);
    const rest = mustRow(
      asRows(asRows(cats.body)).find((c: ApiRow) => c.slug === 'restaurants'),
    );
    expect(rest).toBeTruthy();
    const name = nameAr ?? `نشاط R64 ${tag} ` + Date.now();
    const { status, body } = await reqB('POST', '/vendors', owner.token, {
      nameAr: name,
      categoryId: rest.id,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
    });
    expect([200, 201]).toContain(status);
    const vendorId = body.id;
    const admin = await ownerTokenB();
    const ap = await reqB('POST', `/vendors/${vendorId}/approve`, admin, {
      amountMonthly: 500,
      commissionPercent: 10,
    });
    expect([200, 201]).toContain(ap.status);
    // بوابة «ادفع الأول» (أحمد 2026-12-09): السماح بالنشر الأول قبل الدفع.
    const allow = await reqB(
      'POST',
      `/subscriptions/vendor/${vendorId}/grant-trial`,
      admin,
      { days: 365 },
    );
    // grant-trial is a Nest POST with no @HttpCode -> 201 (every other
    // call site in this file accepts [200, 201]); exact 200 here hid
    // behind the API_BASE_FAIL skip and failed 7 R64 tests when run.
    expect([200, 201]).toContain(allow.status);
    const pd = await reqB(
      'PATCH',
      `/vendors/${vendorId}/payment-details`,
      owner.token,
      { paymentDetails: R64_DETAILS },
    );
    expect(pd.status).toBe(200);
    const prod = await reqB(
      'POST',
      `/vendors/${vendorId}/products`,
      owner.token,
      {
        description: 'وصف منتج اختبار',
        nameAr: 'منتج اختبار R64',
        categoryId: rest.id,
        price: 50,
        stock: 100000,
      },
    );
    expect([200, 201]).toContain(prod.status);
    return { vendorId, productId: prod.body.id };
  }
  let r64Seq = 0;
  const r64ReceiptNo = () => `R64-${Date.now()}-${r64Seq++}`;
  async function orderAs(
    token: string,
    vendorId: string,
    productId: string,
    method: string,
  ) {
    return reqB('POST', '/orders', token, {
      vendorId,
      items: [{ productId, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: method,
      place: 'ديرب نجم',
    });
  }
  async function paidOrder(
    customer: string,
    ownerTok: string,
    vendorId: string,
    productId: string,
  ) {
    const order = await orderAs(customer, vendorId, productId, 'vodafone_cash');
    expect([200, 201]).toContain(order.status);
    const rn = r64ReceiptNo();
    const sub = await reqB(
      'POST',
      `/orders/${order.body.id}/receipt`,
      customer,
      {
        method: 'vodafone_cash',
        receiptNumber: rn,
        amount: Number(order.body.total),
      },
    );
    expect([200, 201]).toContain(sub.status);
    const conf = await reqB(
      'POST',
      `/orders/${order.body.id}/confirm-receipt`,
      ownerTok,
    );
    expect([200, 201]).toContain(conf.status);
    expect(conf.body.paymentStatus).toBe('paid');
    return order.body;
  }
  // Settlement calc v2 (b1e3399f): a settlement pays out ONLY
  // platform-collected money (settled card), never vendor-collected
  // vodafone_cash. The card gateway is OFF, so seed ONE settled
  // card checkout session directly in the TEST db (synthetic
  // stand-in for the gateway webhook; settlementStatus='settled'
  // is the ground truth computeSettlement reads for platform-held
  // money; gateway stays OFF, no checkout/provider/card data).
  // R64 runs against the SECOND API ($API_BASE_FAIL, own DB):
  // run-e2e.sh names that DB ${E2E_DB_NAME}_fail — target it (or
  // $E2E_DB_NAME_FAIL when set), and require the source order row
  // to exist there so seeding the wrong DB fails loudly.
  async function seedSettledCardSessionB(
    orderId: string,
    customerId: string,
    amountEgp: number,
  ) {
    type PgClient = {
      connect(): Promise<void>;
      end(): Promise<void>;
      query(
        text: string,
        params?: unknown[],
      ): Promise<{ rowCount: number | null }>;
    };
    const { Client } = (await import('pg')) as unknown as {
      Client: new (config: {
        host?: string;
        port?: number;
        user?: string;
        database?: string;
      }) => PgClient;
    };
    const client = new Client({
      host: process.env.E2E_DB_HOST || '127.0.0.1',
      port: Number(process.env.E2E_DB_PORT || '5517'),
      user: process.env.E2E_DB_USER || 'diarbnegm',
      database:
        process.env.E2E_DB_NAME_FAIL ||
        (process.env.E2E_DB_NAME
          ? `${process.env.E2E_DB_NAME}_fail`
          : 'diarbnegm_ci_e2e_fail'),
    });
    await client.connect();
    try {
      const src = await client.query('SELECT id FROM orders WHERE id = $1', [
        orderId,
      ]);
      expect(src.rowCount).toBe(1);
      const stamp = `R64-STL-${Date.now()}`;
      const r = await client.query(
        `INSERT INTO card_gateway_checkout_sessions
           ("userId", purpose, "referenceId", "amountMinor", currency,
            status, provider, "providerSessionId", "idempotencyKey",
            "requestHash", metadata, "paidAt", "settlementStatus",
            "settledAt")
         VALUES ($1, 'order', $2, $3, 'EGP', 'paid', 'synthetic-e2e',
                 $4, $5, $6, '{}'::jsonb, NOW(), 'settled', NOW())`,
        [
          customerId,
          orderId,
          Math.round(amountEgp * 100),
          `synthetic-session-${stamp}`,
          `synthetic-idem-${stamp}`,
          'a'.repeat(64),
        ],
      );
      expect(r.rowCount).toBe(1);
    } finally {
      await client.end();
    }
  }
  async function auditRows(admin: string) {
    const log = await reqB('GET', '/admin/audit-log', admin);
    expect(log.status).toBe(200);
    return asRows(log.body);
  }

  it('(a) owner deletes a review -> {deleted:true}, row gone, audit row; non-owner -> 403', async () => {
    const owner = await freshCustomerB();
    const { vendorId, productId } = await makeR64Vendor(owner, 'rev');
    const customer = await customerToken();
    const order = await paidOrder(customer, owner.token, vendorId, productId);
    const admin = await ownerTokenB();
    const marked = await reqB('PATCH', `/orders/${order.id}/status`, admin, {
      status: 'delivered',
      force: true,
    });
    expect([200, 201]).toContain(marked.status);
    const review = await reqB('POST', '/reviews', customer, {
      vendorId,
      stars: 5,
      comment: 'ممتاز',
    });
    expect([200, 201]).toContain(review.status);
    // POST /reviews يرد {created, review: {...}} — المعرف داخل review.
    const reviewId = asRow(review.body.review).id;
    expect(reviewId).toBeTruthy();
    expect(
      (await reqB('DELETE', `/reviews/${reviewId}`, customer)).status,
    ).toBe(403);
    const del = await reqB('DELETE', `/reviews/${reviewId}`, admin);
    expect(del.status).toBe(200);
    expect(del.body.deleted).toBe(true);
    expect((await reqB('DELETE', `/reviews/${reviewId}`, admin)).status).toBe(
      404,
    );
    const row = mustRow(
      (await auditRows(admin)).find(
        (r) => r.action === 'review.deleted' && r.resourceId === reviewId,
      ),
    );
    expect(row).toBeTruthy();
    expect(asRow(row.details).stars).toBe(5);
  });

  it('(a2) audit-followup-4 W2 (RP-101): owner deletes a user report -> {deleted:true}, row gone, audit row; non-owner -> 403', async () => {
    const owner = await freshCustomerB();
    const { vendorId } = await makeR64Vendor(owner, 'rep');
    const customer = await customerToken();
    const admin = await ownerTokenB();
    const rep = await reqB('POST', '/reports', customer, {
      kind: 'content',
      targetId: vendorId,
      reason: 'محتوى مخالف — اختبار RP-101',
    });
    expect([200, 201]).toContain(rep.status);
    const reportId = rep.body.id;
    expect(reportId).toBeTruthy();
    expect(
      (await reqB('DELETE', `/admin/user-reports/${reportId}`, customer))
        .status,
    ).toBe(403);
    const del = await reqB('DELETE', `/admin/user-reports/${reportId}`, admin);
    expect(del.status).toBe(200);
    expect(del.body.deleted).toBe(true);
    expect(
      (await reqB('DELETE', `/admin/user-reports/${reportId}`, admin)).status,
    ).toBe(404);
    const listed = await reqB('GET', '/reports', admin);
    expect(listed.status).toBe(200);
    expect(
      asRows(asRows(listed.body)).some((r: ApiRow) => r.id === reportId),
    ).toBe(false);
    const row = mustRow(
      (await auditRows(admin)).find(
        (r) => r.action === 'user_report.deleted' && r.resourceId === reportId,
      ),
    );
    expect(row).toBeTruthy();
  });

  it('(b) protected identities: owner self / courier 01000000004 -> 403; 01000000007 is NOT protected -> 200', async () => {
    const admin = await ownerTokenB();
    const adminId = (
      await reqB('POST', '/auth/login', undefined, {
        phone: '01000000000',
        password: process.env.OWNER_PASSWORD,
      })
    ).body.id;
    expect(
      (
        await reqB(
          'DELETE',
          `/admin/users/${adminId}`,
          admin,
          CONFIRM_PHRASE_ONLY,
        )
      ).status,
    ).toBe(403);
    // Seed courier 01000000004: find his user id via the admin users list.
    const users = await reqB('GET', '/admin/users', admin);
    expect(users.status).toBe(200);
    const list = users.body.users ?? users.body;
    const courier = mustRow(
      asRows(asRows(list)).find((u: ApiRow) => u.phone === '01000000004'),
    );
    expect(courier).toBeTruthy();
    expect(
      (
        await reqB(
          'DELETE',
          `/admin/users/${courier.id}`,
          admin,
          CONFIRM_PHRASE_ONLY,
        )
      ).status,
    ).toBe(403);
    // R64-followup W1: 01000000007 never existed as a live account —
    // a fresh account on that phone is an ORDINARY account and the
    // owner CAN delete it (register + verify it, then delete -> 200).
    const reg = await reqB('POST', '/auth/register', undefined, {
      phone: '01000000007',
      password: 'TestPass2026!',
      fullName: 'عميل عادي اختبار سبعة',
    });
    let sevenId: string;
    if (reg.status === 201) {
      await reqB('POST', '/auth/verify-phone', undefined, {
        phone: '01000000007',
        code: reg.body.code,
      });
      sevenId = reg.body.id;
    } else {
      // Already registered by an earlier run — find it.
      const u2 = await reqB('GET', '/admin/users', admin);
      const l2 = u2.body.users ?? u2.body;
      const found = mustRow(
        asRows(asRows(l2)).find((u: ApiRow) => u.phone === '01000000007'),
      );
      expect(found).toBeTruthy();
      sevenId = found.id;
    }
    const delSeven = await deleteUserPreviewed(reqB, sevenId, admin);
    expect(delSeven.status).toBe(200);
    expect(delSeven.body.deleted).toBe(true);
  });

  it('(c) delivery in-flight -> 409, pending delivery -> 200; refund unsettled/approved -> 409 (finance #18)', async () => {
    const owner = await freshCustomerB();
    const { vendorId, productId } = await makeR64Vendor(owner, 'del');
    const customer = await customerToken();
    const admin = await ownerTokenB();
    const courier = await courierToken();
    // Two paid orders -> two delivery jobs.
    const o1 = await paidOrder(customer, owner.token, vendorId, productId);
    const o2 = await paidOrder(customer, owner.token, vendorId, productId);
    const dels = await reqB('GET', `/deliveries?vendorId=${vendorId}`, admin);
    expect(dels.status).toBe(200);
    const rows = dels.body.deliveries ?? dels.body;
    const d1 = mustRow(
      asRows(asRows(rows)).find((d: ApiRow) => d.orderId === o1.id),
    );
    const d2 = mustRow(
      asRows(asRows(rows)).find((d: ApiRow) => d.orderId === o2.id),
    );
    expect(d1).toBeTruthy();
    expect(d2).toBeTruthy();
    const acc = await reqB('POST', `/deliveries/${d1.id}/accept`, courier);
    expect([200, 201]).toContain(acc.status);
    expect((await reqB('DELETE', `/deliveries/${d1.id}`, admin)).status).toBe(
      409,
    );
    expect(
      (await reqB('DELETE', `/deliveries/${d1.id}`, customer)).status,
    ).toBe(403);
    const del2 = await reqB('DELETE', `/deliveries/${d2.id}`, admin);
    expect(del2.status).toBe(200);
    expect(del2.body.deleted).toBe(true);
    // Refund: cancel the paid order -> pending refund request.
    const cancelled = await reqB('POST', `/orders/${o1.id}/cancel`, customer, {
      reason: 'غيرت رأيي',
    });
    expect([200, 201]).toContain(cancelled.status);
    const refundId = cancelled.body.refund.refundRequestId;
    expect(refundId).toBeTruthy();
    expect((await reqB('DELETE', `/refunds/${refundId}`, admin)).status).toBe(
      409,
    );
    const approved = await reqB('POST', `/refunds/${refundId}/approve`, admin);
    expect([200, 201]).toContain(approved.status);
    const delRefund = await reqB('DELETE', `/refunds/${refundId}`, admin);
    expect(delRefund.status).toBe(409); // approved refund is undeletable
  });

  it('(d) receipt on a live order -> 409; after the order is cancelled -> 200', async () => {
    const owner = await freshCustomerB();
    const { vendorId, productId } = await makeR64Vendor(owner, 'rcpt');
    const customer = await customerToken();
    const admin = await ownerTokenB();
    const order = await orderAs(customer, vendorId, productId, 'vodafone_cash');
    expect([200, 201]).toContain(order.status);
    const rn = r64ReceiptNo();
    const sub = await reqB(
      'POST',
      `/orders/${order.body.id}/receipt`,
      customer,
      {
        method: 'vodafone_cash',
        receiptNumber: rn,
        amount: Number(order.body.total),
      },
    );
    expect([200, 201]).toContain(sub.status);
    const pending = await reqB(
      'GET',
      '/payments/pending-receipts',
      owner.token,
    );
    expect(pending.status).toBe(200);
    const rows = pending.body.receipts ?? pending.body;
    const receipt = mustRow(
      asRows(asRows(rows)).find((r: ApiRow) => r.orderId === order.body.id),
    );
    expect(receipt).toBeTruthy();
    expect(
      (await reqB('DELETE', `/receipts/${receipt.id}`, admin)).status,
    ).toBe(409);
    expect(
      (await reqB('DELETE', `/receipts/${receipt.id}`, customer)).status,
    ).toBe(403);
    const cancelled = await reqB(
      'POST',
      `/orders/${order.body.id}/cancel`,
      customer,
      { reason: 'إلغاء' },
    );
    expect([200, 201]).toContain(cancelled.status);
    const del = await reqB('DELETE', `/receipts/${receipt.id}`, admin);
    expect(del.status).toBe(200);
    expect(del.body.deleted).toBe(true);
  });

  it('(e) service-request, subscription and settlement deletes (review -> 200, paid settlement -> 409)', async () => {
    const customer = await customerToken();
    const admin = await ownerTokenB();
    const date = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
    const sr = await reqB('POST', '/service-requests', customer, {
      type: 'سباكة',
      area: 'وسط البلد',
      date,
      timeHour: 10,
      description: 'اختبار R64',
    });
    expect([200, 201]).toContain(sr.status);
    const srId = sr.body.id;
    expect(
      (await reqB('DELETE', `/service-requests/${srId}`, customer)).status,
    ).toBe(403);
    expect(
      (await reqB('DELETE', `/service-requests/${srId}`, admin)).status,
    ).toBe(200);
    expect(
      (await reqB('DELETE', `/service-requests/${srId}`, admin)).status,
    ).toBe(404);
    const srRow = (await auditRows(admin)).find(
      (r) => r.action === 'service_request.deleted' && r.resourceId === srId,
    );
    expect(srRow).toBeTruthy();
    // Subscription: create via a fresh vendor, then delete it.
    const owner = await freshCustomerB();
    const { vendorId } = await makeR64Vendor(owner, 'sub');
    const plans = await reqB('GET', '/subscriptions/plans', admin);
    expect(plans.status).toBe(200);
    const planList = plans.body.plans ?? plans.body;
    expect(asRows(planList).length).toBeGreaterThan(0);
    const sub = await reqB('POST', `/subscriptions/vendor/${vendorId}`, admin, {
      planId: asRows(asRows(planList))[0].id,
    });
    expect([200, 201]).toContain(sub.status);
    const subId = sub.body.id ?? sub.body.subscription?.id;
    expect(subId).toBeTruthy();
    expect(
      (await reqB('DELETE', `/subscriptions/${subId}`, owner.token)).status,
    ).toBe(403);
    const delSub = await reqB('DELETE', `/subscriptions/${subId}`, admin);
    expect(delSub.status).toBe(200);
    expect(delSub.body.deleted).toBe(true);
    // Settlement: review-status deletable, paid is history (409).
    // RC-F1 + calc v2 (b1e3399f): net is server-recomputed and a
    // settlement pays out ONLY platform-collected money (settled
    // card) on an earned (delivered) order — vendor-collected
    // vodafone_cash alone nets 0. So: a real paid order (product
    // 50) via APIs, delivered, a negative pin, then ONE settled
    // card session seeded synthetic in the test db (gateway OFF —
    // see seedSettledCardSessionB).
    const { productId: stlProductId } = {
      productId: asRows(
        (await reqB('GET', `/vendors/${vendorId}/products`, admin)).body,
      )[0].id,
    };
    const stlCustomer = await freshCustomerB();
    const stlOrder = await paidOrder(
      stlCustomer.token,
      owner.token,
      vendorId,
      stlProductId,
    );
    const stlAmount = Number(stlOrder.total);
    expect(stlAmount).toBeGreaterThan(0);
    const stlDelivered = await reqB(
      'PATCH',
      `/orders/${stlOrder.id}/status`,
      admin,
      { status: 'delivered', force: true },
    );
    expect([200, 201]).toContain(stlDelivered.status);
    expect(stlDelivered.body.status).toBe('delivered');
    // Cairo current/previous month (fixed 2026-12/2026-11 labels
    // were a date bomb; periods are labels only — no date cutoff).
    const cairoMonth = (offset: number) => {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Africa/Cairo',
        year: 'numeric',
        month: '2-digit',
      }).formatToParts(new Date());
      const y = Number(parts.find((p) => p.type === 'year')?.value);
      const m = Number(parts.find((p) => p.type === 'month')?.value);
      const d = new Date(Date.UTC(y, m - 1 + offset, 1));
      return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    };
    // Direction pin: no platform-held money yet — create is an
    // honest 400 with net 0, never a second payout of the
    // vendor's own vodafone_cash sales.
    const refused = await reqB('POST', '/settlements', admin, {
      vendorId,
      period: cairoMonth(0),
    });
    expect(refused.status).toBe(400);
    expect(String(refused.body.message)).toContain('محصّل لدى المنصة');
    expect(String(refused.body.message)).toContain('الصافي المحسوب 0');
    await seedSettledCardSessionB(stlOrder.id, stlCustomer.id, stlAmount);
    const st1 = await reqB('POST', '/settlements', admin, {
      vendorId,
      period: cairoMonth(0),
    });
    expect([200, 201]).toContain(st1.status);
    expect(Number(st1.body.net)).toBe(stlAmount);
    const st1Id = st1.body.id;
    expect((await reqB('DELETE', `/settlements/${st1Id}`, admin)).status).toBe(
      200,
    );
    // Deleting the review settlement releases its reserve, so the
    // same platform-held amount settles again for the prior month
    // with the same pinned net.
    const st2 = await reqB('POST', '/settlements', admin, {
      vendorId,
      period: cairoMonth(-1),
    });
    expect([200, 201]).toContain(st2.status);
    expect(Number(st2.body.net)).toBe(stlAmount);
    const st2Id = st2.body.id;
    const paid = await reqB('POST', `/settlements/${st2Id}/mark-paid`, admin);
    expect([200, 201]).toContain(paid.status);
    expect((await reqB('DELETE', `/settlements/${st2Id}`, admin)).status).toBe(
      409,
    );
  });

  it('(f) courier-company delete nulls the company; unknown company -> 404', async () => {
    const admin = await ownerTokenB();
    const courier = await freshCustomerB();
    const company = `شركة اختبار R64 ${Date.now()}`;
    const reg = await reqB('POST', '/couriers/register', courier.token, {
      company,
      gpsAcknowledged: true,
      vehicleType: 'motorcycle',
    });
    expect([200, 201]).toContain(reg.status);
    expect(
      (
        await reqB(
          'DELETE',
          `/admin/courier-companies/${encodeURIComponent(company)}`,
          courier.token,
        )
      ).status,
    ).toBe(403);
    const del = await reqB(
      'DELETE',
      `/admin/courier-companies/${encodeURIComponent(company)}`,
      admin,
    );
    expect(del.status).toBe(200);
    expect(del.body.deleted).toBe(true);
    expect(
      (
        await reqB(
          'DELETE',
          `/admin/courier-companies/${encodeURIComponent(company)}`,
          admin,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await reqB(
          'DELETE',
          '/admin/courier-companies/%D8%B4%D8%B1%D9%83%D8%A9-%D8%BA%D9%8A%D8%B1-%D9%85%D9%88%D8%AC%D9%88%D8%AF%D8%A9',
          admin,
        )
      ).status,
    ).toBe(404);
  });

  it('(g) vendor delete removes its reviews; another customer confirmed booking blocks it (D3)', async () => {
    const owner = await freshCustomerB();
    const { vendorId, productId } = await makeR64Vendor(owner, 'vd');
    const customer = await customerToken();
    const admin = await ownerTokenB();
    const order = await paidOrder(customer, owner.token, vendorId, productId);
    await reqB('PATCH', `/orders/${order.id}/status`, admin, {
      status: 'delivered',
      force: true,
    });
    const review = await reqB('POST', '/reviews', customer, {
      vendorId,
      stars: 4,
      comment: 'جيد',
    });
    expect([200, 201]).toContain(review.status);
    // Destructive-confirm contract: a bare DELETE (no typed phrase /
    // bound preview) is refused 400 before any effect — the vendor
    // survives it. The previewed delete then succeeds.
    const bare = await reqB('DELETE', `/vendors/${vendorId}`, admin);
    expect(bare.status).toBe(400);
    expect(bare.body.code).toBe('CONFIRM_PHRASE_REQUIRED');
    expect((await reqB('GET', `/vendors/${vendorId}`, admin)).status).toBe(
      200,
    );
    const del = await deleteVendorPreviewed(reqB, vendorId, admin);
    expect(del.status).toBe(200);
    expect(del.body.deleted).toBe(true);
    const gone = await reqB('GET', `/vendors/${vendorId}`, admin);
    expect(gone.status).toBe(404);
    // D3: the seeded field vendor has a confirmed booking by another
    // customer -> 409, vendor survives.
    const vendors = await getB('/vendors');
    const field = mustRow(
      asRows(asRows(vendors.body)).find((v: ApiRow) =>
        String(v.nameAr).includes('ملعب النجوم'),
      ),
    );
    expect(field).toBeTruthy();
    const resources = await getB('/resources?type=field');
    const res =
      asRows(asRows(resources.body)).find(
        (r: ApiRow) => r.vendorId === field.id,
      ) ?? asRows(asRows(resources.body))[0];
    expect(res).toBeTruthy();
    const date = new Date(Date.now() + 90 * 86400000)
      .toISOString()
      .slice(0, 10);
    const booking = await reqB('POST', '/bookings', customer, {
      resourceId: res.id,
      date,
      startTime: '10:00',
      hoursCount: 1,
      paymentMethod: 'vodafone_cash',
    });
    expect([200, 201]).toContain(booking.status);
    const totalPrice = Number(booking.body.totalPrice);
    await reqB('POST', `/bookings/${booking.body.id}/mark-paid`, customer, {
      receiptNumber: `RCPT-R64-${Date.now()}`,
      amount: totalPrice,
    });
    const confirmed = await reqB(
      'POST',
      `/bookings/${booking.body.id}/confirm-payment`,
      admin,
    );
    expect(confirmed.body.paymentStatus).toBe('paid');
    // Previewed delete reaches the D3 cascade guard: another
    // customer's confirmed booking blocks it (409, booking named) —
    // a bare DELETE would 400 on the phrase and never prove D3.
    const blocked = await deleteVendorPreviewed(reqB, field.id, admin);
    expect(blocked.status).toBe(409);
    expect(String(blocked.body.message ?? '')).toContain('حجز مؤكد');
    const stillThere = await reqB('GET', `/vendors/${field.id}`, admin);
    expect(stillThere.status).toBe(200);
  });

  it('(h) order delete KEEPS its refund request (traceable, orderDeleted); D5 audits for product/category/news/department', async () => {
    const owner = await freshCustomerB();
    const { vendorId, productId } = await makeR64Vendor(owner, 'od');
    const customer = await customerToken();
    const admin = await ownerTokenB();
    const order = await paidOrder(customer, owner.token, vendorId, productId);
    const cancelled = await reqB(
      'POST',
      `/orders/${order.id}/cancel`,
      customer,
      { reason: 'إلغاء' },
    );
    expect([200, 201]).toContain(cancelled.status);
    const refundId = cancelled.body.refund.refundRequestId;
    expect((await reqB('GET', `/refunds/${refundId}`, customer)).status).toBe(
      200,
    );
    // Money guard (بند 4 in deleteOrder): collected money not yet
    // refunded blocks the delete — a PENDING refund request is not
    // settled money, so deleting now would erase the customer's
    // claim. Pin the 409, settle the refund for real (approve: the
    // cancel computation is a FULL refund of the collected total),
    // and only then may the owner delete the order record.
    expect(Number(cancelled.body.refund.amount)).toBeCloseTo(
      Number(order.total),
      2,
    );
    const blocked = await reqB('DELETE', `/orders/${order.id}`, admin);
    expect(blocked.status).toBe(409);
    expect(String(blocked.body.message ?? '')).toContain('ما اتستردش');
    expect((await reqB('GET', `/orders/${order.id}`, admin)).status).toBe(200);
    const approved = await reqB('POST', `/refunds/${refundId}/approve`, admin);
    expect([200, 201]).toContain(approved.status);
    const settled = await reqB('GET', `/refunds/${refundId}`, customer);
    expect(settled.status).toBe(200);
    expect(settled.body.status).toBe('approved');
    const delOrder = await reqB('DELETE', `/orders/${order.id}`, admin);
    expect(delOrder.status).toBe(200);
    // جولة إصلاح تدقيق الأدوار (F18): طلب الاسترداد أثر مالي يجب أن
    // يبقى قابلًا للتتبع بعد حذف الطلب — كان R64 D2 يحذفه فيختفي من
    // القائمة (404) وتبقى آثاره في سجل التدقيق فقط. الآن يبقى الصف
    // برقم الطلب من اللقطة وعلامة orderDeleted.
    const kept = await reqB('GET', `/refunds/${refundId}`, customer);
    expect(kept.status).toBe(200);
    expect(kept.body.status).toBe('approved');
    expect(kept.body.orderDeleted).toBe(true);
    expect(kept.body.orderNumber).toBe(order.orderNumber);
    // D5: product delete audited with editedBy 'vendor'.
    const prod = await reqB(
      'POST',
      `/vendors/${vendorId}/products`,
      owner.token,
      {
        description: 'وصف منتج اختبار',
        nameAr: 'منتج للحذف R64',
        categoryId: mustRow(
          asRows(asRows((await getB('/categories')).body)).find(
            (c: ApiRow) => c.slug === 'restaurants',
          ),
        ).id,
        price: 10,
        stock: 5,
      },
    );
    expect([200, 201]).toContain(prod.status);
    const prodId = prod.body.id;
    const delProd = await reqB('DELETE', `/products/${prodId}`, owner.token);
    expect(delProd.status).toBe(200);
    const prodRow = mustRow(
      (await auditRows(admin)).find(
        (r) => r.action === 'product.deleted' && r.resourceId === prodId,
      ),
    );
    expect(prodRow).toBeTruthy();
    expect(asRow(prodRow.details).editedBy).toBe('vendor');
    // D5: category / news / department deletes audited.
    const cat = await reqB('POST', '/categories', admin, {
      nameAr: 'قسم اختبار R64',
      slug: `r64-test-${Date.now()}`,
    });
    expect([200, 201]).toContain(cat.status);
    expect(
      (await reqB('DELETE', `/categories/${cat.body.id}`, admin)).status,
    ).toBe(200);
    expect(
      (await auditRows(admin)).some(
        (r) => r.action === 'category.deleted' && r.resourceId === cat.body.id,
      ),
    ).toBe(true);
    const news = await reqB('POST', '/news', admin, {
      title: 'خبر اختبار R64',
      body: 'نص الخبر',
      source: 'اختبار',
    });
    expect([200, 201]).toContain(news.status);
    expect((await reqB('DELETE', `/news/${news.body.id}`, admin)).status).toBe(
      200,
    );
    expect(
      (await auditRows(admin)).some(
        (r) => r.action === 'news.deleted' && r.resourceId === news.body.id,
      ),
    ).toBe(true);
    const dept = await reqB('POST', '/admin/departments', admin, {
      nameAr: 'قسم إداري اختبار R64',
    });
    expect([200, 201]).toContain(dept.status);
    expect(
      (await reqB('DELETE', `/admin/departments/${dept.body.id}`, admin))
        .status,
    ).toBe(200);
    expect(
      (await auditRows(admin)).some(
        (r) =>
          r.action === 'department.deleted' && r.resourceId === dept.body.id,
      ),
    ).toBe(true);
  });

  it('(i) regression: user delete still works + audited; non-UUID delete -> 404', async () => {
    const admin = await ownerTokenB();
    const victim = await freshCustomerB();
    expect(
      (
        await reqB(
          'DELETE',
          '/admin/users/not-a-uuid',
          admin,
          CONFIRM_PHRASE_ONLY,
        )
      ).status,
    ).toBe(404);
    const del = await deleteUserPreviewed(reqB, victim.id, admin);
    expect(del.status).toBe(200);
    expect(del.body.deleted).toBe(true);
    expect(
      (await auditRows(admin)).some(
        (r) => r.action === 'user.deleted' && r.resourceId === victim.id,
      ),
    ).toBe(true);
  });

  it('(j) R64-followup W1: protected courier delete via the delivery-team path -> 403; ordinary courier -> 200', async () => {
    const admin = await ownerTokenB();
    // The delivery-team list (GET /couriers, enriched with phone/email)
    // is the same row the frontend delete button reads.
    const rows = await reqB('GET', '/couriers', admin);
    expect(rows.status).toBe(200);
    const list = asRows(rows.body).length
      ? asRows(rows.body)
      : (rows.body.couriers ?? []);
    const ahmed = mustRow(
      asRows(asRows(list)).find((c: ApiRow) => c.phone === '01000000004'),
    );
    expect(ahmed).toBeTruthy();
    const refused = await reqB('DELETE', `/couriers/${ahmed.id}`, admin);
    expect(refused.status).toBe(403);
    expect(String(refused.body.message ?? '')).toContain('محمي');
    // The courier row survives the refusal.
    const stillThere = asRows((await reqB('GET', '/couriers', admin)).body);
    expect(
      asRows(asRows(stillThere)).some((c: ApiRow) => c.id === ahmed.id),
    ).toBe(true);
    // An ordinary courier deletes cleanly (the guard is identity-based).
    const fresh = await freshCustomerB();
    const reg = await reqB('POST', '/couriers/register', fresh.token, {
      gpsAcknowledged: true,
      vehicleType: 'motorcycle',
    });
    expect([200, 201]).toContain(reg.status);
    const rowId = reg.body.id;
    expect(rowId).toBeTruthy();
    const del = await reqB('DELETE', `/couriers/${rowId}`, admin);
    expect(del.status).toBe(200);
    expect(del.body.deleted).toBe(true);
  });

  it('(k) R64-followup W1: vendor owned by a named protected identity -> 403; admin-owned scratch vendor still deletable (R11)', async () => {
    const admin = await ownerTokenB();
    const cats = await getB('/categories');
    const rest = mustRow(
      asRows(asRows(cats.body)).find((c: ApiRow) => c.slug === 'restaurants'),
    );
    expect(rest).toBeTruthy();
    const users = await reqB('GET', '/admin/users', admin);
    const list = users.body.users ?? users.body;
    const courierUser = mustRow(
      asRows(asRows(list)).find((u: ApiRow) => u.phone === '01000000004'),
    );
    expect(courierUser).toBeTruthy();
    const adminUser = mustRow(
      asRows(asRows(list)).find((u: ApiRow) => u.phone === '01000000000'),
    );
    expect(adminUser).toBeTruthy();
    // Vendor owned by Ahmed's courier account (01000000004): refused.
    const prot = await reqB('POST', '/vendors/owner', admin, {
      nameAr: `نشاط محمي R64f ${Date.now()}`,
      categoryId: rest.id,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      ownerId: courierUser.id,
      lat: 30.751545,
      lng: 31.457491,
    });
    expect([200, 201]).toContain(prot.status);
    const protId = prot.body.id;
    // Phrase check precedes the protected-identity guard: a bare
    // DELETE is 400 (contract), and only the previewed delete reaches
    // the 403 this test pins.
    const bareProt = await reqB('DELETE', `/vendors/${protId}`, admin);
    expect(bareProt.status).toBe(400);
    expect(bareProt.body.code).toBe('CONFIRM_PHRASE_REQUIRED');
    const refused = await deleteVendorPreviewed(reqB, protId, admin);
    expect(refused.status).toBe(403);
    expect((await reqB('GET', `/vendors/${protId}`, admin)).status).toBe(200);
    // Vendor owned by the admin user himself: still deletable (R11 —
    // the guard is named-identity only, never role=admin/self).
    const scratch = await reqB('POST', '/vendors/owner', admin, {
      nameAr: `نشاط اختبار مالك R64f ${Date.now()}`,
      categoryId: rest.id,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      ownerId: adminUser.id,
      lat: 30.751545,
      lng: 31.457491,
    });
    expect([200, 201]).toContain(scratch.status);
    const scratchId = scratch.body.id;
    const del = await deleteVendorPreviewed(reqB, scratchId, admin);
    expect(del.status).toBe(200);
    expect(del.body.deleted).toBe(true);
    expect((await reqB('GET', `/vendors/${scratchId}`, admin)).status).toBe(
      404,
    );
  });
});

r64Describe('Round 64 — reset modes (D25–D33)', () => {
  jest.setTimeout(120000);
  function ownerPassword(): string {
    const pw = process.env.OWNER_PASSWORD;
    if (!pw) throw new Error('OWNER_PASSWORD env var is required (R35 D-40)');
    return pw;
  }
  async function seedLoginB(phone: string, password: string): Promise<string> {
    const { status, body } = await reqB('POST', '/auth/login', undefined, {
      phone,
      password,
    });
    expect([200, 201]).toContain(status);
    return body.token;
  }
  async function preview(admin: string, mode: string) {
    const r = await reqB('GET', `/admin/reset-preview?mode=${mode}`, admin);
    expect(r.status).toBe(200);
    return r.body;
  }
  async function reset(admin: string, body: Record<string, unknown>) {
    // Legacy destructive-confirm contract: inject confirmText +
    // previewHash (fresh preview for a valid mode) so every probe
    // reaches the validation it targets — wrong password still 401s,
    // missing password/requestId still 400. A bogus mode or a
    // non-owner token cannot preview; the correct phrase + dummy
    // hash let mode/owner validation refuse it (owner check fires
    // before the phrase anyway). Replay (same requestId) requires
    // the phrase but not a matching hash, so the fresh hash
    // injected here is fine.
    const full: Record<string, unknown> = {
      confirmText: 'احذف',
      ...body,
    };
    if (full.previewHash === undefined) {
      // keepIds are INSIDE the bound preview token (2026-12-21): a
      // reset carrying keepIds must echo a preview fetched WITH the
      // same keepIds, or execute rightly refuses 409 PREVIEW_STALE.
      const keepIds = Array.isArray(full.keepIds)
        ? (full.keepIds as string[])
        : null;
      const pv =
        full.mode === 'demo' || full.mode === 'factory'
          ? await reqB(
              'GET',
              `/admin/reset-preview?mode=${full.mode}` +
                (keepIds
                  ? `&keepIds=${encodeURIComponent(keepIds.join(','))}`
                  : ''),
              admin,
            )
          : null;
      full.previewHash =
        pv && pv.status === 200 ? pv.body.previewHash : '0'.repeat(64);
    }
    return reqB('POST', '/admin/reset', admin, full);
  }
  let resetSeq = 0;
  const reqId = (tag: string) => `r64-${tag}-${Date.now()}-${resetSeq++}`;

  it('(a) preview: demo spares the D16 set, factory spares only admin + structure', async () => {
    const admin = await ownerTokenB();
    const demo = await preview(admin, 'demo');
    const factory = await preview(admin, 'factory');
    expect(demo.mode).toBe('demo');
    expect(factory.mode).toBe('factory');
    expect(Number(asRow(factory.deleted).vendors)).toBeGreaterThanOrEqual(
      Number(asRow(demo.deleted).vendors),
    );
    expect(Number(asRow(factory.deleted).users)).toBeGreaterThan(
      Number(asRow(demo.deleted).users),
    );
    expect(asRows(demo.spareCandidates).length).toBeGreaterThan(0);
    expect(
      asRows(demo.spareCandidates).every((c: ApiRow) => c.checkedByDefault),
    ).toBe(true);
    expect(
      asRows(factory.spareCandidates).every((c: ApiRow) => !c.checkedByDefault),
    ).toBe(true);
    expect(asRow(demo.standingAccounts).rule).toBe('kept');
    expect(asRow(factory.standingAccounts).rule).toBe('deleted');
    expect(
      (await reqB('GET', '/admin/reset-preview?mode=bogus', admin)).status,
    ).toBe(400);
  });

  it('(b) reset without password / bad mode / no requestId -> 400, zero change', async () => {
    const admin = await ownerTokenB();
    const before = await preview(admin, 'demo');
    const pw = ownerPassword();
    expect(
      (await reset(admin, { mode: 'demo', requestId: reqId('nopw') })).status,
    ).toBe(400);
    expect((await reset(admin, { mode: 'demo', password: pw })).status).toBe(
      400,
    );
    expect(
      (
        await reset(admin, {
          mode: 'bogus',
          password: pw,
          requestId: reqId('badmode'),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await reset(admin, {
          mode: 'demo',
          password: '',
          requestId: reqId('emptypw'),
        })
      ).status,
    ).toBe(400);
    const after = await preview(admin, 'demo');
    expect(after.deleted).toEqual(before.deleted);
  });

  it('(c) wrong password -> 401 + audit row + zero change; non-owner -> 403 both modes', async () => {
    const admin = await ownerTokenB();
    const before = await preview(admin, 'demo');
    const bad = await reset(admin, {
      mode: 'demo',
      password: 'definitely-wrong-password',
      requestId: reqId('wrongpw'),
    });
    expect(bad.status).toBe(401);
    const log = await reqB('GET', '/admin/audit-log', admin);
    expect(log.status).toBe(200);
    const row = mustRow(
      asRows(asRows(log.body)).find(
        (r) => r.action === 'admin.reset_password_failed',
      ),
    );
    expect(row).toBeTruthy();
    expect(asRow(row.details).mode).toBe('demo');
    expect(JSON.stringify(row)).not.toContain('definitely-wrong-password');
    const after = await preview(admin, 'demo');
    expect(after.deleted).toEqual(before.deleted);
    const vendorTok = await seedLoginB('01000000001', String(seedPassword()));
    expect(
      (
        await reset(vendorTok, {
          mode: 'demo',
          password: ownerPassword(),
          requestId: reqId('nonowner-demo'),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await reset(vendorTok, {
          mode: 'factory',
          password: ownerPassword(),
          requestId: reqId('nonowner-factory'),
        })
      ).status,
    ).toBe(403);
  });

  it('(d) demo happy path: named items spared, demo data seeded, audit row, password never leaks', async () => {
    const admin = await ownerTokenB();
    const pw = ownerPassword();
    // A named vendor (عربيات) built through the API so the demo
    // reset has something to spare.
    const owner = await freshCustomerB();
    const cats = await getB('/categories');
    const rest = mustRow(
      asRows(asRows(cats.body)).find((c: ApiRow) => c.slug === 'restaurants'),
    );
    const v = await reqB('POST', '/vendors', owner.token, {
      nameAr: 'عربيات',
      categoryId: rest.id,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
    });
    expect([200, 201]).toContain(v.status);
    await reqB('POST', `/vendors/${v.body.id}/approve`, admin, {
      amountMonthly: 500,
      commissionPercent: 10,
    });
    const pre = await preview(admin, 'demo');
    expect(
      asRows(pre.spareCandidates).some(
        (c: ApiRow) => c.kind === 'vendor' && c.label.includes('عربيات'),
      ),
    ).toBe(true);
    const r = await reset(admin, {
      mode: 'demo',
      password: pw,
      requestId: reqId('demo'),
    });
    expect(r.status).toBe(201);
    expect(r.body.reset).toBe(true);
    expect(r.body.mode).toBe('demo');
    expect(r.body.seeded).toBeTruthy();
    expect(Number(r.body.seeded.vendors)).toBeGreaterThan(0);
    expect(r.body.seeded.orders).toBeGreaterThan(0);
    expect(r.body.seeded.bookings).toBeGreaterThan(0);
    expect(r.body.seeded.errors).toEqual([]);
    expect(r.body.seedError).toBeNull();
    expect(asRows(r.body.spared.vendors)).toContain('عربيات');
    expect(JSON.stringify(r.body)).not.toContain(pw);
    const log = await reqB('GET', '/admin/audit-log', admin);
    const row = mustRow(
      asRows(asRows(log.body)).find(
        (x) => x.action === 'admin.reset' && asRow(x.details)?.mode === 'demo',
      ),
    );
    expect(row).toBeTruthy();
    expect(JSON.stringify(row)).not.toContain(pw);
    // Spared vendor still readable; demo data present.
    const stillThere = await reqB('GET', `/vendors/${v.body.id}`, admin);
    expect(stillThere.status).toBe(200);
    const post = await preview(admin, 'demo');
    expect(Number(asRow(post.deleted).vendors)).toBeGreaterThan(0);
  });

  it('(e) factory with keepIds: the checked vendor survives, everything else goes', async () => {
    const admin = await ownerTokenB();
    const pre = await preview(admin, 'factory');
    const arabiyat = mustRow(
      asRows(pre.spareCandidates).find((c: ApiRow) => c.kind === 'vendor'),
    );
    expect(arabiyat).toBeTruthy();
    // Bound-preview pin: echoing a preview fetched WITHOUT keepIds
    // while executing WITH keepIds is a selection the owner never
    // previewed — 409 PREVIEW_STALE, zero deletion.
    const stale = await reset(admin, {
      mode: 'factory',
      password: ownerPassword(),
      keepIds: [arabiyat.id],
      previewHash: pre.previewHash,
      requestId: reqId('factory-keep-stale'),
    });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('PREVIEW_STALE');
    expect(
      (
        await reqB(
          'GET',
          `/vendors/${arabiyat.id.split(':')[1]}`,
          admin,
        )
      ).status,
    ).toBe(200);
    const r = await reset(admin, {
      mode: 'factory',
      password: ownerPassword(),
      keepIds: [arabiyat.id],
      requestId: reqId('factory-keep'),
    });
    expect(r.status).toBe(201);
    expect(r.body.reset).toBe(true);
    expect(asRows(r.body.spared.vendors)).toContain('عربيات');
    expect(r.body.seeded).toBeNull();
    const stillThere = await reqB(
      'GET',
      `/vendors/${arabiyat.id.split(':')[1]}`,
      admin,
    );
    expect(stillThere.status).toBe(200);
  });

  it('(f) factory full: counts zero, admin still signs in, protected accounts gone', async () => {
    const admin = await ownerTokenB();
    const r = await reset(admin, {
      mode: 'factory',
      password: ownerPassword(),
      requestId: reqId('factory-full'),
    });
    expect(r.status).toBe(201);
    expect(r.body.reset).toBe(true);
    expect(r.body.spared.users).toEqual(['أحمد — مالك المنصة']);
    expect(r.body.spared.vendors).toEqual([]);
    const post = await preview(admin, 'factory');
    expect(asRow(post.deleted).orders).toBe(0);
    expect(asRow(post.deleted).bookings).toBe(0);
    expect(asRow(post.deleted).users).toBe(0);
    expect(Number(asRow(post.deleted).products)).toBe(0);
    expect(Number(asRow(post.deleted).notifications)).toBe(0);
    // Owner still signs in; the courier account is gone.
    expect(
      (
        await reqB('POST', '/auth/login', undefined, {
          phone: '01000000000',
          password: ownerPassword(),
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await reqB('POST', '/auth/login', undefined, {
          phone: '01000000004',
          password: seedPassword(),
        })
      ).status,
    ).toBe(401);
  });

  it('(g) reset twice: same requestId replays the stored result; a fresh key finds zero counts', async () => {
    const admin = await ownerTokenB();
    const key = reqId('dup');
    const first = await reset(admin, {
      mode: 'demo',
      password: ownerPassword(),
      requestId: key,
    });
    expect(first.status).toBe(201);
    expect(first.body.reset).toBe(true);
    const replay = await reset(admin, {
      mode: 'demo',
      password: ownerPassword(),
      requestId: key,
    });
    expect(replay.status).toBe(201);
    expect(replay.body.idempotentReplay).toBe(true);
    expect(replay.body.deleted).toEqual(first.body.deleted);
    const second = await reset(admin, {
      mode: 'demo',
      password: ownerPassword(),
      requestId: reqId('second'),
    });
    expect(second.status).toBe(201);
    expect(second.body.reset).toBe(true);
    expect(second.body.seeded).toBeTruthy();
  });

  it('(h) password value is absent from every audit row the reset wrote', async () => {
    const admin = await ownerTokenB();
    const pw = ownerPassword();
    const log = await reqB('GET', '/admin/audit-log?limit=100', admin);
    expect(log.status).toBe(200);
    const resetRows = asRows(asRows(log.body)).filter((r) =>
      String(r.action ?? '').startsWith('admin.reset'),
    );
    expect(resetRows.length).toBeGreaterThan(0);
    for (const row of resetRows) expect(JSON.stringify(row)).not.toContain(pw);
  });
});

// D31(a) — fake Supabase Storage server, started ONCE for the whole
// file (top-level beforeAll): the R60 tests store bucket-shaped
// receipt photo URLs, and WGF2 deletes storage objects only AFTER the
// DB transaction commits — so the API under test must have storage
// configured (even a fake) or every reset records failed storage
// deletes (the wipe itself still commits). The bucket-failure tests
// toggle `fakeStorageFail` below; the main API (3103) and the second
// API (3104, $API_BASE_FAIL) both point SUPABASE_URL at this server.
const FAKE_STORAGE_PORT = Number(process.env.FAKE_STORAGE_PORT ?? 3999);
let fakeStorageFail = false;
const fakeStorageDeletes: string[] = [];
let fakeStorageServer: http.Server | null = null;

beforeAll(async () => {
  fakeStorageServer = http.createServer((reqMsg, resMsg) => {
    const url = reqMsg.url ?? '';
    if (
      reqMsg.method === 'DELETE' &&
      (url.startsWith('/storage/v1/object/photos/') ||
        url.startsWith('/storage/v1/object/photos-private/'))
    ) {
      const p = decodeURIComponent(
        String(url.replace(/^\/storage\/v1\/object\/photos(-private)?\//, '')),
      );
      if (fakeStorageFail) {
        resMsg.writeHead(500, { 'Content-Type': 'application/json' });
        resMsg.end(JSON.stringify({ message: 'boom' }));
      } else {
        fakeStorageDeletes.push(p);
        resMsg.writeHead(200, { 'Content-Type': 'application/json' });
        resMsg.end(JSON.stringify({}));
      }
      return;
    }
    if (
      reqMsg.method === 'POST' &&
      url.startsWith('/storage/v1/object/list/')
    ) {
      resMsg.writeHead(200, { 'Content-Type': 'application/json' });
      resMsg.end(JSON.stringify([]));
      return;
    }
    if (
      reqMsg.method === 'GET' &&
      (url.startsWith('/storage/v1/object/public/photos/receipt/') ||
        url.startsWith('/storage/v1/object/photos-private/receipt/') ||
        url.startsWith('/storage/v1/object/photos/') ||
        url.startsWith('/storage/v1/object/photos-private/'))
    ) {
      resMsg.writeHead(200, { 'Content-Type': 'image/jpeg' });
      resMsg.end(Buffer.from(url)); // unique bytes per photo (hash dedup)
      return;
    }
    if (reqMsg.method === 'GET' && url.startsWith('/storage/v1/bucket/')) {
      const bucket = url.split('/').pop();
      resMsg.writeHead(200, { 'Content-Type': 'application/json' });
      resMsg.end(
        JSON.stringify({
          id: bucket,
          name: bucket,
          public: bucket === 'photos',
          file_size_limit: 5242880,
          allowed_mime_types: ['image/jpeg', 'image/png', 'image/webp'],
        }),
      );
      return;
    }
    resMsg.writeHead(404, { 'Content-Type': 'application/json' });
    resMsg.end(JSON.stringify({ message: 'not found' }));
  });
  // Fail FAST on listen errors (e.g. EADDRINUSE when another team's app.e2e
  // run already holds :3999 — every worktree defaults to the same port).
  // Without an error handler the promise never settles and jest reports a
  // 120s hook timeout with all tests failing and no cause.
  await new Promise<void>((resolve, reject) => {
    fakeStorageServer!.once('error', (err: Error) =>
      reject(
        new Error(
          `fake storage listen on :${FAKE_STORAGE_PORT} failed: ${err?.message ?? err} (port already in use? set FAKE_STORAGE_PORT to a free port)`,
        ),
      ),
    );
    fakeStorageServer!.listen(FAKE_STORAGE_PORT, () => resolve());
  });
});

afterAll(async () => {
  if (fakeStorageServer)
    await new Promise<void>((resolve) =>
      fakeStorageServer!.close(() => resolve()),
    );
});

const failDescribe = FAIL_BASE ? describe : describe.skip;
failDescribe('Round 64 — reset bucket failure (D31a, fake storage)', () => {
  async function freq(
    method: string,
    path: string,
    token?: string,
    payload?: unknown,
  ) {
    const res = await fetch(FAIL_BASE + path, {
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
  async function resetPreviewed(admin: string, body: Record<string, unknown>) {
    const pv = await freq(
      'GET',
      `/admin/reset-preview?mode=${String(body.mode)}`,
      admin,
    );
    expect(pv.status).toBe(200);
    expect(pv.body.previewHash).toBeTruthy();
    return freq('POST', '/admin/reset', admin, {
      ...body,
      confirmText: 'احذف',
      previewHash: pv.body.previewHash,
    });
  }
  async function failOwnerToken(): Promise<string> {
    const pw = process.env.OWNER_PASSWORD;
    if (!pw) throw new Error('OWNER_PASSWORD env var is required');
    const { status, body } = await freq('POST', '/auth/login', undefined, {
      phone: '01000000000',
      password: pw,
    });
    expect([200, 201]).toContain(status);
    return body.token;
  }

  it('bucket failure no longer aborts the wipe: DB commits, failed paths are recorded; success deletes the object (WGF2 GAP-3)', async () => {
    const admin = await failOwnerToken();
    const pw = process.env.OWNER_PASSWORD;
    // Fixture: a vendor + product whose imageUrl is a bucket object.
    async function makeBucketFixture(tag: string) {
      const owner = await (async () => {
        const phone = `010${String(Date.now()).slice(-8, -1)}9`;
        const { status, body } = await freq(
          'POST',
          '/auth/register',
          undefined,
          {
            phone,
            password: 'TestPass2026!',
            fullName: 'عميل دلو اختبار واحد',
          },
        );
        expect(status).toBe(201);
        const v = await freq('POST', '/auth/verify-phone', undefined, {
          phone,
          code: body.code,
        });
        expect([200, 201]).toContain(v.status);
        return { id: body.id, token: v.body.token };
      })();
      const cats = await freq('GET', '/categories');
      const rest = mustRow(
        asRows(asRows(cats.body)).find((c: ApiRow) => c.slug === 'restaurants'),
      );
      const v = await freq('POST', '/vendors', owner.token, {
        nameAr: `نشاط دلو R64 ${tag} ${Date.now()}`,
        categoryId: rest.id,
        city: 'ديرب نجم',
        area: 'وسط البلد',
        lat: 30.751545,
        lng: 31.457491,
      });
      expect([200, 201]).toContain(v.status);
      await freq('POST', `/vendors/${v.body.id}/approve`, admin, {
        amountMonthly: 500,
        commissionPercent: 10,
      });
      await freq(
        'POST',
        `/subscriptions/vendor/${v.body.id}/grant-trial`,
        admin,
        { days: 365 },
      );
      // Canonical storage paths are <kind>/<ownerUuid>/<fileUuid>.<ext>
      // (CANONICAL_STORAGE_PATH_RE) — a non-UUID filename extracts to
      // null and the reset never records/deletes it.
      const bucketPath = `product/${owner.id}/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jpg`;
      // https: product contract rejects http imageUrls (R3-D302); extractStoragePath is host/scheme-agnostic and the delete goes to SUPABASE_URL (the fake storage), so https here keeps the fixture valid.
      const bucketUrl = `https://127.0.0.1:${FAKE_STORAGE_PORT}/storage/v1/object/public/photos/${bucketPath}`;
      const prod = await freq(
        'POST',
        `/vendors/${v.body.id}/products`,
        owner.token,
        {
          description: 'وصف منتج اختبار',
          nameAr: 'منتج دلو',
          categoryId: rest.id,
          price: 10,
          stock: 5,
          imageUrl: bucketUrl,
        },
      );
      expect([200, 201]).toContain(prod.status);
      return { owner, vendor: v.body, bucketPath };
    }
    // FAIL mode: the wipe COMMITS (vendor gone) and the failed bucket
    // delete is recorded in the response and in the completion audit
    // row as a durable pending-deletes log — no dangling row survives.
    const f1 = await makeBucketFixture('fail');
    fakeStorageFail = true;
    const failed = await resetPreviewed(admin, {
      mode: 'demo',
      password: pw,
      requestId: `r64-bucket-fail-${Date.now()}`,
    });
    expect(failed.status).toBe(201);
    expect(failed.body.reset).toBe(true);
    expect(failed.body.storage.failed.map((f: ApiRow) => f.path)).toContain(
      f1.bucketPath,
    );
    expect((await freq('GET', `/vendors/${f1.vendor.id}`, admin)).status).toBe(
      404,
    );
    const log = await freq(
      'GET',
      '/admin/audit-log?action=admin.reset&limit=500',
      admin,
    );
    expect(log.status).toBe(200);
    // Audit details are redacted on read (long digit runs inside UUIDs
    // collapse to [redacted-number]), so match the reset row by its
    // failed-storage count + product path shape, not the exact path.
    const row = mustRow(
      asRows(asRows(log.body)).find(
        (x) =>
          x.action === 'admin.reset' &&
          asRow(x.details)?.storageFailed > 0 &&
          (asRow(x.details)?.storageFailedPaths as string[] | undefined)?.some(
            (p) => p.startsWith('product/') && p.endsWith('.jpg'),
          ),
      ),
    );
    expect(row).toBeTruthy();
    expect(asRow(row.details).storageFailed).toBeGreaterThan(0);
    // OK mode: a fresh fixture's object is deleted after the commit.
    fakeStorageFail = false;
    const f2 = await makeBucketFixture('ok');
    const ok = await resetPreviewed(admin, {
      mode: 'demo',
      password: pw,
      requestId: `r64-bucket-ok-${Date.now()}`,
    });
    expect(ok.status).toBe(201);
    expect(ok.body.reset).toBe(true);
    expect(Number(ok.body.storage.deleted)).toBeGreaterThan(0);
    expect(fakeStorageDeletes).toContain(f2.bucketPath);
    expect((await freq('GET', `/vendors/${f2.vendor.id}`, admin)).status).toBe(
      404,
    );
  });
});

describe('W3 audit — owner directory search by registration dates (note 47)', () => {
  it('(a) text search finds the seed customer; a future from-date finds nobody', async () => {
    const admin = await ownerToken();
    const all = await req(
      'GET',
      '/admin/users/search?q=%D9%85%D8%B3%D8%AA%D8%AE%D8%AF%D9%85',
      admin,
    );
    expect(all.status).toBe(200);
    expect(Array.isArray(all.body)).toBe(true);
    expect(
      asRows(asRows(all.body)).some((u: ApiRow) => u.phone === '01000000003'),
    ).toBe(true);
    const future = await req(
      'GET',
      '/admin/users/search?q=%D9%85%D8%B3%D8%AA%D8%AE%D8%AF%D9%85&from=2100-01-01',
      admin,
    );
    expect(future.status).toBe(200);
    expect(future.body).toEqual([]);
  });

  it('(b) a past to-date excludes today-seeded users; a wide window includes them', async () => {
    const admin = await ownerToken();
    const past = await req(
      'GET',
      '/admin/users/search?q=%D9%85%D8%B3%D8%AA%D8%AE%D8%AF%D9%85&to=2000-01-01',
      admin,
    );
    expect(past.status).toBe(200);
    expect(past.body).toEqual([]);
    const wide = await req(
      'GET',
      '/admin/users/search?q=%D9%85%D8%B3%D8%AA%D8%AE%D8%AF%D9%85&from=2000-01-01&to=2100-01-01',
      admin,
    );
    expect(wide.status).toBe(200);
    expect(
      asRows(asRows(wide.body)).some((u: ApiRow) => u.phone === '01000000003'),
    ).toBe(true);
  });

  it('(c) malformed dates are ignored, not 400s; non-owner gets 403', async () => {
    const admin = await ownerToken();
    const bad = await req(
      'GET',
      '/admin/users/search?q=%D9%85%D8%B3%D8%AA%D8%AE%D8%AF%D9%85&from=banana&to=also-bad',
      admin,
    );
    expect(bad.status).toBe(200);
    expect(
      asRows(asRows(bad.body)).some((u: ApiRow) => u.phone === '01000000003'),
    ).toBe(true);
    const cust = await req('POST', '/auth/login', undefined, {
      phone: '01000000003',
      password: seedPassword(),
    });
    expect([200, 201]).toContain(cust.status);
    const denied = await req(
      'GET',
      '/admin/users/search?q=%D9%85%D8%B3%D8%AA%D8%AE%D8%AF%D9%85',
      cust.body.token,
    );
    expect(denied.status).toBe(403);
  });
});

// audit-followup-1 W1 — pins the exact server fields the five frontend
// fixes now read. The fixes themselves are frontend-only; these tests
// lock the backend contract underneath them so a future backend change
// cannot silently re-break the renderers.
describe('audit-followup-1 W1 — server fields behind the frontend fixes', () => {
  it('(a) N47: GET /admin/users rows carry createdAt (grants-tab date filter source)', async () => {
    const admin = await ownerToken();
    const list = await req('GET', '/admin/users', admin);
    expect(list.status).toBe(200);
    expect(Array.isArray(list.body)).toBe(true);
    expect(asRows(list.body).length).toBeGreaterThan(0);
    expect(
      asRows(asRows(list.body)).every(
        (u: ApiRow) =>
          typeof u.createdAt === 'string' && u.createdAt.length >= 10,
      ),
    ).toBe(true);
    expect(
      asRows(asRows(list.body)).some((u: ApiRow) => u.phone === '01000000003'),
    ).toBe(true);
  });

  it('(b) N49: /ops/center open-issue tickets carry the enriched customerName', async () => {
    const cust = await freshCustomer();
    const created = await req('POST', '/tickets', cust.token, {
      type: 'other',
      category: 'complaint',
      subject: 'AF1 N49 ops sender ticket',
      description: 'Ticket whose sender the ops center must show.',
      priority: 'medium',
    });
    expect([200, 201]).toContain(created.status);
    const admin = await ownerToken();
    const ops = await req('GET', '/ops/center', admin);
    expect(ops.status).toBe(200);
    const found = mustRow(
      asRows(ops.body.openIssues?.tickets).find(
        (t) => t.id === created.body.id,
      ),
    );
    expect(found).toBeTruthy();
    expect(found.customerName).toBe('R واحد واحد test user عام');
  });

  it('(c) 4.11: owner service-request rows carry no (SR-…) + offers + quotes arrays', async () => {
    const { status: cs, body: cb } = await req(
      'POST',
      '/auth/login',
      undefined,
      { phone: '01000000003', password: seedPassword() },
    );
    expect([200, 201]).toContain(cs);
    const date = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
    const sr = await req('POST', '/service-requests', cb.token, {
      type: 'سباكة',
      area: 'وسط البلد',
      date,
      timeHour: 10,
      description: 'AF1 4.11 owner row',
    });
    expect([200, 201]).toContain(sr.status);
    const srId = sr.body.id;
    expect(sr.body.no || '').toMatch(/^SR-/);
    const admin = await ownerToken();
    const all = await req('GET', '/service-requests?status=all', admin);
    expect(all.status).toBe(200);
    const row = mustRow(asRows(asRows(all.body)).find((r) => r.id === srId));
    expect(row).toBeTruthy();
    expect(String(row.no || '')).toMatch(/^SR-/);
    expect(Array.isArray(row.offers)).toBe(true);
    expect(Array.isArray(row.quotes)).toBe(true);
    expect(row.customerName).toBeTruthy();
    const del = await req('DELETE', `/service-requests/${srId}`, admin);
    expect(del.status).toBe(200);
  });

  it('(d) viewing: the owner cancels a request via PATCH status (the route the row «إلغاء» uses)', async () => {
    const admin = await ownerToken();
    const poster = await req('POST', '/auth/login', undefined, {
      phone: '01000000010',
      password: seedPassword(),
    });
    expect([200, 201]).toContain(poster.status);
    const vendors = await get('/vendors');
    const estateVendor = mustRow(
      asRows(asRows(vendors.body)).find((v) =>
        String(v.nameAr).includes('مكتب النجم للعقارات'),
      ),
    );
    expect(estateVendor).toBeTruthy();
    const vendorId = estateVendor.id;
    const hs = await req(
      'PATCH',
      `/vendors/${vendorId}/viewing-hours`,
      poster.body.token,
      {
        fromTime: '10:00',
        toTime: '18:00',
        days: [5, 6],
      },
    );
    expect([200, 201]).toContain(hs.status);
    const d = new Date(Date.now() + 30 * 86400000);
    while (d.getUTCDay() !== 5) d.setUTCDate(d.getUTCDate() + 1);
    const date = d.toISOString().slice(0, 10);
    const customer = await freshCustomer();
    const vr = await req('POST', '/viewing-requests', customer.token, {
      vendorId,
      date,
      startTime: '17:00',
    });
    expect(vr.status).toBe(201);
    expect(vr.body.status).toBe('pending');
    const cx = await req(
      'PATCH',
      `/viewing-requests/${vr.body.id}/status`,
      admin,
      { status: 'cancelled' },
    );
    expect([200, 201]).toContain(cx.status);
    expect(cx.body.status).toBe('cancelled');
  });

  it('(e) viewing: status transition map — rejected only from pending, cancelled/rejected terminal', async () => {
    /* Audit-followup-2 (W1): the owner-ops row gates its buttons by this
       map — «رفض» only on pending rows, «إلغاء» on pending/confirmed,
       nothing on cancelled/rejected. Locks the map server-side so a
       future backend change breaks this test before it silently
       re-enables dead buttons. */
    const admin = await ownerToken();
    const poster = await req('POST', '/auth/login', undefined, {
      phone: '01000000010',
      password: seedPassword(),
    });
    expect([200, 201]).toContain(poster.status);
    const vendors = await get('/vendors');
    const estateVendor = mustRow(
      asRows(asRows(vendors.body)).find((v) =>
        String(v.nameAr).includes('مكتب النجم للعقارات'),
      ),
    );
    expect(estateVendor).toBeTruthy();
    const vendorId = estateVendor.id;
    const hs = await req(
      'PATCH',
      `/vendors/${vendorId}/viewing-hours`,
      poster.body.token,
      {
        fromTime: '10:00',
        toTime: '18:00',
        days: [5, 6],
      },
    );
    expect([200, 201]).toContain(hs.status);
    // Three different Fridays, 11:00 (not the (d) test's 17:00 slot),
    // so the overlap guard never interferes.
    const fridays: string[] = [];
    const d = new Date(Date.now() + 30 * 86400000);
    while (d.getUTCDay() !== 5) d.setUTCDate(d.getUTCDate() + 1);
    for (let i = 0; i < 3; i++)
      fridays.push(
        new Date(d.getTime() + i * 7 * 86400000).toISOString().slice(0, 10),
      );
    const customer = await freshCustomer();
    const mk = async (date: string) => {
      const vr = await req('POST', '/viewing-requests', customer.token, {
        vendorId,
        date,
        startTime: '11:00',
      });
      expect(vr.status).toBe(201);
      expect(vr.body.status).toBe('pending');
      return vr.body.id;
    };
    const setStatus = (id: string, status: string) =>
      req('PATCH', `/viewing-requests/${id}/status`, admin, { status });
    // pending -> rejected: the owner's «رفض» on a pending row.
    const vr1 = await mk(fridays[0]);
    const rj = await setStatus(vr1, 'rejected');
    expect([200, 201]).toContain(rj.status);
    expect(rj.body.status).toBe('rejected');
    // confirmed -> rejected: 400 — no «رفض» on a confirmed row.
    const vr2 = await mk(fridays[1]);
    const cf = await setStatus(vr2, 'confirmed');
    expect([200, 201]).toContain(cf.status);
    expect((await setStatus(vr2, 'rejected')).status).toBe(400);
    // confirmed -> cancelled: 200 — the «إلغاء» on a confirmed row.
    const cx = await setStatus(vr2, 'cancelled');
    expect([200, 201]).toContain(cx.status);
    expect(cx.body.status).toBe('cancelled');
    // cancelled is terminal: confirmed/rejected/reschedule all 400.
    expect((await setStatus(vr2, 'confirmed')).status).toBe(400);
    expect((await setStatus(vr2, 'rejected')).status).toBe(400);
    const rs = await req('PATCH', `/viewing-requests/${vr2}`, admin, {
      date: fridays[2],
      startTime: '11:00',
    });
    expect(rs.status).toBe(400);
    // rejected is terminal too.
    expect((await setStatus(vr1, 'confirmed')).status).toBe(400);
    expect((await setStatus(vr1, 'cancelled')).status).toBe(400);
  });
});

describe('F16 — unscoped platform staff read orders/bookings platform-wide', () => {
  const ROLE_PERMS = [
    'orders.view',
    'bookings.view',
    'vendors.view',
    'categories.view',
    'products.view',
    'notifications.view',
    'deliveries.view',
  ];

  async function createRole(
    token: string,
    name: string,
    permissions: string[],
  ) {
    const { status, body } = await req('POST', '/admin/roles', token, {
      name,
      permissions,
      description: 'F16 e2e role',
    });
    expect(status).toBe(201);
    expect(body.id).toBeTruthy();
    return body;
  }

  async function assignRole(
    token: string,
    userId: string,
    customRoleId: string | null,
    scopeVendorId?: string | null,
  ) {
    const { status } = await req(
      'POST',
      `/admin/users/${userId}/assign-role`,
      token,
      { customRoleId, scopeVendorId: scopeVendorId ?? null },
    );
    expect([200, 201]).toContain(status);
  }

  async function firstVendorWithProduct() {
    const vendors = await get('/vendors');
    expect(vendors.status).toBe(200);
    for (const v of asRows(vendors.body)) {
      const prods = await get(`/vendors/${v.id}/products`);
      if (
        prods.status === 200 &&
        Array.isArray(prods.body) &&
        prods.body.length
      ) {
        return {
          vendorId: v.id,
          productId: asRows(prods.body)[0].id,
        };
      }
    }
    throw new Error('no vendor with a product');
  }

  async function makeCashOrder(
    token: string,
    vendorId: string,
    productId: string,
  ) {
    const { status, body } = await req('POST', '/orders', token, {
      vendorId,
      items: [{ productId, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'cash_on_delivery',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(status);
    expect(body.id).toBeTruthy();
    return body;
  }

  it('unscoped staff with orders/bookings.view see all rows + true counters; scoped staff stay in scope; plain customers see only their own', async () => {
    const admin = await ownerToken();
    const { vendorId: v1, productId } = await firstVendorWithProduct();
    const buyer = await freshCustomer();
    const order = await makeCashOrder(buyer.token, v1, productId);

    const ownerOrders = await req('GET', '/orders', admin);
    expect(ownerOrders.status).toBe(200);
    const ownerOrderIds = asRows(asRows(ownerOrders.body)).map(
      (o: ApiRow) => o.id,
    );
    expect(ownerOrderIds).toContain(order.id);
    const ownerBookings = await req('GET', '/bookings', admin);
    expect(ownerBookings.status).toBe(200);

    // Unscoped receptionist-role holder: platform-wide rows + counters.
    const staff = await freshCustomer();
    const role = await createRole(
      admin,
      `f16-receptionist-${Date.now()}`,
      ROLE_PERMS,
    );
    await assignRole(admin, staff.id, role.id);
    const staffOrders = await req('GET', '/orders', staff.token);
    expect(staffOrders.status).toBe(200);
    expect(asRows(asRows(staffOrders.body)).map((o: ApiRow) => o.id)).toEqual(
      ownerOrderIds,
    );
    expect((await req('GET', `/orders/${order.id}`, staff.token)).status).toBe(
      200,
    );
    const staffBookings = await req('GET', '/bookings', staff.token);
    expect(staffBookings.status).toBe(200);
    expect(asRows(staffBookings.body).length).toBe(
      asRows(ownerBookings.body).length,
    );
    const counters = await req(
      'GET',
      '/admin/reports/dashboard-counters',
      staff.token,
    );
    expect(counters.status).toBe(200);
    expect(typeof counters.body.orders).toBe('number');
    expect(counters.body.orders).toBe(asRows(staffOrders.body).length);
    expect(typeof counters.body.bookings).toBe('number');
    expect(counters.body.users).toBeNull();

    // Plain customer (no custom role) sees only their own orders.
    const stranger = await freshCustomer();
    const strangerOrders = await req('GET', '/orders', stranger.token);
    expect(strangerOrders.status).toBe(200);
    expect(
      asRows(asRows(strangerOrders.body)).map((o: ApiRow) => o.id),
    ).not.toContain(order.id);
    // R22 (W3): a plain customer (no custom role) gets 403 on the
    // counters — they are a staff surface, not a customer one.
    const strangerCounters = await req(
      'GET',
      '/admin/reports/dashboard-counters',
      stranger.token,
    );
    expect(strangerCounters.status).toBe(403);

    // Staff with a role holding no orders.view gets 403 from the guard,
    // and null counters for what they may not see.
    const catsOnly = await freshCustomer();
    const catsRole = await createRole(admin, `f16-cats-${Date.now()}`, [
      'categories.view',
    ]);
    await assignRole(admin, catsOnly.id, catsRole.id);
    expect((await req('GET', '/orders', catsOnly.token)).status).toBe(403);
    const catsCounters = await req(
      'GET',
      '/admin/reports/dashboard-counters',
      catsOnly.token,
    );
    expect(catsCounters.status).toBe(200);
    expect(catsCounters.body.orders).toBeNull();
    expect(catsCounters.body.bookings).toBeNull();

    // Scoped staff: scope to another vendor -> the order disappears;
    // scope to the order's vendor -> it reappears.
    const vendors = await get('/vendors');
    const v2 = mustRow(
      asRows(asRows(vendors.body)).find((v: ApiRow) => v.id !== v1),
    );
    expect(v2).toBeTruthy();
    const scoped = await freshCustomer();
    await assignRole(admin, scoped.id, role.id, v2.id);
    const scopedOut = await req('GET', '/orders', scoped.token);
    expect(scopedOut.status).toBe(200);
    expect(
      asRows(asRows(scopedOut.body)).map((o: ApiRow) => o.id),
    ).not.toContain(order.id);
    await assignRole(admin, scoped.id, role.id, v1);
    const scopedIn = await req('GET', '/orders', scoped.token);
    expect(scopedIn.status).toBe(200);
    expect(asRows(asRows(scopedIn.body)).map((o: ApiRow) => o.id)).toContain(
      order.id,
    );
  });
});

describe('F26 — mail transport status (admin-only, no mail sent)', () => {
  it('GET /admin/mail-status as owner reports the transport without any secret', async () => {
    const admin = await ownerToken();
    const { status, body } = await req('GET', '/admin/mail-status', admin);
    expect(status).toBe(200);
    expect(['gmail-api', 'smtp', 'none']).toContain(body.transport);
    expect(typeof body.configured).toBe('boolean');
    expect(typeof body.reachable).toBe('boolean');
    expect(['token-refresh', 'smtp-connect', 'not-configured']).toContain(
      body.stage,
    );
    // Never a credential, token or response body in the payload.
    expect(JSON.stringify(body)).not.toMatch(
      /GMAIL|REFRESH|SECRET|PASSWORD|token/i,
    );
  });

  it('GET /admin/mail-status as a plain customer is forbidden', async () => {
    const customer = await freshCustomer();
    const { status } = await req('GET', '/admin/mail-status', customer.token);
    expect(status).toBe(403);
  });
});

// F26 follow-up (fix round 2) — the owner-panel «تشخيص البريد»
// section. Static pins on frontend/index.html (the live rendering
// itself is covered by the jsdom DOM smoke in the fix report):
// the section exists in the owner Settings tab, calls the endpoint,
// has refresh + retry, and its renderer reads ONLY the four safe
// fields (transport/configured/reachable/stage) — never a secret.
// NOTE: the endpoint has NO last-error field; the UI derives its
// diagnosis line from stage+reachable instead of inventing one.
describe('F26 follow-up — mail diagnostics UI in the owner panel', () => {
  const fe = fs.readFileSync(
    path.join(__dirname, '..', '..', 'frontend', 'index.html'),
    'utf-8',
  );
  const fnSpan = (name: string): string => {
    const i = fe.indexOf('function ' + name);
    if (i < 0) return '';
    const j = fe.indexOf('\nfunction ', i + 1);
    return j < 0 ? fe.slice(i) : fe.slice(i, j);
  };

  it('owner Settings tab contains the «تشخيص البريد» section', () => {
    expect(fe).toContain('id="mail-diag"');
    expect(fe).toContain('تشخيص البريد');
    expect(fe).toContain('h += mailDiagHTML();');
  });

  it('the section calls GET /admin/mail-status with refresh + retry', () => {
    expect(fe).toContain("apiGet('/admin/mail-status'");
    expect(fe).toContain('إعادة الفحص');
    expect(fe).toContain('إعادة المحاولة');
    expect(fe).toContain('بنفحص نقل البريد…');
    expect(fe).toContain('ماقدرناش نفحص نقل البريد');
  });

  it('the renderer reads only the four safe fields, never a secret', () => {
    const span = fnSpan('mailDiagHTML');
    expect(span.length).toBeGreaterThan(0);
    expect(span).toContain('d.transport');
    expect(span).toContain('d.configured');
    expect(span).toContain('d.reachable');
    expect(span).toContain('d.stage');
    expect(span).not.toMatch(
      /d\.(refreshToken|token|password|secret|clientSecret|accessToken)/,
    );
    expect(span).not.toMatch(/GMAIL_[A-Z_]+|REFRESH_TOKEN/);
  });

  it('owner OR admin.config delegate: Settings tab stays __owner__, loader + backend guard on admin.config', () => {
    // Owner-control delegation (Ahmed 2026-12-15): the Settings tab
    // is still declared __owner__ in ADMIN_TAB_DOMAINS, but
    // OWNER_TAB_CODES opens it to an admin.config delegate — and
    // hasCode('admin.config') is true for the real owner always, so
    // the loader guard covers owner OR delegate, nobody else.
    expect(fe).toContain("settings:'__owner__'");
    expect(fe).toContain("settings: ['admin.config', 'admin.delivery_fees']");
    expect(fnSpan('w4LoadMailDiag')).toContain("hasCode('admin.config')");
    // Auto-check on first open uses the same guard (delegate too,
    // not only the owner), matching the loader.
    expect(fe).toContain("hasCode('admin.config') && !W4.mailDiag");
    // Backend stays guarded by the same code (not owner-only, not
    // open): Jwt + PermissionsGuard + RequirePermissions.
    const ctrl = fs.readFileSync(
      path.join(__dirname, '..', 'src', 'mail', 'mail-admin.controller.ts'),
      'utf-8',
    );
    expect(ctrl).toContain('@UseGuards(JwtAuthGuard, PermissionsGuard)');
    expect(ctrl).toContain("@RequirePermissions('admin.config')");
    expect(ctrl).toContain("@Get('mail-status')");
  });
});

// S3 (2026-12-07, Ahmed: «أجور التوصيل أنا اللي بحددها — أقدر
// أغيّرها في أي وقت وأضيف أماكن جديدة»): delivery fees are
// owner-managed settings in the server fee table + the default city
// fee — never hardcoded. The owner adds a place -> the checkout quote
// prices it; changes a fee -> new quotes follow, old orders keep
// their stored fee; changes the default -> unmatched places quote
// the new default; deletes/deactivates a place -> it falls back to
// the default. Runs last in declaration order; restores the default
// fee (15) and deletes the test place at the end, so a re-run on the
// same DB starts clean.
describe('S3 — owner-managed delivery fees', () => {
  const S3_PLACE = 'قرية اختبار S3';
  const S3_NOWHERE = 'مكان بلا سعر S3';
  let receiptSeq = 0;
  const receiptNo = () => `S3-${Date.now()}-${receiptSeq++}`;

  async function login(phone: string, password: string): Promise<string> {
    const { status, body } = await req('POST', '/auth/login', undefined, {
      phone,
      password,
    });
    expect([200, 201]).toContain(status);
    expect(body.token).toBeTruthy();
    return body.token;
  }
  const ownerTok = () =>
    login('01000000000', String(process.env.OWNER_PASSWORD));
  const customerTok = () => login('01000000003', String(seedPassword()));
  const vendorTok = () => login('01000000001', String(seedPassword()));

  async function seededRestaurant() {
    const vendors = await get('/vendors');
    expect(vendors.status).toBe(200);
    const vendor = mustRow(
      asRows(asRows(vendors.body)).find((v) =>
        String(v.nameAr).includes('الشيف'),
      ),
    );
    expect(vendor).toBeTruthy();
    const prods = await get(`/vendors/${vendor.id}/products`);
    expect(prods.status).toBe(200);
    const product = mustRow(
      asRows(asRows(prods.body)).find((p) => String(p.nameAr).includes('فراخ')),
    );
    expect(product).toBeTruthy();
    return { vendor, product };
  }
  async function makeOrderAt(
    token: string,
    vendorId: string,
    productId: string,
    place: string,
  ) {
    const { status, body } = await req('POST', '/orders', token, {
      vendorId,
      items: [{ productId, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'instapay',
      place,
    });
    expect([200, 201]).toContain(status);
    expect(body.id).toBeTruthy();
    return body;
  }
  async function quoteFee(
    token: string,
    vendorId: string,
    place: string,
  ): Promise<number> {
    const { status, body } = await req(
      'POST',
      '/delivery-fees/calculate',
      token,
      {
        vendorIds: [vendorId],
        place,
      },
    );
    expect([200, 201]).toContain(status);
    return Number(body.customerFee);
  }
  async function feeRowId(
    admin: string,
    place: string,
  ): Promise<string | null> {
    const { status, body } = await req('GET', '/admin/delivery-fees', admin);
    expect(status).toBe(200);
    // Absence is legitimate (deleted / never added): caller expects null.
    const row = asRows(asRows(body)).find((f) => f.placeName === place);
    return row ? row.id : null;
  }
  async function setDefaultFee(admin: string, fee: number) {
    const { status } = await req('POST', '/admin/config', admin, {
      key: 'default_delivery_fee',
      value: { fee },
    });
    expect([200, 201]).toContain(status);
  }

  it('(a) owner adds a new place -> the public list shows it and the quote prices it', async () => {
    const admin = await ownerTok();
    const { vendor } = await seededRestaurant();
    const customer = await customerTok();
    const created = await req('POST', '/admin/delivery-fees', admin, {
      placeName: S3_PLACE,
      placeType: 'village',
      fee: 20,
      etaMin: 50,
    });
    expect([200, 201]).toContain(created.status);
    expect(created.body.placeName).toBe(S3_PLACE);
    expect(Number(created.body.fee)).toBe(20);
    const list = await get('/delivery-fees');
    expect(list.status).toBe(200);
    const row = mustRow(
      asRows(asRows(list.body)).find((f) => f.placeName === S3_PLACE),
    );
    expect(row).toBeTruthy();
    expect(Number(row.fee)).toBe(20);
    expect(await quoteFee(customer, vendor.id, S3_PLACE)).toBe(20);
  });

  it('(e) a confirmed order for the new place creates a delivery task with its fee', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await customerTok();
    const vTok = await vendorTok();
    const admin = await ownerTok();
    const order = await makeOrderAt(customer, vendor.id, product.id, S3_PLACE);
    expect(Number(order.cashOnDeliveryFee)).toBe(20);
    const sub = await req('POST', `/orders/${order.id}/receipt`, customer, {
      method: 'instapay',
      receiptNumber: receiptNo(),
      amount: Number(order.onlinePayableTotal),
    });
    expect([200, 201]).toContain(sub.status);
    const conf = await req('POST', `/orders/${order.id}/confirm-receipt`, vTok);
    expect([200, 201]).toContain(conf.status);
    expect(conf.body.status).toBe('confirmed');
    const pool = await req('GET', '/deliveries/pool', admin);
    expect(pool.status).toBe(200);
    const task = mustRow(
      asRows(asRows(pool.body)).find((d) => d.orderId === order.id),
    );
    expect(task).toBeTruthy();
    expect(Number(task.fee)).toBe(20);
    // Keep the order id for (b): the stored fee must not move.
    (globalThis as TestGlobals).__s3OrderId = order.id;
  });

  it('(b) owner changes the fee -> new quotes follow, the old order keeps its stored fee', async () => {
    const admin = await ownerTok();
    const { vendor } = await seededRestaurant();
    const customer = await customerTok();
    const vTok = await vendorTok();
    const rowId = await feeRowId(admin, S3_PLACE);
    expect(rowId).toBeTruthy();
    const patched = await req('PATCH', `/admin/delivery-fees/${rowId}`, admin, {
      fee: 30,
    });
    expect(patched.status).toBe(200);
    expect(Number(patched.body.fee)).toBe(30);
    expect(await quoteFee(customer, vendor.id, S3_PLACE)).toBe(30);
    const orderId = (globalThis as TestGlobals).__s3OrderId as string;
    expect(orderId).toBeTruthy();
    const view = await req('GET', `/orders/${orderId}`, vTok);
    expect(view.status).toBe(200);
    expect(Number(view.body.cashOnDeliveryFee)).toBe(20);
  });

  it('(c) owner changes the default fee -> unmatched places quote it; a corrupt default is rejected', async () => {
    const admin = await ownerTok();
    const { vendor } = await seededRestaurant();
    const customer = await customerTok();
    await setDefaultFee(admin, 22);
    expect(await quoteFee(customer, vendor.id, S3_NOWHERE)).toBe(22);
    const ps = await get('/public-settings');
    expect(ps.status).toBe(200);
    expect(Number(ps.body.defaultDeliveryFee)).toBe(22);
    const bad = await req('POST', '/admin/config', admin, {
      key: 'default_delivery_fee',
      value: { fee: '22' },
    });
    expect(bad.status).toBe(400);
    // The rejected write changed nothing: the default is still 22.
    expect(await quoteFee(customer, vendor.id, S3_NOWHERE)).toBe(22);
  });

  it('(d) deactivating falls back to the default, reactivating restores it, deleting falls back again', async () => {
    const admin = await ownerTok();
    const { vendor } = await seededRestaurant();
    const customer = await customerTok();
    const rowId = await feeRowId(admin, S3_PLACE);
    expect(rowId).toBeTruthy();
    const off = await req('PATCH', `/admin/delivery-fees/${rowId}`, admin, {
      isActive: false,
    });
    expect(off.status).toBe(200);
    expect(await quoteFee(customer, vendor.id, S3_PLACE)).toBe(22);
    const listOff = await get('/delivery-fees');
    expect(
      asRows(asRows(listOff.body)).some((f) => f.placeName === S3_PLACE),
    ).toBe(false);
    const on = await req('PATCH', `/admin/delivery-fees/${rowId}`, admin, {
      isActive: true,
    });
    expect(on.status).toBe(200);
    expect(await quoteFee(customer, vendor.id, S3_PLACE)).toBe(30);
    const del = await req('DELETE', `/admin/delivery-fees/${rowId}`, admin);
    expect(del.status).toBe(200);
    expect(await feeRowId(admin, S3_PLACE)).toBeNull();
    expect(await quoteFee(customer, vendor.id, S3_PLACE)).toBe(22);
    // Restore the seeded default so later suites see the city rate.
    await setDefaultFee(admin, 15);
    expect(await quoteFee(customer, vendor.id, S3_NOWHERE)).toBe(15);
    const ps = await get('/public-settings');
    expect(Number(ps.body.defaultDeliveryFee)).toBe(15);
  });
});

// Fix round 2 — D5 (verify-first) + D6 (address zone ignored).
// D5: the fill test (build 4f75f0a, before S3) saw a new order use the old
// 15 EGP fee after the owner raised it to 20 (cart 20, dialog 15). The
// server half is verified here on the live fee table: default 15 -> 20
// must move the quote AND the created order to 20; a zone-row change
// must move new quotes while old orders keep their stored fee. The
// dialog half (fee lines vs place select) is covered by the jsdom probe
// work/d5-dialog.js — the quote returns the fresh fee table and the
// dialog re-syncs from it.
// D6: the address form built its zone select from the 4 local S.zones
// slices and saveAddressForm NEVER sent the chosen zone; on reload
// srvAddressToLocal re-derived it from the area text and fell back to
// z-city, so «صفط زريق والقرى القريبة» 25 EGP saved as city 20 EGP,
// and owner-added places were not selectable at all. The fix persists
// the chosen zone/place on the address (zoneId + placeName) and prices
// from the stored place. Runs after S3; restores every fee it touches
// and deletes its test place + addresses, so a re-run starts clean.
describe('Fix round 2 — D5 default fee + D6 address zone', () => {
  const D6_PLACE = 'قرية اختبار D6';
  const D6_NOWHERE = 'حي بلا كلمة مفتاحية D6';
  const SAFAT = 'صفط زريق والقرى القريبة';
  const FAR = 'القرى البعيدة (بهنيا — المناحريت — طحا المرج — العصايد)';
  const CITY = 'داخل مدينة ديرب نجم';

  async function login(phone: string, password: string): Promise<string> {
    const { status, body } = await req('POST', '/auth/login', undefined, {
      phone,
      password,
    });
    expect([200, 201]).toContain(status);
    expect(body.token).toBeTruthy();
    return body.token;
  }
  const ownerTok = () =>
    login('01000000000', String(process.env.OWNER_PASSWORD));
  const customerTok = () => login('01000000003', String(seedPassword()));
  const vendorTok = () => login('01000000001', String(seedPassword()));

  async function seededRestaurant() {
    const vendors = await get('/vendors');
    expect(vendors.status).toBe(200);
    const vendor = mustRow(
      asRows(asRows(vendors.body)).find((v) =>
        String(v.nameAr).includes('الشيف'),
      ),
    );
    expect(vendor).toBeTruthy();
    const prods = await get(`/vendors/${vendor.id}/products`);
    expect(prods.status).toBe(200);
    const product = mustRow(
      asRows(asRows(prods.body)).find((p) => String(p.nameAr).includes('فراخ')),
    );
    expect(product).toBeTruthy();
    return { vendor, product };
  }
  async function quoteFee(
    token: string,
    vendorId: string,
    place?: string,
    addressId?: string,
  ): Promise<number> {
    const body: Record<string, unknown> = { vendorIds: [vendorId] };
    if (place) body.place = place;
    if (addressId) body.addressId = addressId;
    const { status, body: res } = await req(
      'POST',
      '/delivery-fees/calculate',
      token,
      body,
    );
    expect([200, 201]).toContain(status);
    return Number(res.customerFee);
  }
  async function makeOrderAt(
    token: string,
    vendorId: string,
    productId: string,
    opts: { place?: string; addressId?: string },
  ) {
    const body: Record<string, unknown> = {
      vendorId,
      items: [{ productId, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'instapay',
    };
    if (opts.place) body.place = opts.place;
    if (opts.addressId) body.addressId = opts.addressId;
    const { status, body: res } = await req('POST', '/orders', token, body);
    expect([200, 201]).toContain(status);
    expect(res.id).toBeTruthy();
    return res;
  }
  async function feeRowId(
    admin: string,
    place: string,
  ): Promise<string | null> {
    const { status, body } = await req('GET', '/admin/delivery-fees', admin);
    expect(status).toBe(200);
    // Absence is legitimate (deleted / never added): caller expects null.
    const row = asRows(asRows(body)).find((f) => f.placeName === place);
    return row ? row.id : null;
  }
  async function setFee(admin: string, place: string, fee: number) {
    const rowId = await feeRowId(admin, place);
    expect(rowId).toBeTruthy();
    const { status, body } = await req(
      'PATCH',
      `/admin/delivery-fees/${rowId}`,
      admin,
      { fee },
    );
    expect(status).toBe(200);
    expect(Number(body.fee)).toBe(fee);
  }
  async function setDefaultFee(admin: string, fee: number) {
    const { status } = await req('POST', '/admin/config', admin, {
      key: 'default_delivery_fee',
      value: { fee },
    });
    expect([200, 201]).toContain(status);
  }
  async function myAddresses(token: string): Promise<ApiRow[]> {
    const { status, body } = await req('GET', '/addresses', token);
    expect(status).toBe(200);
    return asRows(body);
  }

  it('D5(a) default fee 15 -> 20 moves the quote AND the created order to 20', async () => {
    const admin = await ownerTok();
    const { vendor, product } = await seededRestaurant();
    const customer = await customerTok();
    await setDefaultFee(admin, 20);
    expect(await quoteFee(customer, vendor.id, 'مكان بلا سعر D5')).toBe(20);
    const order = await makeOrderAt(customer, vendor.id, product.id, {
      place: 'مكان بلا سعر D5',
    });
    expect(Number(order.cashOnDeliveryFee)).toBe(20);
    const ps = await get('/public-settings');
    expect(Number(ps.body.defaultDeliveryFee)).toBe(20);
    await setDefaultFee(admin, 15);
    expect(await quoteFee(customer, vendor.id, 'مكان بلا سعر D5')).toBe(15);
  });

  it('D5(b) city row 15 -> 20 moves quote + orders (place and addressId); a later change leaves old orders at 20', async () => {
    const admin = await ownerTok();
    const { vendor, product } = await seededRestaurant();
    const customer = await customerTok();
    const vTok = await vendorTok();
    await setFee(admin, CITY, 20);
    expect(await quoteFee(customer, vendor.id, CITY)).toBe(20);
    const oPlace = await makeOrderAt(customer, vendor.id, product.id, {
      place: CITY,
    });
    expect(Number(oPlace.cashOnDeliveryFee)).toBe(20);
    const { status, body: addr } = await req('POST', '/addresses', customer, {
      label: 'البيت',
      city: 'ديرب نجم',
      area: CITY,
      street: 'شارع النصر',
      phone: '01000000003',
      isDefault: true,
    });
    expect([200, 201]).toContain(status);
    const oAddr = await makeOrderAt(customer, vendor.id, product.id, {
      addressId: addr.id,
    });
    expect(Number(oAddr.cashOnDeliveryFee)).toBe(20);
    await setFee(admin, CITY, 30);
    expect(await quoteFee(customer, vendor.id, CITY)).toBe(30);
    const view = await req('GET', `/orders/${oPlace.id}`, vTok);
    expect(view.status).toBe(200);
    expect(Number(view.body.cashOnDeliveryFee)).toBe(20);
    const view2 = await req('GET', `/orders/${oAddr.id}`, vTok);
    expect(Number(view2.body.cashOnDeliveryFee)).toBe(20);
    const oNew = await makeOrderAt(customer, vendor.id, product.id, {
      place: CITY,
    });
    expect(Number(oNew.cashOnDeliveryFee)).toBe(30);
    await setFee(admin, CITY, 15);
    expect(await quoteFee(customer, vendor.id, CITY)).toBe(15);
    const del = await req('DELETE', `/addresses/${addr.id}`, customer);
    expect(del.status).toBe(200);
  });

  it('D6(a) owner-added place is listed live and an address can keep it as its stored place', async () => {
    const admin = await ownerTok();
    const { vendor } = await seededRestaurant();
    const customer = await customerTok();
    const created = await req('POST', '/admin/delivery-fees', admin, {
      placeName: D6_PLACE,
      placeType: 'village',
      fee: 28,
      etaMin: 55,
    });
    expect([200, 201]).toContain(created.status);
    const list = await get('/delivery-fees');
    expect(
      asRows(asRows(list.body)).some(
        (f) => f.placeName === D6_PLACE && Number(f.fee) === 28,
      ),
    ).toBe(true);
    const { status, body: addr } = await req('POST', '/addresses', customer, {
      label: 'بيت D6',
      city: 'ديرب نجم',
      area: D6_PLACE,
      street: 'شارع اختبار D6',
      phone: '01000000003',
      placeName: D6_PLACE,
    });
    expect([200, 201]).toContain(status);
    const saved = mustRow(
      (await myAddresses(customer)).find((a) => a.id === addr.id),
    );
    expect(saved).toBeTruthy();
    expect(saved.placeName).toBe(D6_PLACE);
    expect(await quoteFee(customer, vendor.id, undefined, addr.id)).toBe(28);
    (globalThis as TestGlobals).__d6AddrId = addr.id;
    (globalThis as TestGlobals).__d6Place = D6_PLACE;
  });

  it('D6(b) chosen tier zone survives the round-trip and prices with it even when the district text has no keyword', async () => {
    await ownerTok();
    const { vendor, product } = await seededRestaurant();
    const customer = await customerTok();
    // The fill-test repro: district text that no keyword maps to a zone,
    // with the zone chosen explicitly in the form (Safat, 25 EGP).
    const { status, body: addr } = await req('POST', '/addresses', customer, {
      label: 'بيت صفط',
      city: 'ديرب نجم',
      area: D6_NOWHERE,
      street: 'شارع اختبار صفط',
      phone: '01000000003',
      placeName: SAFAT,
      zoneId: 'z-near',
    });
    expect([200, 201]).toContain(status);
    const saved = mustRow(
      (await myAddresses(customer)).find((a) => a.id === addr.id),
    );
    expect(saved).toBeTruthy();
    expect(saved.placeName).toBe(SAFAT);
    expect(saved.zoneId).toBe('z-near');
    expect(saved.area).toBe(D6_NOWHERE);
    expect(await quoteFee(customer, vendor.id, undefined, addr.id)).toBe(25);
    const order = await makeOrderAt(customer, vendor.id, product.id, {
      addressId: addr.id,
    });
    expect(Number(order.cashOnDeliveryFee)).toBe(25);
    (globalThis as TestGlobals).__d6SafatAddrId = addr.id;
    (globalThis as TestGlobals).__d6SafatOrderId = order.id;
  });

  it('D6(c) PATCH-ing the address to another zone moves the stored zone and the quote with it', async () => {
    const { vendor } = await seededRestaurant();
    const customer = await customerTok();
    const addrId = (globalThis as TestGlobals).__d6SafatAddrId as string;
    expect(addrId).toBeTruthy();
    const { status } = await req('PATCH', `/addresses/${addrId}`, customer, {
      placeName: FAR,
      zoneId: 'z-far',
    });
    expect(status).toBe(200);
    const saved = mustRow(
      (await myAddresses(customer)).find((a) => a.id === addrId),
    );
    expect(saved.placeName).toBe(FAR);
    expect(saved.zoneId).toBe('z-far');
    expect(await quoteFee(customer, vendor.id, undefined, addrId)).toBe(35);
  });

  it('D6(d) a zone fee change after the save moves new quotes; the old order keeps its stored fee', async () => {
    const admin = await ownerTok();
    const { vendor } = await seededRestaurant();
    const customer = await customerTok();
    const vTok = await vendorTok();
    await setFee(admin, SAFAT, 28);
    // The D6(b) address now points at the far tier (see (c)); re-point
    // a fresh address at Safat so this test prices the changed row.
    const { status, body: addr } = await req('POST', '/addresses', customer, {
      label: 'بيت صفط 2',
      city: 'ديرب نجم',
      area: D6_NOWHERE,
      street: 'شارع اختبار صفط 2',
      phone: '01000000003',
      placeName: SAFAT,
      zoneId: 'z-near',
    });
    expect([200, 201]).toContain(status);
    expect(await quoteFee(customer, vendor.id, undefined, addr.id)).toBe(28);
    const oldId = (globalThis as TestGlobals).__d6SafatOrderId as string;
    const view = await req('GET', `/orders/${oldId}`, vTok);
    expect(view.status).toBe(200);
    expect(Number(view.body.cashOnDeliveryFee)).toBe(25);
    await setFee(admin, SAFAT, 25);
    expect(await quoteFee(customer, vendor.id, undefined, addr.id)).toBe(25);
    (globalThis as TestGlobals).__d6SafatAddr2Id = addr.id;
  });

  it('D6(e) cleanup: test place + test addresses removed, fees restored', async () => {
    const admin = await ownerTok();
    const customer = await customerTok();
    const rowId = await feeRowId(admin, D6_PLACE);
    if (rowId) {
      const del = await req('DELETE', `/admin/delivery-fees/${rowId}`, admin);
      expect(del.status).toBe(200);
    }
    expect(await feeRowId(admin, D6_PLACE)).toBeNull();
    for (const id of [
      (globalThis as TestGlobals).__d6AddrId,
      (globalThis as TestGlobals).__d6SafatAddrId,
      (globalThis as TestGlobals).__d6SafatAddr2Id,
    ]) {
      if (!id) continue;
      const del = await req('DELETE', `/addresses/${id}`, customer);
      expect([200, 404]).toContain(del.status);
    }
    await setFee(admin, CITY, 15);
    await setFee(admin, SAFAT, 25);
    await setDefaultFee(admin, 15);
    const ps = await get('/public-settings');
    expect(Number(ps.body.defaultDeliveryFee)).toBe(15);
  });
});
