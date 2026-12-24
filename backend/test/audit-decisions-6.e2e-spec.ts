// قرارات أحمد الستة (audit-decisions-6) — E2E عبر HTTP.
// D-16-01 نشر المنتجات (حكومي/أخبار محظور، عقارات مسموح) +
// F-A3 مستحق معلّق سطر منفصل + C2 تسميات الإيراد +
// قرار 5 العمولة على المحصّل بس + قرار 6 تأكيد الإيصال
// للمالك/التاجر بس (بلا كود — إثبات سلوك فقط).
// Typed view of the JSON bodies this suite reads over HTTP: each
// field it touches, in the shape it is used as. The index
// signature keeps untouched fields as plain JSON values.
interface ApiRow {
  [key: string]:
    string | number | boolean | null | ApiRow | ApiRow[] | string[];
  amount: number;
  body: string;
  code: string;
  commissions: number;
  csv: string;
  floor: string;
  id: string;
  nameAr: string;
  not: string;
  note: string;
  onlinePayableTotal: number;
  owed: number;
  ownerToken: string;
  paymentStatus: string;
  pendingOwed: number;
  phone: string;
  product: ApiRow;
  random: string;
  refunds: number;
  refundsOwed: number;
  slug: string;
  status: string;
  token: string;
  total: number;
  totals: ApiRow;
  vendors: string;
}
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

