// R2-D101/D102 regression (round 2 money fix).
//
// D101: an admin PARTIAL refund must not cancel the order nor zero
// all commission — commission accrues on the NET collected amount
// (200 - 50 = 150 at 10% = 15) on every surface: commission detail
// (owed + per-order), finance report, admin revenue/bookings-counts
// (SQL), both CSVs, and the customer wallet. Repeated partials
// accumulate; a full refund zeroes commission and cancels an
// undelivered order. Delivered partials keep 'delivered'.
// D102: 10.05 at 10% = 1.01 (decimal half-up) on API = SQL = CSV.
//
// Real HTTP against $API_BASE with a seeded DB, like the other
// e2e specs. Every test builds its own vendor/customer so totals
// are isolated.
import { lettersOnlyName } from './letters-name';

/**
 * Shape of the JSON objects this suite reads from the API: every field
 * the suite touches, typed as the suite uses it. List endpoints return
 * ApiBody[] (cast at the call site); nested objects reuse this shape.
 */
interface ApiBody {
  [key: string]: unknown;
  amountDueOnline: number;
  balance: number;
  byVendor: ApiBody[];
  catId: string;
  code: string;
  commission: number;
  commissions: number;
  id: string;
  orderId: string;
  orders: ApiBody[];
  owed: number;
  paid: number;
  paymentStatus: string;
  phone: string;
  refundAmount: number;
  refunded: number;
  refunds: number;
  rows: ApiBody[];
  slug: string;
  status: string;
  token: string;
  total: number;
  totalBalance: number;
  totals: ApiBody;
  vendorId: string;
}
const BASE = process.env.API_BASE || 'http://localhost:3000';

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
  const text = await res.text();
  let body = {} as ApiBody;
  try {
    body = JSON.parse(text) as ApiBody;
  } catch {
    body = text as unknown as ApiBody;
  }
  return { status: res.status, body, text };
}

let seq = 0;
const uniqPhone = () => `011${String(Date.now()).slice(-7)}${seq++ % 10}`;

async function freshUser(name: string) {
  name = lettersOnlyName(name); // R61 letters-only fixture name
  const phone = uniqPhone();
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: `${name} اختبار جولة ثانية مال`,
  });
  expect(status).toBe(201);
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: body.code,
  });
  expect([200, 201]).toContain(v.status);
  return { id: body.id, token: v.body.token, phone };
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

async function login(phone: string): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password: 'TestPass2026!',
  });
  expect([200, 201]).toContain(status);
  return body.token;
}

/** Commission-only vendor at 10%, active, instapay enabled. */
async function makeVendor(admin: string) {
  const cats = await req('GET', '/categories');
  const cat = (cats.body as unknown as ApiBody[]).find(
    (c) => c.slug === 'restaurants',
  )!;
  expect(cat).toBeTruthy();
  const owner = await freshUser('R2FIX مالك نشاط');
  const v = await req('POST', '/vendors', owner.token, {
    nameAr: `R2FIX نشاط ${uniqPhone()}`,
    categoryId: cat.id,
    city: 'ديرب نجم',
    area: 'وسط البلد',
    lat: 30.751545,
    lng: 31.457491,
  });
  expect([200, 201]).toContain(v.status);
  const vendorId = v.body.id;
  const ap = await req('POST', `/vendors/${vendorId}/approve`, admin, {
    ownerId: owner.id,
    categoryId: cat.id,
    revenueModel: 'commission',
    commissionPercent: 10,
  });
  expect([200, 201]).toContain(ap.status);
  const ownerToken = await login(owner.phone);
  const agree = await req(
    'POST',
    `/subscriptions/vendor/${vendorId}/agree-terms`,
    ownerToken,
    {},
  );
  expect([200, 201]).toContain(agree.status);
  const pd = await req(
    'PATCH',
    `/vendors/${vendorId}/payment-details`,
    ownerToken,
    {
      paymentDetails: {
        instapay: 'r2fix@instapay',
        instapayName: 'تاجر اختبار',
      },
      enabledPaymentMethods: ['instapay', 'cash_on_delivery'],
    },
  );
  expect([200, 201]).toContain(pd.status);
  return { vendorId, ownerToken, catId: cat.id };
}

