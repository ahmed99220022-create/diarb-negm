// تدفق اعتماد/تفعيل التاجر (أحمد 2026-12-10) — بيحل محل pay-first:
// الاعتماد اختيار المالك (شروط/تجربة)، 0/0 تفعيل فوري، عمولة بس
// موافقة «موافق» ثم صلاحيات، اشتراك > 0 موافقة ثم دفع وإيصال و
// «تم الاستلام» ثم صلاحيات، تجربة بصلاحيات كاملة ثم نفس التدفق،
// تغيير رسوم بتاريخ تنفيذ، تفويض كامل وحماية تسلسل.
// قبل البوابة مفيش صلاحيات تاجر (403). E2E over HTTP.

type ApiRow = {
  [key: string]: unknown;
  subscriptionPaidUntil: string;
  endsAt: string;
  activation: ApiRow;
  activationState: string;
  amount: number;
  amountDueOnline: number;
  approveBody: ApiRow;
  body: string;
  booking: ApiRow;
  code: string;
  company: ApiRow;
  courier: ApiRow;
  customer: ApiRow;
  data: ApiRow;
  deliveryCode: string;
  deliveryCodeSet: boolean;
  doctor: ApiRow;
  employee: ApiRow;
  entries: ApiRow[];
  etisalat: string;
  extras: ApiRow[];
  groupOrderIds: string[];
  id: string;
  items: ApiRow[];
  length: number;
  message: string;
  name: string;
  orange: string;
  order: ApiRow;
  orderId: string;
  owed: number;
  owner: ApiRow;
  ownerToken: string;
  patient: ApiRow;
  phone: string;
  powersOn: boolean;
  product: ApiRow;
  revenueModel: string;
  slug: string;
  statementId: string;
  status: string;
  storageFailedPaths: string[];
  suspended: boolean;
  teamMemberships: ApiRow[];
  token: string;
  total: number;
  trialEndsAt: unknown;
  type: string;
  user: ApiRow;
  userId: string;
  vendor: ApiRow;
  vendorId: string;
  vodafone: string;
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

const BASE = process.env.API_BASE || 'http://localhost:3000';

// P2-2: run-daily-job / run-commission-reminders refuse FUTURE dates
// by design (a future sweep suspended vendors before their time).
// Time travel in this spec therefore backdates the synthetic rows in
// the throwaway DB and runs the job for TODAY — the guard is never
// relaxed. DATABASE_URL is jest-only (run-e2e.sh); missing = loud
// failure, never a silent skip.
type PgClient = {
  connect(): Promise<void>;
  end(): Promise<void>;
  query(
    text: string,
    params?: unknown[],
  ): Promise<{ rows: ApiRow[]; rowCount: number | null }>;
};
type PgClientCtor = new (config: { connectionString?: string }) => PgClient;
async function dbUpdate(sql: string, params: unknown[]): Promise<void> {
  if (!process.env.DATABASE_URL)
    throw new Error('DATABASE_URL env var is required for backdating');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { Client } = require('pg') as { Client: PgClientCtor };
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    const r = await client.query(sql, params);
    if (r.rowCount !== 1)
      throw new Error(`backdating touched ${r.rowCount} rows: ${sql}`);
  } finally {
    await client.end();
  }
}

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
    fullName: 'PFIRST test user عام',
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
const uniqName = (base: string) => `${base} PFIRST ${Date.now()}-${nameSeq++}`;

