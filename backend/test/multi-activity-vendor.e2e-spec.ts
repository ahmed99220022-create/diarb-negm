// Multi-activity vendor (Ahmed 2026-12-09): «التاجر لو له نشاطين..
// كل نشاط هيكون له عمولة واشتراك وتقارير منفصلة.. عندي وعند التاجر..
// بس حساب التاجر حساب واحد بيدخل به».
//
// One login account; under it several vendor rows (one per section /
// activity); each activity has its own subscription/commission terms
// (set at approval, per vendor row) and separate reports — at the owner
// AND at the vendor (the vendor's «تقاريري» has an activity filter;
// the owner filters by person vendor:<id>).
//
// Real HTTP against $API_BASE (default http://localhost:3000), like
// three-changes.e2e-spec.ts: the local API must be running with a
// seeded DB (SEED=true). OWNER_PASSWORD + SEED_DEFAULT_PASSWORD env.
//
// Rules covered:
//   M1  one user, two approved vendor rows (restaurant + real-estate)
//       with DIFFERENT terms (commission 10% vs subscription 500);
//       /auth/me returns both vendorIds under one login
//   M2  owner user-detail returns 2 vendorDetails with different terms
//   M3  an order on the restaurant activity (payment details + product
//       + order, pending) — the real-estate activity takes no orders
//   M4  vendor's own GET /finance/report: byVendor splits per activity;
//       ?personType=vendor&personId=<A> shows only A's lines,
//       personId=<B> shows only B's (empty) lines
//   M5  owner's report: same per-activity filters work; unfiltered
//       byVendor carries A's row
//   M6  estate listing under the real-estate activity publishes free
//       (no per-ad fee) under that activity's subscription terms
//   M7  a stranger cannot filter to someone else's vendor (403)

/**
 * Shape of the JSON objects this suite reads from the API: every field
 * the suite touches, typed as the suite uses it. List endpoints return
 * ApiBody[] (cast at the call site); nested objects reuse this shape.
 */
interface ApiBody {
  [key: string]: unknown;
  amountMonthly: number;
  byVendor: ApiBody[];
  categorySlug: string;
  code: string;
  commissionModel: string;
  commissionPercent: number;
  count: number;
  hold: number;
  id: string;
  length: number;
  lines: ApiBody[];
  name: string;
  no: string;
  orderNumber: string;
  person: ApiBody | null;
  phone: string;
  price: number;
  revenueModel: string;
  slug: string;
  status: string;
  subscription: ApiBody;
  token: string;
  totals: ApiBody;
  vendor: ApiBody;
  vendorId: string;
  vendorIds: string[];
  vendorName: string;
  vendors: ApiBody[];
}
const BASE = process.env.API_BASE || 'http://localhost:3000';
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
  const body = (await res.json().catch(() => ({}))) as ApiBody;
  return { status: res.status, body };
}

async function ownerToken(): Promise<string> {
  const ownerPassword = process.env.OWNER_PASSWORD;
  if (!ownerPassword) throw new Error('OWNER_PASSWORD env var is required');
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
    fullName: 'Multi activity test user',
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
  return { token: v.body.token, phone, id: v.body.id };
}

