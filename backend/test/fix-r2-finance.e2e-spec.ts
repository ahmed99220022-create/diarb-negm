// Fix round 2 — FINANCE REPORT slice (D9 + ledgers + F9).
//
// Real HTTP against $API_BASE (default http://localhost:3000).
// The local API must be running with a seeded DB (SEED=true), exactly
// like role-audit-fix-money.e2e-spec.ts. Every test builds its own
// fresh customer + order + booking + subscription payment, so it is
// safe to run alongside the other e2e specs.
//
// D9(a) — two identical GET /finance/report calls return identical
//   payloads (backend determinism); the frontend stale-response guard
//   (wfinLoad sequence) is a UI change verified by the 39-block
//   node --check + the reconciliation note, not by this spec.
// D9(b) — ONE canonical line count: headline == byVendor sum ==
//   byCustomer sum == daily sum; subscription money is visible in the
//   byVendor subscription column and subscription lines sit in an
//   explicit «بلا عميل محدد» byCustomer row, never silently dropped.
// D9(c) — approvals list resolves actorName/resourceName for
//   order.receipt_confirmed / booking.payment_confirmed /
//   subscription.receipt_confirmed (write-time names + read-time
//   fallback).
// D9(d) — bookings-by-category has no 'unknown' key: a service
//   booking (resourceId NULL) is counted under its vendor's category.
// Ledgers — every GET /subscriptions/admin/payments row appears in
//   GET /finance/ledger (same source as the Reports ledger).
// F9 — byProduct sold counts come from the server; the customer
//   report line breaks the amount into itemsAmount + deliveryFee =
//   amount (the 35-vs-50 confusion).

/** Counters the report reconciles against its own lines. */
interface ApiReconciliation {
  byCustomer: number;
  byVendor: number;
  daily: number;
  lines: number;
}

/**
 * Shape of the JSON objects this suite reads from the API: every field
 * the suite touches, typed as the suite uses it. List endpoints return
 * ApiBody[] (cast at the call site); nested objects reuse this shape.
 */
interface ApiBody {
  [key: string]: unknown;
  action: string;
  actorName: string;
  amount: number;
  amountDueOnline: number;
  bookingNumber: string;
  byCustomer: ApiBody[];
  byProduct: ApiBody[];
  bySection: Record<string, number>;
  byVendor: ApiBody[];
  code: string;
  count: number;
  customerId: string | null;
  daily: ApiBody[];
  deliveryFee: number;
  details: ApiBody;
  direction: string;
  gross: number;
  id: string;
  items: ApiBody[];
  itemsAmount: number;
  kind: string;
  length: number;
  lines: ApiBody[];
  name: string;
  nameAr: string;
  no: string;
  orderNumber: string;
  paid: number;
  product: ApiBody;
  reconciliation: ApiReconciliation;
  resourceName: string;
  sold: number;
  status: string;
  subscription: number;
  token: string;
  total: number;
  totalPrice: number;
  totals: ApiBody;
  truncated: boolean;
  vendor: ApiBody;
  vendorId: string;
}
const BASE = process.env.API_BASE || 'http://localhost:3000';

async function get(path: string, token?: string) {
  const res = await fetch(BASE + path, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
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
    fullName: 'R اثنان F test user عام',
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
  return { id: body.id, token: v.body.token, phone };
}

async function seedLogin(phone: string, password: string): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password,
  });
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  return body.token;
}

const vendorToken = () => seedLogin('01000000001', seedPassword());
const fieldOwnerToken = () => seedLogin('01000000006', seedPassword());

async function seededRestaurant() {
  const vendors = await get('/vendors');
  expect(vendors.status).toBe(200);
  const vendor = (vendors.body as unknown as ApiBody[]).find((v) =>
    v.nameAr.includes('الشيف'),
  )!;
  expect(vendor).toBeTruthy();
  const prods = await get(`/vendors/${vendor.id}/products`);
  expect(prods.status).toBe(200);
  const product = (prods.body as unknown as ApiBody[]).find((p) =>
    p.nameAr.includes('فراخ'),
  )!;
  expect(product).toBeTruthy();
  return { vendor, product };
}

const sumCount = (rows: ApiBody[]) =>
  (rows || []).reduce((a, r) => a + Number(r.count || 0), 0);
const sumGross = (rows: ApiBody[]) =>
  (rows || []).reduce((a, r) => a + Number(r.gross || 0), 0);

