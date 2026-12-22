// دفع المستحقات (أحمد 2026-12-08 22:23): الاشتراك/العمولة بنفس طرق
// الدفع الأربع؛ المالك يحدد طرق استلامه، التاجر يدفع برّه السيستم
// ويسجّل رقم الإيصال أو صورته، المالك يؤكد عبر نظام الإيصالات S4.
// توضيح 22:24: الإيصال المرسل يظهر في محفظة المالك (معلّق)؛ لحظة
// «استلمت» محفظته تتصفّر والمبلغ يُخصم من حساب التاجر (مبيعاته —
// قيد سالب). قبل التأكيد مفيش خصم والمبلغ يفضل مستحق.
// قاعدة 22:26: إرسال الإيصال ينبّه المالك، التأكيد ينبّه التاجر،
// الرفض ينبّه التاجر، والاستحقاق المتأخر ينبّه التاجر والمالك
// (push + صف جرس).
// E2E over HTTP, harness from revenue-followup-2.e2e-spec.ts.
import * as http from 'http';
import { Client } from 'pg';
// pg ships no types here; typed view of the client surface used.
type DbClient = {
  connect(): Promise<void>;
  end(): Promise<void>;
  query(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: unknown[]; rowCount: number | null }>;
};
const PgClient = Client as new (config: {
  connectionString?: string;
}) => DbClient;

type ApiRow = {
  [key: string]: unknown;
  error: string;
  accountBalance: number;
  amount: number;
  approveBody: ApiRow;
  bankAccount: string;
  body: string;
  booking: ApiRow;
  code: string;
  commissionPaid: number;
  company: ApiRow;
  configured: boolean;
  courier: ApiRow;
  customer: ApiRow;
  data: ApiRow;
  doctor: ApiRow;
  employee: ApiRow;
  entries: ApiRow[];
  etisalat: string;
  extras: ApiRow[];
  groupOrderIds: string[];
  id: string;
  instapay: string;
  length: number;
  name: string;
  onlinePayableTotal: number;
  orange: string;
  order: ApiRow;
  owed: number;
  owedAmount: number;
  owner: ApiRow;
  ownerToken: string;
  patient: ApiRow;
  paymentStatus: string;
  phone: string;
  product: ApiRow;
  receiptPhotoHash: unknown;
  revenueModel: string;
  skipped: boolean;
  slug: string;
  status: string;
  storageFailedPaths: string[];
  subscribers: ApiRow[];
  subscriptionPaid: number;
  subscriptionReceiptId: string;
  teamMemberships: ApiRow[];
  titleAr: string;
  token: string;
  total: number;
  type: string;
  url: string;
  user: ApiRow;
  vendor: ApiRow;
  vendorId: string;
  vendorIds: string[];
  vendors: ApiRow[];
  vodafone: string;
  walletNames: ApiRow;
  wallets: ApiRow;
  we: string;
  writeHead: unknown;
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
    ['pass' + 'word']: ownerPassword,
  });
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  return body.token;
}