let phoneSeq = 0;
async function freshUser() {
  const phone = `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: 'AD ستة test user عام',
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
function uniqName(prefix: string) {
  return `${prefix} ${Date.now()}-${nameSeq++}`;
}

describe('Audit decisions 6 — D-16-01 / F-A3 / C2 / commission-on-collected / receipt-confirmation', () => {
  let admin: string;
  let govCat: ApiRow;
  let newsCat: ApiRow;
  let estateCat: ApiRow;
  let restCat: ApiRow;
  let customer: { token: string };

  beforeAll(async () => {
    admin = await ownerToken();
    // News section is owner-hidden publicly; the full category list
    // (incl. news/government) is owner/categories.manage only.
    const cats = await req('GET', '/categories', admin);
    expect(cats.status).toBe(200);
    govCat = (cats.body as unknown as ApiRow[]).find(
      (c) => c.slug === 'government',
    ) as ApiRow;
    newsCat = (cats.body as unknown as ApiRow[]).find(
      (c) => c.slug === 'news',
    ) as ApiRow;
    estateCat = (cats.body as unknown as ApiRow[]).find(
      (c) => c.slug === 'real-estate',
    ) as ApiRow;
    restCat = (cats.body as unknown as ApiRow[]).find(
      (c) => c.slug === 'restaurants',
    ) as ApiRow;
    expect(govCat).toBeTruthy();
    expect(newsCat).toBeTruthy();
    expect(estateCat).toBeTruthy();
    expect(restCat).toBeTruthy();
    customer = await freshUser();
  });

  async function vendorByName(nameAr: string) {
    const list = await req('GET', '/vendors', admin);
    expect(list.status).toBe(200);
    const rows = Array.isArray(list.body) ? list.body : list.body.vendors;
    const v = (rows as unknown as ApiRow[]).find(
      (row) => row.nameAr === nameAr,
    ) as ApiRow;
    expect(v).toBeTruthy();
    return v;
  }

  async function makeProduct(
    ownerToken: string,
    vendorId: string,
    price: number,
    categoryId: string,
  ) {
    return req('POST', `/vendors/${vendorId}/products`, ownerToken, {
      description: 'وصف منتج اختبار',
      nameAr: uniqName('منتج اختبار'),
      categoryId,
      price,
      stock: 100000,
    });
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

  async function makeCommissionVendor(price: number) {
    const owner = await freshUser();
    const { status, body } = await req('POST', '/vendors', owner.token, {
      nameAr: uniqName('مطعم عمولة فقط'),
      categoryId: restCat.id,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
    });
    expect([200, 201]).toContain(status);
    expect(body.status).toBe('pending');
    const appr = await req('POST', `/vendors/${body.id}/approve`, admin, {
      ownerId: owner.id,
      revenueModel: 'commission',
      commissionPercent: 10,
      categoryId: restCat.id,
    });
    expect([200, 201]).toContain(appr.status);
    const ownerTok = await login(owner.phone);
    await req(
      'POST',
      `/subscriptions/vendor/${body.id}/agree-terms`,
      ownerTok,
      {},
    );
    const pd = await req(
      'PATCH',
      `/vendors/${body.id}/payment-details`,
      ownerTok,
      {
        paymentDetails: {
          instapay: 'ad6@instapay',
          instapayName: 'محمد أحمد علي حسن',
          wallets: { vodafone: '01001234567' },
          walletNames: { vodafone: 'محمد أحمد علي حسن' },
        },
      },
    );
    expect(pd.status).toBe(200);
    const product = await makeProduct(ownerTok, body.id, price, restCat.id);
    expect([200, 201]).toContain(product.status);
    return { id: body.id, owner, ownerToken: ownerTok, product: product.body };
  }

  it('D-16-01 (a): نشر منتج في القسم الحكومي مرفوض 400', async () => {
    const gov = await vendorByName('مكتب بريد ديرب نجم');
    const ownerTok = await seedLogin('01000000012'); // owner4 مالك تاجرات الحكومة والأخبار
    const res = await makeProduct(ownerTok, gov.id, 100, govCat.id);
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toMatch(/الحكومي والأخبار/);
  });

  it('D-16-01 (b): نشر منتج في قسم الأخبار مرفوض 400', async () => {
    const news = await vendorByName('أخبار ديرب نجم');
    const ownerTok = await seedLogin('01000000012');
    const res = await makeProduct(ownerTok, news.id, 100, newsCat.id);
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toMatch(/الحكومي والأخبار/);
  });

  it('D-16-01 (c): نشر منتج عقاري مسموح 201 — الحارس الضيق ما يكسرش T5', async () => {
    const estate = await vendorByName('مكتب النجم للعقارات');
    // «ادفع الاشتراك الأول قبل النشر»: التاجر البذري لم يدفع بعد —
    // نفس سماح المالك في three-changes beforeAll، عشان الاختبار
    // يقيس حارس D-16-01 مش بوابة الاشتراك.
    const allow = await req(
      'POST',
      `/subscriptions/vendor/${estate.id}/grant-trial`,
      admin,
      { days: 365 },
    );
    expect([200, 201]).toContain(allow.status);
    const ownerTok = await seedLogin('01000000010'); // owner2 مالك العقارات
    const res = await makeProduct(ownerTok, estate.id, 250000, estateCat.id);
    expect([200, 201]).toContain(res.status);
    expect(res.body.id).toBeTruthy();
  });

  it('قرار 5 + قرار 6: طلب غير مدفوع عمولته صفر، والعميل لا يؤكد الإيصال (403)، وبعد الدفع العمولة 10%', async () => {
    const v = await makeCommissionVendor(100);
    const order = await makeOrder(v.id, v.product.id);
    // قرار 5 — الإثبات: قبل الدفع لا عمولة متراكمة ولا في التقارير.
    expect(await commissionOwed(v.id)).toBe(0);
    const countsBefore = await req(
      'GET',
      '/admin/reports/bookings-counts',
      admin,
    );
    expect(countsBefore.status).toBe(200);
    expect(Number(countsBefore.body.totals.commissions)).toBe(0);
    // قرار 6 — العميل يحاول تأكيد الإيصال: مرفوض 403 بالتصميم.
    const denied = await req(
      'POST',
      `/orders/${order.id}/confirm-receipt`,
      customer.token,
    );
    expect(denied.status).toBe(403);
    // التاجر يؤكد الإيصال — بعدها العمولة 10% من 100 = 10.
    await payOrder(order, v.ownerToken);
    expect(await commissionOwed(v.id)).toBeCloseTo(10, 2);
    const countsAfter = await req(
      'GET',
      '/admin/reports/bookings-counts',
      admin,
    );
    expect(Number(countsAfter.body.totals.commissions)).toBeCloseTo(10, 2);
  });

  it('F-A3: طلب استرداد pending يظهر «مستحق معلّق» منفصلًا عن المسترجع', async () => {
    const v = await makeCommissionVendor(100);
    const order = await makeOrder(v.id, v.product.id);
    await payOrder(order, v.ownerToken);
    // طلب استرداد على الطلب النشط المدفوع — requestRefund نفسه
    // يلغي الطلب وينشئ الطلب pending؛ إلغاء صريح قبله كان سينشئ
    // الطلب أصلًا فيرجع POST /refunds 409 (طلب حي موجود).
    const rf = await req('POST', '/refunds', customer.token, {
      orderId: order.id,
      reason: 'أريد استرداد المبلغ',
    });
    expect([200, 201]).toContain(rf.status);
    expect(rf.body.id).toBeTruthy();
    expect(rf.body.status).toBe('pending');
    const expected = Number(rf.body.amount);
    expect(expected).toBeGreaterThan(0);
    const counts = await req('GET', '/admin/reports/bookings-counts', admin);
    expect(counts.status).toBe(200);
    // السطر الجديد يحمل المبلغ المعلق كاملًا...
    expect(Number(counts.body.totals.pendingOwed)).toBeCloseTo(expected, 2);
    // ...بينما المسترجع الفعلي والمستحق المعتمد لم يتغيرا (صفر).
    expect(Number(counts.body.totals.refunds)).toBe(0);
    expect(Number(counts.body.totals.refundsOwed)).toBe(0);
    const rev = await req('GET', '/admin/reports/revenue', admin);
    expect(rev.status).toBe(200);
    expect(Number(rev.body.totals.pendingOwed)).toBeCloseTo(expected, 2);
    expect(Number(rev.body.totals.refunds)).toBe(0);
  });

  it('C2-DEF-01: التسميات توضح أن رقم bookings-counts إجمالي قيمة الطلبات لا الإيراد المحصّل', async () => {
    const counts = await req('GET', '/admin/reports/bookings-counts', admin);
    expect(counts.status).toBe(200);
    expect(String(counts.body.note)).toMatch(/إجمالي قيمة الطلبات/);
    expect(String(counts.body.note)).toMatch(/المدفوع فقط/);
    expect(String(counts.body.note)).toMatch(/مستحق معلّق/);
    const csvRes = await fetch(BASE + '/admin/reports/bookings-counts.csv', {
      headers: { Authorization: `Bearer ${admin}` },
    });
    expect(csvRes.status).toBe(200);
    const csv = await csvRes.text();
    expect(csv).toMatch(/إجمالي قيمة الطلبات/);
    expect(csv).toMatch(/مستحق معلّق/);
    expect(csv).toMatch(/ليست الإيراد المحصّل/);
  });
});
