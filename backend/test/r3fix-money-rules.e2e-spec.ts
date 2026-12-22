// R3-F2 regression (round 3 money/business rules) — real HTTP against
// $API_BASE with a seeded DB, like the other e2e specs. SQL matching
// runs when E2E_DB_PORT is set (the throwaway PG of the run).
// D202 change-fees one component keeps the other; explicit 0 zeroes.
// D203 COD delivered refund partial+full, commission on net, wallet.
// D206 deposit 500 on total 300 capped (due online = 300, receipt 500
// rejected, 300 confirms, commission on 300).
// D201 quantity 100000000 -> Arabic 400, no order; total overflow 400.
// D401 service booking past date -> Arabic 400; future accepted.
// D133 suspended vendor activation powersOn=false/blocked=true.
import { lettersOnlyName } from './letters-name';

// Typed view of the JSON this spec reads back from the API: every
// field the assertions below touch, with the type they rely on.
type ApiBody = {
  [key: string]: unknown;
  Client: string;
  amountDueOnline: number;
  amountMonthly: number;
  approved_refunds: number;
  balance: number;
  blocked: boolean;
  body: ApiBody;
  catId: string;
  code: string;
  commission: number;
  commissionPercent: number;
  depositAmount: number;
  id: string;
  items: ApiBody[];
  length: number;
  orderId: string;
  orders: ApiBody[];
  owed: number;
  ownerToken: string;
  paidAmount: number;
  paymentStatus: string;
  pendingTerms: ApiBody;
  phone: string;
  powersOn: boolean;
  refundAmount: number;
  refunded: number;
  rows: ApiBody[];
  slug: string;
  status: string;
  token: string;
  totalBalance: number;
  totalPrice: number;
  totals: ApiBody;
  vendorDepositAmount: number;
  vendorId: string;
  vendorStatus: string;
  wallet_sum: number;
};

// find() can miss: fail loudly here instead of dereferencing undefined
// later (the specs assert these rows exist right after looking them up).
const must = <T>(value: T | undefined, label = 'expected row'): T => {
  if (value === undefined) throw new Error(`missing ${label}`);
  return value;
};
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
const cairoToday = () =>
  new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' });
