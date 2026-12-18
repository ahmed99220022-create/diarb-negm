// Typed view of the JSON this spec reads back from the API: every
// field the assertions below touch, with the type they rely on.
type ApiBody = {
  [key: string]: unknown;
  amount: number;
  amountMonthly: number;
  body: ApiBody;
  both: ApiBody;
  byModel: ApiBody;
  byVendor: ApiBody[];
  code: string;
  commission: ApiBody;
  commissionInRange: ApiBody[];
  commissions: number;
  id: string;
  kind: string;
  method: string;
  needsAgreement: string;
  needsPayment: string;
  onlinePayableTotal: number;
  owed: number;
  ownerToken: string;
  paymentStatus: string;
  payments: ApiBody[];
  pendingTerms: ApiBody;
  phone: string;
  receiptId: string;
  revenueModel: string;
  slug: string;
  source: string;
  status: string;
  subscribers: ApiBody[];
  subscription: ApiBody;
  token: string;
  total: number;
  totalCommissionLifetime: number;
  totalPaidInRange: number;
  totalPaidLifetime: number;
  totals: ApiBody;
  vendor: ApiBody;
  vendorId: string;
  vendorName: string;
};
// A locally built actor (fresh user/customer): identity fields are
// always present, the rest of the API shape is not.
type ApiEntity = Partial<ApiBody> & Pick<ApiBody, 'id' | 'token' | 'phone'>;

// find() can miss: fail loudly here instead of dereferencing undefined
// later (the specs assert these rows exist right after looking them up).
const must = <T>(value: T | undefined, label = 'expected row'): T => {
  if (value === undefined) throw new Error(`missing ${label}`);
  return value;
};
// Revenue-followup-1 W2 — D2 (commission receipt invisible in the owner
// queue + subscribers payments view) + D3 (financial ledger stays 0
// after a commission settlement). E2E over HTTP, same harness as
// revenue-model.e2e-spec.ts: fresh vendors, real orders, the receipt
// flow, and the new GET /subscriptions/admin/payments ledger endpoint.
const BASE = process.env.API_BASE || 'http://localhost:3000';