async function makePaidOrder(
  vendor: { vendorId: string; ownerToken: string; catId: string },
  customerToken: string,
  price: number,
) {
  const p = await req(
    'POST',
    `/vendors/${vendor.vendorId}/products`,
    vendor.ownerToken,
    {
      nameAr: `R2FIX منتج ${uniqPhone()}`,
      description: 'وصف منتج اختبار',
      categoryId: vendor.catId,
      price,
      stock: 1000,
      quantityType: 'open',
    },
  );
  expect([200, 201]).toContain(p.status);
  const o = await req('POST', '/orders', customerToken, {
    vendorId: vendor.vendorId,
    items: [{ productId: p.body.id, quantity: 1 }],
    deliveryType: 'pickup',
    paymentMethod: 'instapay',
    place: 'ديرب نجم',
  });
  expect([200, 201]).toContain(o.status);
  const order = o.body;
  expect(Number(order.total)).toBe(price);
  const r = await req('POST', `/orders/${order.id}/receipt`, customerToken, {
    method: 'instapay',
    receiptNumber: `R2FIX-${order.id.slice(0, 8)}-${uniqPhone()}`,
    amount: Number(order.amountDueOnline ?? order.total),
  });
  expect([200, 201]).toContain(r.status);
  const c = await req(
    'POST',
    `/orders/${order.id}/confirm-payment`,
    vendor.ownerToken,
    {},
  );
  expect([200, 201]).toContain(c.status);
  return order;
}

async function commissionDetail(admin: string, vendorId: string) {
  const { status, body } = await req(
    'GET',
    `/subscriptions/vendor/${vendorId}/commission`,
    admin,
  );
  expect(status).toBe(200);
  return body;
}

async function financeTotals(admin: string, vendorId: string) {
  const q = `from=2020-01-01&to=2099-12-31&personType=vendor&personId=${vendorId}`;
  const { status, body } = await req('GET', `/finance/report?${q}`, admin);
  expect(status).toBe(200);
  return body.totals;
}

async function walletBalance(customerToken: string) {
  const { status, body } = await req('GET', '/wallet/mine', customerToken);
  expect(status).toBe(200);
  return Number(body.totalBalance ?? body.balance ?? 0);
}

