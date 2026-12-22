type ApiRow = {
  [key: string]: unknown;
  accrued: number;
  action: string;
  amountMonthly: unknown;
  approveBody: ApiRow;
  body: string;
  booking: ApiRow;
  both: ApiRow;
  byModel: ApiRow;
  byVendor: ApiRow[];
  code: string;
  commission: number | ApiRow;
  commissionOwed: number;
  commissionPercent: number;
  commissions: number;
  company: ApiRow;
  courier: ApiRow;
  customer: ApiRow;
  details: ApiRow;
  doctor: ApiRow;
  employee: ApiRow;
  entries: ApiRow[];
  etisalat: string;
  extras: ApiRow[];
  groupOrderIds: string[];
  id: string;
  kind: string;
  length: number;
  name: string;
  nameAr: string;
  needsAgreement: unknown;
  needsPayment: unknown;
  onlinePayableTotal: number;
  orange: string;
  order: ApiRow;
  orderId: string;
  orderNumber: string;
  orders: ApiRow[];
  orderTotal: number;
  overdue: ApiRow[];
  owed: number;
  owedAmount: number;
  owner: ApiRow;
  ownerName: string;
  ownerTitle: string;
  ownerToken: string;
  paid: number;
  patient: ApiRow;
  paymentStatus: string;
  pendingTerms: ApiRow;
  phone: string;
  product: ApiRow;
  products: ApiRow[];
  resourceId: string;
  revenueModel: string;
  slug: string;
  standing: string;
  status: string;
  storageFailedPaths: string[];
  subscribers: ApiRow[];
  subscription: ApiRow;
  teamMemberships: ApiRow[];
  token: string;
  total: number;
  totals: ApiRow;
  user: ApiRow;
  vendor: ApiRow;
  vendorCount: number;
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
// R65 — per-vendor revenue-model choice (e2e over HTTP).
//
// Ahmed 2026-12-06: subscription AND commission both exist; the OWNER
// chooses per vendor: subscription only, commission only, or both.
// Tests the REAL built API over HTTP (same harness as
// app.e2e-spec.ts): fresh vendors per model, real orders, the receipt
// flow, the owed cap, and the report gates.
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
async function freshUser(): Promise<ApiRow> {
  // Unique 11-digit phone per run (ms clock + sequence, no collisions
  // across re-runs on the same DB).
  const phone = `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: 'R ستة خمسة test user عام',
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
  return { id: body.id, phone, token: v.body.token } as ApiRow;
}

async function login(phone: string): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password: 'TestPass2026!',
  });
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  return body.token;
}

function seedPassword(): string {
  const pw = process.env.SEED_DEFAULT_PASSWORD;
  if (!pw) throw new Error('SEED_DEFAULT_PASSWORD env var is required');
  return pw;
}

async function seedLogin(phone: string): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password: seedPassword(),
  });
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  return body.token;
}

let nameSeq = 0;
const uniqName = (base: string) => `${base} R65 ${Date.now()}-${nameSeq++}`;

describe('R65 — per-vendor revenue-model choice', () => {
  let admin: string;
  let restCat: ApiRow;
  let doctorsCat: ApiRow;
  let customer: { token: string };
  // One fresh vendor per model, created in the approve tests below.
  let comm: {
    id: string;
    owner: ApiRow;
    ownerToken: string;
    orderTotal?: number;
  };
  let sub: {
    id: string;
    owner: ApiRow;
    ownerToken: string;
    orderTotal?: number;
  };
  let both: {
    id: string;
    owner: ApiRow;
    ownerToken: string;
    orderTotal?: number;
  };

  beforeAll(async () => {
    admin = await ownerToken();
    const cats = await get('/categories');
    expect(cats.status).toBe(200);
    restCat = mustRow(
      asRows(asRows(cats.body)).find((c) => c.slug === 'restaurants'),
    );
    doctorsCat = mustRow(
      asRows(asRows(cats.body)).find((c) => c.slug === 'doctors'),
    );
    expect(restCat).toBeTruthy();
    expect(doctorsCat).toBeTruthy();
    customer = await freshUser();
  });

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

  async function makeProduct(
    ownerToken: string,
    vendorId: string,
    price: number,
  ) {
    // تفعيل حقيقي بدل فترة التجربة: أيام التجربة بلا رسوم (اشتراك
    // وعمولة صفر)، فكانت هتصفّر الاستحقاقات اللي الاختبار بيقيسها.
    // موافقة التاجر على الشروط، ودفع أول اشتراك إن وُجد، وتأكيد المالك.
    const act = await req(
      'GET',
      `/subscriptions/vendor/${vendorId}/activation`,
      ownerToken,
    );
    if (act.body?.needsAgreement) {
      const agreed = await req(
        'POST',
        `/subscriptions/vendor/${vendorId}/agree-terms`,
        ownerToken,
        {},
      );
      expect([200, 201]).toContain(agreed.status);
    }
    const act2 = await req(
      'GET',
      `/subscriptions/vendor/${vendorId}/activation`,
      ownerToken,
    );
    if (act2.body?.needsPayment) {
      const amount = Number(act2.body.pendingTerms?.amountMonthly ?? 0);
      expect(amount).toBeGreaterThan(0);
      const submitted = await req(
        'POST',
        `/subscriptions/vendor/${vendorId}/submit-receipt`,
        ownerToken,
        {
          method: 'cash',
          amount,
        },
      );
      expect([200, 201]).toContain(submitted.status);
      const confirmed = await req(
        'POST',
        `/subscriptions/receipts/${submitted.body.id}/confirm`,
        admin,
        { reason: 'تحقق' },
      );
      expect([200, 201]).toContain(confirmed.status);
    }
    const { status, body } = await req(
      'POST',
      `/vendors/${vendorId}/products`,
      ownerToken,
      {
        description: 'وصف منتج اختبار',
        // Stock MUST be set: a product without stock defaults to 0 and
        // every order 400s with "Not enough stock".
        nameAr: uniqName('منتج اختبار'),
        categoryId: restCat.id,
        price,
        stock: 100000,
      },
    );
    expect([200, 201]).toContain(status);
    expect(body.id).toBeTruthy();
    return body;
  }

  async function registerInstapay(ownerToken: string, vendorId: string) {
    const { status } = await req(
      'PATCH',
      `/vendors/${vendorId}/payment-details`,
      ownerToken,
      {
        paymentDetails: {
          instapay: 'r65@instapay',
          instapayName: 'محمد أحمد علي حسن',
          wallets: { vodafone: '01001234567' },
          walletNames: { vodafone: 'محمد أحمد علي حسن' },
        },
      },
    );
    expect(status).toBe(200);
  }

  async function makeOrder(vendorId: string, productId: string) {
    const { status, body } = await req('POST', '/orders', customer.token, {
      vendorId,
      items: [{ productId, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'instapay',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(status);
    expect(body.id).toBeTruthy();
    expect(body.status).not.toBe('cancelled');
    return body;
  }

  // audit-decisions-6 (قرار 5): العمولة على المحصّل بس — الطلب
  // لازم يتدفع الأول (إيصال + تأكيد التاجر) قبل ما تُحتسب عمولته.
  async function payOrder(order: ApiRow, vendorOwnerToken: string) {
    const sub = await req(
      'POST',
      `/orders/${order.id}/receipt`,
      customer.token,
      {
        method: 'instapay',
        receiptNumber: `AD6-${Date.now()}-${Math.floor(Math.random() * 1e9)}`,
        amount: Number(order.onlinePayableTotal ?? order.total),
      },
    );
    expect([200, 201]).toContain(sub.status);
    const conf = await req(
      'POST',
      `/orders/${order.id}/confirm-receipt`,
      vendorOwnerToken,
    );
    expect([200, 201]).toContain(conf.status);
    expect(conf.body.paymentStatus).toBe('paid');
  }

  it('commission-only approve creates NO subscription row and reports the model', async () => {
    const owner = await freshUser();
    const pending = await makePendingVendor(
      owner,
      restCat.id,
      uniqName('مطعم عمولة فقط'),
    );
    const { status, body } = await approveVendor(pending.id, owner.id, {
      revenueModel: 'commission',
      commissionPercent: 10,
      categoryId: restCat.id,
    });
    expect([200, 201]).toContain(status);
    expect(body.vendor.revenueModel).toBe('commission');
    expect(body.subscription).toBeNull();
    expect(Number(body.vendor.commissionPercent)).toBe(10);
    const view = await req('GET', `/subscriptions/vendor/${pending.id}`, admin);
    expect(view.status).toBe(200);
    expect(view.body.subscription).toBeNull();
    expect(view.body.standing).toBe('none');
    expect(view.body.revenueModel).toBe('commission');
    expect(Number(view.body.commissionPercent)).toBe(10);
    comm = { id: pending.id, owner, ownerToken: await login(owner.phone) };
  });

  it('commission-only approve with subscription terms is 400 and leaves the vendor pending', async () => {
    const owner = await freshUser();
    const pending = await makePendingVendor(
      owner,
      restCat.id,
      uniqName('مطعم عمولة متناقض'),
    );
    const bad = await approveVendor(pending.id, owner.id, {
      revenueModel: 'commission',
      commissionPercent: 10,
      amountMonthly: 500,
      categoryId: restCat.id,
    });
    expect(bad.status).toBe(400);
    const still = await req('GET', `/vendors/${pending.id}`, admin);
    expect(still.status).toBe(200);
    expect(still.body.status).toBe('pending');
  });

  it('booking-section vendors follow the owner-chosen model: commission/both approve is 200 (Ahmed 2026-12-09)', async () => {
    // 89d2012 removed the booking-section gate deliberately: the revenue
    // model is the owner's free choice for EVERY vendor in EVERY section
    // (subscription / commission / both, any amount may be 0).
    const owner = await freshUser();
    const pending = await makePendingVendor(
      owner,
      doctorsCat.id,
      uniqName('عيادة عمولة'),
    );
    const okComm = await approveVendor(pending.id, owner.id, {
      revenueModel: 'commission',
      commissionPercent: 10,
      categoryId: doctorsCat.id,
    });
    expect([200, 201]).toContain(okComm.status);
    expect(okComm.body.vendor.revenueModel).toBe('commission');
    const owner2 = await freshUser();
    const pending2 = await makePendingVendor(
      owner2,
      doctorsCat.id,
      uniqName('عيادة الاثنين'),
    );
    const okBoth = await approveVendor(pending2.id, owner2.id, {
      revenueModel: 'both',
      amountMonthly: 500,
      commissionPercent: 10,
      categoryId: doctorsCat.id,
    });
    expect([200, 201]).toContain(okBoth.status);
    expect(okBoth.body.vendor.revenueModel).toBe('both');
    // ...and setVendorTerms can flip a booking vendor to 'both' too.
    const owner3 = await freshUser();
    const pending3 = await makePendingVendor(
      owner3,
      doctorsCat.id,
      uniqName('عيادة اشتراك'),
    );
    const okSub = await approveVendor(pending3.id, owner3.id, {
      categoryId: doctorsCat.id,
    });
    expect([200, 201]).toContain(okSub.status);
    expect(okSub.body.vendor.revenueModel).toBe('subscription');
    const terms = await req('PATCH', `/vendors/${pending3.id}/terms`, admin, {
      revenueModel: 'both',
    });
    expect([200, 201]).toContain(terms.status);
  });

  it('commission accrues on orders; the vendor is absent from subscribers/dues', async () => {
    await registerInstapay(comm.ownerToken, comm.id);
    const product = await makeProduct(comm.ownerToken, comm.id, 100);
    const order = await makeOrder(comm.id, product.id);
    comm.orderTotal = Number(order.total);
    const expected = Math.round(comm.orderTotal * 10) / 100;
    // audit-decisions-6 (قرار 5 — الإثبات): الطلب لسه ما اتدفعش،
    // فعمولته صفر — العمولة على المحصّل بس، مش على الإجمالي.
    const unpaid = await req(
      'GET',
      `/subscriptions/vendor/${comm.id}/commission`,
      admin,
    );
    expect(Number(unpaid.body.accrued)).toBe(0);
    expect(Number(unpaid.body.owed)).toBe(0);
    expect(
      (unpaid.body.orders ?? []).find((o) => o.orderId === order.id)
        ?.commission ?? 0,
    ).toBe(0);
    await payOrder(order, comm.ownerToken);
    const detail = await req(
      'GET',
      `/subscriptions/vendor/${comm.id}/commission`,
      admin,
    );
    expect(detail.status).toBe(200);
    expect(detail.body.revenueModel).toBe('commission');
    expect(Number(detail.body.commissionPercent)).toBe(10);
    expect(Number(detail.body.accrued)).toBeCloseTo(expected, 2);
    expect(Number(detail.body.owed)).toBeCloseTo(expected, 2);
    expect(Number(detail.body.paid)).toBe(0);
    const row = mustRow(detail.body.orders.find((o) => o.orderId === order.id));
    expect(row).toBeTruthy();
    expect(row.orderNumber).toBe(order.orderNumber);
    expect(Number(row.total)).toBeCloseTo(comm.orderTotal, 2);
    expect(Number(row.commission)).toBeCloseTo(expected, 2);
    // The vendor himself can read his own commission detail.
    const own = await req(
      'GET',
      `/subscriptions/vendor/${comm.id}/commission`,
      comm.ownerToken,
    );
    expect(own.status).toBe(200);
    expect(Number(own.body.owed)).toBeCloseTo(expected, 2);
    // A stranger cannot.
    const stranger = await req(
      'GET',
      `/subscriptions/vendor/${comm.id}/commission`,
      customer.token,
    );
    expect(stranger.status).toBe(403);
    // Subscribers + dues skip commission-only vendors entirely.
    const subs = await req('GET', '/subscriptions/admin/subscribers', admin);
    expect(subs.status).toBe(200);
    expect(subs.body.subscribers.some((r) => r.vendorId === comm.id)).toBe(
      false,
    );
    const dues = await req('GET', '/subscriptions/admin/dues', admin);
    expect(dues.status).toBe(200);
    // Depths P1-2 (موثّق في duesSummary): مدين العمولة يظهر في
    // overdue بسطر عمولته المنفصل — لا كدين اشتراك. غائب من
    // subscribers فوق، وowedAmount الاشتراكي صفر بالضبط،
    // وcommissionOwed هي الرقم المستحق نفسه.
    const commRow = mustRow(
      dues.body.overdue.find((r) => r.vendorId === comm.id),
    );
    expect(commRow.revenueModel).toBe('commission');
    expect(Number(commRow.owedAmount)).toBe(0);
    expect(Number(commRow.commissionOwed)).toBeCloseTo(expected, 2);
  });

  it('commission receipt: over-owed 400, second pending 409, confirm writes the ledger, cash-paid caps at owed', async () => {
    const owed = Number(
      (await req('GET', `/subscriptions/vendor/${comm.id}/commission`, admin))
        .body.owed,
    );
    expect(owed).toBeGreaterThan(0);
    const over = await req(
      'POST',
      `/subscriptions/vendor/${comm.id}/submit-commission-receipt`,
      comm.ownerToken,
      {
        method: 'cash',
        amount: owed + 1,
      },
    );
    expect(over.status).toBe(400);
    const submitted = await req(
      'POST',
      `/subscriptions/vendor/${comm.id}/submit-commission-receipt`,
      comm.ownerToken,
      {
        method: 'cash',
        amount: owed,
      },
    );
    expect([200, 201]).toContain(submitted.status);
    expect(submitted.body.kind).toBe('commission');
    expect(submitted.body.status).toBe('pending');
    const second = await req(
      'POST',
      `/subscriptions/vendor/${comm.id}/submit-commission-receipt`,
      comm.ownerToken,
      {
        method: 'cash',
        amount: 1,
      },
    );
    expect(second.status).toBe(409);
    // A pending COMMISSION receipt does not block a SUBSCRIPTION receipt
    // path (kind-scoped pending guard) — the vendor has no subscription,
    // so the subscription submit 400s on "no subscription", not 409.
    const subSubmit = await req(
      'POST',
      `/subscriptions/vendor/${comm.id}/submit-receipt`,
      comm.ownerToken,
      {
        method: 'cash',
        amount: 100,
      },
    );
    expect(subSubmit.status).toBe(400);
    const confirmed = await req(
      'POST',
      `/subscriptions/receipts/${submitted.body.id}/confirm`,
      admin,
      { reason: 'تحقق' },
    );
    expect([200, 201]).toContain(confirmed.status);
    expect(confirmed.body.status).toBe('confirmed');
    const after = await req(
      'GET',
      `/subscriptions/vendor/${comm.id}/commission`,
      admin,
    );
    expect(Number(after.body.owed)).toBe(0);
    expect(Number(after.body.paid)).toBeCloseTo(owed, 2);
    // Confirming again is 409; with nothing owed, any cash-paid is 400.
    const reconfirm = await req(
      'POST',
      `/subscriptions/receipts/${submitted.body.id}/confirm`,
      admin,
      { reason: 'تحقق' },
    );
    expect(reconfirm.status).toBe(409);
    const overpaid = await req(
      'POST',
      `/subscriptions/vendor/${comm.id}/commission-cash-paid`,
      admin,
      {
        amount: 1,
        method: 'cash',
      },
    );
    expect(overpaid.status).toBe(400);
  });

  it('commission receipt reject moves no money', async () => {
    // One more order accrues fresh commission to reject against.
    const product = await makeProduct(comm.ownerToken, comm.id, 50);
    const order = await makeOrder(comm.id, product.id);
    // audit-decisions-6: العمولة على المحصّل بس — ادفع الطلب الأول.
    await payOrder(order, comm.ownerToken);
    const detail = await req(
      'GET',
      `/subscriptions/vendor/${comm.id}/commission`,
      admin,
    );
    const owed = Number(detail.body.owed);
    // `paid` is cumulative across tests (the confirm test already paid
    // the first order's commission) — the reject must leave it UNCHANGED.
    const paidBefore = Number(detail.body.paid);
    expect(owed).toBeGreaterThan(0);
    const submitted = await req(
      'POST',
      `/subscriptions/vendor/${comm.id}/submit-commission-receipt`,
      comm.ownerToken,
      {
        method: 'instapay',
        receiptNumber: `R65-${Date.now()}`,
        amount: owed,
      },
    );
    expect([200, 201]).toContain(submitted.status);
    const rejected = await req(
      'POST',
      `/subscriptions/receipts/${submitted.body.id}/reject`,
      admin,
      { reason: 'رقم غير واضح' },
    );
    expect([200, 201]).toContain(rejected.status);
    expect(rejected.body.status).toBe('rejected');
    const after = await req(
      'GET',
      `/subscriptions/vendor/${comm.id}/commission`,
      admin,
    );
    expect(Number(after.body.owed)).toBeCloseTo(owed, 2);
    expect(Number(after.body.paid)).toBeCloseTo(paidBefore, 2);
    void order;
  });

  it('subscription-only vendor: commission never accrues (effective % 0) while dues accrue', async () => {
    const owner = await freshUser();
    const pending = await makePendingVendor(
      owner,
      restCat.id,
      uniqName('مطعم اشتراك فقط'),
    );
    const { status, body } = await approveVendor(pending.id, owner.id, {
      amountMonthly: 500,
      commissionPercent: 10,
      categoryId: restCat.id,
    });
    expect([200, 201]).toContain(status);
    expect(body.vendor.revenueModel).toBe('subscription');
    const ownerTok = await login(owner.phone);
    sub = { id: pending.id, owner, ownerToken: ownerTok };
    await registerInstapay(ownerTok, sub.id);
    const product = await makeProduct(ownerTok, sub.id, 200);
    const order = await makeOrder(sub.id, product.id);
    sub.orderTotal = Number(order.total);
    // audit-decisions-6: ادفع الطلب — اختبار «terms switch» اللاحق
    // يعتمد أن عمولة هذا الطلب متراكمة بعد التحويل لنموذج عمولة.
    await payOrder(order, ownerTok);
    const detail = await req(
      'GET',
      `/subscriptions/vendor/${sub.id}/commission`,
      admin,
    );
    expect(detail.status).toBe(200);
    expect(detail.body.revenueModel).toBe('subscription');
    expect(Number(detail.body.commissionPercent)).toBe(0);
    expect(Number(detail.body.accrued)).toBe(0);
    expect(Number(detail.body.owed)).toBe(0);
    // ...but the subscription DID accrue and was settled: makeProduct
    // activated the vendor for real (agree + pay first month 500 +
    // owner confirm), so nothing is owed now.
    const subs = await req('GET', '/subscriptions/admin/subscribers', admin);
    const row = mustRow(
      subs.body.subscribers.find((r) => r.vendorId === sub.id),
    );
    expect(row).toBeTruthy();
    expect(row.revenueModel).toBe('subscription');
    expect(Number(row.commissionOwed)).toBe(0);
    expect(Number(row.owedAmount)).toBe(0);
    // A commission receipt submit is 400 for a subscription-only vendor.
    const badReceipt = await req(
      'POST',
      `/subscriptions/vendor/${sub.id}/submit-commission-receipt`,
      ownerTok,
      {
        method: 'cash',
        amount: 1,
      },
    );
    expect(badReceipt.status).toBe(400);
  });

  it('both vendor: subscription dues AND commission accrue', async () => {
    const owner = await freshUser();
    const pending = await makePendingVendor(
      owner,
      restCat.id,
      uniqName('مطعم الاثنين'),
    );
    const { status, body } = await approveVendor(pending.id, owner.id, {
      revenueModel: 'both',
      amountMonthly: 500,
      commissionPercent: 10,
      categoryId: restCat.id,
    });
    expect([200, 201]).toContain(status);
    expect(body.vendor.revenueModel).toBe('both');
    expect(body.subscription).toBeTruthy();
    const ownerTok = await login(owner.phone);
    both = { id: pending.id, owner, ownerToken: ownerTok };
    await registerInstapay(ownerTok, both.id);
    const product = await makeProduct(ownerTok, both.id, 100);
    const order = await makeOrder(both.id, product.id);
    both.orderTotal = Number(order.total);
    const expected = Math.round(both.orderTotal * 10) / 100;
    // audit-decisions-6: العمولة على المحصّل بس — ادفع الطلب الأول.
    await payOrder(order, ownerTok);
    const detail = await req(
      'GET',
      `/subscriptions/vendor/${both.id}/commission`,
      admin,
    );
    expect(Number(detail.body.accrued)).toBeCloseTo(expected, 2);
    const subs = await req('GET', '/subscriptions/admin/subscribers', admin);
    const row = mustRow(
      subs.body.subscribers.find((r) => r.vendorId === both.id),
    );
    expect(row).toBeTruthy();
    expect(row.revenueModel).toBe('both');
    // First month (500) was paid during real activation in makeProduct.
    expect(Number(row.owedAmount)).toBe(0);
    expect(Number(row.commissionOwed)).toBeCloseTo(expected, 2);
    const dues = await req('GET', '/subscriptions/admin/dues', admin);
    expect(dues.body.byModel).toBeTruthy();
    expect(Number(dues.body.byModel.both.vendorCount)).toBeGreaterThanOrEqual(
      1,
    );
    expect(
      Number(dues.body.byModel.subscription.vendorCount),
    ).toBeGreaterThanOrEqual(1);
  });

  it('terms switch flips the gate both ways', async () => {
    // subscription -> commission: dues stop, commission starts.
    const toComm = await req('PATCH', `/vendors/${sub.id}/terms`, admin, {
      revenueModel: 'commission',
    });
    expect(toComm.status).toBe(200);
    expect(toComm.body.vendor.revenueModel).toBe('commission');
    const detail = await req(
      'GET',
      `/subscriptions/vendor/${sub.id}/commission`,
      admin,
    );
    // تدقيق التقارير المالية (2026-12-10): لقطة الطلب تغلب النموذج
    // الحالي (قرار منتج 3 — لا رجعية، نفس finance/report): طلبات
    // فترة الاشتراك-فقط لا تستحق عمولة بعد التبديل لعمولة؛ العمولة
    // تبدأ من الطلبات الجديدة بلقطتها. قبل كده كان accrued هنا
    // يخالف تقرير المالك المالي لنفس الطلبات.
    const expected = 0;
    expect(Number(detail.body.accrued)).toBeCloseTo(expected, 2);
    const subs = await req('GET', '/subscriptions/admin/subscribers', admin);
    expect(subs.body.subscribers.some((r) => r.vendorId === sub.id)).toBe(
      false,
    );
    // commission -> both: dues resume, commission keeps accruing.
    const toBoth = await req('PATCH', `/vendors/${sub.id}/terms`, admin, {
      revenueModel: 'both',
    });
    expect(toBoth.status).toBe(200);
    expect(toBoth.body.vendor.revenueModel).toBe('both');
    const subs2 = await req('GET', '/subscriptions/admin/subscribers', admin);
    const row = mustRow(
      subs2.body.subscribers.find((r) => r.vendorId === sub.id),
    );
    expect(row).toBeTruthy();
    // The first month was already paid at activation; flipping back
    // to both does not re-bill a paid month.
    expect(Number(row.owedAmount)).toBe(0);
    expect(Number(row.commissionOwed)).toBeCloseTo(expected, 2);
    // ...and back to subscription-only: commission is 0 again.
    const toSub = await req('PATCH', `/vendors/${sub.id}/terms`, admin, {
      revenueModel: 'subscription',
    });
    expect(toSub.status).toBe(200);
    const detail2 = await req(
      'GET',
      `/subscriptions/vendor/${sub.id}/commission`,
      admin,
    );
    expect(Number(detail2.body.accrued)).toBe(0);
    expect(Number(detail2.body.commissionPercent)).toBe(0);
  });

  it('D-W2-1: explicit % on a commission-only vendor survives a bare terms edit and a model flip', async () => {
    // A commission-only vendor NEVER has a subscription row, so the
    // old `!hadSubscription` arm re-applied the global default (10%)
    // on EVERY terms edit that omitted commissionPercent — clobbering
    // an explicit 0% (and an explicit 15%), retroactively accruing
    // commission on orders placed while the vendor was 0%.
    // 0% explicit: order accrues 0; bare PATCH and flip-to-both
    // without % must leave 0% and accrued 0.
    const owner0 = await freshUser();
    const pending0 = await makePendingVendor(
      owner0,
      restCat.id,
      uniqName('مطعم عمولة صفر'),
    );
    const ap0 = await approveVendor(pending0.id, owner0.id, {
      revenueModel: 'commission',
      commissionPercent: 0,
      categoryId: restCat.id,
    });
    expect([200, 201]).toContain(ap0.status);
    expect(Number(ap0.body.vendor.commissionPercent)).toBe(0);
    const owner0Token = await login(owner0.phone);
    await registerInstapay(owner0Token, pending0.id);
    const prod0 = await makeProduct(owner0Token, pending0.id, 100);
    await makeOrder(pending0.id, prod0.id);
    const comm0a = await req(
      'GET',
      `/subscriptions/vendor/${pending0.id}/commission`,
      admin,
    );
    expect(Number(comm0a.body.accrued)).toBe(0);
    const bare0 = await req(
      'PATCH',
      `/vendors/${pending0.id}/terms`,
      admin,
      {},
    );
    expect(bare0.status).toBe(200);
    expect(Number(bare0.body.vendor.commissionPercent)).toBe(0);
    const flip0 = await req('PATCH', `/vendors/${pending0.id}/terms`, admin, {
      revenueModel: 'both',
    });
    expect(flip0.status).toBe(200);
    expect(Number(flip0.body.vendor.commissionPercent)).toBe(0);
    const comm0b = await req(
      'GET',
      `/subscriptions/vendor/${pending0.id}/commission`,
      admin,
    );
    expect(Number(comm0b.body.accrued)).toBe(0);
    // 15% explicit: same — bare edit and flip must keep 15% (and the
    // order placed while commission-only keeps accruing 15%). The
    // vendor gets a real product + order like the 0% one above: the
    // suite looks vendors up in createdAt-DESC order, so a
    // product-less newest restaurant vendor would break other specs
    // that take the first restaurant vendor's first product.
    const owner15 = await freshUser();
    const pending15 = await makePendingVendor(
      owner15,
      restCat.id,
      uniqName('مطعم عمولة 15'),
    );
    const ap15 = await approveVendor(pending15.id, owner15.id, {
      revenueModel: 'commission',
      commissionPercent: 15,
      categoryId: restCat.id,
    });
    expect([200, 201]).toContain(ap15.status);
    expect(Number(ap15.body.vendor.commissionPercent)).toBe(15);
    const owner15Token = await login(owner15.phone);
    await registerInstapay(owner15Token, pending15.id);
    const prod15 = await makeProduct(owner15Token, pending15.id, 100);
    const order15 = await makeOrder(pending15.id, prod15.id);
    // audit-decisions-6: العمولة على المحصّل بس — ادفع الطلب الأول.
    await payOrder(order15, owner15Token);
    const comm15a = await req(
      'GET',
      `/subscriptions/vendor/${pending15.id}/commission`,
      admin,
    );
    expect(Number(comm15a.body.accrued)).toBeCloseTo(15, 2);
    const bare15 = await req(
      'PATCH',
      `/vendors/${pending15.id}/terms`,
      admin,
      {},
    );
    expect(bare15.status).toBe(200);
    expect(Number(bare15.body.vendor.commissionPercent)).toBe(15);
    const flip15 = await req('PATCH', `/vendors/${pending15.id}/terms`, admin, {
      revenueModel: 'both',
    });
    expect(flip15.status).toBe(200);
    expect(Number(flip15.body.vendor.commissionPercent)).toBe(15);
    const comm15b = await req(
      'GET',
      `/subscriptions/vendor/${pending15.id}/commission`,
      admin,
    );
    expect(Number(comm15b.body.accrued)).toBeCloseTo(15, 2);
  });

  it('revenue report: per-vendor revenueModel, model-gated commissions, byModel sums', async () => {
    const rep = await req(
      'GET',
      `/admin/reports/revenue?vendorId=${comm.id}`,
      admin,
    );
    expect(rep.status).toBe(200);
    const commRow = mustRow(
      rep.body.byVendor.find((r) => r.vendorId === comm.id),
    );
    expect(commRow).toBeTruthy();
    expect(commRow.revenueModel).toBe('commission');
    expect(Number(commRow.commissions)).toBeGreaterThan(0);
    const subRep = await req(
      'GET',
      `/admin/reports/revenue?vendorId=${sub.id}`,
      admin,
    );
    const subRow = mustRow(
      subRep.body.byVendor.find((r) => r.vendorId === sub.id),
    );
    expect(subRow).toBeTruthy();
    expect(subRow.revenueModel).toBe('subscription');
    expect(Number(subRow.commissions)).toBe(0);
    const bothRep = await req(
      'GET',
      `/admin/reports/revenue?vendorId=${both.id}`,
      admin,
    );
    const bothRow = mustRow(
      bothRep.body.byVendor.find((r) => r.vendorId === both.id),
    );
    expect(bothRow).toBeTruthy();
    expect(bothRow.revenueModel).toBe('both');
    expect(Number(bothRow.commissions)).toBeGreaterThan(0);
    // byModel: every vendor counted once, sums agree with totals.
    const all = await req('GET', '/admin/reports/revenue', admin);
    expect(all.status).toBe(200);
    expect(all.body.byModel).toBeTruthy();
    const byModel = all.body.byModel;
    const sumCounts =
      byModel.subscription.vendorCount +
      asRow(byModel.commission).vendorCount +
      byModel.both.vendorCount;
    expect(sumCounts).toBe(all.body.byVendor.length);
    const sumComm =
      byModel.subscription.commissions +
      asRow(byModel.commission).commissions +
      byModel.both.commissions;
    expect(sumComm).toBeCloseTo(Number(all.body.totals.commissions), 2);
    expect(Number(byModel.subscription.commissions)).toBe(0);
  });

  it('D-W2-2: revenue report rows carry ownerName/ownerTitle (like bookingsCounts)', async () => {
    // Give the commission vendor's owner a recorded gender so the
    // title is gendered, not null; the both-vendor owner keeps a null
    // gender, so his row must still carry the keys with a null title.
    const set = await req('PATCH', '/auth/me', comm.ownerToken, {
      gender: 'male',
    });
    expect(set.status).toBe(200);
    const rep = await req(
      'GET',
      `/admin/reports/revenue?vendorId=${comm.id}`,
      admin,
    );
    expect(rep.status).toBe(200);
    const row = mustRow(rep.body.byVendor.find((r) => r.vendorId === comm.id));
    expect(row).toBeTruthy();
    expect('ownerName' in row).toBe(true);
    expect('ownerTitle' in row).toBe(true);
    expect(row.ownerTitle).toBe('التاجر');
    expect(row.ownerName).toBeTruthy();
    const repBoth = await req(
      'GET',
      `/admin/reports/revenue?vendorId=${both.id}`,
      admin,
    );
    const rowBoth = mustRow(
      repBoth.body.byVendor.find((r) => r.vendorId === both.id),
    );
    expect(rowBoth).toBeTruthy();
    expect('ownerName' in rowBoth).toBe(true);
    expect('ownerTitle' in rowBoth).toBe(true);
    expect(rowBoth.ownerTitle).toBeNull();
    // Restore the null gender so later specs see the prior state.
    await req('PATCH', '/auth/me', comm.ownerToken, { gender: null });
  });

  it('submit-receipt kind=commission alias creates a COMMISSION receipt (R65 reconciliation)', async () => {
    // `both` already accrued commission on its order; the vendor card
    // posts to the GENERIC endpoint with kind 'commission' (W2).
    const before = await req(
      'GET',
      `/subscriptions/vendor/${both.id}/commission`,
      admin,
    );
    const owed = Number(before.body.owed);
    expect(owed).toBeGreaterThan(0);
    const submitted = await req(
      'POST',
      `/subscriptions/vendor/${both.id}/submit-receipt`,
      both.ownerToken,
      {
        kind: 'commission',
        method: 'cash',
        amount: owed,
      },
    );
    expect([200, 201]).toContain(submitted.status);
    expect(submitted.body.kind).toBe('commission');
    expect(submitted.body.status).toBe('pending');
    // A second pending commission receipt is 409 even via the alias.
    const second = await req(
      'POST',
      `/subscriptions/vendor/${both.id}/submit-receipt`,
      both.ownerToken,
      {
        kind: 'commission',
        method: 'cash',
        amount: 1,
      },
    );
    expect(second.status).toBe(409);
    // Confirm writes the ledger and clears the owed amount.
    const confirmed = await req(
      'POST',
      `/subscriptions/receipts/${submitted.body.id}/confirm`,
      admin,
      { reason: 'تحقق' },
    );
    expect([200, 201]).toContain(confirmed.status);
    const after = await req(
      'GET',
      `/subscriptions/vendor/${both.id}/commission`,
      admin,
    );
    expect(Number(after.body.owed)).toBe(0);
    expect(Number(after.body.paid)).toBeCloseTo(owed, 2);
  });

  it('legacy stored-0 vendor flipped to both gets the global default % (R65 reconciliation)', async () => {
    // The seeded pharmacy «صيدلية النور» predates R65: stored 0, never
    // set explicitly, model 'subscription'. The owner flipping it to
    // 'both' without typing a % must write the global default (10) —
    // otherwise reports show 10% while the endpoint accrues 0.
    const list = await req('GET', '/vendors', admin);
    expect(list.status).toBe(200);
    const rows = Array.isArray(list.body)
      ? asRows(list.body)
      : list.body.vendors;
    const pharm = mustRow(
      asRows(asRows(rows)).find((v) => v.nameAr === 'صيدلية النور'),
    );
    expect(pharm).toBeTruthy();
    const full = await req('GET', `/vendors/${pharm.id}`, admin);
    expect(full.status).toBe(200);
    expect(Number(full.body.commissionPercent)).toBe(0);
    expect(full.body.revenueModel).toBe('subscription');
    const flipped = await req('PATCH', `/vendors/${pharm.id}/terms`, admin, {
      revenueModel: 'both',
    });
    expect(flipped.status).toBe(200);
    expect(flipped.body.vendor.revenueModel).toBe('both');
    expect(Number(flipped.body.vendor.commissionPercent)).toBe(10);
    // ...and commission now accrues on a real order. Accrued is LIVE
    // over ALL the vendor's buy-online orders (the shared jest DB
    // already holds a w1-audit pharmacy order, placed while the vendor
    // was subscription-only — it counts once the model flips), so
    // assert the DELTA from this order, not the absolute total.
    const beforeOrder = await req(
      'GET',
      `/subscriptions/vendor/${pharm.id}/commission`,
      admin,
    );
    const accruedBefore = Number(beforeOrder.body.accrued);
    const owedBefore = Number(beforeOrder.body.owed);
    const prods = await req('GET', `/vendors/${pharm.id}/products`, admin);
    const plist = Array.isArray(prods.body)
      ? asRows(prods.body)
      : prods.body.products;
    const vitamin = mustRow(
      asRows(asRows(plist)).find((pr) => pr.nameAr === 'فيتامين سي 1000'),
    );
    expect(vitamin).toBeTruthy();
    const order = await makeOrder(pharm.id, vitamin.id);
    const expected = Math.round(Number(order.total) * 10) / 100;
    // audit-decisions-6: العمولة على المحصّل بس — ادفع طلب الصيدلية
    // (مالكها vendorOwner 01000000001) قبل قياس الدلتا.
    await payOrder(order, await seedLogin('01000000001'));
    const detail = await req(
      'GET',
      `/subscriptions/vendor/${pharm.id}/commission`,
      admin,
    );
    expect(Number(detail.body.accrued) - accruedBefore).toBeCloseTo(
      expected,
      2,
    );
    expect(Number(detail.body.owed) - owedBefore).toBeCloseTo(expected, 2);
    // Restore the seed vendor's model — the stored % stays 10 (the
    // owner-set default), but as 'subscription' its effective % is 0
    // again, exactly like before this test.
    const back = await req('PATCH', `/vendors/${pharm.id}/terms`, admin, {
      revenueModel: 'subscription',
    });
    expect(back.status).toBe(200);
    expect(back.body.vendor.revenueModel).toBe('subscription');
  });

  it('terms audit rows carry the revenueModel', async () => {
    const audit = await req('GET', '/admin/audit-log', admin);
    expect(audit.status).toBe(200);
    const rows = asRows(asRows(audit.body)).filter(
      (a) =>
        a.action === 'vendor.terms_set' &&
        (a.resourceId === comm.id || a.resourceId === both.id),
    );
    expect(rows.length).toBeGreaterThanOrEqual(2);
    expect(rows.some((a) => a.details?.revenueModel === 'commission')).toBe(
      true,
    );
    expect(rows.some((a) => a.details?.revenueModel === 'both')).toBe(true);
  });
});
