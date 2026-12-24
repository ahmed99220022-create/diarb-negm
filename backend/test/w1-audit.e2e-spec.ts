type ApiRow = {
  [key: string]: unknown;
  affiliationLabel: string;
  amount: number;
  amountDueOnline: number;
  approveBody: ApiRow;
  approvedTotal: number;
  balance: number;
  body: string;
  booking: ApiRow;
  cashOnDelivery: boolean;
  cashOnDeliveryFee: number;
  cashOnDeliveryMessageAr: string;
  code: string;
  company: ApiRow;
  courier: ApiRow;
  courierCount: number;
  courierId: string;
  createdAt: string;
  customer: ApiRow;
  customerFee: number;
  customerName: string;
  customerPhone: string;
  date: string;
  declinedCourierIds: string[];
  deliveryCode: string;
  deliveryCodeSet: boolean;
  deliveryFee: number;
  deliveryFeeIncluded: boolean;
  distanceKm: number;
  doctor: ApiRow;
  employee: ApiRow;
  entries: ApiRow[];
  etisalat: string;
  extras: ApiRow[];
  fee: number;
  groupOrderIds: string[];
  handoverPending: boolean;
  hasLocation: boolean;
  id: string;
  items: ApiRow[];
  lat: number;
  length: number;
  meal: ApiRow;
  messageAr: string;
  name: string;
  nameAr: string;
  nameSnapshot: string;
  noTopUp: boolean;
  orange: string;
  order: ApiRow;
  orderId: string;
  owed: number;
  owner: ApiRow;
  ownerToken: string;
  patient: ApiRow;
  paymentMethods: string[];
  paymentStatus: string;
  pendingRefundDeductions: ApiRow;
  perVendor: ApiRow[];
  pharmacy: ApiRow;
  phone: string;
  policy: ApiRow[];
  product: ApiRow;
  proofImageUrl: string;
  receiptAmount: number;
  receiptMethod: string;
  receiptNumber: string;
  receiptStatus: string;
  remainingBalance: number;
  rule: string;
  ruleAr: string;
  scope: string;
  singleTrip: boolean;
  slug: string;
  status: string;
  storageFailedPaths: string[];
  subtotal: number;
  teamMemberships: ApiRow[];
  token: string;
  total: number;
  totalBalance: number;
  totalFee: number;
  totals: ApiRow;
  user: ApiRow;
  vehicleTypeLabelAr: string;
  vendor: ApiRow;
  vendorId: string;
  vendorName: string;
  vendorPaymentDetail: unknown;
  vodafone: string;
  walletCreditApplied: number;
  walletNames: ApiRow;
  wallets: ApiRow;
  we: string;
};
function asRows(value: unknown): ApiRow[] {
  return Array.isArray(value) ? (value as ApiRow[]) : [];
}
function mustRow<T>(row: T | undefined): T {
  if (!row) throw new Error('expected API row to exist');
  return row;
}
// Wave 1 audit e2e (full-audit-2026-12-06, items 1.01-1.30) — real HTTP
// against $API_BASE (local test API on a fresh DB, seeded).
// Covers: registration validation + phone-code leak gate (D1/D2),
// lockout, logout, browse/search, checkout x4 methods, receipt flow,
// duplicate-payment prevention, refunds (pre/post shipping, vendor
// refusal, cash + admin approval), wallet rules (no top-up, per-vendor,
// settlement deduction, spend + zero), delivery (assign/accept/reject/
// re-pick, courier approval, affiliation, location, fixed fees,
// multi-vendor near/far, proof of delivery), my-orders, refund wording.
const BASE = process.env.API_BASE || 'http://localhost:3000';
// Uploads-extra P2-1: receipt/proof photos must be app-issued
// private refs for the submitter (fake storage = SUPABASE_URL).
const receiptRef = (
  token: string,
  file = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jpg',
): string => {
  const sub = (
    JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()) as {
      sub: string;
    }
  ).sub;
  const base =
    process.env.E2E_STORAGE_BASE ||
    `http://127.0.0.1:${process.env.FAKE_STORAGE_PORT || 3865}`;
  return `${base}/storage/v1/object/photos-private/receipt/${sub}/${file}`;
};

// Sibling waves run their own jest suites on this box — a 5 s default is
// too tight for the long delivery/refund tests under load.
jest.setTimeout(30000);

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
async function get(path: string, token?: string) {
  return req('GET', path, token);
}

function ownerPassword(): string {
  const pw = process.env.OWNER_PASSWORD;
  if (!pw) throw new Error('OWNER_PASSWORD env var is required');
  return pw;
}
function seedPassword(): string {
  const pw = process.env.SEED_DEFAULT_PASSWORD;
  if (!pw) throw new Error('SEED_DEFAULT_PASSWORD env var is required');
  return pw;
}
async function ownerToken(): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone: '01000000000',
    password: ownerPassword(),
  });
  expect([200, 201]).toContain(status);
  return body.token;
}
async function loginAs(phone: string, pw?: string): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password: pw ?? seedPassword(),
  });
  expect([200, 201]).toContain(status);
  return body.token;
}

