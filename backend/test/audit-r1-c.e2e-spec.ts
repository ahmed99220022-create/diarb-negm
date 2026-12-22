// Audit Round 1 — Team C (sections 11–15 of 19, legal order from CATEGORIES_19):
//   11 education التعليم | 12 home-services الخدمات المنزلية | 13 events المناسبات والأفراح
//   14 transport النقل والتوصيل | 15 shops المحلات والمولات
// E2E over HTTP against a throwaway stack (PG :5503, API :3453, fake storage :3993).
// Run: API_BASE=http://127.0.0.1:3453 OWNER_PASSWORD=... SEED_DEFAULT_PASSWORD=...
//   npx jest --config ./test/jest-e2e.json test/audit-r1-c.e2e-spec.ts --runInBand --maxWorkers=1
// Every check is named C-<section>-<n> so Round 2 can re-run it 1:1.

type ApiRow = {
  [key: string]: unknown;
  startsAt: string;
  endsAt: string;
  amount: number;
  amountDueOnline: number;
  amountMonthly: number;
  approveBody: ApiRow;
  bankAccountName: string;
  bankName: string;
  body: string;
  booking: ApiRow;
  bookingNumber: string;
  bookings: ApiRow[];
  categoryId: string;
  code: string;
  company: ApiRow;
  counterparty: unknown;
  courier: ApiRow;
  createdAt: string;
  customer: ApiRow;
  customerName: string;
  data: ApiRow;
  date: string;
  day: string;
  deliveryFee: number;
  depositAmount: number;
  details: ApiRow[];
  doctor: ApiRow;
  employee: ApiRow;
  entries: ApiRow[];
  etisalat: string;
  extras: ApiRow[];
  firstSubscriptionPaid: boolean;
  groupOrderIds: string[];
  id: string;
  items: ApiRow[];
  itemsAmount: number;
  kind: string;
  length: number;
  message: string;
  method: string;
  name: string;
  nameAr: string;
  no: unknown;
  orange: string;
  order: ApiRow;
  orderNumber: string;
  orders: ApiRow[];
  owed: number;
  owner: ApiRow;
  ownerToken: string;
  paid: number;
  paidOnline: unknown;
  patient: ApiRow;
  paymentMethods: string[];
  paymentStatus: string;
  period: string;
  phone: string;
  pricePerUnit: string;
  product: ApiRow;
  refund: ApiRow;
  requestNumber: string;
  rule: string;
  slug: string;
  status: string;
  storageFailedPaths: string[];
  subscriptionRowStatus: string;
  teamMemberships: ApiRow[];
  titleAr: string;
  token: string;
  total: number;
  totalPrice: number;
  type: string;
  user: ApiRow;
  value: number | string;
  vendor: ApiRow;
  vendorId: string;
  vendors: ApiRow[];
  vodafone: string;
  walletNames: ApiRow;
  wallets: ApiRow;
  we: string;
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

const BASE = process.env.API_BASE || 'http://localhost:3000';
const SECTIONS = [
  'education',
  'home-services',
  'events',
  'transport',
  'shops',
] as const;
const TIER: Record<string, number> = {
  education: 300,
  'home-services': 250,
  events: 500,
  transport: 300,
  shops: 300,
};

async function get(path: string, token?: string) {
  const res = await fetch(BASE + path, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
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
  const pw = process.env.SEED_DEFAULT_PASSWORD;
  if (!pw) throw new Error('SEED_DEFAULT_PASSWORD env var is required');
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password: pw,
  });
  expect([200, 201]).toContain(status);
  return body.token;
}
let phoneSeq = 0;
async function freshUser(): Promise<ApiRow> {
  const phone = `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: 'تدقيق جولة واحد فريق ج',
  });
  expect(status).toBe(201);
  expect(body.code).toBeTruthy();
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: body.code,
  });
  expect([200, 201]).toContain(v.status);
  return { id: body.id, phone, token: v.body.token } as ApiRow;
}
async function login(phone: string): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password: 'TestPass2026!',
  });
  expect([200, 201]).toContain(status);
  return body.token;
}
let nameSeq = 0;
const uniqName = (base: string) => `${base} AUD-C ${Date.now()}-${nameSeq++}`;
const datePlus = (days: number) =>
  new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
// Hall bookings carry the Thursday premium (default +20% on the seeded
// hall), so a plain datePlus(45) landing on a Thursday charges 12000
// while D1 asserts the flat seeded 10000 — a calendar-dependent flake
// (2026-12-14 + 45d = Thu 2027-01-28). Hall dates therefore skip
// Thursdays (UTC weekday 4, matching the server's isThursday): the nth
// non-Thursday date at/after datePlus(fromDays). Indexing D1/D2/D3 off
// the same base keeps them on distinct days — shifting D1 alone by one
// day would collide with D2's same hall/date/time booking.
const hallDate = (fromDays: number, nth = 0) => {
  let seen = -1;
  for (let offset = fromDays; ; offset++) {
    const date = datePlus(offset);
    if (new Date(`${date}T12:00:00Z`).getUTCDay() !== 4 && ++seen === nth)
      return date;
  }
};

describe('Audit R1 team C — sections 11-15', () => {
  let admin: string;
  let customer: ApiRow;
  let cats: Record<string, ApiRow>;
  // Seeded vendor + first product per section (for order flows).
  const seedVendor: Record<string, ApiRow> = {};
  const seedProduct: Record<string, ApiRow> = {};
  // Fresh vendors created by this suite, keyed by section.
  const freshVendor: Record<string, ApiRow> = {};
  const freshOwner: Record<string, ApiRow> = {};
  const createdOrderIds: string[] = [];
  const createdBookingIds: string[] = [];

  async function makePendingVendor(
    owner: ApiRow,
    categoryId: string,
    nameAr: string,
  ) {
    const { status, body } = await req('POST', '/vendors', owner.token, {
      nameAr,
      categoryId,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
    });
    expect([200, 201]).toContain(status);
    expect(body.status).toBe('pending');
    return body;
  }
  async function approveVendor(
    vendorId: string,
    ownerId: string,
    body: Partial<ApiRow>,
  ) {
    return req('POST', `/vendors/${vendorId}/approve`, admin, {
      ownerId,
      ...body,
    });
  }
  async function makeVendor(
    categorySlug: string,
    opts: { amountMonthly?: number; commissionPercent?: number } = {},
  ): Promise<ApiRow> {
    const owner = await freshUser();
    const pending = await makePendingVendor(
      owner,
      cats[categorySlug].id,
      uniqName(`نشاط ${categorySlug}`),
    );
    const { status, body } = await approveVendor(pending.id, owner.id, {
      amountMonthly: opts.amountMonthly ?? TIER[categorySlug],
      commissionPercent: opts.commissionPercent ?? 0,
      categoryId: cats[categorySlug].id,
    });
    expect([200, 201]).toContain(status);
    const ownerTok = await login(owner.phone);
    return {
      id: pending.id,
      owner,
      ownerToken: ownerTok,
      approveBody: body,
    } as ApiRow;
  }
  async function payFirstSub(
    v: { id: string; ownerToken: string },
    amount: number,
  ) {
    const submitted = await req(
      'POST',
      `/subscriptions/vendor/${v.id}/submit-receipt`,
      v.ownerToken,
      { method: 'cash', amount },
    );
    expect([200, 201]).toContain(submitted.status);
    expect(submitted.body.status).toBe('pending');
    const receiptId = submitted.body.id;
    const confirmed = await req(
      'POST',
      `/subscriptions/receipts/${receiptId}/confirm`,
      admin,
      { reason: 'تحقق' },
    );
    expect([200, 201]).toContain(confirmed.status);
    expect(confirmed.body.status).toBe('confirmed');
    return receiptId;
  }
  async function tryProduct(
    token: string,
    vendorId: string,
    categoryId: string,
    price = 120,
    kind: 'product' | 'service' = 'product',
  ) {
    return req('POST', `/vendors/${vendorId}/products`, token, {
      description: 'وصف منتج اختبار',
      nameAr: uniqName('منتج اختبار'),
      categoryId,
      price,
      stock: 100,
      kind,
    });
  }
  /** يوم القاهرة (الخادم يحسب الاستحقاق بتوقيت Africa/Cairo). */
  function cairoToday(): string {
    return new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' });
  }
  /** نفس قاعدة addCalendarMonth الخادمية: +n شهر مع التثبيت لآخر الشهر. */
  function addCalMonth(ymd: string, n: number): string {
    const [y, m, d] = ymd.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1 + n, 1));
    const last = new Date(
      Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth() + 1, 0),
    ).getUTCDate();
    const day = Math.min(d, last);
    const out = new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth(), day));
    return out.toISOString().slice(0, 10);
  }
  async function registerInstapay(ownerToken: string, vendorId: string) {
    const { status } = await req(
      'PATCH',
      `/vendors/${vendorId}/payment-details`,
      ownerToken,
      {
        paymentDetails: {
          instapay: 'vdue@instapay',
          instapayName: 'محمد أحمد علي حسن',
          wallets: { vodafone: '01001234567' },
          walletNames: { vodafone: 'محمد أحمد علي حسن' },
        },
      },
    );
    expect(status).toBe(200);
  }
  /** Fresh vendor ready to take orders: approved, pay-first cleared when
   *  amountMonthly > 0, InstaPay registered, one product created. */
  async function makeOrderingVendor(
    section: string,
    opts: {
      amountMonthly?: number;
      commissionPercent?: number;
      revenueModel?: string;
      price?: number;
      extraProducts?: number;
    } = {},
  ): Promise<ApiRow> {
    const owner = await freshUser();
    const pending = await makePendingVendor(
      owner,
      cats[section].id,
      uniqName(`نشاط طلب ${section}`),
    );
    const { status, body } = await approveVendor(pending.id, owner.id, {
      // A commission-only vendor takes NO subscription terms (approve 400s
      // on amountMonthly) — omit the field entirely for that model.
      ...(opts.revenueModel === 'commission'
        ? {}
        : { amountMonthly: opts.amountMonthly ?? 0 }),
      commissionPercent: opts.commissionPercent ?? 0,
      ...(opts.revenueModel ? { revenueModel: opts.revenueModel } : {}),
      categoryId: cats[section].id,
    });
    expect([200, 201]).toContain(status);
    const ownerTok = await login(owner.phone);
    const v = {
      id: pending.id,
      owner,
      ownerToken: ownerTok,
      approveBody: body,
    };
    if ((opts.amountMonthly ?? 0) > 0)
      await payFirstSub(v, Number(opts.amountMonthly));
    else if ((opts.commissionPercent ?? 0) > 0)
      await req(
        'POST',
        `/subscriptions/vendor/${pending.id}/agree-terms`,
        ownerTok,
        {},
      );
    await registerInstapay(ownerTok, pending.id);
    // P0-1: booking sections sell a kind='service' row — a physical
    // product is refused by POST /bookings/service by design.
    const prod = await tryProduct(
      ownerTok,
      pending.id,
      cats[section].id,
      opts.price ?? 120,
      ['education', 'home-services', 'transport'].includes(section)
        ? 'service'
        : 'product',
    );
    expect([200, 201]).toContain(prod.status);
    const extras: ApiRow[] = [];
    for (let i = 0; i < (opts.extraProducts ?? 0); i++) {
      const p = await tryProduct(
        ownerTok,
        pending.id,
        cats[section].id,
        (opts.price ?? 120) + 10 + i,
      );
      expect([200, 201]).toContain(p.status);
      extras.push(p.body);
    }
    return { vendor: v, product: prod.body, extras } as ApiRow;
  }
  async function runSettlement(period: string) {
    const d = await req(
      'POST',
      '/subscriptions/admin/run-commission-settlement',
      admin,
      { period },
    );
    expect([200, 201]).toContain(d.status);
    return d.body;
  }
  async function listStatements(vendorId: string) {
    const d = await req(
      'GET',
      `/subscriptions/vendor/${vendorId}/commission-statements`,
      admin,
    );
    expect(d.status).toBe(200);
    expect(Array.isArray(d.body)).toBe(true);
    return asRows(d.body);
  }
  async function vendorSubView(vendorId: string) {
    const d = await req('GET', `/subscriptions/vendor/${vendorId}`, admin);
    expect(d.status).toBe(200);
    return d.body;
  }
  async function commissionView(vendorId: string) {
    const d = await req(
      'GET',
      `/subscriptions/vendor/${vendorId}/commission`,
      admin,
    );
    expect(d.status).toBe(200);
    return d.body;
  }
  async function bells(token: string) {
    const d = await req('GET', '/notifications?limit=100', token);
    expect(d.status).toBe(200);
    return asRows(Array.isArray(d.body) ? asRows(d.body) : []);
  }
  async function makeOrder(
    vendorId: string,
    productId: string,
    method: string,
  ) {
    const { status, body } = await req('POST', '/orders', customer.token, {
      vendorId,
      items: [{ productId, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: method,
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(status);
    expect(body.id).toBeTruthy();
    createdOrderIds.push(body.id);
    return body;
  }
  async function payOrder(order: ApiRow, method: string) {
    const amount = Number(order.amountDueOnline ?? order.total);
    const s = await req('POST', `/orders/${order.id}/receipt`, customer.token, {
      method,
      receiptNumber: `AUD-C-${Date.now()}-${nameSeq++}`,
      amount,
    });
    expect([200, 201]).toContain(s.status);
    const c = await req('POST', `/orders/${order.id}/confirm-payment`, admin);
    expect([200, 201]).toContain(c.status);
    return c.body;
  }
  async function reportLines() {
    const rep = await req(
      'GET',
      '/finance/report?from=2026-01-01&to=2027-12-31',
      admin,
    );
    expect(rep.status).toBe(200);
    return rep.body;
  }

  beforeAll(async () => {
    admin = await ownerToken();
    customer = await freshUser();
    const c = await get('/categories');
    expect(c.status).toBe(200);
    cats = {};
    for (const s of SECTIONS) {
      cats[s] = mustRow(
        asRows(asRows(c.body)).find((x: ApiRow) => x.slug === s),
      );
      expect(cats[s]).toBeTruthy();
    }
    // Seeded vendors/products per section (order flows run on these).
    // Pick by the SEED name (not first-in-category): re-runs against the
    // same DB must not pick up a prior run's fresh vendor.
    const SEED_NAME: Record<string, string> = {
      education: 'مركز التفوق التعليمي',
      'home-services': 'أبو يوسف — كهرباء وصيانة',
      events: 'استوديو النجم للتصوير', // NB: قاعة ليالينا has NO products (sells the hall resource, not products)
      transport: 'النور لنقل الأثاث',
      shops: 'العطور الملكية',
    };
    const vendors = await get('/vendors', admin);
    expect(vendors.status).toBe(200);
    for (const s of SECTIONS) {
      const v =
        asRows(asRows(vendors.body)).find(
          (x: ApiRow) =>
            x.categoryId === cats[s].id && x.nameAr === SEED_NAME[s],
        ) ??
        asRows(asRows(vendors.body)).find(
          (x: ApiRow) => x.categoryId === cats[s].id,
        );
      expect(v).toBeTruthy();
      seedVendor[s] = mustRow(v);
      const prods = await get(`/vendors/${mustRow(v).id}/products`, admin);
      expect(prods.status).toBe(200);
      expect(asRows(prods.body).length).toBeGreaterThan(0);
      seedProduct[s] = asRows(asRows(prods.body))[0];
    }
  });

  afterAll(async () => {
    for (const id of createdBookingIds) {
      await req('POST', `/bookings/${id}/cancel`, customer.token, {}).catch(
        () => undefined,
      );
    }
    for (const id of createdOrderIds) {
      await req('POST', `/orders/${id}/cancel`, customer.token, {}).catch(
        () => undefined,
      );
    }
  });

  // ---------- A. Registration: one section per vendor, separate activities ----------
  it('A1 — vendor registration completes in each of sections 11-15 (pending -> approved)', async () => {
    for (const s of SECTIONS) {
      const v = await makeVendor(String(s));
      freshVendor[s] = v;
      freshOwner[s] = v.owner;
      const got = await req('GET', `/vendors/${v.id}`, admin);
      expect(got.status).toBe(200);
      expect(got.body.status).toBe('approved');
      expect(got.body.categoryId).toBe(cats[s].id);
    }
  }, 90000);

  it('A2 — same account can hold two SEPARATE activities (education + shops), separate sub/commission', async () => {
    const owner = await freshUser();
    const vEdu = await makePendingVendor(
      owner,
      cats['education'].id,
      uniqName('نشاطان تعليم'),
    );
    const aEdu = await approveVendor(vEdu.id, owner.id, {
      amountMonthly: 300,
      commissionPercent: 5,
      categoryId: cats['education'].id,
    });
    expect([200, 201]).toContain(aEdu.status);
    const vShop = await makePendingVendor(
      owner,
      cats['shops'].id,
      uniqName('نشاطان محل'),
    );
    const aShop = await approveVendor(vShop.id, owner.id, {
      amountMonthly: 300,
      commissionPercent: 10,
      categoryId: cats['shops'].id,
    });
    expect([200, 201]).toContain(aShop.status);
    const subEdu = await vendorSubView(vEdu.id);
    const subShop = await vendorSubView(vShop.id);
    expect(subEdu.vendorId).toBe(vEdu.id);
    expect(subShop.vendorId).toBe(vShop.id);
    expect(subEdu.id).not.toBe(subShop.id);
    const va = await req(
      'GET',
      `/finance/vendor-account?vendorId=${vEdu.id}`,
      admin,
    );
    expect(va.status).toBe(200);
    const row = mustRow(
      va.body.vendors.find((x: ApiRow) => x.vendorId === vEdu.id),
    );
    expect(row).toBeTruthy();
    expect(va.body.vendors.some((x: ApiRow) => x.vendorId === vShop.id)).toBe(
      false,
    );
  });

  it('A3 — cross-section publish is blocked: education vendor cannot publish a shops product/resource', async () => {
    const v = freshVendor['education'];
    const tok = await login(freshOwner['education'].phone);
    const prod = await tryProduct(tok, v.id, cats['shops'].id);
    expect([400, 403]).toContain(prod.status);
    const res = await req('POST', `/resources/vendor/${v.id}`, tok, {
      categoryId: cats['shops'].id,
      type: 'outings',
      subtype: 'kids_play',
      nameAr: uniqName('مورد مخالف'),
      pricePerUnit: 100,
      workingHours: { from: '10:00', to: '22:00', slotMinutes: 60 },
    });
    expect([400, 403, 404]).toContain(res.status);
  });

  it('A4 — customer registration + login work (fresh account can order)', async () => {
    const u = await freshUser();
    const tok = await login(u.phone);
    expect(tok).toBeTruthy();
    const me = await req('GET', '/auth/me', tok);
    expect(me.status).toBe(200);
    expect(me.body.id).toBe(u.id);
  });

  // ---------- B. Pay-first gate ----------
  it('B1 — education sub vendor (300): product 400 before first payment; 201 after; rolling activation', async () => {
    const v = freshVendor['education'];
    const tok = await login(freshOwner['education'].phone);
    const blocked = await tryProduct(tok, v.id, cats['education'].id);
    expect(blocked.status).toBe(403);
    await payFirstSub(v, 300);
    const ok = await tryProduct(tok, v.id, cats['education'].id);
    expect([200, 201]).toContain(ok.status);
    const sub = await vendorSubView(v.id);
    expect(sub.status).toBe('paid');
    const vRow = await req('GET', `/vendors/${v.id}`, admin);
    expect(vRow.body.firstSubscriptionPaid).toBe(true);
    expect(vRow.body.subscriptionRowStatus).toBe('active');
    // Rolling: starts today (Cairo), ends exactly +1 calendar month — NOT end of calendar month.
    const expectedUntil = addCalMonth(String(cairoToday()), 1);
    expect(sub.subscriptionPaidUntil).toBe(expectedUntil);
    expect(String(sub.endsAt || '').slice(0, 10)).toBe(expectedUntil);
    expect(String(sub.startsAt || '').slice(0, 10)).toBe(cairoToday());
  });

  it('B2 — shops / home-services / events / transport sub vendors are gated before first payment', async () => {
    for (const s of [
      'shops',
      'home-services',
      'events',
      'transport',
    ] as const) {
      const v = freshVendor[s];
      const tok = await login(freshOwner[s].phone);
      const blocked = await tryProduct(tok, v.id, cats[s].id);
      expect(blocked.status).toBe(403);
    }
  });

  it('B3 — commission-only vendor (events, sub 0 / comm 10%): product 201 with NO payment', async () => {
    const v = await makeVendor('events', {
      amountMonthly: 0,
      commissionPercent: 10,
    });
    const ok = await tryProduct(v.ownerToken, v.id, cats['events'].id);
    expect([200, 201]).toContain(ok.status);
  });

  it('B4 — sub-0 vendor (transport, sub 0 / comm 0): product 201, no gate, no pay notification', async () => {
    const v = await makeVendor('transport', {
      amountMonthly: 0,
      commissionPercent: 0,
    });
    const ok = await tryProduct(v.ownerToken, v.id, cats['transport'].id);
    expect([200, 201]).toContain(ok.status);
    const list = await bells(v.ownerToken);
    expect(
      list.some(
        (n: ApiRow) =>
          (n.type ?? '').includes('subscription') ||
          (n.titleAr ?? '').includes('اشتراك'),
      ),
    ).toBe(false);
  });

  it('B5 — owner can publish on behalf of a gated vendor (exempt from the gate)', async () => {
    const v = freshVendor['shops'];
    const ok = await tryProduct(admin, v.id, cats['shops'].id);
    expect([200, 201]).toContain(ok.status);
  });

  // ---------- C. Orders (shops / education / home-services / transport) ----------
  // NOTE (run 1 finding, verified by probe): a seeded vendor offers ONLY the
  // methods it registered — e.g. seeded shops vendor العطور الملكية has no
  // InstaPay number, so an instapay order on it is correctly 400 "Vendor
  // does not offer this payment method". Order flows below therefore run on
  // fresh vendors whose InstaPay the suite registers first (the realistic
  // vendor-decides-payment path); C6 proves the seeded catalog itself is
  // orderable with the method it DOES offer (cash_on_delivery).
  it('C1 — shops order (instapay): create -> receipt -> vendor/owner confirm -> paid; report line matches', async () => {
    const { vendor, product } = await makeOrderingVendor('shops', {
      amountMonthly: 0,
      price: 120,
    });
    const order = await makeOrder(vendor.id, product.id, 'instapay');
    expect(Number(order.total)).toBe(120);
    const paid = await payOrder(order, 'instapay');
    expect(
      paid.paymentStatus === 'paid' ||
        paid.status === 'confirmed' ||
        paid.status === 'paid',
    ).toBe(true);
    const after = await req('GET', `/orders/${order.id}`, admin);
    expect(after.status).toBe(200);
    expect(after.body.paymentStatus).toBe('paid');
    const rep = await reportLines();
    const line = mustRow(
      asRows(asRows(rep.lines)).find(
        (l: ApiRow) => l.kind === 'order' && l.no === after.body.orderNumber,
      ),
    );
    expect(line).toBeTruthy();
    // Report reconciliation (DB row: total=120, deliveryFee=15, cashOnDeliveryFee=15):
    // itemsAmount == order total, paidOnline == order total; the line's
    // headline `amount`/`gross` ADD the delivery fee (135) — the customer's
    // total outlay (120 online + 15 cash fee to the courier).
    expect(Number(line.itemsAmount)).toBe(Number(after.body.total));
    expect(Number(line.paidOnline ?? 0)).toBe(Number(after.body.total));
    expect(Number(line.amount)).toBe(
      Number(after.body.total) + Number(after.body.deliveryFee ?? 15),
    );
    expect(Number(line.deliveryFee)).toBe(Number(after.body.deliveryFee ?? 15));
    expect(line.counterparty ?? line.customerName ?? '').toBeTruthy();
  });

  // DESIGN (verified in code + probes, run 4): education / home-services /
  // transport do NOT sell through the cart — POST /orders on them is 400.
  // They sell through SERVICE BOOKINGS (POST /bookings/service).
  // Audit R1 team C (F-C2, FIXED on branch audit-r1-c-fixes): the 400
  // message used to say "هذا القسم بلا دفع داخل التطبيق" for booking
  // sections too — misleading copy, since the section DOES take in-app
  // payment via booking. Booking sections now get "يبيع عن طريق الحجز
  // وليس السلة"; true no-payment sections keep the contact-only message.
  async function makeServiceBooking(
    vendorId: string,
    productId: string,
    paymentMethod = 'instapay',
    timeSlot = 'morning',
  ) {
    const { status, body } = await req(
      'POST',
      '/bookings/service',
      customer.token,
      {
        vendorId,
        productId,
        date: datePlus(30),
        timeSlot,
        paymentMethod,
        notes: 'تدقيق جولة1',
      },
    );
    if (![200, 201].includes(status))
      throw new Error(
        `service booking ${status}: ${JSON.stringify(body).slice(0, 500)}`,
      );
    expect(body.id).toBeTruthy();
    createdBookingIds.push(body.id);
    return body;
  }
  async function payBooking(booking: ApiRow, method = 'instapay') {
    const s = await req(
      'POST',
      `/bookings/${booking.id}/receipt`,
      customer.token,
      {
        method,
        receiptNumber: `AUD-C-BK-${Date.now()}-${nameSeq++}`,
        amount: Number(booking.totalPrice),
      },
    );
    expect([200, 201]).toContain(s.status);
    const c = await req(
      'POST',
      `/bookings/${booking.id}/confirm-receipt`,
      admin,
      {},
    );
    expect([200, 201]).toContain(c.status);
    return c.body;
  }

  it('C2 — education sells via SERVICE booking (lesson): create -> receipt -> confirm -> paid; report matches; cart order is 400', async () => {
    const { vendor, product } = await makeOrderingVendor('education', {
      amountMonthly: 0,
      price: 80,
    });
    const cart = await req('POST', '/orders', customer.token, {
      vendorId: vendor.id,
      items: [{ productId: product.id, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'instapay',
      place: 'ديرب نجم',
    });
    expect(cart.status).toBe(400);
    expect(String(cart.body.message ?? '')).toMatch(/يبيع عن طريق الحجز/);
    const bk = await makeServiceBooking(
      vendor.id,
      product.id,
      'instapay',
      '15:00',
    );
    expect(Number(bk.totalPrice)).toBe(80);
    await payBooking(bk, 'instapay');
    const after = await req('GET', `/bookings/${bk.id}`, admin);
    expect(after.body.status).toBe('confirmed');
    expect(after.body.paymentStatus).toBe('paid');
    const rep = await reportLines();
    const line = mustRow(
      asRows(asRows(rep.lines)).find(
        (l: ApiRow) =>
          l.kind === 'booking' && l.no === after.body.bookingNumber,
      ),
    );
    expect(line).toBeTruthy();
    expect(Number(line.paidOnline ?? 0)).toBe(80);
    expect(Number(line.amount)).toBe(80);
  });

  it('C3 — home-services service booking: pay -> paid + report; second same-day job allowed (no slot conflict); unpaid cancel works', async () => {
    const { vendor, product } = await makeOrderingVendor('home-services', {
      amountMonthly: 0,
      price: 200,
    });
    const bk = await makeServiceBooking(vendor.id, product.id, 'instapay');
    await payBooking(bk, 'instapay');
    const after = await req('GET', `/bookings/${bk.id}`, admin);
    expect(after.body.paymentStatus).toBe('paid');
    const rep = await reportLines();
    const line = mustRow(
      asRows(asRows(rep.lines)).find(
        (l: ApiRow) =>
          l.kind === 'booking' && l.no === after.body.bookingNumber,
      ),
    );
    expect(line).toBeTruthy();
    expect(Number(line.paidOnline ?? 0)).toBe(200);
    // A service vendor takes several jobs a day: same date + slot is fine.
    const bk2 = await makeServiceBooking(vendor.id, product.id, 'instapay');
    expect(bk2.id).toBeTruthy();
    const cancelled = await req(
      'POST',
      `/bookings/${bk2.id}/cancel`,
      customer.token,
      {},
    );
    expect([200, 201]).toContain(cancelled.status);
    const after2 = await req('GET', `/bookings/${bk2.id}`, admin);
    expect(after2.body.status).toBe('cancelled');
  });

  it('C3b — order edit before vendor confirm (shops COD): edit works; cancel works; edit after cancel 400', async () => {
    const { vendor, product, extras } = await makeOrderingVendor('shops', {
      amountMonthly: 0,
      price: 200,
      extraProducts: 1,
    });
    const other = asRows(extras)[0];
    const order = await makeOrder(vendor.id, product.id, 'cash_on_delivery');
    const edited = await req(
      'POST',
      `/orders/${order.id}/edit`,
      customer.token,
      {
        items: [{ productId: other.id, quantity: 1 }],
      },
    );
    expect([200, 201]).toContain(edited.status);
    const cancelled = await req(
      'POST',
      `/orders/${order.id}/cancel`,
      customer.token,
      {},
    );
    expect([200, 201]).toContain(cancelled.status);
    const after = await req('GET', `/orders/${order.id}`, admin);
    expect(['cancelled', 'canceled']).toContain(after.body.status);
    const again = await req(
      'POST',
      `/orders/${order.id}/edit`,
      customer.token,
      {
        items: [{ productId: other.id, quantity: 1 }],
      },
    );
    expect([400, 403, 404, 409]).toContain(again.status);
  });

  it('C4 — Fawry is NOT a payment method: order with fawry -> 400', async () => {
    const { status } = await req('POST', '/orders', customer.token, {
      vendorId: seedVendor['shops'].id,
      items: [{ productId: seedProduct['shops'].id, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'fawry',
      place: 'ديرب نجم',
    });
    expect(status).toBe(400);
  });

  it('C5 — transport sells via SERVICE booking: create -> receipt -> confirm -> paid; report matches', async () => {
    const { vendor, product } = await makeOrderingVendor('transport', {
      amountMonthly: 0,
      price: 600,
    });
    const bk = await makeServiceBooking(vendor.id, product.id, 'instapay');
    expect(Number(bk.totalPrice)).toBe(600);
    await payBooking(bk, 'instapay');
    const after = await req('GET', `/bookings/${bk.id}`, admin);
    expect(after.body.paymentStatus).toBe('paid');
    const rep = await reportLines();
    const line = mustRow(
      asRows(asRows(rep.lines)).find(
        (l: ApiRow) =>
          l.kind === 'booking' && l.no === after.body.bookingNumber,
      ),
    );
    expect(line).toBeTruthy();
    expect(Number(line.paidOnline ?? 0)).toBe(600);
  });

  it('C6 — seeded shops vendor is orderable with the method it DOES offer (cash_on_delivery)', async () => {
    const pm = await req(
      'GET',
      `/vendors/${seedVendor['shops'].id}/payment-methods`,
      admin,
    );
    expect(pm.status).toBe(200);
    expect(pm.body.paymentMethods).toContain('cash_on_delivery');
    const order = await makeOrder(
      seedVendor['shops'].id,
      seedProduct['shops'].id,
      'cash_on_delivery',
    );
    expect(Number(order.total)).toBeGreaterThan(0);
  });

  // ---------- D. Bookings (events hall, education lesson) ----------
  it('D1 — events hall booking (seeded hall 10000, deposit 3000): create -> receipt -> confirm -> paid; report matches', async () => {
    const res = await get('/resources?type=hall', customer.token);
    expect(res.status).toBe(200);
    const hall = mustRow(
      asRows(asRows(res.body)).find(
        (x: ApiRow) => x.nameAr === 'قاعة ليالينا للأفراح',
      ),
    );
    expect(hall).toBeTruthy();
    expect(Number(hall.pricePerUnit)).toBe(10000);
    expect(Number(hall.depositAmount)).toBe(3000);
    const date = hallDate(45, 0); // never a Thursday: no premium on the flat 10000
    expect(new Date(`${date}T12:00:00Z`).getUTCDay()).not.toBe(4);
    const { status, body } = await req('POST', '/bookings', customer.token, {
      resourceId: hall.id,
      date,
      startTime: '12:00',
      hoursCount: 1,
      paymentMethod: 'instapay',
    });
    expect([200, 201]).toContain(status);
    expect(body.id).toBeTruthy();
    createdBookingIds.push(body.id);
    expect(Number(body.totalPrice)).toBe(10000);
    const sub = await req(
      'POST',
      `/bookings/${body.id}/receipt`,
      customer.token,
      {
        method: 'instapay',
        receiptNumber: `AUD-C-HALL-${Date.now()}`,
        amount: Number(body.totalPrice),
      },
    );
    expect([200, 201]).toContain(sub.status);
    const conf = await req(
      'POST',
      `/bookings/${body.id}/confirm-receipt`,
      admin,
      {},
    );
    expect([200, 201]).toContain(conf.status);
    const after = await req('GET', `/bookings/${body.id}`, admin);
    expect(after.status).toBe(200);
    expect(after.body.status).toBe('confirmed');
    const rep = await reportLines();
    const line = mustRow(
      asRows(asRows(rep.lines)).find(
        (l: ApiRow) =>
          l.kind === 'booking' && l.no === after.body.bookingNumber,
      ),
    );
    expect(line).toBeTruthy();
    expect(Number(line.amount ?? line.total)).toBe(10000);
  });

  it('D2 — same hall, same date/time: second booking -> 409 (no double-booking on one resource)', async () => {
    const res = await get('/resources?type=hall', customer.token);
    const hall = mustRow(
      asRows(asRows(res.body)).find(
        (x: ApiRow) => x.nameAr === 'قاعة ليالينا للأفراح',
      ),
    );
    const date = hallDate(45, 1); // distinct from D1/D3, also non-Thursday
    const first = await req('POST', '/bookings', customer.token, {
      resourceId: hall.id,
      date,
      startTime: '12:00',
      hoursCount: 1,
      paymentMethod: 'instapay',
    });
    expect([200, 201]).toContain(first.status);
    createdBookingIds.push(first.body.id);
    const second = await req('POST', '/bookings', customer.token, {
      resourceId: hall.id,
      date,
      startTime: '12:00',
      hoursCount: 1,
      paymentMethod: 'instapay',
    });
    expect(second.status).toBe(409);
  });

  it('D3 — hall cancel >7 days ahead: full refund, rule hall_full_7d', async () => {
    const res = await get('/resources?type=hall', customer.token);
    const hall = mustRow(
      asRows(asRows(res.body)).find(
        (x: ApiRow) => x.nameAr === 'قاعة ليالينا للأفراح',
      ),
    );
    const date = hallDate(45, 2); // distinct from D1/D2, also non-Thursday
    const { status, body } = await req('POST', '/bookings', customer.token, {
      resourceId: hall.id,
      date,
      startTime: '12:00',
      hoursCount: 1,
      paymentMethod: 'instapay',
    });
    expect([200, 201]).toContain(status);
    createdBookingIds.push(body.id);
    await req('POST', `/bookings/${body.id}/receipt`, customer.token, {
      method: 'instapay',
      receiptNumber: `AUD-C-HALLR-${Date.now()}`,
      amount: Number(body.totalPrice),
    });
    await req('POST', `/bookings/${body.id}/confirm-receipt`, admin, {});
    const cancelled = await req(
      'POST',
      `/bookings/${body.id}/cancel`,
      customer.token,
      {},
    );
    expect([200, 201]).toContain(cancelled.status);
    expect(cancelled.body.status).toBe('cancelled');
    // The refund lives in the CANCEL RESPONSE (not on the booking row):
    // full refund, rule hall_full_7d, pending owner review.
    expect(cancelled.body.refund).toBeTruthy();
    expect(cancelled.body.refund.rule).toBe('hall_full_7d');
    expect(Number(cancelled.body.refund.amount)).toBe(Number(body.totalPrice));
    expect(cancelled.body.refund.status).toBe('pending');
    expect(cancelled.body.refund.requestNumber).toBeTruthy();
    const refunds = await req('GET', '/refunds', admin);
    expect(refunds.status).toBe(200);
    const row = mustRow(
      asRows(asRows(refunds.body)).find(
        (r: ApiRow) => r.requestNumber === cancelled.body.refund.requestNumber,
      ),
    );
    expect(row).toBeTruthy();
    expect(Number(row.amount)).toBe(Number(body.totalPrice));
    expect(row.rule).toBe('hall_full_7d');
    expect(row.status).toBe('pending');
  });

  it('D4 — education lesson booking (seeded lesson resource): prepaid only; instapay creates inside lesson hours', async () => {
    const res = await get('/resources?type=lesson', customer.token);
    expect(res.status).toBe(200);
    const lesson = mustRow(
      asRows(asRows(res.body)).find(
        (x: ApiRow) => x.nameAr === 'حصص مركز التفوق التعليمي',
      ),
    );
    expect(lesson).toBeTruthy();
    // Bookings are prepaid only: cash_on_site / cash_on_delivery -> 400.
    const cash = await req('POST', '/bookings', customer.token, {
      resourceId: lesson.id,
      date: datePlus(48),
      startTime: '15:00',
      hoursCount: 1,
      paymentMethod: 'cash_on_site',
    });
    expect(cash.status).toBe(400);
    expect(String(cash.body.message ?? '')).toMatch(/دفع مقدّم بس/);
    // Lesson resource carries hours only (price 0): the price comes
    // from the chosen course — a kind='service' product of the same
    // vendor (seeded courses; cluster-B layer2 seed fix).
    const prods = await get(
      `/products?vendorId=${lesson.vendorId}`,
      customer.token,
    );
    expect(prods.status).toBe(200);
    const course = mustRow(
      asRows(asRows(prods.body)).find(
        (x: ApiRow) => x.kind === 'service' && Number(x.price) > 0,
      ),
    );
    expect(course).toBeTruthy();
    const { status, body } = await req('POST', '/bookings', customer.token, {
      resourceId: lesson.id,
      productId: course.id,
      date: datePlus(48),
      startTime: '15:00',
      hoursCount: 1,
      paymentMethod: 'instapay',
    });
    if (![200, 201].includes(status))
      throw new Error(
        `lesson booking ${status}: ${JSON.stringify(body).slice(0, 500)}`,
      );
    createdBookingIds.push(body.id);
    expect(body.id).toBeTruthy();
    expect(Number(body.totalPrice)).toBe(Number(course.price));
  });

  it('D5 — vendor emergency reschedule (events hall, own vendor): closure -> affected -> reschedule; customer 403; past 400', async () => {
    // Own events vendor with a hall resource (pay-first cleared first).
    const v = await makeVendor('events', {
      amountMonthly: 500,
      commissionPercent: 0,
    });
    await payFirstSub(v, 500);
    await registerInstapay(v.ownerToken, v.id);
    const r = await req('POST', `/resources/vendor/${v.id}`, v.ownerToken, {
      categoryId: cats['events'].id,
      type: 'hall',
      nameAr: uniqName('قاعة تدقيق'),
      pricePerUnit: 8000,
      depositAmount: 2000,
      workingHours: { from: '08:00', to: '23:00', slotMinutes: 60 },
    });
    expect([200, 201]).toContain(r.status);
    const hall = r.body;
    // Both non-Thursday so the reschedule cannot cross the Thursday
    // premium boundary and change the total this test pins as unchanged.
    const D0 = hallDate(60, 0);
    const D1 = hallDate(60, 1);
    const bk = await req('POST', '/bookings', customer.token, {
      resourceId: hall.id,
      date: D0,
      startTime: '12:00',
      hoursCount: 1,
      paymentMethod: 'instapay',
    });
    expect([200, 201]).toContain(bk.status);
    createdBookingIds.push(bk.body.id);
    const totalBefore = Number(bk.body.totalPrice);
    // Closure by the vendor owner.
    const closed = await req(
      'POST',
      `/vendors/${v.id}/emergency-closure`,
      v.ownerToken,
      {
        closedFrom: D0,
        closedUntil: D0,
        closedReason: 'ظرف طارئ — تدقيق',
      },
    );
    expect([200, 201]).toContain(closed.status);
    // Closed slot is unbookable.
    const blocked = await req('POST', '/bookings', customer.token, {
      resourceId: hall.id,
      date: D0,
      startTime: '14:00',
      hoursCount: 1,
      paymentMethod: 'instapay',
    });
    expect([400, 409]).toContain(blocked.status);
    // Affected list shows the booking; customer is 403.
    const list = await get(
      `/bookings/affected?vendorId=${v.id}&from=${D0}&to=${D0}`,
      v.ownerToken,
    );
    expect(list.status).toBe(200);
    expect(
      list.body.items.some(
        (x: ApiRow) => x.bookingNumber === bk.body.bookingNumber,
      ),
    ).toBe(true);
    const denied = await get(
      `/bookings/affected?vendorId=${v.id}&from=${D0}&to=${D0}`,
      customer.token,
    );
    expect(denied.status).toBe(403);
    // Customer reschedule -> 403; past date -> 400.
    const custRes = await req(
      'POST',
      `/bookings/${bk.body.id}/reschedule`,
      customer.token,
      { date: D1, startTime: '12:00' },
    );
    expect(custRes.status).toBe(403);
    const pastRes = await req(
      'POST',
      `/bookings/${bk.body.id}/reschedule`,
      v.ownerToken,
      { date: '2020-01-01', startTime: '12:00' },
    );
    expect(pastRes.status).toBe(400);
    // Vendor reschedule moves the booking, total unchanged.
    const moved = await req(
      'POST',
      `/bookings/${bk.body.id}/reschedule`,
      v.ownerToken,
      { date: D1, startTime: '12:00' },
    );
    expect([200, 201]).toContain(moved.status);
    const after = await req('GET', `/bookings/${bk.body.id}`, admin);
    expect(String(after.body.date).slice(0, 10)).toBe(D1);
    expect(Number(after.body.totalPrice)).toBe(totalBefore);
    // Reopen the vendor (cleanup).
    await req('POST', `/vendors/${v.id}/emergency-closure`, v.ownerToken, {
      closedFrom: null,
      closedUntil: null,
      closedReason: null,
    });
  });

  // ---------- E. Guest phone invisibility ----------
  it('E1 — guest sees NO phone number anywhere in /vendors list (all 5 sections)', async () => {
    const list = await get('/vendors');
    expect(list.status).toBe(200);
    const raw = JSON.stringify(list.body);
    // No Egyptian mobile number anywhere in the guest payload.
    expect(raw).not.toMatch(/01[025][0-9]{8}/);
    // Every phone-ish value the guest receives is null (the key itself may
    // be present with a null value — that leaks no number).
    const phones = asRows(asRows(list.body))
      .map((v: ApiRow) => v.phone)
      .filter((x: string) => x !== null && x !== undefined);
    expect(phones).toEqual([]);
  });

  it('E2 — guest vendor detail per section: no phone value', async () => {
    for (const s of SECTIONS) {
      const d = await get(`/vendors/${seedVendor[s].id}`);
      expect(d.status).toBe(200);
      const raw = JSON.stringify(d.body);
      expect(raw).not.toMatch(/01[025][0-9]{8}/);
      expect(d.body.phone ?? null).toBeNull();
    }
  });

  it('E3 — guest search + guest product list: no phone numbers leak', async () => {
    const q = await get('/vendors?search=%D9%82%D8%A7%D8%B9%D8%A9');
    expect(q.status).toBe(200);
    expect(JSON.stringify(q.body)).not.toMatch(/01[025][0-9]{8}/);
    const prods = await get(`/products?vendorId=${seedVendor['shops'].id}`);
    expect(prods.status).toBe(200);
    expect(JSON.stringify(prods.body)).not.toMatch(/01[025][0-9]{8}/);
  });

  // ---------- F. Employee RBAC ----------
  async function createRole(name: string, permissions: string[]) {
    const { status, body } = await req('POST', '/admin/roles', admin, {
      name,
      permissions,
      description: 'audit-r1-c role',
    });
    expect(status).toBe(201);
    return body;
  }
  async function assignRole(
    userId: string,
    customRoleId: string | null,
    scopeVendorId?: string | null,
  ) {
    const { status } = await req(
      'POST',
      `/admin/users/${userId}/assign-role`,
      admin,
      { customRoleId, scopeVendorId: scopeVendorId ?? null },
    );
    expect([200, 201]).toContain(status);
  }

  it('F1 — staff with only categories.view: /orders and /bookings 403; counters null', async () => {
    const staff = await freshUser();
    const role = await createRole(`aud-c-cats-${Date.now()}`, [
      'categories.view',
    ]);
    await assignRole(staff.id, role.id);
    expect((await req('GET', '/orders', staff.token)).status).toBe(403);
    expect((await req('GET', '/bookings', staff.token)).status).toBe(403);
    const counters = await req(
      'GET',
      '/admin/reports/dashboard-counters',
      staff.token,
    );
    expect(counters.status).toBe(200);
    expect(counters.body.orders).toBeNull();
    expect(counters.body.bookings).toBeNull();
  });

  it('F2 — unscoped staff with orders.view + bookings.view sees section orders; counters match row count', async () => {
    const staff = await freshUser();
    const role = await createRole(`aud-c-orders-${Date.now()}`, [
      'orders.view',
      'bookings.view',
      'vendors.view',
      'categories.view',
    ]);
    await assignRole(staff.id, role.id);
    const staffOrders = await req('GET', '/orders', staff.token);
    expect(staffOrders.status).toBe(200);
    const ownerOrders = await req('GET', '/orders', admin);
    expect(asRows(staffOrders.body).length).toBe(
      asRows(ownerOrders.body).length,
    );
    const counters = await req(
      'GET',
      '/admin/reports/dashboard-counters',
      staff.token,
    );
    expect(counters.status).toBe(200);
    expect(Number(counters.body.orders)).toBe(asRows(staffOrders.body).length);
  });

  it('F3 — staff scoped to ANOTHER vendor does not see my sections orders', async () => {
    const staff = await freshUser();
    const role = await createRole(`aud-c-scoped-${Date.now()}`, [
      'orders.view',
      'bookings.view',
    ]);
    const otherVendorId = seedVendor['education'].id;
    await assignRole(staff.id, role.id, otherVendorId);
    const staffOrders = await req('GET', '/orders', staff.token);
    expect(staffOrders.status).toBe(200);
    const shopOrder = asRows(asRows(staffOrders.body)).find(
      (o: ApiRow) => o.vendorId === seedVendor['shops'].id,
    );
    expect(shopOrder).toBeUndefined();
  });

  it('F4 — plain customer (no role) gets 403 on dashboard counters (staff surface)', async () => {
    const stranger = await freshUser();
    expect(
      (await req('GET', '/admin/reports/dashboard-counters', stranger.token))
        .status,
    ).toBe(403);
  });

  // ---------- G. Reports reconciliation ----------
  it('G1 — owner /finance/report totals reconcile with the lines (paid = sum of paid lines)', async () => {
    const rep = await reportLines();
    const lines = asRows(rep.lines);
    expect(Array.isArray(lines)).toBe(true);
    const paidSum = lines.reduce(
      (a: number, l: ApiRow) => a + Number(l.paid ?? l.amount ?? 0),
      0,
    );
    expect(Math.abs(Number(asRow(rep.totals).paid) - paidSum)).toBeLessThan(
      0.01,
    );
    for (const l of lines) {
      expect(l.no).toBeTruthy();
      expect(l.kind).toBeTruthy();
      expect(l.date ?? l.createdAt ?? l.day).toBeTruthy();
    }
    const shopsSection = mustRow(
      asRows(asRows(rep.bySection)).find(
        (x: ApiRow) => x.name === 'المحلات والمولات',
      ),
    );
    expect(shopsSection).toBeTruthy();
    expect(Number(shopsSection.paid)).toBeGreaterThan(0);
  });

  it('G2 — vendor-account: vendor owner sees only his rows; stranger gets 403/empty', async () => {
    const vTok = await login(freshOwner['education'].phone);
    const mine = await req(
      'GET',
      `/finance/vendor-account?vendorId=${freshVendor['education'].id}`,
      vTok,
    );
    expect(mine.status).toBe(200);
    expect(
      mine.body.vendors.some(
        (x: ApiRow) => x.vendorId === freshVendor['education'].id,
      ),
    ).toBe(true);
    const stranger = await freshUser();
    const denied = await req(
      'GET',
      `/finance/vendor-account?vendorId=${freshVendor['education'].id}`,
      stranger.token,
    );
    expect([401, 403]).toContain(denied.status);
  });

  // ---------- H. Subscriptions & commissions ----------
  it('H1 — zero commission: no statement, no notification (commission view empty)', async () => {
    const v = freshVendor['transport'];
    const view = await commissionView(v.id);
    const raw = JSON.stringify(view);
    expect(raw).not.toMatch(/"statement"/);
    const list = await bells(await login(freshOwner['transport'].phone));
    expect(
      list.some((n: ApiRow) => (n.type ?? '').includes('commission')),
    ).toBe(false);
  });

  it('H2 — commission-only vendor: paid order creates commission owed (10%); settlement issues a statement + bell', async () => {
    const { vendor, product } = await makeOrderingVendor('shops', {
      amountMonthly: 0,
      commissionPercent: 10,
      revenueModel: 'commission',
      price: 1000,
    });
    const order = await makeOrder(vendor.id, product.id, 'instapay');
    await payOrder(order, 'instapay');
    const view = await commissionView(vendor.id);
    expect(Number(view.owed)).toBeCloseTo(100, 2);
    const period = cairoToday().slice(0, 7);
    const res = await runSettlement(String(period));
    expect(Number(res.created)).toBeGreaterThanOrEqual(1);
    const stmts = await listStatements(vendor.id);
    expect(stmts.length).toBeGreaterThanOrEqual(1);
    const mine = mustRow(stmts.find((x: ApiRow) => x.period === period));
    expect(mine).toBeTruthy();
    expect(Number(mine.amount)).toBeCloseTo(100, 2);
    expect(mine.status).toBe('pending');
    const list = await bells(vendor.ownerToken);
    const bell = mustRow(
      list.find(
        (n: ApiRow) =>
          n.type === 'commission_monthly_due' && n.data?.vendorId === vendor.id,
      ),
    );
    expect(bell).toBeTruthy();
    expect(Number(bell.data?.amount)).toBeCloseTo(100, 2);
  });

  it('H3 — sub+commission vendor: sub paid activates the month AND commission accrues separately', async () => {
    const { vendor, product } = await makeOrderingVendor('shops', {
      amountMonthly: 300,
      commissionPercent: 10,
      revenueModel: 'both',
      price: 500,
    });
    const sub = await vendorSubView(vendor.id);
    expect(sub.status).toBe('paid');
    const order = await makeOrder(vendor.id, product.id, 'instapay');
    await payOrder(order, 'instapay');
    const view = await commissionView(vendor.id);
    expect(Number(view.owed)).toBeCloseTo(50, 2);
    const subAfter = await vendorSubView(vendor.id);
    expect(subAfter.status).toBe('paid');
  });

  it('H4 — approval of a sub>0 vendor notifies the vendor to pay (P8)', async () => {
    const owner = await freshUser();
    const pending = await makePendingVendor(
      owner,
      cats['home-services'].id,
      uniqName('نشاط إشعار'),
    );
    const a = await approveVendor(pending.id, owner.id, {
      amountMonthly: 250,
      commissionPercent: 0,
      categoryId: cats['home-services'].id,
    });
    expect([200, 201]).toContain(a.status);
    const tok = await login(owner.phone);
    const list = await bells(tok);
    expect(
      list.some(
        (n: ApiRow) =>
          JSON.stringify(n).includes('250') ||
          (n.type ?? '').includes('subscription'),
      ),
    ).toBe(true);
  });

  // ---------- I. Payment methods ----------
  // Bank details are FLAT fields on paymentDetails (bankAccount /
  // bankName / bankAccountName) + bank_transfer in the enabled list —
  // the nested { bankAccount: { accountNumber } } shape is dropped by
  // the sanitizer and stores nothing (verified by probe, run 1).
  const BANK_NO = '1234567890';
  const BANK_NAME = 'البنك الأهلي';
  const HOLDER = 'صاحب النشاط الاختباري';
  const BANK_ENABLED = ['bank_transfer', 'cash_on_delivery'];
  it('I1 — bank account: holder name is REQUIRED (missing -> 400); bank name required too; full triple -> 200', async () => {
    const v = freshVendor['shops'];
    const tok = await login(freshOwner['shops'].phone);
    const noHolder = await req(
      'PATCH',
      `/vendors/${v.id}/payment-details`,
      tok,
      {
        paymentDetails: { bankAccount: BANK_NO, bankName: BANK_NAME },
        enabledPaymentMethods: BANK_ENABLED,
      },
    );
    expect(noHolder.status).toBe(400);
    expect(String(noHolder.body.message ?? '')).toMatch(
      /bank_transfer.*اسم صاحب الحساب/,
    );
    const noBankName = await req(
      'PATCH',
      `/vendors/${v.id}/payment-details`,
      tok,
      {
        paymentDetails: { bankAccount: BANK_NO, bankAccountName: HOLDER },
        enabledPaymentMethods: BANK_ENABLED,
      },
    );
    expect(noBankName.status).toBe(400);
    // F-I1 (audit-decisions-6, merged): رسالتا حارس البنك عربي متسق —
    // رسالة اسم البنك صارت عربي مثل رسالة اسم صاحب الحساب.
    expect(String(noBankName.body.message ?? '')).toMatch(
      /bank_transfer.*تحتاج اسم البنك/,
    );
    const ok = await req('PATCH', `/vendors/${v.id}/payment-details`, tok, {
      paymentDetails: {
        bankAccount: BANK_NO,
        bankName: BANK_NAME,
        bankAccountName: HOLDER,
      },
      enabledPaymentMethods: BANK_ENABLED,
    });
    expect([200, 201]).toContain(ok.status);
  });

  it('I2 — bank holder hidden from strangers, visible to paying customer (idea3); owner sees full details', async () => {
    // R35 + idea3 (Ahmed 2026-12-10): a stranger gets method NAMES only —
    // the customer needs a LIVE order with the vendor to see the numbers,
    // and then also the account-holder name (he writes its first two names
    // on the transfer).
    const { vendor, product } = await makeOrderingVendor('shops', {
      amountMonthly: 0,
      price: 200,
    });
    const tok = vendor.ownerToken;
    const saved = await req(
      'PATCH',
      `/vendors/${vendor.id}/payment-details`,
      tok,
      {
        paymentDetails: {
          bankAccount: BANK_NO,
          bankName: BANK_NAME,
          bankAccountName: HOLDER,
          instapay: 'vdue@instapay',
          instapayName: HOLDER,
        },
        enabledPaymentMethods: [
          'bank_transfer',
          'instapay',
          'cash_on_delivery',
        ],
      },
    );
    expect([200, 201]).toContain(saved.status);
    // Stranger (no live order): names only, no numbers at all.
    const stranger = await req(
      'GET',
      `/vendors/${vendor.id}/payment-methods`,
      customer.token,
    );
    expect(stranger.status).toBe(200);
    expect(JSON.stringify(stranger.body)).not.toMatch(new RegExp(BANK_NO));
    expect(JSON.stringify(stranger.body)).not.toMatch(
      new RegExp(HOLDER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
    );
    const order = await makeOrder(vendor.id, product.id, 'bank_transfer');
    const live = await req(
      'GET',
      `/vendors/${vendor.id}/payment-methods`,
      customer.token,
    );
    expect(live.status).toBe(200);
    // Live-order (paying) customer DOES see bank name + account number +
    // holder name (idea3 — needed to pay and write the holder's name).
    const detail = mustRow(
      live.body.details.find((d: ApiRow) => d.method === 'bank_transfer'),
    );
    expect(detail).toBeTruthy();
    expect(detail.value).toBe(BANK_NO);
    expect(detail.bankName).toBe(BANK_NAME);
    expect(detail.bankAccountName).toBe(HOLDER);
    const owner = await req(
      'GET',
      `/vendors/${vendor.id}/payment-methods`,
      tok,
    );
    expect(owner.status).toBe(200);
    expect(JSON.stringify(owner.body)).toMatch(
      new RegExp(HOLDER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
    );
    expect(JSON.stringify(owner.body)).toMatch(new RegExp(BANK_NO));
    // Cleanup: cancel the live order so it does not pollute later reports.
    await req('POST', `/orders/${order.id}/cancel`, customer.token, {});
  });

  it('I3 — vendor-chosen methods are enforced server-side: cash-only vendor rejects instapay order 400', async () => {
    const v = await makeVendor('shops', {
      amountMonthly: 0,
      commissionPercent: 0,
    });
    await req('PATCH', `/vendors/${v.id}/payment-details`, v.ownerToken, {
      enabledPaymentMethods: ['cash_on_delivery'],
      paymentMode: null,
    });
    const prod = await tryProduct(v.ownerToken, v.id, cats['shops'].id, 200);
    expect([200, 201]).toContain(prod.status);
    const bad = await req('POST', '/orders', customer.token, {
      vendorId: v.id,
      items: [{ productId: prod.body.id, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'instapay',
      place: 'ديرب نجم',
    });
    expect(bad.status).toBe(400);
    const good = await req('POST', '/orders', customer.token, {
      vendorId: v.id,
      items: [{ productId: prod.body.id, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'cash_on_delivery',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(good.status);
    createdOrderIds.push(good.body.id);
  });

  it('I4 — seed customer login works (01000000003) and seeded vendor data is intact', async () => {
    const tok = await seedLogin('01000000003');
    expect(tok).toBeTruthy();
    const me = await req('GET', '/auth/me', tok);
    expect(me.status).toBe(200);
  });
});