describe('R2-D101/D102 partial refund + decimal rounding', () => {
  it('undelivered partial 50/200: order alive, commission 15 on every surface', async () => {
    const admin = await ownerToken();
    const vendor = await makeVendor(admin);
    const customer = await freshUser('R2FIX عميل');
    const order = await makePaidOrder(vendor, customer.token, 200);
    expect((await commissionDetail(admin, vendor.vendorId)).owed).toBe(20);

    const rf = await req('POST', `/orders/${order.id}/refund`, admin, {
      amount: 50,
      reason: 'R2FIX جزئي',
      idempotencyKey: `r2fix-a-${order.id}`,
    });
    expect([200, 201]).toContain(rf.status);
    // Not cancelled, still paid, cumulative refund visible.
    expect(rf.body.status).not.toBe('cancelled');
    expect(rf.body.paymentStatus).toBe('paid');
    expect(Number(rf.body.refundAmount)).toBe(50);

    const detail = await commissionDetail(admin, vendor.vendorId);
    expect(detail.owed).toBe(15);
    expect(
      detail.orders.find((x: ApiBody) => x.orderId === order.id)?.commission,
    ).toBe(15);

    const totals = await financeTotals(admin, vendor.vendorId);
    expect(totals.paid).toBe(200);
    expect(totals.refunded).toBe(50);
    expect(totals.commission).toBe(15);

    const rev = await req(
      'GET',
      `/admin/reports/revenue?vendorId=${vendor.vendorId}`,
      admin,
    );
    expect(rev.status).toBe(200);
    const revRow = (rev.body.byVendor ?? []).find(
      (x: ApiBody) => x.vendorId === vendor.vendorId,
    )!;
    expect(revRow?.commissions).toBe(15);
    expect(revRow?.refunds).toBe(50);

    const counts = await req(
      'GET',
      `/admin/reports/bookings-counts?vendorId=${vendor.vendorId}`,
      admin,
    );
    expect(counts.status).toBe(200);
    const countRow = (counts.body.rows ?? []).find(
      (x: ApiBody) => x.vendorId === vendor.vendorId,
    )!;
    expect(countRow?.commissions).toBe(15);
    expect(countRow?.refunds).toBe(50);

    const q = `from=2020-01-01&to=2099-12-31&personType=vendor&personId=${vendor.vendorId}`;
    const csv = await req('GET', `/finance/export/report.csv?${q}`, admin);
    expect(csv.status).toBe(200);
    expect(csv.text).toContain('عمولة مستحقة,15.00');

    expect(await walletBalance(customer.token)).toBe(50);
  }, 60000);

  it('repeated partials accumulate, replay is idempotent, full zeroes + cancels', async () => {
    const admin = await ownerToken();
    const vendor = await makeVendor(admin);
    const customer = await freshUser('R2FIX عميل');
    const order = await makePaidOrder(vendor, customer.token, 200);

    const rf1 = await req('POST', `/orders/${order.id}/refund`, admin, {
      amount: 50,
      reason: 'R2FIX استرداد اختبار',
      idempotencyKey: `r2fix-b1-${order.id}`,
    });
    expect([200, 201]).toContain(rf1.status);
    const rf2 = await req('POST', `/orders/${order.id}/refund`, admin, {
      amount: 50,
      reason: 'R2FIX استرداد اختبار',
      idempotencyKey: `r2fix-b2-${order.id}`,
    });
    expect([200, 201]).toContain(rf2.status);
    expect(rf2.body.status).not.toBe('cancelled');
    expect(Number(rf2.body.refundAmount)).toBe(100);
    expect((await commissionDetail(admin, vendor.vendorId)).owed).toBe(10);
    expect(await walletBalance(customer.token)).toBe(100);

    // Replay of the second key: no second credit, no commission move.
    const replay = await req('POST', `/orders/${order.id}/refund`, admin, {
      amount: 50,
      reason: 'R2FIX استرداد اختبار',
      idempotencyKey: `r2fix-b2-${order.id}`,
    });
    expect([200, 201]).toContain(replay.status);
    expect((await commissionDetail(admin, vendor.vendorId)).owed).toBe(10);
    expect(await walletBalance(customer.token)).toBe(100);

    // Over the remaining refundable total: rejected, nothing moves.
    const over = await req('POST', `/orders/${order.id}/refund`, admin, {
      amount: 101,
      reason: 'R2FIX فوق الباقي',
    });
    expect(over.status).toBeGreaterThanOrEqual(400);
    expect((await commissionDetail(admin, vendor.vendorId)).owed).toBe(10);

    // Final partial reaching the total = full refund: zeroes + cancels.
    const rf3 = await req('POST', `/orders/${order.id}/refund`, admin, {
      amount: 100,
      reason: 'R2FIX استرداد اختبار',
      idempotencyKey: `r2fix-b3-${order.id}`,
    });
    expect([200, 201]).toContain(rf3.status);
    expect(rf3.body.status).toBe('cancelled');
    expect(rf3.body.paymentStatus).toBe('refunded');
    expect(Number(rf3.body.refundAmount)).toBe(200);
    expect((await commissionDetail(admin, vendor.vendorId)).owed).toBe(0);
    const totals = await financeTotals(admin, vendor.vendorId);
    expect(totals.commission).toBe(0);
    expect(totals.refunded).toBe(200);
    expect(await walletBalance(customer.token)).toBe(200);
  }, 60000);

  it('delivered partial 50/200: stays delivered, commission 15; full zeroes', async () => {
    const admin = await ownerToken();
    const vendor = await makeVendor(admin);
    const customer = await freshUser('R2FIX عميل');
    const order = await makePaidOrder(vendor, customer.token, 200);
    const del = await req(
      'PATCH',
      `/orders/${order.id}/status`,
      vendor.ownerToken,
      { status: 'delivered' },
    );
    expect([200, 201]).toContain(del.status);

    const rf = await req('POST', `/orders/${order.id}/refund`, admin, {
      amount: 50,
      reason: 'R2FIX استرداد اختبار',
      idempotencyKey: `r2fix-c1-${order.id}`,
    });
    expect([200, 201]).toContain(rf.status);
    expect(rf.body.status).toBe('delivered');
    expect(rf.body.paymentStatus).toBe('paid');
    expect((await commissionDetail(admin, vendor.vendorId)).owed).toBe(15);
    expect(await walletBalance(customer.token)).toBe(50);

    const full = await req('POST', `/orders/${order.id}/refund`, admin, {
      reason: 'R2FIX استرداد اختبار',
      idempotencyKey: `r2fix-c2-${order.id}`,
    });
    expect([200, 201]).toContain(full.status);
    expect(full.body.status).toBe('delivered');
    expect(full.body.paymentStatus).toBe('refunded');
    expect(Number(full.body.refundAmount)).toBe(200);
    expect((await commissionDetail(admin, vendor.vendorId)).owed).toBe(0);
    expect(await walletBalance(customer.token)).toBe(200);
  }, 60000);

  it('D102: 10.05 at 10% = 1.01 on API, SQL report and CSV', async () => {
    const admin = await ownerToken();
    const vendor = await makeVendor(admin);
    const customer = await freshUser('R2FIX عميل');
    const order = await makePaidOrder(vendor, customer.token, 10.05);

    const detail = await commissionDetail(admin, vendor.vendorId);
    expect(detail.owed).toBe(1.01);
    expect(
      detail.orders.find((x: ApiBody) => x.orderId === order.id)?.commission,
    ).toBe(1.01);
    expect((await financeTotals(admin, vendor.vendorId)).commission).toBe(1.01);

    const rev = await req(
      'GET',
      `/admin/reports/revenue?vendorId=${vendor.vendorId}`,
      admin,
    );
    const revRow = (rev.body.byVendor ?? []).find(
      (x: ApiBody) => x.vendorId === vendor.vendorId,
    )!;
    expect(revRow?.commissions).toBe(1.01);

    const q = `from=2020-01-01&to=2099-12-31&personType=vendor&personId=${vendor.vendorId}`;
    const csv = await req('GET', `/finance/export/report.csv?${q}`, admin);
    expect(csv.text).toContain('عمولة مستحقة,1.01');
  }, 60000);
});