async function get(path: string) {
  const res = await fetch(BASE + path);
  const body = (await res.json().catch(() => ({}))) as ApiBody;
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
  const body = (await res.json().catch(() => ({}))) as ApiBody;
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
async function freshUser() {
  const phone = `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: 'RF واحد W اثنان test user عام',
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
  return { id: body.id, phone, token: v.body.token };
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

let nameSeq = 0;
const uniqName = (base: string) => `${base} RF1W2 ${Date.now()}-${nameSeq++}`;

describe('Revenue-followup-1 W2 — commission receipt queue + finance ledger', () => {
  let admin: string;
  let restCat: ApiBody;
  let customer: { token: string };
  let comm: {
    id: string;
    owner: ApiEntity;
    ownerToken: string;
    owed: number;
    receiptId: string;
  };
  let both: { id: string; owner: ApiEntity; ownerToken: string };

  beforeAll(async () => {
    admin = await ownerToken();
    const cats = await get('/categories');
    expect(cats.status).toBe(200);
    restCat = must(
      (cats.body as unknown as ApiBody[]).find((c) => c.slug === 'restaurants'),
      'restCat',
    );
    expect(restCat).toBeTruthy();
    customer = await freshUser();
  });

  async function makePendingVendor(
    owner: Pick<ApiBody, 'token'>,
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
    body: Record<string, unknown>,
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
          instapay: 'rf1w2@instapay',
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
  async function payOrder(
    order: Pick<ApiBody, 'id' | 'onlinePayableTotal' | 'total'>,
    vendorOwnerToken: string,
  ) {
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

  async function commissionOwed(vendorId: string) {
    const d = await req(
      'GET',
      `/subscriptions/vendor/${vendorId}/commission`,
      admin,
    );
    expect(d.status).toBe(200);
    return Number(d.body.owed);
  }

  async function ledgerRowsFor(vendorId: string) {
    const led = await req('GET', '/subscriptions/admin/payments', admin);
    expect(led.status).toBe(200);
    expect(Array.isArray(led.body)).toBe(true);
    return (led.body as unknown as ApiBody[]).filter(
      (r) => r.vendorId === vendorId,
    );
  }

  it('commission-only vendor accrues commission on a buy-online order', async () => {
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
    const ownerToken = await login(owner.phone);
    comm = { id: pending.id, owner, ownerToken, owed: 0, receiptId: '' };
    await registerInstapay(ownerToken, comm.id);
    const product = await makeProduct(ownerToken, comm.id, 100);
    const order = await makeOrder(comm.id, product.id);
    // audit-decisions-6: طلب غير مدفوع عمولته صفر — ادفعه الأول.
    expect(await commissionOwed(comm.id)).toBe(0);
    await payOrder(order, ownerToken);
    comm.owed = await commissionOwed(comm.id);
    expect(comm.owed).toBeGreaterThan(0);
    // D3 precondition: no ledger row for this vendor before any settlement.
    expect(await ledgerRowsFor(comm.id)).toHaveLength(0);
  });

  it('D2: the commission receipt IS in the owner queue endpoint (kind=commission)', async () => {
    const over = await req(
      'POST',
      `/subscriptions/vendor/${comm.id}/submit-commission-receipt`,
      comm.ownerToken,
      {
        method: 'cash',
        amount: comm.owed + 1,
      },
    );
    expect(over.status).toBe(400);
    const submitted = await req(
      'POST',
      `/subscriptions/vendor/${comm.id}/submit-commission-receipt`,
      comm.ownerToken,
      {
        method: 'cash',
        amount: comm.owed,
      },
    );
    expect([200, 201]).toContain(submitted.status);
    expect(submitted.body.kind).toBe('commission');
    expect(submitted.body.status).toBe('pending');
    comm.receiptId = submitted.body.id;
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
    // The queue endpoint the owner reads returns the pending commission
    // receipt (this is the row the frontend queue tab renders with the
    // «عمولة» pill + confirm action).
    const queue = await req('GET', '/subscriptions/receipts/pending', admin);
    expect(queue.status).toBe(200);
    const row = must(
      (queue.body as unknown as ApiBody[]).find((r) => r.id === comm.receiptId),
      'row',
    );
    expect(row).toBeTruthy();
    expect(row.kind).toBe('commission');
    expect(row.vendorId).toBe(comm.id);
    expect(Number(row.amount)).toBeCloseTo(comm.owed, 2);
    expect(row.method).toBe('cash');
    expect(row.status).toBe('pending');
  });

  it('D2+D3: confirming the queue receipt settles it AND writes the ledger row', async () => {
    const confirmed = await req(
      'POST',
      `/subscriptions/receipts/${comm.receiptId}/confirm`,
      admin,
      { reason: 'تحقق' },
    );
    expect([200, 201]).toContain(confirmed.status);
    expect(confirmed.body.status).toBe('confirmed');
    expect(await commissionOwed(comm.id)).toBe(0);
    const rows = await ledgerRowsFor(comm.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].kind).toBe('commission');
    expect(Number(rows[0].amount)).toBeCloseTo(comm.owed, 2);
    expect(rows[0].method).toBe('cash');
    expect(rows[0].vendorName).toBeTruthy();
    expect(rows[0].source).toBe('live');
    // Re-confirm is 409; with nothing owed, any cash-paid is 400.
    const reconfirm = await req(
      'POST',
      `/subscriptions/receipts/${comm.receiptId}/confirm`,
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

  it('D3: the manual commission-cash-paid settlement also lands in the ledger', async () => {
    const product = await makeProduct(comm.ownerToken, comm.id, 100);
    const order = await makeOrder(comm.id, product.id);
    // audit-decisions-6: العمولة على المحصّل بس — ادفع الطلب الأول.
    await payOrder(order, comm.ownerToken);
    const owed2 = await commissionOwed(comm.id);
    expect(owed2).toBeGreaterThan(0);
    const paid = await req(
      'POST',
      `/subscriptions/vendor/${comm.id}/commission-cash-paid`,
      admin,
      {
        amount: owed2,
        method: 'cash',
      },
    );
    expect([200, 201]).toContain(paid.status);
    expect(await commissionOwed(comm.id)).toBe(0);
    const rows = await ledgerRowsFor(comm.id);
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.kind === 'commission')).toBe(true);
    expect(rows.reduce((a, r) => a + Number(r.amount), 0)).toBeCloseTo(
      comm.owed + owed2,
      2,
    );
  });

  it('D3: the ledger endpoint is owner-only', async () => {
    const stranger = await req(
      'GET',
      '/subscriptions/admin/payments',
      comm.ownerToken,
    );
    expect(stranger.status).toBe(403);
    const anon = await get('/subscriptions/admin/payments');
    expect([401, 403]).toContain(anon.status);
  });

  it('subscription receipts still work in the queue AND the ledger', async () => {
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
    const subId = pending.id;
    const submitted = await req(
      'POST',
      `/subscriptions/vendor/${subId}/submit-receipt`,
      ownerTok,
      {
        method: 'cash',
        amount: 500,
      },
    );
    expect([200, 201]).toContain(submitted.status);
    expect(submitted.body.kind).toBe('subscription');
    expect(submitted.body.status).toBe('pending');
    const queue = await req('GET', '/subscriptions/receipts/pending', admin);
    const row = must(
      (queue.body as unknown as ApiBody[]).find(
        (r) => r.id === submitted.body.id,
      ),
      'row',
    );
    expect(row).toBeTruthy();
    expect(row.kind).toBe('subscription');
    const confirmed = await req(
      'POST',
      `/subscriptions/receipts/${submitted.body.id}/confirm`,
      admin,
      { reason: 'تحقق' },
    );
    expect([200, 201]).toContain(confirmed.status);
    const rows = await ledgerRowsFor(subId);
    expect(rows).toHaveLength(1);
    expect(rows[0].kind).toBe('subscription');
    expect(Number(rows[0].amount)).toBeCloseTo(500, 2);
    expect(rows[0].method).toBe('cash');
    // The subscribers row shows the subscription payment in `payments`
    // (the view the frontend «عرض الدفعات» reads).
    const subs = await req('GET', '/subscriptions/admin/subscribers', admin);
    const srow = must(
      subs.body.subscribers.find((r) => r.vendorId === subId),
      'srow',
    );
    expect(srow).toBeTruthy();
    expect(Number(srow.totalPaidLifetime)).toBeCloseTo(500, 2);
    expect(srow.payments.some((p) => Number(p.amount) === 500)).toBe(true);
  });

  it('D2: a "both" vendor\'s settled commission shows in the subscribers payments view', async () => {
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
    const ownerTok = await login(owner.phone);
    both = { id: pending.id, owner, ownerToken: ownerTok };
    await registerInstapay(ownerTok, both.id);
    const product = await makeProduct(ownerTok, both.id, 100);
    const order = await makeOrder(both.id, product.id);
    // audit-decisions-6: العمولة على المحصّل بس — ادفع الطلب الأول.
    await payOrder(order, ownerTok);
    const owed = await commissionOwed(both.id);
    expect(owed).toBeGreaterThan(0);
    const submitted = await req(
      'POST',
      `/subscriptions/vendor/${both.id}/submit-commission-receipt`,
      ownerTok,
      {
        method: 'cash',
        amount: owed,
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
    expect(await commissionOwed(both.id)).toBe(0);
    const subs = await req('GET', '/subscriptions/admin/subscribers', admin);
    const srow = must(
      subs.body.subscribers.find((r) => r.vendorId === both.id),
      'srow',
    );
    expect(srow).toBeTruthy();
    // The commission payment rides in commissionInRange (the array the
    // frontend detail view now merges into «عرض الدفعات»).
    // totalPaidInRange is the first subscription month (500) paid
    // during real activation in makeProduct — not the commission.
    expect(Number(srow.totalCommissionLifetime)).toBeCloseTo(owed, 2);
    expect(
      srow.commissionInRange.some(
        (p) => p.kind === 'commission' && Number(p.amount) === owed,
      ),
    ).toBe(true);
    expect(Number(srow.totalPaidInRange)).toBe(500);
    const rows = await ledgerRowsFor(both.id);
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.kind).sort()).toEqual([
      'commission',
      'subscription',
    ]);
  });

  it('reports still agree: per-vendor revenueModel + byModel, subscription bucket commissions 0', async () => {
    const all = await req('GET', '/admin/reports/revenue', admin);
    expect(all.status).toBe(200);
    expect(all.body.byModel).toBeTruthy();
    const byModel = all.body.byModel;
    expect(Number(byModel.subscription.commissions)).toBe(0);
    const sumComm =
      byModel.subscription.commissions +
      byModel.commission.commissions +
      byModel.both.commissions;
    expect(sumComm).toBeCloseTo(Number(all.body.totals.commissions), 2);
    const commRow = must(
      all.body.byVendor.find((r) => r.vendorId === comm.id),
      'commRow',
    );
    expect(commRow).toBeTruthy();
    expect(commRow.revenueModel).toBe('commission');
    expect(Number(commRow.commissions)).toBeGreaterThan(0);
    const bothRow = must(
      all.body.byVendor.find((r) => r.vendorId === both.id),
      'bothRow',
    );
    expect(bothRow).toBeTruthy();
    expect(bothRow.revenueModel).toBe('both');
    expect(Number(bothRow.commissions)).toBeGreaterThan(0);
  });
});