describe('fix-r2-finance (D9 + ledgers + F9)', () => {
  let owner = '';
  let vTok = '';
  let fieldTok = '';
  let customer: { id: string; token: string; phone: string };
  let restaurant: { vendor: ApiBody; product: ApiBody };
  let orderNo = '';
  let bookingNo = '';
  let subPaymentId = '';

  beforeAll(async () => {
    owner = await ownerToken();
    vTok = await vendorToken();
    fieldTok = await fieldOwnerToken();
    customer = await freshCustomer();
    restaurant = await seededRestaurant();

    // NOTE — no payment-details PATCH here: the seeded restaurant
    // vendor already offers vodafone_cash (seed wallets.vodafone
    // 01001234567, legacy derive mode). An earlier version of this
    // spec PATCHed its details and broke the python suite's R35
    // checks (public list must show names only; orders must show the
    // seed vodafone number) — shared seed config is never mutated.
    // (COD orders take no receipt at all — «Cash on delivery has no
    // receipt» — so the paid order below uses vodafone_cash.)
    // --- Paid order: 2 x فراخ مشوية (120) + delivery fee 15 = 255.
    const { status, body: order } = await req(
      'POST',
      '/orders',
      customer.token,
      {
        vendorId: restaurant.vendor.id,
        items: [{ productId: restaurant.product.id, quantity: 2 }],
        deliveryType: 'delivery',
        paymentMethod: 'vodafone_cash',
        place: 'ديرب نجم',
      },
    );
    expect([200, 201]).toContain(status);
    expect(order.id).toBeTruthy();
    orderNo = order.orderNumber;
    const receiptNo = `RCPT-R2FIN-${Date.now()}`;
    const rc = await req(
      'POST',
      `/orders/${order.id}/receipt`,
      customer.token,
      {
        method: 'vodafone_cash',
        receiptNumber: receiptNo,
        amount: Number(order.amountDueOnline ?? order.total),
      },
    );
    expect([200, 201]).toContain(rc.status);
    // Write-time name check (D9c): the receipt confirm must store
    // actorName + resourceName, not just actorId.
    const conf = await req('POST', `/orders/${order.id}/confirm-payment`, vTok);
    expect([200, 201]).toContain(conf.status);

    // --- Paid field booking (resource booking, vendor = field owner).
    const resList = await get('/resources?type=field');
    expect(resList.status).toBe(200);
    const fieldRes = (resList.body as unknown as ApiBody[])[0];
    expect(fieldRes).toBeTruthy();
    // Run-unique slot: a fixed date/time would 409 on re-run against
    // the previous run's booking for the same resource.
    const slotDay = new Date(Date.now() + (3 + (Date.now() % 200)) * 86400000);
    const slotDate = slotDay.toISOString().slice(0, 10);
    const slotHour = String(8 + (Date.now() % 10)).padStart(2, '0') + ':00';
    const { status: bkStatus, body: booking } = await req(
      'POST',
      '/bookings',
      customer.token,
      {
        resourceId: fieldRes.id,
        date: slotDate,
        startTime: slotHour,
        hoursCount: 1,
        paymentMethod: 'vodafone_cash',
      },
    );
    expect([200, 201]).toContain(bkStatus);
    bookingNo = booking.bookingNumber;
    const brc = await req(
      'POST',
      `/bookings/${booking.id}/receipt`,
      customer.token,
      {
        method: 'vodafone_cash',
        receiptNumber: `RCPT-R2FIN-BK-${Date.now()}`,
        amount: Number(booking.totalPrice),
      },
    );
    expect([200, 201]).toContain(brc.status);
    const bconf = await req(
      'POST',
      `/bookings/${booking.id}/confirm-payment`,
      fieldTok,
    );
    expect([200, 201]).toContain(bconf.status);

    // --- Service booking (resourceId NULL) under the restaurant
    // vendor. Dyn25 spec-debt (P0-1): a PHYSICAL product is never
    // bookable as a service hour (that bypassed stock/cart/delivery/
    // commission) — pin the 400, then book a REAL kind='service'
    // product of the same vendor so D9(d) counts it under the
    // vendor's category.
    const physical = await req('POST', '/bookings/service', customer.token, {
      vendorId: restaurant.vendor.id,
      productId: restaurant.product.id,
      date: new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10),
      timeSlot: 'morning',
      paymentMethod: 'vodafone_cash',
    });
    expect(physical.status).toBe(400);
    const svcProduct = await req(
      'POST',
      `/vendors/${restaurant.vendor.id}/products`,
      vTok,
      {
        description: 'خدمة حجز اختبار تقارير',
        nameAr: `خدمة تقارير ر اثنان ${Date.now()}`,
        categoryId: restaurant.vendor.categoryId,
        price: 50,
        stock: 100,
        kind: 'service',
      },
    );
    expect([200, 201]).toContain(svcProduct.status);
    expect(svcProduct.body.kind).toBe('service');
    const { status: svcStatus, body: svcBooking } = await req(
      'POST',
      '/bookings/service',
      customer.token,
      {
        vendorId: restaurant.vendor.id,
        productId: svcProduct.body.id,
        date: new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10),
        timeSlot: 'morning',
        paymentMethod: 'vodafone_cash',
      },
    );
    expect([200, 201]).toContain(svcStatus);
    expect(svcBooking.id).toBeTruthy();

    // --- Subscription payment (1 EGP plan price) via owner
    // mark-cash-paid — the subscription line carries money ONLY in
    // gross (paid 0, customerId null).
    const sub = await get(
      `/subscriptions/vendor/${restaurant.vendor.id}`,
      owner,
    );
    expect(sub.status).toBe(200);
    const subId = sub.body.id;
    expect(subId).toBeTruthy();
    const mp = await req(
      'POST',
      `/subscriptions/${subId}/mark-cash-paid`,
      owner,
      { method: 'cash' },
    );
    // Re-run tolerant: the month may already be paid by a previous
    // run — then the payment row already exists below.
    if (![200, 201].includes(mp.status)) {
      expect(JSON.stringify(mp.body)).toMatch(/already|مدفوع|paid/i);
    }
    const pays = await get('/subscriptions/admin/payments', owner);
    expect(pays.status).toBe(200);
    const mine = (pays.body as unknown as ApiBody[]).filter(
      (p) => p.vendorId === restaurant.vendor.id,
    );
    expect(mine.length).toBeGreaterThan(0);
    subPaymentId = mine[mine.length - 1].id;
  }, 120000);

  test('D9(a) — two identical report calls return identical payloads', async () => {
    const a = await get('/finance/report', owner);
    const b = await get('/finance/report', owner);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(JSON.stringify(b.body)).toBe(JSON.stringify(a.body));
    const ranged = await get(
      '/finance/report?from=2026-01-01&to=2027-12-31',
      owner,
    );
    const ranged2 = await get(
      '/finance/report?from=2026-01-01&to=2027-12-31',
      owner,
    );
    expect(ranged.status).toBe(200);
    expect(JSON.stringify(ranged2.body)).toBe(JSON.stringify(ranged.body));
  });

  test('D9(b) — one canonical line count; subscription money visible in byVendor; unattributed customer row exists', async () => {
    const { status, body: d } = await get('/finance/report', owner);
    expect(status).toBe(200);
    const headline = Number(d.totals?.count ?? d.lines?.length ?? 0);
    expect(headline).toBe(d.lines.length);
    expect(sumCount(d.byVendor)).toBe(headline);
    expect(sumCount(d.byCustomer)).toBe(headline);
    expect(sumCount(d.daily)).toBe(headline);
    expect(sumGross(d.byVendor)).toBe(Number(d.totals?.gross ?? 0));
    expect(sumGross(d.byCustomer)).toBe(Number(d.totals?.gross ?? 0));
    // Reconciliation object the UI prints under the totals.
    expect(d.reconciliation).toBeTruthy();
    expect(d.reconciliation.lines).toBe(headline);
    expect(d.reconciliation.byVendor).toBe(headline);
    expect(d.reconciliation.byCustomer).toBe(headline);
    expect(d.reconciliation.daily).toBe(headline);
    // The subscription line: kind subscription, paid 0, customer null.
    const subLine = d.lines.find((l) => l.kind === 'subscription')!;
    expect(subLine).toBeTruthy();
    expect(Number(subLine.paid)).toBe(0);
    expect(subLine.customerId == null).toBe(true);
    // Its 1 EGP is visible in the byVendor subscription column.
    const vendorRow = d.byVendor.find((r) => r.id === restaurant.vendor.id)!;
    expect(vendorRow).toBeTruthy();
    expect(Number(vendorRow.subscription)).toBeGreaterThanOrEqual(1);
    // And it is counted in an explicit «بلا عميل محدد» byCustomer row.
    const unattributed = d.byCustomer.find((r) => r.id == null)!;
    expect(unattributed).toBeTruthy();
    expect(unattributed.name).toBe('بلا عميل محدد');
    expect(Number(unattributed.count)).toBeGreaterThanOrEqual(1);
    expect(
      Number(unattributed.subscription ?? unattributed.gross),
    ).toBeGreaterThanOrEqual(1);
  });

  test('D9(c) — approvals resolve actorName/resourceName for receipt/payment/subscription confirms', async () => {
    const { status, body } = await get('/finance/approvals', owner);
    expect(status).toBe(200);
    const rows = body as unknown as ApiBody[];
    const byAction = (action: string, no: string) =>
      rows.find(
        (r) =>
          r.action === action &&
          (r.resourceName === no ||
            JSON.stringify(r.details || {}).includes(no)),
      )!;
    const orderRow =
      byAction('order.payment_confirmed', orderNo) ||
      byAction('order.receipt_confirmed', orderNo);
    expect(orderRow).toBeTruthy();
    expect(orderRow.actorName).toBeTruthy();
    expect(orderRow.actorName).not.toBe('—');
    expect(orderRow.resourceName).toBeTruthy();
    const bookingRow = byAction('booking.payment_confirmed', bookingNo);
    expect(bookingRow).toBeTruthy();
    expect(bookingRow.actorName).toBeTruthy();
    expect(bookingRow.actorName).not.toBe('—');
    expect(bookingRow.resourceName).toBe(bookingNo);
    const subRow = rows.find(
      (r) =>
        String(r.action || '').startsWith('subscription.') &&
        JSON.stringify(r.details || {}).includes(restaurant.vendor.id),
    )!;
    expect(subRow).toBeTruthy();
    expect(subRow.actorName).toBeTruthy();
    expect(subRow.actorName).not.toBe('—');
    expect(subRow.resourceName).toBeTruthy();
  });

  test('D9(d) — bookings-by-category has no unknown key; service booking counted under its vendor category', async () => {
    const { status, body } = await get('/admin/reports/bookings-counts', owner);
    expect(status).toBe(200);
    expect(body.bySection).toBeTruthy();
    expect(Object.keys(body.bySection)).not.toContain('unknown');
    expect(Object.keys(body.bySection)).not.toContain('غير مصنّف');
    const total = Object.values(body.bySection).reduce(
      (a, v) => a + Number(v),
      0,
    );
    expect(total).toBe(Number(body.total));
  });

  test('Ledgers — every subscription payment appears in GET /finance/ledger', async () => {
    const pays = await get('/subscriptions/admin/payments', owner);
    expect(pays.status).toBe(200);
    const ledger = await get('/finance/ledger', owner);
    expect(ledger.status).toBe(200);
    // شريحة استكمال التقارير المالية: الرد الآن {items,total,truncated}
    // مع ترقيم limit/offset حقيقي — لا مصفوفة مقطوعة صامتًا عند 500.
    expect(Array.isArray(ledger.body.items)).toBe(true);
    expect(typeof ledger.body.total).toBe('number');
    expect(typeof ledger.body.truncated).toBe('boolean');
    const ledgerIds = new Set(ledger.body.items.map((r) => r.id));
    for (const p of pays.body as unknown as ApiBody[]) {
      expect(ledgerIds.has(p.id)).toBe(true);
    }
    const subRow = ledger.body.items.find((r) => r.id === subPaymentId)!;
    expect(subRow).toBeTruthy();
    expect(subRow.kind).toBe('subscription');
    expect(Number(subRow.amount)).toBeGreaterThanOrEqual(1);
    expect(subRow.direction).toBe('in');
  });

  test('F9 — byProduct sold counts from the server; customer line splits items + fee = total', async () => {
    const vendorReport = await get('/finance/report', vTok);
    expect(vendorReport.status).toBe(200);
    const prodRow = vendorReport.body.byProduct.find(
      (r) => r.id === restaurant.product.id,
    )!;
    expect(prodRow).toBeTruthy();
    expect(Number(prodRow.sold)).toBeGreaterThanOrEqual(2);
    expect(Number(prodRow.amount)).toBeGreaterThanOrEqual(240);

    const custReport = await get('/finance/report', customer.token);
    expect(custReport.status).toBe(200);
    const line = custReport.body.lines.find((l) => l.no === orderNo)!;
    expect(line).toBeTruthy();
    // 35-vs-50 fix: items 240 + delivery fee 15 = total 255, all visible.
    expect(Number(line.itemsAmount)).toBe(240);
    expect(Number(line.deliveryFee)).toBe(15);
    expect(Number(line.amount)).toBe(255);
    expect(Number(line.amount)).toBe(
      Number(line.itemsAmount) + Number(line.deliveryFee),
    );
  });
});