describe('Vendor activation flow — approval, terms, trial, fee change, delegation, hierarchy', () => {
  let admin: string;
  let restCat: ApiRow;
  let estateCat: ApiRow;
  let outingsCat: ApiRow;

  beforeAll(async () => {
    admin = await ownerToken();
    const cats = await get('/categories');
    expect(cats.status).toBe(200);
    restCat = mustRow(
      asRows(asRows(cats.body)).find((c) => c.slug === 'restaurants'),
    );
    estateCat = mustRow(
      asRows(asRows(cats.body)).find((c) => c.slug === 'real-estate'),
    );
    outingsCat = mustRow(
      asRows(asRows(cats.body)).find((c) => c.slug === 'outings'),
    );
    expect(restCat).toBeTruthy();
    expect(estateCat).toBeTruthy();
    expect(outingsCat).toBeTruthy();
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

  /** تاجر جديد معتمَد باشتراك شهري 500 (نموذج اشتراك) — لم يدفع بعد. */
  async function makeSubVendor(
    categoryId: string,
    nameAr: string,
    amountMonthly = 500,
  ): Promise<ApiRow> {
    const owner = await freshUser();
    const pending = await makePendingVendor(
      owner,
      categoryId,
      uniqName(nameAr),
    );
    const { status, body } = await approveVendor(pending.id, owner.id, {
      amountMonthly,
      commissionPercent: 0,
      categoryId,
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

  async function tryProduct(
    token: string,
    vendorId: string,
    categoryId: string,
  ) {
    return req('POST', `/vendors/${vendorId}/products`, token, {
      description: 'وصف منتج اختبار',
      nameAr: uniqName('منتج اختبار'),
      categoryId,
      price: 120,
      stock: 100,
    });
  }

  async function tryEstateAd(token: string, vendorId: string) {
    return req('POST', '/ads', token, {
      vendorId,
      package: 'weekly',
      titleAr: uniqName('شقة اختبار'),
      price: 0,
      targetSectionId: estateCat.id,
      adType: 'شقة للبيع',
      kind: 'listing',
      itemPrice: 250000,
    });
  }

  async function tryOutingsResource(token: string, vendorId: string) {
    return req('POST', `/resources/vendor/${vendorId}`, token, {
      categoryId: outingsCat.id,
      type: 'outings',
      subtype: 'kids_play',
      nameAr: uniqName('مكان ألعاب اختبار'),
      pricePerUnit: 120,
      workingHours: { from: '10:00', to: '22:00', slotMinutes: 60 },
    });
  }

  async function vendorSubView(vendorId: string) {
    const d = await req('GET', `/subscriptions/vendor/${vendorId}`, admin);
    expect(d.status).toBe(200);
    return d.body;
  }

  async function activationView(vendorId: string, token: string) {
    const d = await req(
      'GET',
      `/subscriptions/vendor/${vendorId}/activation`,
      token,
    );
    expect(d.status).toBe(200);
    return d.body;
  }
  async function agreeTerms(vendorId: string, token: string) {
    const d = await req(
      'POST',
      `/subscriptions/vendor/${vendorId}/agree-terms`,
      token,
      {},
    );
    expect([200, 201]).toContain(d.status);
    return d.body;
  }
  async function payFirstByReceipt(
    v: { id: string; ownerToken: string },
    amount = 500,
  ) {
    const submitted = await req(
      'POST',
      `/subscriptions/vendor/${v.id}/submit-receipt`,
      v.ownerToken,
      {
        method: 'cash',
        amount,
      },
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

  // ——— مساعدات الدورة الكاملة (توضيحات أحمد 2026-12-09) ———
  let customer: { token: string };
  async function bells(token: string) {
    const d = await req('GET', '/notifications?limit=100', token);
    expect(d.status).toBe(200);
    return asRows(Array.isArray(d.body) ? asRows(d.body) : []);
  }
  function hasBell(
    list: ApiRow[],
    type: string,
    vendorId?: string,
    statementId?: string,
  ) {
    return list.some(
      (n: ApiRow) =>
        n.type === type &&
        (!vendorId || n.data?.vendorId === vendorId) &&
        (!statementId || n.data?.statementId === statementId),
    );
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
  /** قرارات التدقيق 6 (عمولة على المحصّل فقط): الطلب غير المدفوع
      عمولته صفر — لازم يدفع الأول (إيصال العميل + تأكيد التاجر)
      عشان العمولة تستحق. */
  async function payOrder(order: ApiRow, vendorToken: string) {
    const rc = await req(
      'POST',
      `/orders/${order.id}/receipt`,
      customer.token,
      {
        method: 'instapay',
        receiptNumber: `RCPT-PAYFIRST-${Date.now()}-${String(order.id).slice(0, 8)}`,
        amount: Number(order.amountDueOnline ?? order.total),
      },
    );
    expect([200, 201]).toContain(rc.status);
    const cf = await req(
      'POST',
      `/orders/${order.id}/confirm-payment`,
      vendorToken,
    );
    expect([200, 201]).toContain(cf.status);
    expect(cf.body.status).toBe('confirmed');
  }
  /** تاجر عمولة-بس + منتج 100 جنيه + طلب واحد → عمولة مستحقة 10. */
  async function makeCommissionVendor(price = 100): Promise<ApiRow> {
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
    await agreeTerms(pending.id, ownerTok);
    await registerInstapay(ownerTok, pending.id);
    const product = await makeProduct(ownerTok, pending.id, price);
    const order = await makeOrder(pending.id, product.id);
    await payOrder(order, ownerTok);
    const owed = Number((await commissionView(pending.id)).owed);
    expect(owed).toBeGreaterThan(0);
    return { id: pending.id, owner, ownerToken: ownerTok, owed } as ApiRow;
  }
  /** تاجر «الاتنين» (اشتراك 500 + عمولة 10%) — الحالة ج. */
  async function makeBothVendor(): Promise<ApiRow> {
    const owner = await freshUser();
    const pending = await makePendingVendor(
      owner,
      restCat.id,
      uniqName('مطعم اشتراك وعمولة'),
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
    return { id: pending.id, owner, ownerToken: ownerTok } as ApiRow;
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
  async function runReminders(date: string) {
    const d = await req(
      'POST',
      '/subscriptions/admin/run-commission-reminders',
      admin,
      { date },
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
  async function payCommissionByReceipt(
    v: { id: string; ownerToken: string },
    amount: number,
  ) {
    const submitted = await req(
      'POST',
      `/subscriptions/vendor/${v.id}/submit-receipt`,
      v.ownerToken,
      {
        method: 'cash',
        amount,
        kind: 'commission',
      },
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
  async function vendorStatus(vendorId: string) {
    const d = await req('GET', `/vendors/${vendorId}`, admin);
    expect(d.status).toBe(200);
    return d.body.status;
  }
  /** يوم القاهرة (الخادم يحسب الاستحقاق بتوقيت Africa/Cairo). */
  function cairoToday(): string {
    return new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' });
  }
  /** نفس قاعدة addCalendarMonth الخادمية: +n شهر مع التثبيت لآخر الشهر. */
  function addCalMonth(ymd: string, n: number): string {
    const [y, m, d] = ymd.split('-').map(Number);
    const total = y * 12 + (m - 1) + n;
    const yy = Math.floor(total / 12);
    const mm = total % 12;
    const last = new Date(Date.UTC(yy, mm + 1, 0)).getUTCDate();
    const dd = Math.min(d, last);
    return `${yy}-${String(mm + 1).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
  }
  function shiftDays(ymd: string, n: number): string {
    const d = new Date(ymd + 'T12:00:00Z');
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  }

  it('P1 — تاجر جديد باشتراك > 0 قبل الموافقة/الدفع: المنتج والإعلان والمورد 403', async () => {
    const v = await makeSubVendor(restCat.id, 'مطعم اشتراك أول');
    const view = await vendorSubView(v.id);
    expect(Boolean(view.firstSubscriptionPaid)).toBe(false);
    expect(Boolean(view.firstListingBlocked)).toBe(true);
    const p = await tryProduct(v.ownerToken, v.id, restCat.id);
    expect(p.status).toBe(403);
    expect(String(p.body.message || '')).toContain('موافق');
    // إعلان عقارات لتاجر عقارات معتمَد بلا دفع أول — البوابة نفسها.
    const ev = await makeSubVendor(estateCat.id, 'مكتب عقارات اشتراك أول');
    const ad = await tryEstateAd(ev.ownerToken, ev.id);
    expect(ad.status).toBe(403);
    expect(String(ad.body.message || '')).toContain('صلاحيات');
    // مورد خروجات لتاجر خروجات معتمَد بلا دفع أول — البوابة نفسها.
    const ov = await makeSubVendor(outingsCat.id, 'مكان ألعاب اشتراك أول');
    const r = await tryOutingsResource(ov.ownerToken, ov.id);
    expect(r.status).toBe(403);
    expect(String(r.body.message || '')).toContain('صلاحيات');
  });

  it('P2 — بعد تأكيد إيصال أول اشتراك: النشر يشتغل (منتج 201) والأعلام بتتقلب', async () => {
    const v = await makeSubVendor(restCat.id, 'مطعم دفع أوله');
    const before = await vendorSubView(v.id);
    expect(Boolean(before.firstListingBlocked)).toBe(true);
    await payFirstByReceipt(v, 500);
    const after = await vendorSubView(v.id);
    expect(Boolean(after.firstSubscriptionPaid)).toBe(true);
    expect(Boolean(after.firstListingBlocked)).toBe(false);
    const p = await tryProduct(v.ownerToken, v.id, restCat.id);
    expect([200, 201]).toContain(p.status);
    expect(p.body.id).toBeTruthy();
  });

  it('P3 — عمولة-بس: قبل «موافق» 403، وبعدها المنتج 201 من غير دفع', async () => {
    const owner = await freshUser();
    const pending = await makePendingVendor(
      owner,
      restCat.id,
      uniqName('مطعم عمولة فقط'),
    );
    const { status } = await approveVendor(pending.id, owner.id, {
      revenueModel: 'commission',
      commissionPercent: 10,
      categoryId: restCat.id,
    });
    expect([200, 201]).toContain(status);
    const ownerTok = await login(owner.phone);
    const view = await vendorSubView(pending.id);
    expect(Boolean(view.firstListingBlocked)).toBe(true);
    expect(view.activationState).toBe('pending_agreement');
    const blocked = await tryProduct(ownerTok, pending.id, restCat.id);
    expect(blocked.status).toBe(403);
    const agreed = await agreeTerms(pending.id, ownerTok);
    expect(agreed.activationState).toBe('active');
    expect(agreed.powersOn).toBe(true);
    const p = await tryProduct(ownerTok, pending.id, restCat.id);
    expect([200, 201]).toContain(p.status);
    expect(p.body.id).toBeTruthy();
  });

  it('P4 — اشتراك 0: بلا بوابة — المنتج 201 من غير أي دفع', async () => {
    const v = await makeSubVendor(restCat.id, 'مطعم اشتراك صفر', 0);
    const view = await vendorSubView(v.id);
    expect(Boolean(view.firstListingBlocked)).toBe(false);
    const p = await tryProduct(v.ownerToken, v.id, restCat.id);
    expect([200, 201]).toContain(p.status);
    expect(p.body.id).toBeTruthy();
  });

  it('P5 — مفيش سماح نشر أول؛ تدخّل المالك = فترة تجربة بصلاحيات كاملة', async () => {
    const v = await makeSubVendor(restCat.id, 'مطعم تجربة مالك');
    const blocked = await tryProduct(v.ownerToken, v.id, restCat.id);
    expect(blocked.status).toBe(403);
    // زر/مسار السماح القديم اتشال.
    const gone = await req(
      'PATCH',
      `/subscriptions/vendor/${v.id}/allow-first-listing`,
      admin,
      { allowed: true },
    );
    expect(gone.status).toBe(404);
    // التاجر نفسه ما يقدرش يمنح نفسه تجربة.
    const selfTrial = await req(
      'POST',
      `/subscriptions/vendor/${v.id}/grant-trial`,
      v.ownerToken,
      { days: 7 },
    );
    expect(selfTrial.status).toBe(403);
    const trial = await req(
      'POST',
      `/subscriptions/vendor/${v.id}/grant-trial`,
      admin,
      { days: 7 },
    );
    expect([200, 201]).toContain(trial.status);
    expect(trial.body.activationState).toBe('trial');
    expect(trial.body.powersOn).toBe(true);
    expect(trial.body.trialEndsAt).toBeTruthy();
    const p = await tryProduct(v.ownerToken, v.id, restCat.id);
    expect([200, 201]).toContain(p.status);
    expect(
      hasBell(await bells(v.ownerToken), 'vendor_trial_started', v.id),
    ).toBe(true);
  });

  it('P6 — «مدفوع كاش» من المالك بيفتح النشر (دفع فعلي، مش سماح)', async () => {
    const v = await makeSubVendor(restCat.id, 'مطعم كاش أول');
    const blocked = await tryProduct(v.ownerToken, v.id, restCat.id);
    expect(blocked.status).toBe(403);
    const view = await vendorSubView(v.id);
    expect(view.id).toBeTruthy();
    const paid = await req(
      'POST',
      `/subscriptions/${view.id}/mark-cash-paid`,
      admin,
      { method: 'cash' },
    );
    expect([200, 201]).toContain(paid.status);
    const after = await vendorSubView(v.id);
    expect(Boolean(after.firstSubscriptionPaid)).toBe(true);
    expect(Boolean(after.firstListingBlocked)).toBe(false);
    const p = await tryProduct(v.ownerToken, v.id, restCat.id);
    expect([200, 201]).toContain(p.status);
  });

  it('P7 — المالك نفسه يقدر ينشر لصالح التاجر (مستثنى من البوابة)', async () => {
    const v = await makeSubVendor(restCat.id, 'مطعم المالك ينشر له');
    const p = await tryProduct(admin, v.id, restCat.id);
    expect([200, 201]).toContain(p.status);
    expect(p.body.id).toBeTruthy();
  });

  // ——— الدورة الكاملة (توضيح أحمد 2026-12-09): إشعار عند الموافقة،
  // شهر متدحرج من ضغطة «تم الاستلام»، والصفر = سكوت ———
  it('P8 — عند الموافقة (اشتراك > 0): إشعار فوري للتاجر بدفع الاشتراك الأول بالمبلغ', async () => {
    const v = await makeSubVendor(restCat.id, 'مطعم إشعار الموافقة');
    const list = await bells(v.ownerToken);
    const bell = mustRow(
      list.find(
        (n: ApiRow) =>
          n.type === 'subscription_first_payment_due' &&
          n.data?.vendorId === v.id,
      ),
    );
    expect(bell).toBeTruthy();
    expect(Number(bell.data?.amount)).toBe(500);
  });

  it('P9 — ضغطة «تم الاستلام» تفعّل شهرًا كاملًا من يومها (مش من أول الشهر)', async () => {
    const today = cairoToday();
    const expectedUntil = addCalMonth(String(today), 1);
    const v = await makeSubVendor(restCat.id, 'مطعم شهر متدحرج');
    await payFirstByReceipt(v, 500);
    const view = await vendorSubView(v.id);
    expect(view.subscriptionPaidUntil).toBe(expectedUntil);
    expect(view.status).toBe('paid');
    expect(String(view.endsAt || '').slice(0, 10)).toBe(expectedUntil);
  });

  it('P10 — اشتراك صفر: بلا إشعار دفع أصلًا وبلا بوابة', async () => {
    const v = await makeSubVendor(restCat.id, 'مطعم صفر بلا إشعار', 0);
    const list = await bells(v.ownerToken);
    expect(hasBell(list, 'subscription_first_payment_due', v.id)).toBe(false);
    const p = await tryProduct(v.ownerToken, v.id, restCat.id);
    expect([200, 201]).toContain(p.status);
  });

  // ——— العمولة آخر الشهر + «الصفر = سكوت» (توضيح أحمد 2026-12-09) ———
  it('P11 — عمولة صفر: التسوية لا تعمل كشفًا ولا إشعارًا', async () => {
    const owner = await freshUser();
    const pending = await makePendingVendor(
      owner,
      restCat.id,
      uniqName('مطعم عمولة صفر'),
    );
    const { status } = await approveVendor(pending.id, owner.id, {
      revenueModel: 'commission',
      commissionPercent: 10,
      categoryId: restCat.id,
    });
    expect([200, 201]).toContain(status);
    const ownerTok = await login(owner.phone);
    await runSettlement(String(cairoToday().slice(0, 7)));
    expect(await listStatements(pending.id)).toHaveLength(0);
    const list = await bells(ownerTok);
    expect(hasBell(list, 'commission_monthly_due', pending.id)).toBe(false);
  });

  it('P12 — عمولة > 0 آخر الشهر: كشف شهري + إشعار بالمبلغ', async () => {
    const period = cairoToday().slice(0, 7);
    const v = await makeCommissionVendor(100);
    expect(v.owed).toBeCloseTo(10, 2);
    const res = await runSettlement(String(period));
    expect(res.period).toBe(period);
    expect(Number(res.created)).toBeGreaterThanOrEqual(1);
    const stmts = await listStatements(v.id);
    expect(stmts).toHaveLength(1);
    expect(stmts[0].period).toBe(period);
    expect(Number(stmts[0].amount)).toBeCloseTo(10, 2);
    expect(stmts[0].status).toBe('pending');
    const list = await bells(v.ownerToken);
    const bell = mustRow(
      list.find(
        (n: ApiRow) =>
          n.type === 'commission_monthly_due' && n.data?.vendorId === v.id,
      ),
    );
    expect(bell).toBeTruthy();
    expect(Number(bell.data?.amount)).toBeCloseTo(10, 2);
  });

  it('P13 — تأخير العمولة: تذكير خلال أسبوع، ثم تصعيد للمالك (أو للمفوَّض) بلا إيقاف تلقائي', async () => {
    const period = cairoToday().slice(0, 7);
    const today = cairoToday();
    const v = await makeCommissionVendor(100);
    await runSettlement(String(period));
    const stmts = await listStatements(v.id);
    expect(stmts).toHaveLength(1);
    const stmtId = stmts[0].id;
    // اليوم نفسه: تذكير للتاجر، وبلا تصعيد.
    const r0 = await runReminders(String(today));
    expect(Number(r0.reminded)).toBeGreaterThanOrEqual(1);
    expect(Number(r0.escalated)).toBe(0);
    expect(
      hasBell(
        await bells(v.ownerToken),
        'commission_due_reminder',
        v.id,
        stmtId,
      ),
    ).toBe(true);
    expect(
      hasBell(await bells(admin), 'commission_late_escalation', v.id, stmtId),
    ).toBe(false);
    // بعد 8 أيام: تصعيد واحد للمالك، والتاجر لسه معتمَد (بلا إيقاف).
    // P2-2: الكشف يرجع 8 أيام في DB الـsynthetic والسويب لليوم.
    await dbUpdate(
      `UPDATE commission_statements
          SET "createdAt" = now() - interval '8 days'
        WHERE id = $1`,
      [stmtId],
    );
    const r8 = await runReminders(String(today));
    expect(Number(r8.escalated)).toBeGreaterThanOrEqual(1);
    expect(
      hasBell(await bells(admin), 'commission_late_escalation', v.id, stmtId),
    ).toBe(true);
    const after = await listStatements(v.id);
    expect(after[0].escalatedAt).toBeTruthy();
    expect(await vendorStatus(v.id)).toBe('approved');
    // المفوَّض: تاجر جديد + كشف جديد + تأخير 8 أيام → إشعار التأخر
    // يروح لأحمد وللمفوَّض معًا (قاعدة أحمد 2026-12-11: إشعار لأحمد
    // وللموظف صاحب صلاحية التواصل مع التاجر وفريقه لمطالبتهم
    // بالعمولة — مش واحد بدل التاني).
    const delegate = await freshUser();
    const setDel = await req(
      'PATCH',
      '/subscriptions/admin/commission-escalation-delegate',
      admin,
      { userId: delegate.id },
    );
    expect([200, 201]).toContain(setDel.status);
    expect(setDel.body.userId).toBe(delegate.id);
    const v2 = await makeCommissionVendor(200);
    await runSettlement(String(period));
    const stmts2 = await listStatements(v2.id);
    expect(stmts2).toHaveLength(1);
    const stmt2Id = stmts2[0].id;
    await dbUpdate(
      `UPDATE commission_statements
          SET "createdAt" = now() - interval '8 days'
        WHERE id = $1`,
      [stmt2Id],
    );
    await runReminders(String(today));
    expect(
      hasBell(
        await bells(delegate.token),
        'commission_late_escalation',
        v2.id,
        stmt2Id,
      ),
    ).toBe(true);
    expect(
      hasBell(await bells(admin), 'commission_late_escalation', v2.id, stmt2Id),
    ).toBe(true);
    // تنظيف: إلغاء التفويض عشان ميأثرش على سويتات تانية.
    const clearDel = await req(
      'PATCH',
      '/subscriptions/admin/commission-escalation-delegate',
      admin,
      { userId: null },
    );
    expect([200, 201]).toContain(clearDel.status);
    expect(clearDel.body.userId).toBeNull();
  });

  it('P14 — التاجر اللي شهره المدفوع لسه مخلصش ميتوقفش في المهمة اليومية', async () => {
    const v = await makeSubVendor(restCat.id, 'مطعم شهري شغال');
    await payFirstByReceipt(v, 500);
    const view = await vendorSubView(v.id);
    expect(view.subscriptionPaidUntil).toBeTruthy();
    const report = await req(
      'POST',
      '/subscriptions/admin/run-daily-job',
      admin,
      {},
    );
    expect([200, 201]).toContain(report.status);
    const suspended = Array.isArray(report.body.suspended)
      ? asRows(report.body.suspended)
      : [];
    expect(suspended.some((s: ApiRow) => (s.vendorId ?? s) === v.id)).toBe(
      false,
    );
    expect(await vendorStatus(v.id)).toBe('approved');
    // P2-2 pin: المستقبل مرفوض 400 في المهمة والسويب — الحارس مقصود
    // والسفر بالزمن في الـspecs بالـbackdating بس.
    const futureJob = await req(
      'POST',
      '/subscriptions/admin/run-daily-job',
      admin,
      { date: shiftDays(String(cairoToday()), 1) },
    );
    expect(futureJob.status).toBe(400);
    expect(String(futureJob.body.message ?? '')).toContain('المستقبل');
    const futureSweep = await req(
      'POST',
      '/subscriptions/admin/run-commission-reminders',
      admin,
      { date: shiftDays(String(cairoToday()), 1) },
    );
    expect(futureSweep.status).toBe(400);
    expect(String(futureSweep.body.message ?? '')).toContain('المستقبل');
  });

  // ——— مصفوفة الدفع الكاملة أ/ب/ج (توضيح أحمد 2026-12-09) ———
  it('P15 — الحالة أ (عمولة بمبلغ + اشتراك صفر): تأكيد العمولة يخلي السيستم شغال عادي', async () => {
    const period = cairoToday().slice(0, 7);
    const v = await makeCommissionVendor(100);
    await runSettlement(String(period));
    const stmts = await listStatements(v.id);
    expect(stmts).toHaveLength(1);
    await payCommissionByReceipt(v, 10);
    const after = await listStatements(v.id);
    expect(after[0].status).toBe('paid');
    expect(Number(after[0].paidAmount)).toBeCloseTo(10, 2);
    // النظام شغال عادي: نشر جديد 201، وحالة الاشتراك 'none' بلا إشعار دفع.
    const p = await tryProduct(v.ownerToken, v.id, restCat.id);
    expect([200, 201]).toContain(p.status);
    const view = await vendorSubView(v.id);
    expect(view.status).toBe('none');
    expect(
      hasBell(
        await bells(v.ownerToken),
        'subscription_first_payment_due',
        v.id,
      ),
    ).toBe(false);
  });

  it('P16 — الحالة ب (اشتراك بمبلغ + عمولة صفر): إشعار موافقة + تفعيل، وبلا كشف عمولة', async () => {
    const v = await makeSubVendor(restCat.id, 'مطعم حالة ب');
    expect(
      hasBell(
        await bells(v.ownerToken),
        'subscription_first_payment_due',
        v.id,
      ),
    ).toBe(true);
    await payFirstByReceipt(v, 500);
    const view = await vendorSubView(v.id);
    expect(view.subscriptionPaidUntil).toBeTruthy();
    await runSettlement(String(cairoToday().slice(0, 7)));
    expect(await listStatements(v.id)).toHaveLength(0);
  });

  it('P17 — الحالة ج (اشتراك + عمولة): الاشتراك يفعّل الشهر، والعمولة تُدفع آخر الشهر بلا أثر على التفعيل', async () => {
    const period = cairoToday().slice(0, 7);
    const v = await makeBothVendor();
    expect(
      hasBell(
        await bells(v.ownerToken),
        'subscription_first_payment_due',
        v.id,
      ),
    ).toBe(true);
    const beforeAgree = await activationView(v.id, v.ownerToken);
    expect(Boolean(beforeAgree.needsAgreement)).toBe(true);
    expect(beforeAgree.ownerPaymentDetails).toBeFalsy();
    const agreed = await agreeTerms(v.id, v.ownerToken);
    expect(agreed.activationState).toBe('pending_payment');
    expect(Boolean(agreed.needsPayment)).toBe(true);
    expect(agreed.ownerPaymentDetails).toBeTruthy();
    const stillBlocked = await tryProduct(v.ownerToken, v.id, restCat.id);
    expect(stillBlocked.status).toBe(403);
    await payFirstByReceipt(v, 500);
    const paidUntil = (await vendorSubView(v.id)).subscriptionPaidUntil;
    expect(paidUntil).toBeTruthy();
    // بعد الدفع: النشر يتفتح → منتج + طلب → عمولة 10.
    await registerInstapay(v.ownerToken, v.id);
    const product = await makeProduct(v.ownerToken, v.id, 100);
    const order17 = await makeOrder(v.id, product.id);
    await payOrder(order17, v.ownerToken);
    expect(Number((await commissionView(v.id)).owed)).toBeCloseTo(10, 2);
    await runSettlement(String(period));
    const stmts = await listStatements(v.id);
    expect(stmts).toHaveLength(1);
    expect(Number(stmts[0].amount)).toBeCloseTo(10, 2);
    expect(
      hasBell(await bells(v.ownerToken), 'commission_monthly_due', v.id),
    ).toBe(true);
    // تأكيد العمولة: الكشف يتدفع، ونهاية الشهر المفعّل زي ما هي بالظبط.
    await payCommissionByReceipt(v, 10);
    const after = await listStatements(v.id);
    expect(after[0].status).toBe('paid');
    expect((await vendorSubView(v.id)).subscriptionPaidUntil).toBe(paidUntil);
  });

  it('P18 — التجديد المبكر بيتكدّس: إيصال تانٍ في نفس الشهر يشتري شهرًا جديدًا (مش 409)', async () => {
    const today = cairoToday();
    const v = await makeSubVendor(restCat.id, 'مطعم تجديد مبكر');
    await payFirstByReceipt(v, 500);
    const first = (await vendorSubView(v.id)).subscriptionPaidUntil;
    expect(first).toBe(addCalMonth(String(today), 1));
    await payFirstByReceipt(v, 500);
    const second = (await vendorSubView(v.id)).subscriptionPaidUntil;
    expect(second).toBe(addCalMonth(String(first), 1));
    expect(second).toBe(addCalMonth(String(today), 2));
  });

  // ——— مصفوفة التفعيل الكاملة (أحمد 2026-12-10) ———
  it('A1 — 0/0: «تم الموافقة على كونك تاجر» وصلاحيات فورية بلا إشعار دفع', async () => {
    const v = await makeSubVendor(restCat.id, 'مطعم صفر صفر', 0);
    const a = await activationView(v.id, v.ownerToken);
    expect(a.activationState).toBe('active');
    expect(a.powersOn).toBe(true);
    const list = await bells(v.ownerToken);
    expect(hasBell(list, 'vendor_activated', v.id)).toBe(true);
    expect(hasBell(list, 'subscription_first_payment_due', v.id)).toBe(false);
    const p = await tryProduct(v.ownerToken, v.id, restCat.id);
    expect([200, 201]).toContain(p.status);
  });

  it('A2 — تجربة عند الاعتماد: صلاحيات كاملة، تنتهي → إشعار → موافقة/دفع → تفعيل', async () => {
    const owner = await freshUser();
    const pending = await makePendingVendor(
      owner,
      restCat.id,
      uniqName('مطعم تجربة اعتماد'),
    );
    const { status, body } = await approveVendor(pending.id, owner.id, {
      amountMonthly: 500,
      commissionPercent: 0,
      categoryId: restCat.id,
      activationMode: 'trial',
      trialDays: 3,
    });
    expect([200, 201]).toContain(status);
    expect(body.activation.activationState).toBe('trial');
    const ownerTok = await login(owner.phone);
    expect(
      hasBell(await bells(ownerTok), 'vendor_trial_started', pending.id),
    ).toBe(true);
    const p = await tryProduct(ownerTok, pending.id, restCat.id);
    expect([200, 201]).toContain(p.status);
    // انتهاء التجربة: نهاية التجربة ترجع لامبارح في DB الـsynthetic
    // والمهمة اليومية تشتغل لليوم (P2-2: لا تاريخ مستقبلي).
    await dbUpdate(
      `UPDATE vendors SET "trialEndsAt" = $2::date WHERE id = $1`,
      [pending.id, shiftDays(String(cairoToday()), -1)],
    );
    const job = await req('POST', '/subscriptions/admin/run-daily-job', admin, {
      date: cairoToday(),
    });
    expect([200, 201]).toContain(job.status);
    const a = await activationView(pending.id, ownerTok);
    expect(a.activationState).toBe('paused_terms');
    expect(a.powersOn).toBe(false);
    expect(
      hasBell(await bells(ownerTok), 'vendor_terms_paused', pending.id),
    ).toBe(true);
    const blocked = await tryProduct(ownerTok, pending.id, restCat.id);
    // R3-D133: the daily job at day >= 8 also suspends this vendor
    // (current-month subscription unpaid), and a suspended vendor's
    // product create is the standing suspended-vendor 400
    // contract (R4-D502: Arabic message) — powers off either way.
    // A paused-but-not-suspended vendor keeps the Arabic 403 (A3/A5).
    if (a.vendorStatus === 'suspended') {
      expect(blocked.status).toBe(400);
      expect(String(blocked.body?.message ?? '')).toContain(
        'النشاط موقوف مؤقتًا',
      );
    } else {
      expect(blocked.status).toBe(403);
    }
    const agreed = await agreeTerms(pending.id, ownerTok);
    expect(Boolean(agreed.needsPayment)).toBe(true);
    expect(agreed.ownerPaymentDetails).toBeTruthy();
    await payFirstByReceipt({ id: pending.id, ownerToken: ownerTok }, 500);
    const done = await activationView(pending.id, ownerTok);
    expect(done.activationState).toBe('active');
    expect(done.powersOn).toBe(true);
    const p2 = await tryProduct(ownerTok, pending.id, restCat.id);
    expect([200, 201]).toContain(p2.status);
  }, 180000);

  it('A3 — تجربة عمولة بس تنتهي بلا موافقة → وقف مؤقت، ثم موافقة → تفعيل', async () => {
    const owner = await freshUser();
    const pending = await makePendingVendor(
      owner,
      restCat.id,
      uniqName('مطعم تجربة عمولة'),
    );
    const { status } = await approveVendor(pending.id, owner.id, {
      revenueModel: 'commission',
      commissionPercent: 10,
      categoryId: restCat.id,
      activationMode: 'trial',
      trialDays: 2,
    });
    expect([200, 201]).toContain(status);
    const ownerTok = await login(owner.phone);
    const p = await tryProduct(ownerTok, pending.id, restCat.id);
    expect([200, 201]).toContain(p.status);
    await dbUpdate(
      `UPDATE vendors SET "trialEndsAt" = $2::date WHERE id = $1`,
      [pending.id, shiftDays(String(cairoToday()), -1)],
    );
    const job = await req('POST', '/subscriptions/admin/run-daily-job', admin, {
      date: cairoToday(),
    });
    expect([200, 201]).toContain(job.status);
    const a = await activationView(pending.id, ownerTok);
    expect(a.activationState).toBe('paused_terms');
    const blocked = await tryProduct(ownerTok, pending.id, restCat.id);
    expect(blocked.status).toBe(403);
    const agreed = await agreeTerms(pending.id, ownerTok);
    expect(agreed.activationState).toBe('active');
    const p2 = await tryProduct(ownerTok, pending.id, restCat.id);
    expect([200, 201]).toContain(p2.status);
  }, 180000);

  it('A4 — تغيير رسوم بتاريخ تنفيذ مستقبلي: إشعار، موافقة ودفع مبكر، تطبيق في التاريخ', async () => {
    const v = await makeSubVendor(restCat.id, 'مطعم تغيير رسوم', 0);
    const eff = shiftDays(String(cairoToday()), 5);
    const ch = await req(
      'POST',
      `/subscriptions/vendor/${v.id}/change-fees`,
      admin,
      {
        amountMonthly: 300,
        commissionPercent: 5,
        effectiveDate: eff,
      },
    );
    expect([200, 201]).toContain(ch.status);
    expect(hasBell(await bells(v.ownerToken), 'vendor_fee_change', v.id)).toBe(
      true,
    );
    // لسه شغال بالرسوم القديمة قبل التاريخ.
    const p = await tryProduct(v.ownerToken, v.id, restCat.id);
    expect([200, 201]).toContain(p.status);
    const agreed = await agreeTerms(v.id, v.ownerToken);
    expect(Boolean(agreed.needsPayment)).toBe(true);
    await payFirstByReceipt(v, 300);
    // الدفع المبكر: الشهر يبدأ من تاريخ التنفيذ.
    const view = await vendorSubView(v.id);
    expect(String(view.subscriptionPaidUntil || '')).toBe(
      addCalMonth(String(eff), 1),
    );
    // P2-2: تاريخ التنفيذ يرجع لليوم في DB الـsynthetic بدل تشغيل
    // المهمة بتاريخ مستقبلي؛ الدفع المبكر وpaidUntil كما هما.
    await dbUpdate(
      `UPDATE vendors
          SET "pendingTerms" = jsonb_set(
            "pendingTerms", '{effectiveDate}', to_jsonb($2::text))
        WHERE id = $1 AND "pendingTerms" IS NOT NULL`,
      [v.id, cairoToday()],
    );
    const job = await req('POST', '/subscriptions/admin/run-daily-job', admin, {
      date: cairoToday(),
    });
    expect([200, 201]).toContain(job.status);
    const a = await activationView(v.id, v.ownerToken);
    expect(a.activationState).toBe('active');
    expect(a.pendingTerms).toBeFalsy();
    expect(
      hasBell(await bells(v.ownerToken), 'vendor_terms_applied', v.id),
    ).toBe(true);
  }, 180000);

  it('A5 — تغيير رسوم يعدّي تاريخه بلا موافقة → وقف مؤقت لحد الموافقة/الدفع', async () => {
    const v = await makeSubVendor(restCat.id, 'مطعم رسوم وقف', 0);
    const eff = shiftDays(String(cairoToday()), 2);
    const ch = await req(
      'POST',
      `/subscriptions/vendor/${v.id}/change-fees`,
      admin,
      {
        amountMonthly: 200,
        commissionPercent: 0,
        effectiveDate: eff,
      },
    );
    expect([200, 201]).toContain(ch.status);
    await dbUpdate(
      `UPDATE vendors
          SET "pendingTerms" = jsonb_set(
            "pendingTerms", '{effectiveDate}', to_jsonb($2::text))
        WHERE id = $1 AND "pendingTerms" IS NOT NULL`,
      [v.id, shiftDays(String(cairoToday()), -1)],
    );
    const job = await req('POST', '/subscriptions/admin/run-daily-job', admin, {
      date: cairoToday(),
    });
    expect([200, 201]).toContain(job.status);
    const a = await activationView(v.id, v.ownerToken);
    expect(a.activationState).toBe('paused_terms');
    const blocked = await tryProduct(v.ownerToken, v.id, restCat.id);
    expect(blocked.status).toBe(403);
    await agreeTerms(v.id, v.ownerToken);
    await payFirstByReceipt(v, 200);
    const done = await activationView(v.id, v.ownerToken);
    expect(done.activationState).toBe('active');
    const p = await tryProduct(v.ownerToken, v.id, restCat.id);
    expect([200, 201]).toContain(p.status);
  }, 180000);

  it('A6 — سيناريو كامل: عميل يشتري ويدفع، تاجر يورّد، مندوب يوصّل، عمولة تتفحص', async () => {
    const v = await makeBothVendor();
    await agreeTerms(v.id, v.ownerToken);
    await payFirstByReceipt(v, 500);
    await registerInstapay(v.ownerToken, v.id);
    await req('PATCH', `/vendors/${v.id}/prep`, v.ownerToken, {
      prepMinutes: 0,
      pickupWindowMinutes: 5,
    });
    const product = await makeProduct(v.ownerToken, v.id, 200);
    const order = await makeOrder(v.id, product.id);
    await payOrder(order, v.ownerToken);
    expect(Number((await commissionView(v.id)).owed)).toBeCloseTo(20, 2);
    // مندوب حر معتمد يستلم المهمة ويوصّل بكود العميل.
    const courierUser = await freshUser();
    const reg = await req('POST', '/couriers/register', courierUser.token, {
      vehicleType: 'motorcycle',
      coverageAreas: ['ديرب نجم'],
      gpsAcknowledged: true,
    });
    expect([200, 201]).toContain(reg.status);
    const ap = await req(
      'PATCH',
      `/couriers/${reg.body.id}/approve`,
      admin,
      {},
    );
    expect(ap.status).toBe(200);
    const dels = await req('GET', '/deliveries?limit=100', admin);
    const task = mustRow(
      (Array.isArray(dels.body)
        ? asRows(dels.body)
        : (dels.body.items ?? [])
      ).find((d: ApiRow) => d.orderId === order.id),
    );
    expect(task).toBeTruthy();
    const acc = await req(
      'POST',
      `/deliveries/${task.id}/accept`,
      courierUser.token,
    );
    expect([200, 201]).toContain(acc.status);
    for (const st of ['picked_up', 'on_way', 'delivered']) {
      const r = await req(
        'PATCH',
        `/deliveries/${task.id}/status`,
        courierUser.token,
        { status: st },
      );
      expect([200, 201]).toContain(r.status);
    }
    const mine = await req('GET', '/deliveries/my-orders', customer.token);
    const myD = mustRow(
      asRows(asRows(mine.body)).find((d) => d.id === task.id),
    );
    expect(myD?.deliveryCodeSet).toBe(true);
    const conf = await req(
      'POST',
      `/deliveries/${task.id}/confirm-code`,
      customer.token,
      { code: String(myD.deliveryCode) },
    );
    expect([200, 201]).toContain(conf.status);
    const ord = await req('GET', `/orders/${order.id}`, admin);
    expect(ord.body.status).toBe('delivered');
    // عمولة نهاية الشهر على الطلب المدفوع الموصّل.
    await runSettlement(String(cairoToday().slice(0, 7)));
    const stmts = await listStatements(v.id);
    expect(stmts).toHaveLength(1);
    expect(Number(stmts[0].amount)).toBeCloseTo(20, 2);
  }, 180000);

  it('A7 — تفويض كامل: موظف تاجر بصلاحيات ممنوحة ينفّذ، وadmin-only محجوبة عن الفريق', async () => {
    const v = await makeSubVendor(restCat.id, 'مطعم تفويض فريق', 0);
    const emp = await freshUser();
    const inv = await req(
      'POST',
      `/vendors/${v.id}/team-invitations`,
      v.ownerToken,
      {
        name: 'PFIRST test user عام',
        phone: emp.phone,
        role: 'staff',
        permissions: [
          'products.create',
          'vendor_team.manage',
          'orders.confirm_payment',
        ],
      },
    );
    expect([200, 201]).toContain(inv.status);
    const acc = await req(
      'POST',
      `/team-invitations/${inv.body.id}/accept`,
      emp.token,
      {},
    );
    expect([200, 201]).toContain(acc.status);
    // منتج بصلاحية ممنوحة ينفّذ فعليًا.
    const p = await tryProduct(emp.token, v.id, restCat.id);
    expect([200, 201]).toContain(p.status);
    // إدارة الفريق بصلاحية ممنوحة تنفّذ (قراءة الفريق).
    const team = await req('GET', `/vendors/${v.id}/team`, emp.token);
    expect(team.status).toBe(200);
    // admin-only ما تتديش للفريق أصلًا.
    const bad = await req(
      'POST',
      `/vendors/${v.id}/team-invitations`,
      v.ownerToken,
      {
        name: 'PFIRST test user عام',
        phone: (await freshUser()).phone,
        role: 'staff',
        permissions: ['admin.users'],
      },
    );
    expect(bad.status).toBe(400);
  }, 180000);

  it('A8 — حماية التسلسل: موظف ما يمسحش مديره، والمدير يشيل الموظف فيرجع عميل', async () => {
    const v = await makeSubVendor(restCat.id, 'مطعم تسلسل', 0);
    const emp = await freshUser();
    const inv = await req(
      'POST',
      `/vendors/${v.id}/team-invitations`,
      v.ownerToken,
      {
        name: 'PFIRST test user عام',
        phone: emp.phone,
        role: 'staff',
        permissions: ['products.create', 'vendor_team.manage'],
      },
    );
    expect([200, 201]).toContain(inv.status);
    await req('POST', `/team-invitations/${inv.body.id}/accept`, emp.token, {});
    // محاولة حذف حساب المدير (التاجر) مرفوضة.
    const delMgr = await req('DELETE', `/admin/users/${v.owner.id}`, emp.token);
    expect(delMgr.status).toBe(403);
    // محاولة حذف نشاط المدير مرفوضة.
    const delVendor = await req('DELETE', `/vendors/${v.id}`, emp.token);
    expect(delVendor.status).toBe(403);
    // المدير يشيل الموظف → يرجع عميل عادي فورًا وحسابه شغال.
    const team = await req('GET', `/vendors/${v.id}/team`, v.ownerToken);
    const row = mustRow(
      asRows(asRows(team.body)).find((m) => m.userId === emp.id),
    );
    expect(row).toBeTruthy();
    const rm = await req(
      'DELETE',
      `/vendors/${v.id}/team/${row.id}`,
      v.ownerToken,
    );
    expect([200, 201]).toContain(rm.status);
    const after = await tryProduct(emp.token, v.id, restCat.id);
    expect(after.status).toBe(403);
    const me = await req('GET', '/auth/me', emp.token);
    expect(me.status).toBe(200);
    expect(me.body.id).toBe(emp.id);
  }, 180000);

  it('A9 — تفويض منصة كامل: موظف بصلاحية admin.users ممنوحة ينفّذ، وما يمسحش المالك', async () => {
    // دور مخصص بصلاحية كانت owner-only قبل كده.
    const role = await req('POST', '/admin/roles', admin, {
      name: uniqName('دور تفويض كامل'),
      permissions: ['admin.users', 'admin.config'],
      description: 'vendor-activation delegation',
    });
    expect([200, 201]).toContain(role.status);
    const staff = await freshUser();
    const assign = await req(
      'POST',
      `/admin/users/${staff.id}/assign-role`,
      admin,
      {
        customRoleId: role.body.id,
      },
    );
    expect([200, 201]).toContain(assign.status);
    // تنفيذ فعلي: قائمة المستخدمين بصلاحية ممنوحة.
    const users = await req('GET', '/admin/users?limit=5', staff.token);
    expect(users.status).toBe(200);
    // حماية التسلسل/المالك: حذف المالك مرفوض حتى بالصلاحية.
    const me = await req('GET', '/auth/me', admin);
    const delOwner = await req(
      'DELETE',
      `/admin/users/${me.body.id}`,
      staff.token,
    );
    expect(delOwner.status).toBe(403);
    // حذف نفسه مرفوض كمان (حماية ذاتية/تسلسل).
    const delSelf = await req(
      'DELETE',
      `/admin/users/${staff.id}`,
      staff.token,
    );
    expect(delSelf.status).toBe(403);
  }, 180000);
});