const addDays = (d: string, n: number) => {
  const dt = new Date(`${d}T12:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + n);
  return dt.toISOString().slice(0, 10);
};

async function freshUser(name: string) {
  name = lettersOnlyName(name); // R61 letters-only fixture name
  const phone = uniqPhone();
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: `${name} اختبار جولة ثالثة مال`,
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

async function catId(slug: string): Promise<string> {
  const cats = await req('GET', '/categories');
  const cat = must(
    (cats.body as unknown as ApiBody[]).find((c) => c.slug === slug),
    'cat',
  );
  expect(cat).toBeTruthy();
  return cat.id;
}

/** Vendor approved with the given terms; agree-terms applied, and a
 *  subscription (when > 0) paid via cash receipt + owner confirm. */
async function makeVendor(
  admin: string,
  slug: string,
  terms: Record<string, unknown>,
  extra: Record<string, unknown> = {},
) {
  const categoryId = await catId(slug);
  const owner = await freshUser('R3FIX مالك نشاط');
  const v = await req('POST', '/vendors', owner.token, {
    nameAr: `R3FIX نشاط ${uniqPhone()}`,
    categoryId,
    city: 'ديرب نجم',
    area: 'وسط البلد',
    lat: 30.751545,
    lng: 31.457491,
    ...extra,
  });
  expect([200, 201]).toContain(v.status);
  const vendorId = v.body.id;
  const ap = await req('POST', `/vendors/${vendorId}/approve`, admin, {
    ownerId: owner.id,
    categoryId,
    ...terms,
  });
  expect([200, 201]).toContain(ap.status);
  const token = await login(owner.phone);
  const agree = await req(
    'POST',
    `/subscriptions/vendor/${vendorId}/agree-terms`,
    token,
    {},
  );
  // Zero/zero terms activate immediately at approval — agree is 409.
  expect([200, 201, 409]).toContain(agree.status);
  const amount = Number(terms.amountMonthly ?? 0);
  if (amount > 0) {
    const r = await req(
      'POST',
      `/subscriptions/vendor/${vendorId}/submit-receipt`,
      token,
      {
        method: 'cash',
        amount,
      },
    );
    expect([200, 201]).toContain(r.status);
    const c = await req(
      'POST',
      `/subscriptions/receipts/${r.body.id}/confirm`,
      admin,
      { reason: 'تحقق' },
    );
    expect([200, 201]).toContain(c.status);
  }
  const pd = await req('PATCH', `/vendors/${vendorId}/payment-details`, token, {
    paymentDetails: { instapay: 'r3fix@instapay', instapayName: 'تاجر اختبار' },
    enabledPaymentMethods: ['instapay', 'cash_on_delivery'],
  });
  expect([200, 201]).toContain(pd.status);
  return { vendorId, ownerToken: token, catId: categoryId };
}

// pg ships no types in this repo; this is the slice of its client API
// the spec actually uses.
type PgClient = {
  connect(): Promise<void>;
  end(): Promise<void>;
  query<T = Record<string, unknown>>(
    text: string,
    params?: unknown[],
  ): Promise<{ rows: T[]; rowCount: number | null }>;
};
type PgClientCtor = new (config: {
  connectionString?: string;
  host?: string;
  port?: number;
  user?: string;
  database?: string;
}) => PgClient;

async function sqlOne(
  query: string,
  params: unknown[],
): Promise<ApiBody | null> {
  if (!process.env.E2E_DB_PORT) return null;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { Client } = require('pg') as { Client: PgClientCtor };
  const client = new Client({
    host: process.env.E2E_DB_HOST || '127.0.0.1',
    port: Number(process.env.E2E_DB_PORT),
    user: process.env.E2E_DB_USER || 'diarbnegm',
    database: process.env.E2E_DB_NAME || 'diarbnegm',
  });
  await client.connect();
  try {
    const r = await client.query<ApiBody>(query, params);
    return r.rows[0] ?? null;
  } finally {
    await client.end();
  }
}

describe('R3-F2 money/business rules', () => {
  it('D202: change-fees one component keeps the other; explicit 0 zeroes', async () => {
    const admin = await ownerToken();
    const vendor = await makeVendor(admin, 'restaurants', {
      revenueModel: 'both',
      amountMonthly: 400,
      commissionPercent: 10,
    });
    const eff = addDays(cairoToday(), 10);

    const ch1 = await req(
      'POST',
      `/subscriptions/vendor/${vendor.vendorId}/change-fees`,
      admin,
      {
        commissionPercent: 20,
        effectiveDate: eff,
      },
    );
    expect([200, 201]).toContain(ch1.status);
    expect(ch1.body.pendingTerms.amountMonthly).toBe(400);
    expect(ch1.body.pendingTerms.commissionPercent).toBe(20);

    // Second partial change bases on the pending terms (400/20).
    const ch2 = await req(
      'POST',
      `/subscriptions/vendor/${vendor.vendorId}/change-fees`,
      admin,
      {
        amountMonthly: 500,
        effectiveDate: eff,
      },
    );
    expect([200, 201]).toContain(ch2.status);
    expect(ch2.body.pendingTerms.amountMonthly).toBe(500);
    expect(ch2.body.pendingTerms.commissionPercent).toBe(20);

    // Explicit zero is the only way to zero a component.
    const ch3 = await req(
      'POST',
      `/subscriptions/vendor/${vendor.vendorId}/change-fees`,
      admin,
      {
        commissionPercent: 0,
        effectiveDate: eff,
      },
    );
    expect(ch3.body.pendingTerms.amountMonthly).toBe(500);
    expect(ch3.body.pendingTerms.commissionPercent).toBe(0);

    // Past effective date still rejected, pending terms untouched.
    const past = await req(
      'POST',
      `/subscriptions/vendor/${vendor.vendorId}/change-fees`,
      admin,
      {
        amountMonthly: 999,
        effectiveDate: '2020-01-01',
      },
    );
    expect(past.status).toBe(400);
    const act = await req(
      'GET',
      `/subscriptions/vendor/${vendor.vendorId}/activation`,
      admin,
    );
    expect(act.body.pendingTerms.amountMonthly).toBe(500);

    const row = await sqlOne('SELECT "pendingTerms" FROM vendors WHERE id=$1', [
      vendor.vendorId,
    ]);
    if (row) {
      expect(Number(row.pendingTerms.amountMonthly)).toBe(500);
      expect(Number(row.pendingTerms.commissionPercent)).toBe(0);
    }
  }, 60000);

  it('D203: COD delivered refund partial+full, commission on net, wallet, API=SQL=CSV', async () => {
    const admin = await ownerToken();
    const vendor = await makeVendor(admin, 'restaurants', {
      revenueModel: 'commission',
      commissionPercent: 10,
    });
    const customer = await freshUser('R3FIX عميل');
    const p = await req(
      'POST',
      `/vendors/${vendor.vendorId}/products`,
      vendor.ownerToken,
      {
        nameAr: `R3FIX منتج ${uniqPhone()}`,
        description: 'وصف منتج اختبار',
        categoryId: vendor.catId,
        price: 150,
        stock: 100,
        quantityType: 'open',
      },
    );
    expect([200, 201]).toContain(p.status);
    const o = await req('POST', '/orders', customer.token, {
      vendorId: vendor.vendorId,
      items: [{ productId: p.body.id, quantity: 1 }],
      deliveryType: 'pickup',
      paymentMethod: 'cash_on_delivery',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(o.status);
    const orderId = o.body.id;

    // Before delivery: no commission, no refund.
    const owed0 = await req(
      'GET',
      `/subscriptions/vendor/${vendor.vendorId}/commission`,
      admin,
    );
    expect(owed0.body.owed).toBe(0);
    const early = await req('POST', `/orders/${orderId}/refund`, admin, {
      amount: 50,
      reason: 'R3FIX استرداد مبكر قبل التسليم',
    });
    expect(early.status).toBe(400);
    expect(JSON.stringify(early.body)).toContain('اتسلّمش');

    // Order-sequence audit 2026-12-14: new -> delivered is refused;
    // confirm first (confirmed -> delivered pickup skip stays legal).
    const conf = await req(
      'PATCH',
      `/orders/${orderId}/status`,
      vendor.ownerToken,
      { status: 'confirmed' },
    );
    expect([200, 201]).toContain(conf.status);
    const del = await req(
      'PATCH',
      `/orders/${orderId}/status`,
      vendor.ownerToken,
      { status: 'delivered' },
    );
    expect([200, 201]).toContain(del.status);
    const owed1 = await req(
      'GET',
      `/subscriptions/vendor/${vendor.vendorId}/commission`,
      admin,
    );
    expect(owed1.body.owed).toBe(15);

    // Partial 50: wallet +50, commission on net 100 = 10, still
    // delivered + pending_cod (cash collected, not online-paid).
    const rf = await req('POST', `/orders/${orderId}/refund`, admin, {
      amount: 50,
      reason: 'R3FIX COD جزئي',
      idempotencyKey: `r3fix-cod1-${orderId}`,
    });
    expect([200, 201]).toContain(rf.status);
    expect(rf.body.status).toBe('delivered');
    expect(rf.body.paymentStatus).toBe('pending_cod');
    expect(Number(rf.body.refundAmount)).toBe(50);
    const owed2 = await req(
      'GET',
      `/subscriptions/vendor/${vendor.vendorId}/commission`,
      admin,
    );
    expect(owed2.body.owed).toBe(10);
    expect(
      must(owed2.body.orders.find((x: ApiBody) => x.orderId === orderId))
        ?.commission,
    ).toBe(10);
    const wallet = await req('GET', '/wallet/mine', customer.token);
    expect(Number(wallet.body.totalBalance ?? wallet.body.balance)).toBe(50);

    const q = `from=2020-01-01&to=2099-12-31&personType=vendor&personId=${vendor.vendorId}`;
    const fin = await req('GET', `/finance/report?${q}`, admin);
    expect(fin.body.totals.commission).toBe(10);
    expect(fin.body.totals.refunded).toBe(50);
    const csv = await req('GET', `/finance/export/report.csv?${q}`, admin);
    expect(csv.text).toContain('عمولة مستحقة,10.00');

    const row = await sqlOne(
      `SELECT o.status, o."paymentStatus", o."refundAmount",
              (SELECT COALESCE(SUM(amount),0) FROM refund_requests
                WHERE "orderId"=o.id::text AND status IN ('approved','settled_wallet','settled_cash','settled_customer','cash_pending_admin','disputed')) AS approved_refunds,
              (SELECT COALESCE(SUM(amount),0) FROM wallet_ledger
                WHERE "userId"=o."userId"::text AND "vendorId"=o."vendorId"::text) AS wallet_sum
         FROM orders o WHERE o.id=$1`,
      [orderId],
    );
    if (row) {
      expect(row.status).toBe('delivered');
      expect(row.paymentStatus).toBe('pending_cod');
      expect(Number(row.refundAmount)).toBe(50);
      expect(Number(row.approved_refunds)).toBe(50);
      expect(Number(row.wallet_sum)).toBe(50);
    }

    // Remaining 100 = full: commission 0, wallet 150, refunded.
    const full = await req('POST', `/orders/${orderId}/refund`, admin, {
      amount: 100,
      reason: 'R3FIX COD كامل',
      idempotencyKey: `r3fix-cod2-${orderId}`,
    });
    expect([200, 201]).toContain(full.status);
    expect(full.body.status).toBe('delivered');
    expect(full.body.paymentStatus).toBe('refunded');
    const owed3 = await req(
      'GET',
      `/subscriptions/vendor/${vendor.vendorId}/commission`,
      admin,
    );
    expect(owed3.body.owed).toBe(0);
    const wallet2 = await req('GET', '/wallet/mine', customer.token);
    expect(Number(wallet2.body.totalBalance ?? wallet2.body.balance)).toBe(150);
  }, 60000);

  it('D206: deposit 500 on total 300 capped — due online 300, receipt 500 rejected', async () => {
    const admin = await ownerToken();
    const vendor = await makeVendor(
      admin,
      'cars',
      {
        revenueModel: 'commission',
        commissionPercent: 10,
      },
      { carsKind: 'rental' },
    );
    const pd = await req(
      'PATCH',
      `/vendors/${vendor.vendorId}/payment-details`,
      vendor.ownerToken,
      {
        paymentDetails: {
          instapay: 'r3fix@instapay',
          instapayName: 'تاجر اختبار',
        },
        enabledPaymentMethods: ['instapay'],
        paymentMode: 'split_cash',
        depositAmount: 500,
      },
    );
    expect([200, 201]).toContain(pd.status);
    const res = await req(
      'POST',
      `/resources/vendor/${vendor.vendorId}`,
      vendor.ownerToken,
      {
        categoryId: vendor.catId,
        type: 'rental',
        nameAr: `R3FIX سيارة ${uniqPhone()}`,
        pricePerUnit: 300,
        workingHours: { from: '09:00', to: '21:00', slotMinutes: 60 },
      },
    );
    expect([200, 201]).toContain(res.status);
    const customer = await freshUser('R3FIX عميل حجز');
    const bk = await req('POST', '/bookings', customer.token, {
      resourceId: res.body.id,
      date: addDays(cairoToday(), 45),
      startTime: '10:00',
      hoursCount: 1,
      paymentMethod: 'instapay',
    });
    expect([200, 201]).toContain(bk.status);
    expect(Number(bk.body.totalPrice)).toBe(300);
    expect(Number(bk.body.amountDueOnline)).toBe(300);
    expect(Number(bk.body.depositAmount)).toBe(300);
    expect(Number(bk.body.vendorDepositAmount)).toBe(300);

    const over = await req(
      'POST',
      `/bookings/${bk.body.id}/receipt`,
      customer.token,
      {
        method: 'instapay',
        receiptNumber: `R3FIX-DEP-${uniqPhone()}`,
        amount: 500,
      },
    );
    expect(over.status).toBe(400);
    const ok = await req(
      'POST',
      `/bookings/${bk.body.id}/receipt`,
      customer.token,
      {
        method: 'instapay',
        receiptNumber: `R3FIX-DEP-${uniqPhone()}`,
        amount: 300,
      },
    );
    expect([200, 201]).toContain(ok.status);
    const conf = await req(
      'POST',
      `/bookings/${bk.body.id}/confirm-receipt`,
      vendor.ownerToken,
      {},
    );
    expect([200, 201]).toContain(conf.status);
    expect(Number(conf.body.paidAmount)).toBe(300);
    const owed = await req(
      'GET',
      `/subscriptions/vendor/${vendor.vendorId}/commission`,
      admin,
    );
    expect(owed.body.owed).toBe(30);
    const row = await sqlOne(
      'SELECT "vendorDepositAmount", "totalPrice", "paidAmount" FROM bookings WHERE id=$1',
      [bk.body.id],
    );
    if (row) {
      expect(Number(row.vendorDepositAmount)).toBe(300);
      expect(Number(row.paidAmount)).toBe(300);
    }
  }, 60000);

  it('D201: quantity 100000000 Arabic 400 no order; huge total 400', async () => {
    const admin = await ownerToken();
    const vendor = await makeVendor(admin, 'restaurants', {
      revenueModel: 'commission',
      commissionPercent: 10,
    });
    const customer = await freshUser('R3FIX عميل كمية');
    const p = await req(
      'POST',
      `/vendors/${vendor.vendorId}/products`,
      vendor.ownerToken,
      {
        nameAr: `R3FIX منتج ${uniqPhone()}`,
        description: 'وصف منتج اختبار',
        categoryId: vendor.catId,
        price: 10,
        stock: 100,
        quantityType: 'open',
      },
    );
    expect([200, 201]).toContain(p.status);
    const bad = await req('POST', '/orders', customer.token, {
      vendorId: vendor.vendorId,
      items: [{ productId: p.body.id, quantity: 100000000 }],
      deliveryType: 'pickup',
      paymentMethod: 'cash_on_delivery',
      place: 'ديرب نجم',
    });
    expect(bad.status).toBe(400);
    expect(JSON.stringify(bad.body)).toContain('كمية');
    // Within quantity cap but total beyond numeric(10,2): 400 not 500.
    const big = await req(
      'POST',
      `/vendors/${vendor.vendorId}/products`,
      vendor.ownerToken,
      {
        nameAr: `R3FIX غالي ${uniqPhone()}`,
        description: 'وصف منتج اختبار',
        categoryId: vendor.catId,
        price: 999999,
        stock: 100,
        quantityType: 'open',
      },
    );
    expect([200, 201]).toContain(big.status);
    const over = await req('POST', '/orders', customer.token, {
      vendorId: vendor.vendorId,
      items: [{ productId: big.body.id, quantity: 1000 }],
      deliveryType: 'pickup',
      paymentMethod: 'cash_on_delivery',
      place: 'ديرب نجم',
    });
    expect(over.status).toBe(400);
    const mine = await req('GET', '/orders/mine', customer.token);
    const rows = Array.isArray(mine.body)
      ? mine.body
      : (mine.body.items ?? mine.body.orders ?? []);
    expect(rows.length).toBe(0);
  }, 60000);

  it('D401: service booking past date Arabic 400; future accepted', async () => {
    const admin = await ownerToken();
    const vendor = await makeVendor(admin, 'home-services', {
      amountMonthly: 0,
      commissionPercent: 0,
    });
    const svc = await req(
      'POST',
      `/vendors/${vendor.vendorId}/products`,
      vendor.ownerToken,
      {
        nameAr: `R3FIX سباكة ${uniqPhone()}`,
        description: 'خدمة سباكة اختبار',
        categoryId: vendor.catId,
        price: 350,
        stock: 0,
        quantityType: 'open',
        kind: 'service',
      },
    );
    expect([200, 201]).toContain(svc.status);
    const customer = await freshUser('R3FIX عميل خدمة');
    for (const date of [addDays(cairoToday(), -1), '2020-01-01']) {
      const bad = await req('POST', '/bookings/service', customer.token, {
        vendorId: vendor.vendorId,
        productId: svc.body.id,
        date,
        timeSlot: 'morning',
        paymentMethod: 'instapay',
      });
      expect(bad.status).toBe(400);
      expect(JSON.stringify(bad.body)).toContain('فات');
    }
    const ok = await req('POST', '/bookings/service', customer.token, {
      vendorId: vendor.vendorId,
      productId: svc.body.id,
      date: addDays(cairoToday(), 3),
      timeSlot: 'morning',
      paymentMethod: 'instapay',
    });
    expect([200, 201]).toContain(ok.status);
  }, 60000);

  it('D133: suspended vendor activation powersOn=false, product 400', async () => {
    const admin = await ownerToken();
    const vendor = await makeVendor(admin, 'restaurants', {
      revenueModel: 'commission',
      commissionPercent: 10,
    });
    const before = await req(
      'GET',
      `/subscriptions/vendor/${vendor.vendorId}/activation`,
      admin,
    );
    expect(before.body.powersOn).toBe(true);
    const off = await req(
      'PATCH',
      `/vendors/${vendor.vendorId}/active`,
      admin,
      { active: false },
    );
    expect([200, 201]).toContain(off.status);
    const act = await req(
      'GET',
      `/subscriptions/vendor/${vendor.vendorId}/activation`,
      admin,
    );
    expect(act.body.vendorStatus).toBe('suspended');
    expect(act.body.powersOn).toBe(false);
    expect(act.body.blocked).toBe(true);
    const prod = await req(
      'POST',
      `/vendors/${vendor.vendorId}/products`,
      vendor.ownerToken,
      {
        nameAr: `R3FIX موقوف ${uniqPhone()}`,
        description: 'وصف منتج اختبار',
        categoryId: vendor.catId,
        price: 10,
        stock: 1,
      },
    );
    expect(prod.status).toBe(400);
    expect(JSON.stringify(prod.body)).toContain(
      'النشاط موقوف مؤقتًا — صلاحيات التاجر واقفة دلوقتي',
    );
  }, 60000);
});