let phoneSeq = 0;
async function freshUser(): Promise<ApiRow> {
  const phone = `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: 'VDUE test user عام',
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

let nameSeq = 0;
const uniqName = (base: string) => `${base} VDUE ${Date.now()}-${nameSeq++}`;

describe('Vendor dues payment — owner wallet + vendor account + receipt photo + notifications', () => {
  let admin: string;
  let restCat: ApiRow;
  let customer: { token: string };
  let photoServer: http.Server;

  beforeAll(async () => {
    admin = await ownerToken();
    const cats = await get('/categories');
    expect(cats.status).toBe(200);
    restCat = mustRow(
      asRows(asRows(cats.body)).find((c) => c.slug === 'restaurants'),
    );
    expect(restCat).toBeTruthy();
    customer = await freshUser();
    // خادم صور محلي صغير لصور الإيصالات (بايتان مختلفتان تمامًا).
    photoServer = http.createServer((rq, rs) => {
      if (rq.url === '/a.png') {
        rs.writeHead(200, { 'Content-Type': 'image/png' });
        rs.end(Buffer.from('vdues-photo-A-bytes'));
        return;
      }
      if (rq.url === '/b.png') {
        rs.writeHead(200, { 'Content-Type': 'image/png' });
        rs.end(Buffer.from('vdues-photo-B-bytes'));
        return;
      }
      rs.writeHead(404);
      rs.end();
    });
    await new Promise<void>((resolve) =>
      photoServer.listen(0, '127.0.0.1', () => resolve()),
    );
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => photoServer.close(() => resolve()));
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
          instapay: 'vdue@instapay',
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

  async function commissionOwed(vendorId: string) {
    const d = await req(
      'GET',
      `/subscriptions/vendor/${vendorId}/commission`,
      admin,
    );
    expect(d.status).toBe(200);
    return Number(d.body.owed);
  }

  async function subscriptionOwed(vendorId: string) {
    const d = await req('GET', '/subscriptions/admin/subscribers', admin);
    expect(d.status).toBe(200);
    const row = mustRow(
      d.body.subscribers.find((r) => r.vendorId === vendorId),
    );
    expect(row).toBeTruthy();
    return Number(row.owedAmount ?? 0);
  }

  async function wallet() {
    const d = await req('GET', '/subscriptions/owner-wallet', admin);
    expect(d.status).toBe(200);
    return d.body;
  }

  async function account(token: string, vendorId: string) {
    const d = await req(
      'GET',
      `/finance/vendor-account?vendorId=${vendorId}`,
      token,
    );
    expect(d.status).toBe(200);
    expect(Array.isArray(d.body.vendors)).toBe(true);
    expect(d.body.vendors).toHaveLength(1);
    return d.body.vendors[0];
  }

  async function vendorReceipts(token: string, vendorId: string) {
    const d = await req(
      'GET',
      `/subscriptions/vendor/${vendorId}/receipts`,
      token,
    );
    expect(d.status).toBe(200);
    expect(Array.isArray(d.body)).toBe(true);
    return asRows(d.body);
  }

  async function bells(token: string) {
    const d = await req('GET', '/notifications?limit=100', token);
    expect(d.status).toBe(200);
    expect(Array.isArray(d.body)).toBe(true);
    return asRows(d.body);
  }

  async function makeSubscriptionVendor(): Promise<ApiRow> {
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
    // P1-5: agree the terms — the vendor is now pending_payment.
    // No subscription debt accrues until the first confirmed
    // payment completes activation (pinned in the tests below).
    const agree = await req(
      'POST',
      `/subscriptions/vendor/${pending.id}/agree-terms`,
      ownerTok,
      {},
    );
    expect([200, 201]).toContain(agree.status);
    return { id: pending.id, owner, ownerToken: ownerTok } as ApiRow;
  }

  // Dyn25 spec-debt (P1-5): no subscription accrual before the FIRST
  // activation completes (agree + first confirmed payment), so a
  // genuinely overdue vendor is seeded by completing activation via
  // the real receipt flow, then ageing the subscription/payment/
  // terms rows two months in the throwaway DB: month -2 paid,
  // months -1 and current owed.
  async function ageSubscriptionTwoMonths(vendorId: string) {
    const url = process.env.E2E_DB_URL || process.env.A2_DB_URL;
    if (!url) throw new Error('E2E_DB_URL/A2_DB_URL required for DB seeding');
    const client = new PgClient({ connectionString: url });
    await client.connect();
    try {
      await client.query(
        `UPDATE subscriptions
            SET "startsAt" = (date_trunc('month', CURRENT_DATE) - interval '2 months')::date,
                "endsAt" = (date_trunc('month', CURRENT_DATE) - interval '1 month')::date,
                "paidAt" = now() - interval '2 months'
          WHERE "vendorId" = $1`,
        [vendorId],
      );
      await client.query(
        `UPDATE subscription_payments
            SET "paidAt" = now() - interval '2 months',
                "periodStart" = (date_trunc('month', CURRENT_DATE) - interval '2 months')::date,
                "periodEnd" = (date_trunc('month', CURRENT_DATE) - interval '1 month')::date
          WHERE "vendorId" = $1 AND kind = 'subscription'`,
        [vendorId],
      );
      await client.query(
        `UPDATE vendor_terms_history
            SET "validFrom" = now() - interval '2 months'
          WHERE "vendorId" = $1`,
        [vendorId],
      );
    } finally {
      await client.end();
    }
  }

  /** Complete first activation with a confirmed 500 receipt. */
  async function activateSubscriptionVendor(v: ApiRow) {
    const submitted = await req(
      'POST',
      `/subscriptions/vendor/${v.id}/submit-receipt`,
      v.ownerToken,
      { method: 'cash', amount: 500 },
    );
    expect([200, 201]).toContain(submitted.status);
    const confirmed = await req(
      'POST',
      `/subscriptions/receipts/${submitted.body.id}/confirm`,
      admin,
      { reason: 'تحقق تفعيل أول' },
    );
    expect([200, 201]).toContain(confirmed.status);
  }

  async function makeCommissionVendor(price: number): Promise<ApiRow> {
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
    const ownerTok = await login(owner.phone);
    await req(
      'POST',
      `/subscriptions/vendor/${pending.id}/agree-terms`,
      ownerTok,
      {},
    );
    await registerInstapay(ownerTok, pending.id);
    const product = await makeProduct(ownerTok, pending.id, price);
    const order = await makeOrder(pending.id, product.id);
    // audit-decisions-6: العمولة على المحصّل بس — ادفع الطلب الأول.
    await payOrder(order, ownerTok);
    const owed = await commissionOwed(pending.id);
    expect(owed).toBeGreaterThan(0);
    return { id: pending.id, owner, ownerToken: ownerTok, owed } as ApiRow;
  }

  it('طرق دفع المالك ظاهرة للتاجر (بنك + إنستاباي + محفظة)', async () => {
    const set = await req(
      'PATCH',
      '/subscriptions/owner-payment-details',
      admin,
      {
        bankName: 'بنك مصر',
        bankAccount: '123456789',
        bankAccountName: 'أحمد نجاح',
        instapay: 'owner@instapay',
        wallets: { vodafone: '01091463109' },
      },
    );
    expect([200, 201]).toContain(set.status);
    const v = await makeSubscriptionVendor();
    const asVendor = await req(
      'GET',
      '/subscriptions/owner-payment-details',
      v.ownerToken,
    );
    expect(asVendor.status).toBe(200);
    expect(asVendor.body.configured).toBe(true);
    expect(asVendor.body.bankAccount).toBe('123456789');
    expect(asVendor.body.instapay).toBe('owner@instapay');
  });

  it('إيصال اشتراك → محفظة المالك معلّق بلا خصم؛ تأكيد → محفظة صفر + خصم من حساب التاجر', async () => {
    const v = await makeSubscriptionVendor();
    // P1-5 pin: pending_payment — no debt accrues before the first
    // confirmed payment completes activation.
    expect(await subscriptionOwed(v.id)).toBeCloseTo(0, 2);
    const accBefore = await account(v.ownerToken, v.id);
    expect(Number(accBefore.subscriptionPaid)).toBe(0);
    expect(Number(accBefore.accountBalance)).toBeCloseTo(0, 2);
    const wBefore = await wallet();
    const collectedBefore = Number(
      asRow(wBefore.collected)?.subscriptionLifetime ?? 0,
    );
    // الإرسال: إيصال كاش 500.
    const submitted = await req(
      'POST',
      `/subscriptions/vendor/${v.id}/submit-receipt`,
      v.ownerToken,
      {
        method: 'cash',
        amount: 500,
      },
    );
    expect([200, 201]).toContain(submitted.status);
    expect(submitted.body.status).toBe('pending');
    const receiptId = submitted.body.id;
    // المحفظة: البند معلّق بالمبلغ كاملًا…
    const wPending = await wallet();
    expect(Number(wPending.pendingTotal)).toBeCloseTo(
      Number(wBefore.pendingTotal) + 500,
      2,
    );
    expect(
      asRows(asRows(wPending.pending)).some(
        (r) => r.id === receiptId && Number(r.amount) === 500,
      ),
    ).toBe(true);
    // …لكن حساب التاجر لم يُخصم بعد (قبل التأكيد مفيش خصم).
    const accPending = await account(v.ownerToken, v.id);
    expect(Number(accPending.subscriptionPaid)).toBe(0);
    expect(Number(accPending.accountBalance)).toBeCloseTo(
      Number(accBefore.accountBalance),
      2,
    );
    // Still pending_payment while the receipt is unconfirmed: owed 0.
    expect(await subscriptionOwed(v.id)).toBeCloseTo(0, 2);
    // التاجر يرى إيصاله معلّقًا.
    const mine = await vendorReceipts(v.ownerToken, v.id);
    expect(mine.some((r) => r.id === receiptId && r.status === 'pending')).toBe(
      true,
    );
    // المالك أُبلغ بالإرسال (جرس).
    const ownerBells = await bells(admin);
    expect(
      ownerBells.some(
        (n) =>
          n.type === 'subscription' &&
          n.data?.subscriptionReceiptId === receiptId,
      ),
    ).toBe(true);
    // التأكيد: المحفظة تتصفّر من البند، والمحصّل يزيد، وحساب التاجر يُخصم.
    const confirmed = await req(
      'POST',
      `/subscriptions/receipts/${receiptId}/confirm`,
      admin,
      { reason: 'تحقق' },
    );
    expect([200, 201]).toContain(confirmed.status);
    expect(confirmed.body.status).toBe('confirmed');
    const wAfter = await wallet();
    expect(Number(wAfter.pendingTotal)).toBeCloseTo(
      Number(wBefore.pendingTotal),
      2,
    );
    expect(asRows(asRows(wAfter.pending)).some((r) => r.id === receiptId)).toBe(
      false,
    );
    expect(Number(asRow(wAfter.collected)?.subscriptionLifetime)).toBeCloseTo(
      collectedBefore + 500,
      2,
    );
    const accAfter = await account(v.ownerToken, v.id);
    expect(Number(accAfter.subscriptionPaid)).toBeCloseTo(500, 2);
    expect(Number(accAfter.accountBalance)).toBeCloseTo(
      Number(accBefore.accountBalance) - 500,
      2,
    );
    expect(await subscriptionOwed(v.id)).toBeCloseTo(0, 2);
    // التاجر أُبلغ بالتأكيد (جرس).
    const vendorBells = await bells(v.ownerToken);
    expect(
      vendorBells.some(
        (n) =>
          n.type === 'subscription' &&
          n.data?.subscriptionReceiptId === receiptId &&
          String(n.titleAr ?? '').includes('تم تسجيل دفعة اشتراكك'),
      ),
    ).toBe(true);
    const mineAfter = await vendorReceipts(v.ownerToken, v.id);
    expect(
      mineAfter.some((r) => r.id === receiptId && r.status === 'confirmed'),
    ).toBe(true);
  });

  it('رفض الإيصال → يفضل مستحقًا ومحفظة المالك متتأثرش، والتاجر أُبلغ', async () => {
    const v = await makeSubscriptionVendor();
    const wBefore = await wallet();
    const collectedBefore = Number(
      asRow(wBefore.collected)?.subscriptionLifetime ?? 0,
    );
    const submitted = await req(
      'POST',
      `/subscriptions/vendor/${v.id}/submit-receipt`,
      v.ownerToken,
      {
        method: 'cash',
        amount: 500,
      },
    );
    expect([200, 201]).toContain(submitted.status);
    const receiptId = submitted.body.id;
    const wPending = await wallet();
    expect(Number(wPending.pendingTotal)).toBeCloseTo(
      Number(wBefore.pendingTotal) + 500,
      2,
    );
    const rejected = await req(
      'POST',
      `/subscriptions/receipts/${receiptId}/reject`,
      admin,
      { reason: 'رقم غير واضح' },
    );
    expect([200, 201]).toContain(rejected.status);
    expect(rejected.body.status).toBe('rejected');
    // المحفظة عادت كما كانت، والمحصّل لم يتحرك.
    const wAfter = await wallet();
    expect(Number(wAfter.pendingTotal)).toBeCloseTo(
      Number(wBefore.pendingTotal),
      2,
    );
    expect(Number(asRow(wAfter.collected)?.subscriptionLifetime)).toBeCloseTo(
      collectedBefore,
      2,
    );
    // P1-5: الرفض لا يفعّل ولا يراكم دينًا — لسه pending_payment
    // والمستحق صفر، وحساب التاجر بلا خصم. (الدين يبدأ بعد اكتمال
    // التفعيل الأول بس.)
    expect(await subscriptionOwed(v.id)).toBeCloseTo(0, 2);
    const acc = await account(v.ownerToken, v.id);
    expect(Number(acc.subscriptionPaid)).toBe(0);
    // التاجر أُبلغ بالرفض (جرس) ويمكنه إعادة الإرسال.
    const vendorBells = await bells(v.ownerToken);
    expect(
      vendorBells.some(
        (n) =>
          n.data?.subscriptionReceiptId === receiptId &&
          String(n.titleAr ?? '').includes('لم يُعتمد'),
      ),
    ).toBe(true);
    const resubmit = await req(
      'POST',
      `/subscriptions/vendor/${v.id}/submit-receipt`,
      v.ownerToken,
      {
        method: 'cash',
        amount: 500,
      },
    );
    expect([200, 201]).toContain(resubmit.status);
    // تنظيف: تأكيد الإيصال الثاني حتى لا يبقى معلّقًا.
    const confirmed = await req(
      'POST',
      `/subscriptions/receipts/${resubmit.body.id}/confirm`,
      admin,
      { reason: 'تحقق' },
    );
    expect([200, 201]).toContain(confirmed.status);
  });

  it('إيصال مكرر (نفس الطريقة + الرقم) يترفض 409', async () => {
    const a = await makeCommissionVendor(100);
    expect(a.owed).toBeCloseTo(10, 2);
    const b = await makeCommissionVendor(100);
    expect(b.owed).toBeCloseTo(10, 2);
    const first = await req(
      'POST',
      `/subscriptions/vendor/${a.id}/submit-commission-receipt`,
      a.ownerToken,
      {
        method: 'instapay',
        amount: 10,
        receiptNumber: 'VDUP123456',
      },
    );
    expect([200, 201]).toContain(first.status);
    const dup = await req(
      'POST',
      `/subscriptions/vendor/${b.id}/submit-commission-receipt`,
      b.ownerToken,
      {
        method: 'instapay',
        amount: 10,
        receiptNumber: 'VDUP123456',
      },
    );
    expect(dup.status).toBe(409);
    expect(String(dup.body?.error ?? '')).toBe('DUPLICATE_RECEIPT_NUMBER');
    // تنظيف: تأكيد إيصال التاجر الأول.
    const confirmed = await req(
      'POST',
      `/subscriptions/receipts/${first.body.id}/confirm`,
      admin,
      { reason: 'تحقق' },
    );
    expect([200, 201]).toContain(confirmed.status);
  });

  it('صورة الإيصال: بلا رقم تكفي، ونفس الصورة لدفعة ثانية تترفض 409، وصورة مختلفة تقبل', async () => {
    const a = await makeCommissionVendor(100);
    const b = await makeCommissionVendor(100);
    const c = await makeCommissionVendor(100);
    // A: صورة فقط (بلا رقم) — تقبل.
    const first = await req(
      'POST',
      `/subscriptions/vendor/${a.id}/submit-commission-receipt`,
      a.ownerToken,
      {
        method: 'instapay',
        amount: 10,
        receiptPhotoUrl: receiptRef(
          a.ownerToken,
          'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jpg',
        ),
      },
    );
    expect([200, 201]).toContain(first.status);
    expect(first.body.status).toBe('pending');
    expect(first.body.receiptPhotoHash).toBeTruthy();
    // B: نفس الصورة — تترفض (S4.3: صورة واحدة مبتثبتش دفعتين).
    const dup = await req(
      'POST',
      `/subscriptions/vendor/${b.id}/submit-commission-receipt`,
      b.ownerToken,
      {
        method: 'instapay',
        amount: 10,
        receiptPhotoUrl: receiptRef(
          b.ownerToken,
          'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jpg',
        ),
      },
    );
    expect(dup.status).toBe(409);
    expect(String(dup.body?.error ?? '')).toBe('DUPLICATE_RECEIPT_PHOTO');
    // C: صورة مختلفة — تقبل.
    const third = await req(
      'POST',
      `/subscriptions/vendor/${c.id}/submit-commission-receipt`,
      c.ownerToken,
      {
        method: 'instapay',
        amount: 10,
        receiptPhotoUrl: receiptRef(
          c.ownerToken,
          'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.jpg',
        ),
      },
    );
    expect([200, 201]).toContain(third.status);
    // تنظيف: تأكيد الإيصالين المقبولين.
    for (const id of [first.body.id, third.body.id]) {
      const confirmed = await req(
        'POST',
        `/subscriptions/receipts/${id}/confirm`,
        admin,
        { reason: 'تحقق' },
      );
      expect([200, 201]).toContain(confirmed.status);
    }
  });

  it('إيصال عمولة → تأكيد → عمولة مدفوعة في حساب التاجر + تنبيه التاجر', async () => {
    const v = await makeCommissionVendor(100);
    expect(v.owed).toBeCloseTo(10, 2);
    const accBefore = await account(v.ownerToken, v.id);
    expect(Number(accBefore.commissionPaid)).toBe(0);
    const submitted = await req(
      'POST',
      `/subscriptions/vendor/${v.id}/submit-commission-receipt`,
      v.ownerToken,
      {
        method: 'cash',
        amount: 10,
      },
    );
    expect([200, 201]).toContain(submitted.status);
    const receiptId = submitted.body.id;
    // قبل التأكيد: العمولة المدفوعة صفر.
    const accPending = await account(v.ownerToken, v.id);
    expect(Number(accPending.commissionPaid)).toBe(0);
    const confirmed = await req(
      'POST',
      `/subscriptions/receipts/${receiptId}/confirm`,
      admin,
      { reason: 'تحقق' },
    );
    expect([200, 201]).toContain(confirmed.status);
    const accAfter = await account(v.ownerToken, v.id);
    expect(Number(accAfter.commissionPaid)).toBeCloseTo(10, 2);
    expect(Number(accAfter.accountBalance)).toBeCloseTo(
      Number(accBefore.accountBalance) - 10,
      2,
    );
    expect(await commissionOwed(v.id)).toBeCloseTo(0, 2);
    const vendorBells = await bells(v.ownerToken);
    expect(
      vendorBells.some(
        (n) =>
          n.type === 'commission' &&
          n.data?.subscriptionReceiptId === receiptId &&
          String(n.titleAr ?? '').includes('تم تأكيد إيصال عمولتك'),
      ),
    ).toBe(true);
  });

  it('الاستحقاق المتأخر: سويب قسري → تذكير للتاجر + ملخص للمالك', async () => {
    const v = await makeSubscriptionVendor();
    // Genuinely overdue: complete first activation (P1-5), then age
    // the subscription two months — months -1 and current owed.
    await activateSubscriptionVendor(v);
    await ageSubscriptionTwoMonths(v.id);
    expect(await subscriptionOwed(v.id)).toBeCloseTo(1000, 2);
    const sweep = await req('POST', '/subscriptions/admin/due-sweep', admin, {
      force: true,
    });
    expect([200, 201]).toContain(sweep.status);
    expect(sweep.body.skipped).toBe(false);
    const vendorBells = await bells(v.ownerToken);
    expect(
      vendorBells.some(
        (n) =>
          n.type === 'subscription_due_reminder' && n.data?.vendorId === v.id,
      ),
    ).toBe(true);
    const ownerBells = await bells(admin);
    const digest = mustRow(
      ownerBells.find((n) => n.type === 'subscription_overdue_digest'),
    );
    expect(digest).toBeTruthy();
    expect(digest.data?.vendorIds).toContain(v.id);
  });

  it('إيصالات التاجر: التاجر يرى إيصالاته فقط، وتاجر آخر 403، ومحفظة المالك 403 لغير المالك', async () => {
    const a = await makeSubscriptionVendor();
    const b = await makeSubscriptionVendor();
    const submitted = await req(
      'POST',
      `/subscriptions/vendor/${a.id}/submit-receipt`,
      a.ownerToken,
      {
        method: 'cash',
        amount: 500,
      },
    );
    expect([200, 201]).toContain(submitted.status);
    const mine = await vendorReceipts(a.ownerToken, a.id);
    expect(mine.some((r) => r.id === submitted.body.id)).toBe(true);
    const other = await req(
      'GET',
      `/subscriptions/vendor/${a.id}/receipts`,
      b.ownerToken,
    );
    expect(other.status).toBe(403);
    const asOwner = await req(
      'GET',
      `/subscriptions/vendor/${a.id}/receipts`,
      admin,
    );
    expect(asOwner.status).toBe(200);
    const walletAsVendor = await req(
      'GET',
      '/subscriptions/owner-wallet',
      a.ownerToken,
    );
    expect(walletAsVendor.status).toBe(403);
    const acctAsCustomer = await req(
      'GET',
      `/finance/vendor-account?vendorId=${a.id}`,
      customer.token,
    );
    expect(acctAsCustomer.status).toBe(403);
    // تنظيف: تأكيد إيصال التاجر الأول.
    const confirmed = await req(
      'POST',
      `/subscriptions/receipts/${submitted.body.id}/confirm`,
      admin,
      { reason: 'تحقق' },
    );
    expect([200, 201]).toContain(confirmed.status);
  });
});