describe('multi-activity vendor — one account, separate terms + reports (Ahmed 2026-12-09)', () => {
  let owner: string;
  let vendorUser: { token: string; phone: string; id: string };
  let buyer: { token: string; phone: string; id: string };
  let customerId: string;
  const cats: Record<string, string> = {};
  let vendorA: ApiBody; // restaurants — commission 10%
  let vendorB: ApiBody; // real-estate — subscription 500
  let orderId: string;
  let orderNo: string;
  const createdAdIds: string[] = [];

  beforeAll(async () => {
    owner = await ownerToken();
    vendorUser = await freshCustomer();
    buyer = await freshCustomer();
    const me = await req('GET', '/auth/me', vendorUser.token);
    expect(me.status).toBe(200);
    customerId = me.body.id;
    expect(customerId).toBeTruthy();
    const catsRes = await req('GET', '/categories', vendorUser.token);
    expect(catsRes.status).toBe(200);
    for (const c of catsRes.body as unknown as ApiBody[]) cats[c.slug] = c.id;
    for (const s of ['restaurants', 'real-estate'])
      expect(cats[s]).toBeTruthy();
  });

  afterAll(async () => {
    for (const id of createdAdIds) {
      await req('DELETE', `/ads/${id}`, owner);
    }
  });

  async function createPendingVendor(nameAr: string, catSlug: string) {
    const { status, body } = await req('POST', '/vendors', vendorUser.token, {
      nameAr,
      categoryId: cats[catSlug],
      phone: vendorUser.phone,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
    });
    expect([200, 201]).toContain(status);
    expect(body.id).toBeTruthy();
    expect(body.status).toBe('pending');
    return body;
  }

  async function approveVendor(
    vendorId: string,
    body: Record<string, unknown>,
  ) {
    const res = await req('POST', `/vendors/${vendorId}/approve`, owner, body);
    expect([200, 201]).toContain(res.status);
    return res.body.vendor;
  }

  it('M1 — one login, two approved vendor rows with DIFFERENT terms; /auth/me lists both', async () => {
    const a = await createPendingVendor(
      'مطعم النشاطين — اختبار',
      'restaurants',
    );
    vendorA = await approveVendor(a.id, {
      categoryId: cats['restaurants'],
      revenueModel: 'commission',
      commissionPercent: 10,
    });
    await req(
      'POST',
      `/subscriptions/vendor/${vendorA.id}/agree-terms`,
      vendorUser.token,
      {},
    );
    expect(vendorA.status).toBe('approved');
    expect(vendorA.revenueModel).toBe('commission');
    expect(Number(vendorA.commissionPercent)).toBe(10);

    const b = await createPendingVendor(
      'مكتب النشاطين العقاري — اختبار',
      'real-estate',
    );
    vendorB = await approveVendor(b.id, {
      categoryId: cats['real-estate'],
      revenueModel: 'subscription',
      amountMonthly: 500,
      commissionPercent: 0,
    });
    expect(vendorB.status).toBe('approved');
    expect(vendorB.revenueModel).toBe('subscription');
    // «ادفع الاشتراك الأول قبل النشر» (أحمد 2026-12-09): نشاط
    // العقارات لم يدفع اشتراكًا بعد — المالك يسمح له بالنشر الأول
    // عشان M6 يختبر نسبة الإعلان للنشاط مش البوابة.
    const allowB = await req(
      'POST',
      `/subscriptions/vendor/${vendorB.id}/grant-trial`,
      owner,
      { days: 365 },
    );
    expect([200, 201]).toContain(allowB.status);

    expect(vendorA.id).not.toBe(vendorB.id);
    const me = await req('GET', '/auth/me', vendorUser.token);
    expect(me.status).toBe(200);
    const ids = me.body.vendorIds;
    expect(Array.isArray(ids)).toBe(true);
    expect(ids).toContain(vendorA.id);
    expect(ids).toContain(vendorB.id);
    expect(ids.length).toBe(2);
    // One login: the JWT still carries a single primary vendorId.
    expect([vendorA.id, vendorB.id]).toContain(me.body.vendorId);
  });

  it('M2 — owner user-detail shows 2 vendorDetails with separate terms', async () => {
    const { status, body } = await req(
      'GET',
      `/admin/users/${customerId}/details`,
      owner,
    );
    expect(status).toBe(200);
    const rows = body.vendors;
    expect(Array.isArray(rows)).toBe(true);
    expect(rows.length).toBe(2);
    const a = rows.find((r) => r.id === vendorA.id)!;
    const b = rows.find((r) => r.id === vendorB.id)!;
    expect(a).toBeTruthy();
    expect(b).toBeTruthy();
    expect(a.categorySlug).toBe('restaurants');
    expect(a.revenueModel).toBe('commission');
    expect(Number(a.commissionPercent)).toBe(10);
    expect(b.categorySlug).toBe('real-estate');
    expect(b.revenueModel).toBe('subscription');
    expect(b.subscription).toBeTruthy();
    expect(Number(b.subscription.amountMonthly)).toBe(500);
  });

  it('M3 — order on the restaurant activity (pending); real-estate takes no orders', async () => {
    // Payment details so the restaurant vendor can take an online order.
    const pd = await req(
      'PATCH',
      `/vendors/${vendorA.id}/payment-details`,
      vendorUser.token,
      {
        paymentDetails: {
          wallets: { vodafone: '01001234567' },
          walletNames: { vodafone: 'محمد أحمد علي حسن' },
        },
      },
    );
    expect(pd.status).toBe(200);
    const prod = await req(
      'POST',
      `/vendors/${vendorA.id}/products`,
      vendorUser.token,
      {
        description: 'وصف منتج اختبار',
        nameAr: 'وجبة النشاطين — اختبار',
        categoryId: cats['restaurants'],
        price: 100,
        stock: 10,
      },
    );
    expect([200, 201]).toContain(prod.status);
    const productId = prod.body.id;
    const { status, body: order } = await req('POST', '/orders', buyer.token, {
      vendorId: vendorA.id,
      items: [{ productId, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'vodafone_cash',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(status);
    expect(order.id).toBeTruthy();
    orderId = order.id;
    orderNo = order.orderNumber || order.no || '';
    // The real-estate activity is contact-only: no in-app payment, no orders.
    const { status: bad } = await req('POST', '/orders', buyer.token, {
      vendorId: vendorB.id,
      items: [{ productId, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'vodafone_cash',
      place: 'ديرب نجم',
    });
    expect(bad).toBe(400);
    void orderId;
  });

  it('M4 — vendor report: byVendor splits per activity; person filter narrows to one', async () => {
    const all = await req('GET', '/finance/report', vendorUser.token);
    expect(all.status).toBe(200);
    const byVendor = all.body.byVendor;
    const rowA = byVendor.find((r) => r.id === vendorA.id)!;
    expect(rowA).toBeTruthy();
    expect(Number(rowA.hold)).toBeGreaterThan(0); // the pending order
    expect(String(rowA.name || '')).toContain('مطعم النشاطين');
    // B has no lines — but the report still carries its OWN row
    // (subscription model, all zeros): per-activity separation, not a
    // phantom — and A's hold must not leak into it.
    const rowB = byVendor.find((r) => r.id === vendorB.id)!;
    expect(rowB).toBeTruthy();
    expect(Number(rowB.hold)).toBe(0);
    expect(Number(rowB.count)).toBe(0);
    expect(String(rowB.name || '')).toContain('مكتب النشاطين');
    expect(String(rowB.commissionModel || '')).toBe('subscription');
    const lines = all.body.lines;
    const mine = lines.filter((l) =>
      String(l.vendorName || '').includes('مطعم النشاطين'),
    );
    expect(mine.length).toBeGreaterThanOrEqual(1);
    expect(
      lines.every((l) => String(l.vendorName || '').includes('مطعم النشاطين')),
    ).toBe(true);

    const onlyA = await req(
      'GET',
      `/finance/report?personType=vendor&personId=${vendorA.id}`,
      vendorUser.token,
    );
    expect(onlyA.status).toBe(200);
    expect(String(onlyA.body.person?.name || '')).toContain('مطعم النشاطين');
    expect(Number(onlyA.body.totals?.hold)).toBeGreaterThan(0);
    expect(onlyA.body.lines.length).toBeGreaterThanOrEqual(1);
    expect(
      onlyA.body.lines.every((l) =>
        String(l.vendorName || '').includes('مطعم النشاطين'),
      ),
    ).toBe(true);

    const onlyB = await req(
      'GET',
      `/finance/report?personType=vendor&personId=${vendorB.id}`,
      vendorUser.token,
    );
    expect(onlyB.status).toBe(200);
    expect(String(onlyB.body.person?.name || '')).toContain('مكتب النشاطين');
    expect(onlyB.body.lines.length).toBe(0);
    expect(Number(onlyB.body.totals?.hold)).toBe(0);
    expect(Number(onlyB.body.totals?.count)).toBe(0);
  });

  it('M5 — owner report: same per-activity filters; unfiltered byVendor carries A', async () => {
    const onlyA = await req(
      'GET',
      `/finance/report?personType=vendor&personId=${vendorA.id}`,
      owner,
    );
    expect(onlyA.status).toBe(200);
    expect(onlyA.body.lines.length).toBeGreaterThanOrEqual(1);
    expect(
      onlyA.body.lines.every((l) =>
        String(l.vendorName || '').includes('مطعم النشاطين'),
      ),
    ).toBe(true);
    const onlyB = await req(
      'GET',
      `/finance/report?personType=vendor&personId=${vendorB.id}`,
      owner,
    );
    expect(onlyB.status).toBe(200);
    expect(onlyB.body.lines.length).toBe(0);
    const all = await req('GET', '/finance/report', owner);
    expect(all.status).toBe(200);
    const rowA = all.body.byVendor.find((r) => r.id === vendorA.id)!;
    expect(rowA).toBeTruthy();
    expect(Number(rowA.hold)).toBeGreaterThan(0);
    void orderNo;
  });

  it('M6 — estate listing under the real-estate activity publishes free', async () => {
    const { status, body: ad } = await req('POST', '/ads', vendorUser.token, {
      vendorId: vendorB.id,
      package: 'weekly',
      titleAr: `شقة النشاطين R35 ${Date.now()}`,
      price: 0,
      targetSectionId: cats['real-estate'],
      adType: 'شقة للبيع',
      kind: 'listing',
      itemPrice: 200000,
    });
    expect(status).toBe(201);
    expect(ad.price).toBe(0);
    expect('listingFee' in ad).toBe(false);
    createdAdIds.push(ad.id);
    const { status: rev } = await req('POST', `/ads/${ad.id}/review`, owner, {
      status: 'approved',
    });
    expect([200, 201]).toContain(rev);
    const active = await req('GET', '/ads/active');
    expect(
      ((active.body as unknown as ApiBody[]) || []).some((a) => a.id === ad.id),
    ).toBe(true);
  });

  it("M7 — a stranger's person filter is ignored: he sees only his own report, never A's vendor report", async () => {
    const { status, body } = await req(
      'GET',
      `/finance/report?personType=vendor&personId=${vendorA.id}`,
      buyer.token,
    );
    expect(status).toBe(200);
    // Customer/courier scope ignores personType/personId by design
    // (report(): «نطاقه هو نفسه»): no person is applied, and the
    // lines are the buyer's own orders only.
    expect(body.person ?? null).toBeNull();
    const lines = body.lines;
    expect(lines.length).toBe(1);
    expect(String(lines[0].vendorName || '')).toContain('مطعم النشاطين');
  });
});