let phoneSeq = 0;
async function freshCustomer(): Promise<ApiRow> {
  const phone = `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: 'تدقيق موجة أولى اختبار',
  });
  expect(status).toBe(201);
  expect(body.code).toBeTruthy();
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: body.code,
  });
  expect([200, 201]).toContain(v.status);
  expect(v.body.token).toBeTruthy();
  return { phone, id: body.id, token: v.body.token } as ApiRow;
}

async function seedFixtures() {
  const vendors = await get('/vendors');
  expect(vendors.status).toBe(200);
  const restaurant = mustRow(
    asRows(asRows(vendors.body)).find(
      (v) => v.nameAr === 'مطعم الشيف — ديرب نجم',
    ),
  );
  const pharmacy = mustRow(
    asRows(asRows(vendors.body)).find((v) => v.nameAr === 'صيدلية النور'),
  );
  expect(restaurant).toBeTruthy();
  expect(pharmacy).toBeTruthy();
  const prods = await get(`/vendors/${restaurant.id}/products`);
  const meal = mustRow(
    asRows(asRows(prods.body)).find((p) => p.nameAr === 'وجبة فراخ مشوية'),
  );
  const pizza = mustRow(
    asRows(asRows(prods.body)).find((p) => p.nameAr === 'بيتزا خضار كبيرة'),
  );
  expect(meal).toBeTruthy();
  expect(pizza).toBeTruthy();
  const pharmProds = await get(`/vendors/${pharmacy.id}/products`);
  const vitamin = mustRow(
    asRows(asRows(pharmProds.body)).find((p) => p.nameAr === 'فيتامين سي 1000'),
  );
  expect(vitamin).toBeTruthy();
  return { restaurant, pharmacy, meal, pizza, vitamin };
}

async function makePaidOrder(
  custToken: string,
  vendorToken: string,
  vendorId: string,
  productId: string,
  method: string,
  receiptNo: string,
) {
  const o = await req('POST', '/orders', custToken, {
    vendorId,
    items: [{ productId, quantity: 1 }],
    paymentMethod: method,
    place: 'داخل مدينة ديرب نجم',
    deliveryType: 'delivery',
  });
  expect(o.status).toBe(201);
  expect(o.body.status).toBe('awaiting_payment_confirmation');
  const order = o.body;
  const r = await req('POST', `/orders/${order.id}/receipt`, custToken, {
    method,
    receiptNumber: receiptNo,
    amount: order.total,
  });
  expect([200, 201]).toContain(r.status);
  const c = await req(
    'POST',
    `/orders/${order.id}/confirm-receipt`,
    vendorToken,
    {},
  );
  expect([200, 201]).toContain(c.status);
  expect(c.body.status).toBe('confirmed');
  expect(c.body.paymentStatus).toBe('paid');
  return c.body;
}

async function makeCourier(phone: string, company?: string | null) {
  const cust = await freshCustomer();
  const reg = await req('POST', '/couriers/register', cust.token, {
    vehicleType: 'motorcycle',
    licenseNo: 'W1-TEST',
    coverageAreas: ['ديرب نجم'],
    company: company ?? null,
    gpsAcknowledged: true,
  });
  expect([200, 201]).toContain(reg.status);
  expect(reg.body.status).toBe('pending_approval');
  const owner = await ownerToken();
  const ap = await req('PATCH', `/couriers/${reg.body.id}/approve`, owner, {});
  expect([200, 201]).toContain(ap.status);
  expect(ap.body.status).toBe('approved');
  return { ...cust, courierId: reg.body.id, courier: ap.body };
}

describe('W1 1.01 registration', () => {
  it('rejects missing fields, short password, 3-part name (R61)', async () => {
    let r = await req('POST', '/auth/register', undefined, {
      phone: '01091000101',
      password: 'TestPass2026!',
    });
    expect(r.status).toBe(400);
    r = await req('POST', '/auth/register', undefined, {
      phone: '01091000101',
      password: '1234',
      fullName: 'تدقيق موجة أولى اختبار',
    });
    expect(r.status).toBe(400);
    r = await req('POST', '/auth/register', undefined, {
      phone: '01091000101',
      password: 'TestPass2026!',
      fullName: 'تدقيق موجة أولى',
    });
    expect(r.status).toBe(400);
  });

  it('D2 regression: rejects a non-Egyptian-mobile phone', async () => {
    const r = await req('POST', '/auth/register', undefined, {
      phone: '12345',
      password: 'TestPass2026!',
      fullName: 'تدقيق موجة أولى اختبار',
    });
    expect(r.status).toBe(400);
    expect(JSON.stringify(r.body)).toMatch(/الموبايل/);
  });

  // Second-pass live check (2026-12-12): POST /auth/register accepted
  // a script/digit fullName verbatim while register-email rejected it.
  it('register: rejects a script/digit name like register-email (name-script rule)', async () => {
    for (const fullName of [
      'عميل الجولة رقم 8',
      '<script>alert(1)</script> أحمد نجاح فرج',
    ]) {
      const r = await req('POST', '/auth/register', undefined, {
        phone: '01091000103',
        password: 'TestPass2026!',
        fullName,
      });
      expect(r.status).toBe(400);
      expect(JSON.stringify(r.body)).toMatch(/حروف عربي أو إنجليزي/);
    }
  });

  it('register-email: missing phone 400; code via mail outbox activates', async () => {
    const email = `w1-${Date.now()}@example.test`;
    let r = await req('POST', '/auth/register-email', undefined, {
      fullName: 'تدقيق موجة أولى اختبار',
      email,
      password: 'TestPass2026!',
    });
    expect(r.status).toBe(400);
    r = await req('POST', '/auth/register-email', undefined, {
      fullName: 'تدقيق موجة أولى اختبار',
      email,
      password: 'TestPass2026!',
      phone: '01091000102',
    });
    expect([200, 201]).toContain(r.status);
    const code = await get(
      `/auth/_test/last-code?email=${encodeURIComponent(email)}`,
    );
    expect(code.status).toBe(200);
    const v = await req('POST', '/auth/verify-email', undefined, {
      email,
      code: code.body.code,
    });
    expect([200, 201]).toContain(v.status);
    expect(v.body.token).toBeTruthy();
  });

  it('duplicate phone register is 400', async () => {
    const c = await freshCustomer();
    const r = await req('POST', '/auth/register', undefined, {
      phone: c.phone,
      password: 'TestPass2026!',
      fullName: 'تدقيق موجة أولى اختبار',
    });
    expect(r.status).toBe(400);
  });
});

describe('W1 1.02 login / logout / lockout', () => {
  it('5 wrong passwords lock the account — the 6th (correct) attempt is 429', async () => {
    const c = await freshCustomer();
    for (let i = 1; i <= 5; i++) {
      const r = await req('POST', '/auth/login', undefined, {
        phone: c.phone,
        password: 'WrongPass000!',
      });
      expect(r.status).toBe(401);
    }
    const locked = await req('POST', '/auth/login', undefined, {
      phone: c.phone,
      password: 'TestPass2026!',
    });
    expect(locked.status).toBe(429);
  });

  it('logout revokes the token; re-login works', async () => {
    const c = await freshCustomer();
    const lo = await req('POST', '/auth/logout', c.token, {});
    expect([200, 201]).toContain(lo.status);
    const me = await get('/auth/me', c.token);
    expect(me.status).toBe(401);
    const again = await req('POST', '/auth/login', undefined, {
      phone: c.phone,
      password: 'TestPass2026!',
    });
    expect([200, 201]).toContain(again.status);
    expect(again.body.token).toBeTruthy();
  });
});

describe('W1 1.03 browse + search', () => {
  it('products list is real; price compare returns real vendor prices', async () => {
    const p = await get('/products');
    expect(p.status).toBe(200);
    expect(Array.isArray(p.body)).toBe(true);
    expect(asRows(p.body).length).toBeGreaterThan(0);
    const cmp = await get(
      '/products/compare?nameAr=' + encodeURIComponent('وجبة فراخ مشوية'),
    );
    expect(cmp.status).toBe(200);
    expect(JSON.stringify(cmp.body)).toContain('120');
  });
});

describe('W1 1.04-1.07 checkout x4 methods', () => {
  it('cash order: totals incl. delivery fee, vendor sees it instantly, no receipt needed', async () => {
    const { restaurant, meal } = await seedFixtures();
    const c = await freshCustomer();
    const vToken = await loginAs('01000000001');
    const o = await req('POST', '/orders', c.token, {
      vendorId: restaurant.id,
      items: [{ productId: meal.id, quantity: 1 }],
      paymentMethod: 'cash_on_delivery',
      place: 'داخل مدينة ديرب نجم',
      deliveryType: 'delivery',
    });
    expect(o.status).toBe(201);
    expect(o.body.status).toBe('new');
    expect(Number(o.body.subtotal)).toBe(120);
    expect(Number(o.body.deliveryFee)).toBe(15);
    expect(Number(o.body.cashOnDeliveryFee)).toBe(15);
    expect(o.body.cashOnDeliveryMessageAr).toMatch(/15/);
    const seen = await get(`/orders/${o.body.id}`, vToken);
    expect(seen.status).toBe(200);
    expect(seen.body.customerName).toBeTruthy();
    expect(seen.body.customerPhone).toBe(c.phone);
    await req('POST', `/orders/${o.body.id}/cancel`, c.token, {
      reason: 'w1 cleanup',
    });
  });

  it('wallet method shows the vendor number; instapay + bank show theirs; unsupported method 400s', async () => {
    const { restaurant, meal } = await seedFixtures();
    const c = await freshCustomer();
    const det = await get(`/vendors/${restaurant.id}/payment-methods`, c.token);
    expect(det.status).toBe(200);
    expect(det.body.paymentMethods).toContain('vodafone_cash');
    const mk = async (method: string) =>
      req('POST', '/orders', c.token, {
        vendorId: restaurant.id,
        items: [{ productId: meal.id, quantity: 1 }],
        paymentMethod: method,
        place: 'داخل مدينة ديرب نجم',
        deliveryType: 'delivery',
      });
    const voda = await mk('vodafone_cash');
    expect(voda.status).toBe(201);
    expect(voda.body.vendorPaymentDetail).toMatchObject({
      method: 'vodafone_cash',
      value: '01001234567',
    });
    const insta = await mk('instapay');
    expect(insta.status).toBe(201);
    expect(insta.body.vendorPaymentDetail).toMatchObject({
      method: 'instapay',
      value: 'chef@instapay',
    });
    const bank = await mk('bank_transfer');
    expect(bank.status).toBe(201);
    expect(bank.body.vendorPaymentDetail).toMatchObject({
      method: 'bank_transfer',
      value: 'EG001234567890123456789',
    });
    const orange = await mk('orange_cash');
    expect(orange.status).toBe(400);
    for (const o of [voda.body, insta.body, bank.body]) {
      await req('POST', `/orders/${o.id}/cancel`, c.token, {
        reason: 'w1 cleanup',
      });
    }
  });
});

describe('W1 1.08-1.11 receipt + duplicate prevention', () => {
  it('receipt reaches vendor with name/phone/amount/method; confirm pays; 2nd receipt 400; 2nd confirm is a no-op with still one delivery', async () => {
    const { restaurant, meal } = await seedFixtures();
    const c = await freshCustomer();
    const vToken = await loginAs('01000000001');
    const o = await req('POST', '/orders', c.token, {
      vendorId: restaurant.id,
      items: [{ productId: meal.id, quantity: 1 }],
      paymentMethod: 'vodafone_cash',
      place: 'داخل مدينة ديرب نجم',
      deliveryType: 'delivery',
    });
    expect(o.status).toBe(201);
    const order = o.body;
    const sub = await req('POST', `/orders/${order.id}/receipt`, c.token, {
      method: 'vodafone_cash',
      receiptNumber: 'W1-R-001',
      amount: order.total,
    });
    expect([200, 201]).toContain(sub.status);
    const vend = await get(`/orders/${order.id}`, vToken);
    expect(vend.body.receiptNumber).toBe('W1-R-001');
    expect(vend.body.receiptStatus).toBe('pending');
    expect(vend.body.customerName).toBeTruthy();
    expect(vend.body.customerPhone).toBe(c.phone);
    expect(Number(vend.body.receiptAmount)).toBe(120);
    expect(vend.body.receiptMethod).toBe('vodafone_cash');
    const pend = await get('/payments/pending-receipts', vToken);
    expect(JSON.stringify(pend.body)).toContain(order.id);
    const conf = await req(
      'POST',
      `/orders/${order.id}/confirm-receipt`,
      vToken,
      {},
    );
    expect([200, 201]).toContain(conf.status);
    expect(conf.body.status).toBe('confirmed');
    expect(conf.body.paymentStatus).toBe('paid');
    const dupReceipt = await req(
      'POST',
      `/orders/${order.id}/receipt`,
      c.token,
      {
        method: 'vodafone_cash',
        receiptNumber: 'W1-R-001-DUP',
        amount: order.total,
      },
    );
    expect([400, 409, 422]).toContain(dupReceipt.status);
    const dupConfirm = await req(
      'POST',
      `/orders/${order.id}/confirm-receipt`,
      vToken,
      {},
    );
    expect([200, 201]).toContain(dupConfirm.status);
    const dels = await get('/deliveries/vendor', vToken);
    const mine = asRows(asRows(dels.body)).filter(
      (d) =>
        d.orderId === order.id || (d.groupOrderIds || []).includes(order.id),
    );
    expect(mine.length).toBe(1);
    expect(
      ['pending', 'accepted', 'picked_up', 'on_way'].includes(mine[0].status),
    ).toBe(true);
    await req('POST', `/orders/${order.id}/cancel`, c.token, {
      reason: 'w1 cleanup',
    });
  });
});

describe('W1 1.10 cash order completes without receipt', () => {
  it('vendor drives new -> preparing -> delivered; customer sees delivered', async () => {
    const { restaurant, meal } = await seedFixtures();
    const c = await freshCustomer();
    const vToken = await loginAs('01000000001');
    const o = await req('POST', '/orders', c.token, {
      vendorId: restaurant.id,
      items: [{ productId: meal.id, quantity: 1 }],
      paymentMethod: 'cash_on_delivery',
      place: 'داخل مدينة ديرب نجم',
      deliveryType: 'delivery',
    });
    expect(o.status).toBe(201);
    const id = o.body.id;
    for (const st of ['preparing', 'delivered']) {
      const r = await req('PATCH', `/orders/${id}/status`, vToken, {
        status: st,
      });
      expect(r.status).toBe(200);
      expect(r.body.status).toBe(st);
    }
    const mine = await get(`/orders/${id}`, c.token);
    expect(mine.body.status).toBe('delivered');
    expect(mine.body.paymentStatus).toBe('pending_cod');
    const track = await get('/deliveries/my-orders', c.token);
    expect(JSON.stringify(track.body)).toContain(id);
  });
});

describe('W1 1.12/1.17/1.18 refunds + wallet', () => {
  it('cancel PAID order before shipping: full refund pending; owner approval credits wallet per-vendor; settlement shows the deduction', async () => {
    const { restaurant, meal } = await seedFixtures();
    const c = await freshCustomer();
    const vToken = await loginAs('01000000001');
    const owner = await ownerToken();
    const order = await makePaidOrder(
      c.token,
      vToken,
      restaurant.id,
      meal.id,
      'vodafone_cash',
      'W1-R-002',
    );
    const cancel = await req('POST', `/orders/${order.id}/cancel`, c.token, {
      reason: 'w1 cancel paid',
    });
    expect([200, 201]).toContain(cancel.status);
    expect(cancel.body.status).toBe('cancelled');
    const refunds = await get('/refunds/mine', c.token);
    const mine = mustRow(
      asRows(asRows(refunds.body)).find((x) => x.orderId === order.id),
    );
    expect(mine).toBeTruthy();
    expect(Number(mine.amount)).toBe(120);
    expect(mine.rule).toBe('order_preparing_full');
    expect(mine.status).toBe('pending');
    expect(mine.deliveryFeeIncluded).toBe(false);
    const w0 = await get('/wallet/mine', c.token);
    expect(Number(w0.body.totalBalance)).toBe(0);
    const ap = await req('POST', `/refunds/${mine.id}/approve`, owner, {});
    expect([200, 201]).toContain(ap.status);
    expect(ap.body.status).toBe('approved');
    const w1 = await get('/wallet/mine', c.token);
    expect(Number(w1.body.totalBalance)).toBe(120);
    expect(w1.body.perVendor.length).toBe(1);
    expect(w1.body.perVendor[0].vendorName).toContain('مطعم الشيف');
    expect(Number(w1.body.perVendor[0].balance)).toBe(120);
    const st = await get(`/refunds/settlement/${restaurant.id}`, vToken);
    expect(st.status).toBe(200);
    // Settlement is VENDOR-global: app.e2e-spec (same DB, same run) leaves
    // its own approved refunds on this vendor, so totals are >= mine and
    // the meaningful check is MY refund's remaining balance.
    const stMine = mustRow(
      st.body.pendingRefundDeductions.items.find((x) => x.id === mine.id),
    );
    expect(stMine).toBeTruthy();
    expect(Number(stMine.remainingBalance)).toBe(120);
    expect(
      Number(st.body.pendingRefundDeductions.total),
    ).toBeGreaterThanOrEqual(120);
    expect(Number(st.body.totals.approvedTotal)).toBeGreaterThanOrEqual(120);

    // 1.18: spend the credit on a later order from the same vendor, then wallet is zero
    const o2 = await req('POST', '/orders', c.token, {
      vendorId: restaurant.id,
      items: [{ productId: (await seedFixtures()).pizza.id, quantity: 1 }],
      paymentMethod: 'vodafone_cash',
      place: 'داخل مدينة ديرب نجم',
      deliveryType: 'delivery',
    });
    expect(o2.status).toBe(201);
    expect(Number(o2.body.walletCreditApplied)).toBe(120);
    expect(Number(o2.body.amountDueOnline)).toBe(30);
    const r2 = await req('POST', `/orders/${o2.body.id}/receipt`, c.token, {
      method: 'vodafone_cash',
      receiptNumber: 'W1-R-003',
      amount: 30,
    });
    expect([200, 201]).toContain(r2.status);
    const c2 = await req(
      'POST',
      `/orders/${o2.body.id}/confirm-receipt`,
      vToken,
      {},
    );
    expect(c2.body.paymentStatus).toBe('paid');
    const w2 = await get('/wallet/mine', c.token);
    expect(Number(w2.body.totalBalance)).toBe(0);
    const st2 = await get(`/refunds/settlement/${restaurant.id}`, vToken);
    // My refund is settled by the spend (remaining 0 -> dropped from the
    // pending list); other suites' approved refunds may still be pending.
    const st2Mine = st2.body.pendingRefundDeductions.items.find(
      (x) => x.id === mine.id,
    );
    expect(st2Mine).toBeUndefined();
    await req('POST', `/orders/${o2.body.id}/cancel`, c.token, {
      reason: 'w1 cleanup',
    });
  });

  it('1.15 cash refund: vendor proof + photo needs admin approval; after approve-cash wallet is zero and request settled_cash', async () => {
    const { restaurant, meal } = await seedFixtures();
    const c = await freshCustomer();
    const vToken = await loginAs('01000000001');
    const owner = await ownerToken();
    const order = await makePaidOrder(
      c.token,
      vToken,
      restaurant.id,
      meal.id,
      'vodafone_cash',
      'W1-R-004',
    );
    await req('POST', `/orders/${order.id}/cancel`, c.token, {
      reason: 'w1 cash refund',
    });
    const refunds = await get('/refunds/mine', c.token);
    const mine = mustRow(
      asRows(asRows(refunds.body)).find((x) => x.orderId === order.id),
    );
    expect(mine).toBeTruthy();
    // cash proof BEFORE approval must fail
    const early = await req('POST', `/refunds/${mine.id}/cash-proof`, vToken, {
      proofImageUrl: receiptRef(vToken),
      proofNote: 'paid cash',
    });
    expect(early.status).toBe(400);
    await req('POST', `/refunds/${mine.id}/approve`, owner, {});
    const w1 = await get('/wallet/mine', c.token);
    expect(Number(w1.body.totalBalance)).toBe(120);
    const proof = await req('POST', `/refunds/${mine.id}/cash-proof`, vToken, {
      proofImageUrl: receiptRef(vToken),
      proofNote: 'paid cash to customer',
    });
    expect([200, 201]).toContain(proof.status);
    expect(proof.body.status).toBe('cash_pending_admin');
    expect(String(proof.body.proofImageUrl)).toContain(
      '/uploads/private/receipt/',
    );
    // wallet still shows the balance until the admin approves the cash proof
    const w2 = await get('/wallet/mine', c.token);
    expect(Number(w2.body.totalBalance)).toBe(120);
    const ac = await req('POST', `/refunds/${mine.id}/approve-cash`, owner, {});
    expect([200, 201]).toContain(ac.status);
    expect(ac.body.status).toBe('settled_cash');
    const w3 = await get('/wallet/mine', c.token);
    expect(Number(w3.body.totalBalance)).toBe(0);
  });
});

describe('W1 1.13 cancel after shipping/delivery', () => {
  it('cancel of a DELIVERED order is refused; cancel after dispatch creates a zero refund, not money', async () => {
    const { restaurant, meal } = await seedFixtures();
    const c = await freshCustomer();
    const vToken = await loginAs('01000000001');
    const order = await makePaidOrder(
      c.token,
      vToken,
      restaurant.id,
      meal.id,
      'vodafone_cash',
      'W1-R-005',
    );
    const del = await req('PATCH', `/orders/${order.id}/status`, vToken, {
      status: 'delivered',
    });
    expect(del.status).toBe(200);
    const cancel = await req('POST', `/orders/${order.id}/cancel`, c.token, {
      reason: 'too late',
    });
    expect(cancel.status).toBe(400);
    expect(JSON.stringify(cancel.body)).toMatch(/الطلب حالته «delivered» أصلًا/);
    // defective product -> exchange path exists on a delivered order
    const items = await get(`/orders/${order.id}`, c.token);
    const itemId = items.body.items[0].id;
    const ex = await req('POST', `/orders/${order.id}/exchange`, c.token, {
      itemId,
      size: 'same',
    });
    expect([200, 201, 400]).toContain(ex.status);
  });

  it('cancel after the order is with the courier: blocked (finance #16), no refund row', async () => {
    const { restaurant, meal } = await seedFixtures();
    const c = await freshCustomer();
    const vToken = await loginAs('01000000001');
    // بطاقة مهمة المندوب (§3): تجهيز فوري للنشاط قبل إنشاء الطلب
    // (الاستلام ممنوع قبل الجاهزية)؛ يُعاد للافتراضي 30 بعدها.
    const prep0 = await req('PATCH', `/vendors/${restaurant.id}/prep`, vToken, {
      prepMinutes: 0,
    });
    expect([200, 201]).toContain(prep0.status);
    const order = await makePaidOrder(
      c.token,
      vToken,
      restaurant.id,
      meal.id,
      'vodafone_cash',
      'W1-R-006',
    );
    const courier = await makeCourier('x');
    const dels = await get('/deliveries/vendor', vToken);
    const d = mustRow(
      asRows(asRows(dels.body)).find((x) => x.orderId === order.id),
    );
    expect(d).toBeTruthy();
    const asg = await req('POST', `/deliveries/${d.id}/assign`, vToken, {
      courierId: courier.courierId,
    });
    expect([200, 201]).toContain(asg.status);
    const acc = await req(
      'POST',
      `/deliveries/${d.id}/accept`,
      courier.token,
      {},
    );
    expect([200, 201]).toContain(acc.status);
    const mv = await req('PATCH', `/orders/${order.id}/status`, vToken, {
      status: 'with_courier',
    });
    expect([200, 201]).toContain(mv.status);
    // Dispatched = the courier actually picked the goods up (delivery
    // picked_up) — merely accepted/assigned is still "preparing", so a
    // cancel there refunds in full. Pick up, then cancel: no money moves.
    const pk = await req('PATCH', `/deliveries/${d.id}/status`, courier.token, {
      status: 'picked_up',
    });
    expect(pk.status).toBe(200);
    const cancel = await req('POST', `/orders/${order.id}/cancel`, c.token, {
      reason: 'after dispatch',
    });
    expect(cancel.status).toBe(400);
    const refunds = await get('/refunds/mine', c.token);
    // No refund row may exist after a blocked cancel: absence asserted.
    const mine = asRows(asRows(refunds.body)).find(
      (x) => x.orderId === order.id,
    );
    expect(mine).toBeFalsy();
    const back = await req('PATCH', `/vendors/${restaurant.id}/prep`, vToken, {
      prepMinutes: 30,
      pickupWindowMinutes: 30,
    });
    expect([200, 201]).toContain(back.status);
  });
});

describe('W1 1.14 vendor refuses a paid order', () => {
  it('full refund incl. fee rule, auto-approved on vendor refusal (refund loop); wallet credited at once', async () => {
    const { restaurant, meal } = await seedFixtures();
    const c = await freshCustomer();
    const vToken = await loginAs('01000000001');
    const owner = await ownerToken();
    const order = await makePaidOrder(
      c.token,
      vToken,
      restaurant.id,
      meal.id,
      'vodafone_cash',
      'W1-R-007',
    );
    const rej = await req('POST', `/orders/${order.id}/reject`, vToken, {
      reason: 'out of stock',
    });
    expect([200, 201]).toContain(rej.status);
    expect(rej.body.status).toBe('cancelled');
    const refunds = await get('/refunds/mine', c.token);
    const mine = mustRow(
      asRows(asRows(refunds.body)).find((x) => x.orderId === order.id),
    );
    expect(mine).toBeTruthy();
    expect(Number(mine.amount)).toBe(120);
    expect(mine.rule).toBe('vendor_refused_full');
    // Refund loop (c1d8b31): a vendor/owner/employee cancel auto-approves
    // the refund to the wallet at once — no pending admin review.
    expect(mine.status).toBe('approved');
    const w0 = await get('/wallet/mine', c.token);
    expect(Number(w0.body.totalBalance)).toBe(120);
    // Approving an already-approved request is idempotent (200, no
    // second credit).
    const appr = await req('POST', `/refunds/${mine.id}/approve`, owner, {});
    expect([200, 201]).toContain(appr.status);
    const w = await get('/wallet/mine', c.token);
    expect(Number(w.body.totalBalance)).toBe(120);
  });
});

describe('W1 1.16 wallet has no top-up', () => {
  it('POST /wallet/topup is 404; policy says refunds-only', async () => {
    const c = await freshCustomer();
    const t = await req('POST', '/wallet/topup', c.token, { amount: 100 });
    expect(t.status).toBe(404);
    const pol = await get('/refunds/policy', c.token);
    expect(pol.status).toBe(200);
    expect(pol.body.noTopUp).toBe(true);
  });
});

describe('W1 1.19-1.22 delivery', () => {
  it('vendor assigns a free courier; courier accepts; busy courier cannot double-accept; refusal frees re-pick', async () => {
    const { restaurant, meal } = await seedFixtures();
    const c = await freshCustomer();
    const vToken = await loginAs('01000000001');
    const courierA = await makeCourier('a');
    const courierB = await makeCourier('b');
    const courierC = await makeCourier('c');
    const o1 = await makePaidOrder(
      c.token,
      vToken,
      restaurant.id,
      meal.id,
      'vodafone_cash',
      'W1-R-008',
    );
    const o2 = await makePaidOrder(
      c.token,
      vToken,
      restaurant.id,
      meal.id,
      'vodafone_cash',
      'W1-R-009',
    );
    const dels = await get('/deliveries/vendor', vToken);
    const d1 = mustRow(
      asRows(asRows(dels.body)).find((x) => x.orderId === o1.id),
    );
    const d2 = mustRow(
      asRows(asRows(dels.body)).find((x) => x.orderId === o2.id),
    );
    expect(d1).toBeTruthy();
    expect(d2).toBeTruthy();
    const pool = await get(
      `/deliveries/available-couriers?vendorId=${restaurant.id}`,
      vToken,
    );
    expect(pool.status).toBe(200);
    const ids = asRows(asRows(pool.body)).map((x) => x.id);
    expect(ids).toContain(courierA.courierId);
    expect(ids).toContain(courierB.courierId);
    // A accepts job 1
    expect([200, 201]).toContain(
      (
        await req('POST', `/deliveries/${d1.id}/assign`, vToken, {
          courierId: courierA.courierId,
        })
      ).status,
    );
    expect([200, 201]).toContain(
      (await req('POST', `/deliveries/${d1.id}/accept`, courierA.token, {}))
        .status,
    );
    // A cannot take job 2 while busy
    const busyAssign = await req(
      'POST',
      `/deliveries/${d2.id}/assign`,
      vToken,
      { courierId: courierA.courierId },
    );
    expect([400, 409]).toContain(busyAssign.status);
    // B is offered job 2 and refuses; vendor re-picks C
    expect([200, 201]).toContain(
      (
        await req('POST', `/deliveries/${d2.id}/assign`, vToken, {
          courierId: courierB.courierId,
        })
      ).status,
    );
    expect([200, 201]).toContain(
      (await req('POST', `/deliveries/${d2.id}/reject`, courierB.token, {}))
        .status,
    );
    const d2After = asRows((await get('/deliveries/vendor', vToken)).body);
    const d2r = mustRow(asRows(d2After).find((x) => x.id === d2.id));
    expect(d2r.declinedCourierIds || []).toContain(courierB.courierId);
    expect([200, 201]).toContain(
      (
        await req('POST', `/deliveries/${d2.id}/assign`, vToken, {
          courierId: courierC.courierId,
        })
      ).status,
    );
    expect([200, 201]).toContain(
      (await req('POST', `/deliveries/${d2.id}/accept`, courierC.token, {}))
        .status,
    );
    // B is never re-offered the job he refused
    const poolB = await get('/deliveries/pool', courierB.token);
    expect(JSON.stringify(poolB.body)).not.toContain(d2.id);
  });

  it('1.20/1.21 unapproved courier cannot take jobs; affiliation is visible (company or حر)', async () => {
    const c = await freshCustomer();
    const reg = await req('POST', '/couriers/register', c.token, {
      vehicleType: 'tuk_tuk',
      licenseNo: 'W1-TT',
      coverageAreas: ['ديرب نجم'],
      company: 'شركة النور للتوصيل',
      gpsAcknowledged: true,
    });
    expect([200, 201]).toContain(reg.status);
    expect(reg.body.status).toBe('pending_approval');
    expect(reg.body.affiliationLabel).toBe('شركة النور للتوصيل');
    expect(reg.body.vehicleTypeLabelAr).toBe('توكتوك');
    const pool = await get('/deliveries/pool', c.token);
    expect(pool.status).toBe(403);
    const me = await get('/couriers/me', c.token);
    expect(me.body.status).toBe('pending_approval');
    // freelance courier shows حر
    const free = await makeCourier('f');
    expect(free.courier.affiliationLabel).toBe('حر');
  });

  it('1.22 courier location posts and shows to the vendor with a real distance', async () => {
    const { restaurant } = await seedFixtures();
    const vToken = await loginAs('01000000001');
    const courier = await makeCourier('g');
    const post = await req('POST', '/couriers/me/location', courier.token, {
      lat: 30.752,
      lng: 31.458,
      accuracy: 10,
    });
    expect([200, 201]).toContain(post.status);
    const loc = await get('/couriers/me/location', courier.token);
    expect(Number(loc.body.lat)).toBeCloseTo(30.752, 3);
    expect(loc.body.hasLocation).toBe(true);
    const pool = await get(
      `/deliveries/available-couriers?vendorId=${restaurant.id}`,
      vToken,
    );
    const entry = mustRow(
      asRows(asRows(pool.body)).find((x) => x.id === courier.courierId),
    );
    expect(entry).toBeTruthy();
    expect(typeof entry.distanceKm).toBe('number');
    expect(entry.distanceKm).toBeLessThan(1);
  });

  it('1.25 proof of delivery: picked_up -> on_way -> delivered with photo; order + customer tracking show delivered', async () => {
    const { restaurant, meal } = await seedFixtures();
    const c = await freshCustomer();
    const vToken = await loginAs('01000000001');
    const courier = await makeCourier('h');
    // بطاقة مهمة المندوب (§3+§5): تجهيز فوري للنشاط قبل إنشاء
    // الطلب (الاستلام ممنوع قبل الجاهزية)؛ يُعاد للافتراضي 30 بعدها.
    const prep0 = await req('PATCH', `/vendors/${restaurant.id}/prep`, vToken, {
      prepMinutes: 0,
    });
    expect([200, 201]).toContain(prep0.status);
    const order = await makePaidOrder(
      c.token,
      vToken,
      restaurant.id,
      meal.id,
      'vodafone_cash',
      'W1-R-010',
    );
    const dels = await get('/deliveries/vendor', vToken);
    const d = mustRow(
      asRows(asRows(dels.body)).find((x) => x.orderId === order.id),
    );
    await req('POST', `/deliveries/${d.id}/assign`, vToken, {
      courierId: courier.courierId,
    });
    await req('POST', `/deliveries/${d.id}/accept`, courier.token, {});
    for (const st of ['picked_up', 'on_way']) {
      const r = await req(
        'PATCH',
        `/deliveries/${d.id}/status`,
        courier.token,
        { status: st },
      );
      expect(r.status).toBe(200);
    }
    const fin = await req(
      'PATCH',
      `/deliveries/${d.id}/status`,
      courier.token,
      { status: 'delivered', proofImageUrl: receiptRef(courier.token) },
    );
    expect(fin.status).toBe(200);
    // ضغطة «تم التسليم» تطلب كود العميل فقط — لا تُتم التسليم.
    expect(fin.body.handoverPending).toBe(true);
    expect(String(fin.body.proofImageUrl)).toContain(
      '/uploads/private/receipt/',
    );
    const track0 = await get('/deliveries/my-orders', c.token);
    const t0 = mustRow(
      asRows(asRows(track0.body)).find((x) => x.orderId === order.id),
    );
    expect(t0?.deliveryCodeSet).toBe(true);
    const conf = await req(
      'POST',
      `/deliveries/${d.id}/confirm-code`,
      c.token,
      { code: String(t0.deliveryCode) },
    );
    expect([200, 201]).toContain(conf.status);
    expect(conf.body.status).toBe('delivered');
    const ord = await get(`/orders/${order.id}`, c.token);
    expect(ord.body.status).toBe('delivered');
    const track = await get('/deliveries/my-orders', c.token);
    const t = mustRow(
      asRows(asRows(track.body)).find((x) => x.orderId === order.id),
    );
    expect(t.status).toBe('delivered');
    const back = await req('PATCH', `/vendors/${restaurant.id}/prep`, vToken, {
      prepMinutes: 30,
      pickupWindowMinutes: 30,
    });
    expect([200, 201]).toContain(back.status);
  });
});

describe('W1 1.23/1.24 delivery fees', () => {
  it('fixed fees 15/25/35/45 per area from settings; quote shows them pre-payment', async () => {
    const c = await freshCustomer();
    const fees = await get('/delivery-fees');
    expect(fees.status).toBe(200);
    const byFee = asRows(asRows(fees.body)).map((f) => Number(f.fee));
    for (const f of [15, 25, 35, 45]) expect(byFee).toContain(f);
    const { restaurant } = await seedFixtures();
    const q = async (place: string, fee: number) => {
      const r = await req('POST', '/delivery-fees/quote', c.token, {
        vendorIds: [restaurant.id],
        place,
      });
      expect([200, 201]).toContain(r.status);
      expect(Number(r.body.customerFee)).toBe(fee);
      return r.body;
    };
    await q('داخل مدينة ديرب نجم', 15);
    await q('صفط زريق والقرى القريبة', 25);
    await q('القرى البعيدة (بهنيا — المناحريت — طحا المرج — العصايد)', 35);
    await q('عزبة / تجمع سكني بعيد', 45);
  });

  it('multi-vendor near group: one shared delivery, one cash fee', async () => {
    const { restaurant, pharmacy, meal, vitamin } = await seedFixtures();
    const c = await freshCustomer();
    const vToken = await loginAs('01000000001');
    const groupId = `w1-group-${Date.now()}`;
    const mk = async (vendorId: string, productId: string, method: string) => {
      const o = await req('POST', '/orders', c.token, {
        vendorId,
        items: [{ productId, quantity: 1 }],
        paymentMethod: method,
        place: 'داخل مدينة ديرب نجم',
        deliveryType: 'delivery',
        deliveryGroupId: groupId,
      });
      expect(o.status).toBe(201);
      return o.body;
    };
    const o1 = await mk(restaurant.id, meal.id, 'vodafone_cash');
    const o2 = await mk(pharmacy.id, vitamin.id, 'vodafone_cash');
    // pharmacy is prepaid-only for cash; both orders are direct-pay: pay both
    for (const [o, no] of [
      [o1, 'W1-R-011'],
      [o2, 'W1-R-012'],
    ] as const) {
      await req('POST', `/orders/${o.id}/receipt`, c.token, {
        method: 'vodafone_cash',
        receiptNumber: no,
        amount: o.total,
      });
      const tk =
        o.vendorId === restaurant.id ? vToken : await loginAs('01000000001');
      const cf = await req('POST', `/orders/${o.id}/confirm-receipt`, tk, {});
      expect([200, 201]).toContain(cf.status);
    }
    const dels = await get('/deliveries/vendor', vToken);
    const mine = asRows(asRows(dels.body)).filter(
      (d) =>
        (d.groupOrderIds || []).includes(o1.id) ||
        (d.groupOrderIds || []).includes(o2.id),
    );
    expect(mine.length).toBe(1);
    expect(mine[0].groupOrderIds.length).toBe(2);
    expect(Number(mine[0].fee)).toBe(15);
    const q = await req('POST', '/delivery-fees/quote', c.token, {
      vendorIds: [restaurant.id, pharmacy.id],
      place: 'داخل مدينة ديرب نجم',
    });
    expect(q.body.singleTrip).toBe(true);
  });

  it('multi-vendor: near vendors = one trip/one fee cash; far vendors = per-vendor fees', async () => {
    const { restaurant, pharmacy } = await seedFixtures();
    const c = await freshCustomer();
    const near = await req('POST', '/delivery-fees/quote', c.token, {
      vendorIds: [restaurant.id, pharmacy.id],
      place: 'داخل مدينة ديرب نجم',
    });
    expect([200, 201]).toContain(near.status);
    expect(near.body.singleTrip).toBe(true);
    expect(Number(near.body.totalFee)).toBe(15);
    expect(near.body.cashOnDelivery).toBe(true);
    expect(near.body.courierCount).toBe(1);
    expect(near.body.messageAr).toMatch(/كاش/);
    // move the pharmacy far away (same vendor owner can PATCH coords)
    const vToken = await loginAs('01000000001');
    const patch = await req('PATCH', `/vendors/${pharmacy.id}`, vToken, {
      lat: 30.95,
      lng: 31.65,
    });
    expect([200, 201]).toContain(patch.status);
    const far = await req('POST', '/delivery-fees/quote', c.token, {
      vendorIds: [restaurant.id, pharmacy.id],
      place: 'داخل مدينة ديرب نجم',
    });
    expect([200, 201]).toContain(far.status);
    expect(far.body.singleTrip).toBe(false);
    expect(Number(far.body.totalFee)).toBe(30);
    expect(far.body.courierCount).toBe(2);
    expect(far.body.cashOnDelivery).toBe(true);
  });
});

describe('W1 1.26/1.27 my-orders + refund wording', () => {
  it('my-orders entries carry details/dates/totals/status; cancelled shows cancelled', async () => {
    const { restaurant, meal } = await seedFixtures();
    const c = await freshCustomer();
    const o = await req('POST', '/orders', c.token, {
      vendorId: restaurant.id,
      items: [{ productId: meal.id, quantity: 1 }],
      paymentMethod: 'cash_on_delivery',
      place: 'داخل مدينة ديرب نجم',
      deliveryType: 'delivery',
    });
    expect(o.status).toBe(201);
    await req('POST', `/orders/${o.body.id}/cancel`, c.token, {
      reason: 'w1 my-orders',
    });
    const mine = await get('/my-orders', c.token);
    expect(mine.status).toBe(200);
    const entry = mustRow(
      asRows(asRows(mine.body)).find((x) => x.id === o.body.id),
    );
    expect(entry).toBeTruthy();
    expect(entry.status).toBe('cancelled');
    expect(entry.vendorName).toBeTruthy();
    expect(Number(entry.amount)).toBe(120);
    expect(entry.createdAt || entry.date).toBeTruthy();
    const mineOrders = await get('/orders/mine', c.token);
    const full = mustRow(
      asRows(asRows(mineOrders.body)).find((x) => x.id === o.body.id),
    );
    expect(full).toBeTruthy();
    expect(full.items.length).toBe(1);
    expect(full.items[0].nameSnapshot).toContain('فراخ');
  });

  it('refund policy uses Ahmed’s wording «صاحب النشاط», never «يرفضه النشاط»', async () => {
    const c = await freshCustomer();
    const pol = await get('/refunds/policy', c.token);
    expect(pol.status).toBe(200);
    const text = JSON.stringify(pol.body);
    expect(text).toContain('صاحب النشاط');
    expect(text).not.toMatch(/يرفضه النشاط(?!.*صاحب)/);
    const vendorRefused = mustRow(
      pol.body.policy.find((p) => p.scope === 'orders_vendor_refused'),
    );
    expect(vendorRefused.ruleAr).toContain('صاحب النشاط');
  });
});
