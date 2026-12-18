// F32 — SUBS-COMMISSION slice: paid-commission money must not be
// reported as subscription money (finance report F9 area).
//
// The bug: a paid commission (subscription_payments kind='commission')
// rode the finance-report lines as kind 'subscription' (and its item
// text read «اشتراك شهري»), so the per-vendor subscription column
// summed the commission payments in while totals.subscription
// (ledger-summed, kind-checked) did not — the report disagreed with
// itself. The ledger rows had the same wrong kind. Fixed: commission
// payments carry kind 'commission' (no COM-), their own byVendor
// commissionPaid column, totals.commissionSettled, and money
// reconciliation sums for both columns.
// Typed view of the JSON bodies this suite reads over HTTP: each
// field it touches, in the shape it is used as. The index
// signature keeps untouched fields as plain JSON values.
interface ApiRow {
  [key: string]:
    string | number | boolean | null | ApiRow | ApiRow[] | string[];
  amount: number;
  amountDueOnline: number;
  body: string;
  byVendor: ApiRow[];
  byVendorCommissionPaid: number;
  byVendorSubscription: number;
  code: string;
  commissionPaid: number;
  commissionSettled: number;
  id: string;
  item: string;
  items: ApiRow[];
  kind: string;
  label: string;
  lines: ApiRow[];
  no: string;
  not: string;
  owed: number;
  owner: ApiRow;
  reconciliation: ApiRow;
  rows: ApiRow[];
  setTimeout: string;
  slug: string;
  status: string;
  subscription: ApiRow;
  token: string;
  total: number;
  totals: ApiRow;
  vendorId: string;
}
const BASE = process.env.API_BASE || 'http://localhost:3000';
jest.setTimeout(60000);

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
    fullName: 'F ثلاثة اثنان test user عام',
  });
  expect(status).toBe(201);
  expect(body.code).toBeTruthy();
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: body.code,
  });
  expect([200, 201]).toContain(v.status);
  expect(v.body.token).toBeTruthy();
  return { id: body.id, phone, token: v.body.token };
}

let nameSeq = 0;
const uniqName = (base: string) => `${base} F32 ${Date.now()}-${nameSeq++}`;

describe('F32 — paid commission is not subscription money (finance report)', () => {
  let admin: string;
  let restCat: ApiRow;
  let customer: { token: string };

  beforeAll(async () => {
    admin = await ownerToken();
    const cats = await get('/categories');
    expect(cats.status).toBe(200);
    restCat = (cats.body as unknown as ApiRow[]).find(
      (c) => c.slug === 'restaurants',
    ) as ApiRow;
    expect(restCat).toBeTruthy();
    customer = await freshUser();
  });

  async function makeCommissionVendor() {
    const owner = await freshUser();
    const { status, body } = await req('POST', '/vendors', owner.token, {
      nameAr: uniqName('مطعم عمولة'),
      categoryId: restCat.id,
      city: 'ديرب نجم',
      area: 'ديرب نجم',
      lat: 30.75,
      lng: 31.45,
    });
    expect([200, 201]).toContain(status);
    const ap = await req('POST', `/vendors/${body.id}/approve`, admin, {
      ownerId: owner.id,
      revenueModel: 'commission',
      commissionPercent: 10,
      categoryId: restCat.id,
    });
    expect([200, 201]).toContain(ap.status);
    await req(
      'POST',
      `/subscriptions/vendor/${body.id}/agree-terms`,
      owner.token,
      {},
    );
    const pd = await req(
      'PATCH',
      `/vendors/${body.id}/payment-details`,
      owner.token,
      {
        paymentDetails: {
          instapay: 'f32@instapay',
          instapayName: 'محمد أحمد علي حسن',
          wallets: { vodafone: '01001234567' },
          walletNames: { vodafone: 'محمد أحمد علي حسن' },
        },
      },
    );
    expect(pd.status).toBe(200);
    return { id: body.id, owner };
  }

  async function makeSubscriptionVendor(amountMonthly: number) {
    const owner = await freshUser();
    const { status, body } = await req('POST', '/vendors', owner.token, {
      nameAr: uniqName('مطعم اشتراك'),
      categoryId: restCat.id,
      city: 'ديرب نجم',
      area: 'ديرب نجم',
      lat: 30.75,
      lng: 31.45,
    });
    expect([200, 201]).toContain(status);
    const ap = await req('POST', `/vendors/${body.id}/approve`, admin, {
      ownerId: owner.id,
      amountMonthly,
      categoryId: restCat.id,
    });
    expect([200, 201]).toContain(ap.status);
    return { id: body.id, owner };
  }

  it('a paid commission lands in commissionPaid, never in subscription', async () => {
    const v = await makeCommissionVendor();
    const prod = await req('POST', `/vendors/${v.id}/products`, v.owner.token, {
      description: 'وصف منتج اختبار',
      nameAr: uniqName('منتج'),
      categoryId: restCat.id,
      price: 100,
      stock: 100000,
    });
    expect([200, 201]).toContain(prod.status);
    const order = await req('POST', '/orders', customer.token, {
      vendorId: v.id,
      items: [{ productId: prod.body.id, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'vodafone_cash',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(order.status);
    // Accrual now needs a confirmed-paid order (post-F32 rules).
    const rc = await req(
      'POST',
      `/orders/${order.body.id}/receipt`,
      customer.token,
      {
        method: 'vodafone_cash',
        receiptNumber: `RCPT-F32SUBS-${Date.now()}`,
        amount: Number(order.body.amountDueOnline ?? order.body.total),
      },
    );
    expect([200, 201]).toContain(rc.status);
    const conf = await req(
      'POST',
      `/orders/${order.body.id}/confirm-payment`,
      v.owner.token,
    );
    expect([200, 201]).toContain(conf.status);
    const detail = await get(`/subscriptions/vendor/${v.id}/commission`, admin);
    expect(detail.status).toBe(200);
    expect(Number(detail.body.owed)).toBeCloseTo(10, 2);
    const paid = await req(
      'POST',
      `/subscriptions/vendor/${v.id}/commission-cash-paid`,
      admin,
      {
        amount: 10,
        method: 'cash',
      },
    );
    expect([200, 201]).toContain(paid.status);

    // Vendor-scoped finance report: only this vendor's money.
    const rep = await get(
      `/finance/report?personType=vendor&personId=${v.id}`,
      admin,
    );
    expect(rep.status).toBe(200);
    expect(Number(rep.body.totals.subscription)).toBe(0);
    expect(Number(rep.body.totals.commissionSettled)).toBeCloseTo(10, 2);
    const commLines = rep.body.lines.filter((l) => l.status === 'عمولة مسددة');
    expect(commLines.length).toBeGreaterThanOrEqual(1);
    for (const l of commLines) {
      expect(l.kind).toBe('commission');
      expect(String(l.no)).toMatch(/^COM-/);
      expect(String(l.item)).toContain('عمولة مسددة');
      expect(String(l.item)).not.toContain('اشتراك شهري');
    }
    expect(rep.body.lines.some((l) => l.kind === 'subscription')).toBe(false);
    const row = rep.body.byVendor.find((r) => r.id === v.id) as ApiRow;
    expect(row).toBeTruthy();
    expect(Number(row.subscription)).toBe(0);
    expect(Number(row.commissionPaid)).toBeCloseTo(10, 2);
    // Money reconciliation: the byVendor columns sum to the header.
    expect(Number(rep.body.reconciliation.byVendorSubscription)).toBeCloseTo(
      Number(rep.body.totals.subscription),
      2,
    );
    expect(Number(rep.body.reconciliation.byVendorCommissionPaid)).toBeCloseTo(
      Number(rep.body.totals.commissionSettled),
      2,
    );

    // The ledger carries the same row under its own kind.
    const ledger = await get('/finance/ledger', admin);
    expect(ledger.status).toBe(200);
    const ledgerRows = (Array.isArray(ledger.body)
      ? ledger.body
      : (ledger.body.rows ?? ledger.body.items)) as unknown as ApiRow[];
    const crow = ledgerRows.find(
      (r) =>
        String(r.label || '').includes('عمولة مسددة') && r.vendorId === v.id,
    ) as ApiRow;
    expect(crow).toBeTruthy();
    expect(crow.kind).toBe('commission');
    expect(Number(crow.amount)).toBeCloseTo(10, 2);
  });

  it('a paid subscription still lands in subscription, not commissionPaid', async () => {
    const v = await makeSubscriptionVendor(500);
    const view = await get(`/subscriptions/vendor/${v.id}`, admin);
    expect(view.status).toBe(200);
    // vendorSubscriptionView spreads the raw subscription row at the
    // top level (its id is view.id); the no-row shape nests null under
    // `subscription` instead.
    const subId = view.body.subscription?.id ?? view.body.id;
    expect(subId).toBeTruthy();
    const paid = await req(
      'POST',
      `/subscriptions/${subId}/mark-cash-paid`,
      admin,
      {
        months: 1,
        method: 'cash',
      },
    );
    expect([200, 201]).toContain(paid.status);
    const rep = await get(
      `/finance/report?personType=vendor&personId=${v.id}`,
      admin,
    );
    expect(rep.status).toBe(200);
    expect(Number(rep.body.totals.subscription)).toBeCloseTo(500, 2);
    expect(Number(rep.body.totals.commissionSettled)).toBe(0);
    const subLines = rep.body.lines.filter((l) => l.kind === 'subscription');
    expect(subLines.length).toBeGreaterThanOrEqual(1);
    expect(subLines.some((l) => String(l.no).startsWith('SUB-'))).toBe(true);
    const row = rep.body.byVendor.find((r) => r.id === v.id) as ApiRow;
    expect(row).toBeTruthy();
    expect(Number(row.subscription)).toBeCloseTo(500, 2);
    expect(Number(row.commissionPaid)).toBe(0);
    expect(Number(rep.body.reconciliation.byVendorSubscription)).toBeCloseTo(
      500,
      2,
    );
  });
});
