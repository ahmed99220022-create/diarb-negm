// Typed view of the JSON this spec reads back from the API: every
// field the assertions below touch, with the type they rely on.
type ApiBody = {
  [key: string]: unknown;
  DateTimeFormat: string;
  adRevenue: string;
  amount: number;
  asOf: string;
  bkStatus: string;
  body: ApiBody;
  booking: string;
  bookingNumber: string;
  code: string;
  commission: number;
  costs: string;
  countFromUs: number;
  countToUs: number;
  courierId: string;
  creditorId: string;
  creditorName: string;
  debtorId: string;
  debtorName: string;
  deliveryCode: string;
  depositAmount: number;
  dueDate: string;
  dueFromUs: ApiBody;
  dueToUs: ApiBody;
  employee: ApiBody;
  employeeCommission: number;
  gaps: ApiBody[];
  id: string;
  items: ApiBody[];
  kind: string;
  length: number;
  message: string;
  name: string;
  nameAr: string;
  net: number;
  notes: ApiBody[];
  onlinePayableTotal: number;
  orderId: string;
  orderNumber: string;
  paymentStatus: string;
  product: ApiBody;
  profit: number;
  ref: string;
  refund: ApiBody;
  refundRequestNumber: string;
  requestNumber: string;
  scope: string;
  status: string;
  subscription: string;
  token: string;
  total: number;
  totalOwed: number;
  totalPrice: number;
  totals: ApiBody;
  vendor: ApiBody;
};

// find() can miss: fail loudly here instead of dereferencing undefined
// later (the specs assert these rows exist right after looking them up).
const must = <T>(value: T | undefined, label = 'expected row'): T => {
  if (value === undefined) throw new Error(`missing ${label}`);
  return value;
};
// المستحقات (ليه وعليه) — شريحة 5 من 8 من منسق ميزانية الشركة.
//
// Real HTTP against $API_BASE (default http://localhost:3000).
// The local API must be running with a seeded DB (SEED=true), exactly
// like fix-r2-finance.e2e-spec.ts.
// (عمولة الموظف والراتب المجدول يُزرعان في beforeAll بالـ APIs
// الحقيقية — كانا يأتيان من sim-merge.sql قبل دمج الفروع.)
// Every test builds its own fresh customer/orders/booking, so it is
// safe to run alongside the other e2e specs (fresh DB per run).
//
// - Owner sees every kind: overdue subscription, installment balance,
//   delivery-company COD cash, employee commission, pending refund
//   (vendor as debtor to the customer), salary/rent due soon, settlement.
// - Subscription total reconciles with GET /admin/reports/dues.
// - Scope: vendor sees only his own vendors' items; hall vendor sees
//   only his installment; customer sees only her own refunds; courier
//   sees only his own held COD cash; a stranger sees nothing.
// - Profit formula untouched (report still satisfies it).
// - Settlement (calc v2, b1e3399f): pays out ONLY platform-collected
//   money (settled card), never vendor-collected vodafone_cash —
//   creating one with no platform-held money is an honest 400
//   (net 0), pinned in beforeAll. The card gateway is OFF, so the
//   settled card session for the delivered order (أ) is seeded
//   directly in the TEST db (synthetic stand-in for the gateway
//   webhook; gateway stays OFF, no provider/card data). The order
//   itself is created/paid/delivered via real APIs.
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
    fullName: 'مستحقات اختبار عام أول',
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
const hallToken = () => seedLogin('01000000011', seedPassword());

async function seededRestaurant() {
  const vendors = await get('/vendors');
  expect(vendors.status).toBe(200);
  const vendor = must(
    (vendors.body as unknown as ApiBody[]).find((v) =>
      v.nameAr.includes('الشيف'),
    ),
    'vendor',
  );
  expect(vendor).toBeTruthy();
  const prods = await get(`/vendors/${vendor.id}/products`);
  expect(prods.status).toBe(200);
  const product = must(
    (prods.body as unknown as ApiBody[]).find((p) => p.nameAr.includes('فراخ')),
    'product',
  );
  expect(product).toBeTruthy();
  return { vendor, product };
}

async function makeOrder(
  token: string,
  vendorId: string,
  productId: string,
  method: string,
) {
  const { status, body } = await req('POST', '/orders', token, {
    vendorId,
    items: [{ productId, quantity: 1 }],
    deliveryType: 'delivery',
    paymentMethod: method,
    place: 'ديرب نجم',
  });
  expect([200, 201]).toContain(status);
  expect(body.id).toBeTruthy();
  return body;
}

async function makePaidOrder(
  customerToken: string,
  vTok: string,
  vendorId: string,
  productId: string,
  tag: string,
) {
  const order = await makeOrder(
    customerToken,
    vendorId,
    productId,
    'vodafone_cash',
  );
  const rn = `RCPT-BRC-${tag}-${Date.now()}`;
  const sub = await req('POST', `/orders/${order.id}/receipt`, customerToken, {
    method: 'vodafone_cash',
    receiptNumber: rn,
    amount: Number(order.onlinePayableTotal ?? order.total),
  });
  expect([200, 201]).toContain(sub.status);
  const conf = await req('POST', `/orders/${order.id}/confirm-payment`, vTok);
  expect([200, 201]).toContain(conf.status);
  expect(conf.body.paymentStatus).toBe('paid');
  return order;
}

// pg ships no types in this repo; this is the slice of its client
// API the spec actually uses (same shape as the notifications
// sibling spec).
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

// Seed ONE settled card checkout session in the TEST db only,
// simulating the gateway webhook having settled this order's money
// to the platform (settlementStatus='settled' is the ground truth
// computeSettlement reads for platform-held money). Gateway stays
// OFF: no checkout, no provider call, no card data.
async function seedSettledCardSession(
  orderId: string,
  customerId: string,
  amountEgp: number,
  tag: string,
) {
  const { Client } = (await import('pg')) as unknown as {
    Client: PgClientCtor;
  };
  const client = new Client({
    host: process.env.E2E_DB_HOST || '127.0.0.1',
    port: Number(process.env.E2E_DB_PORT || '5517'),
    user: process.env.E2E_DB_USER || 'diarbnegm',
    database: process.env.E2E_DB_NAME || 'diarbnegm_budgetrc',
  });
  await client.connect();
  try {
    const stamp = `${tag}-${Date.now()}`;
    const r = await client.query(
      `INSERT INTO card_gateway_checkout_sessions
         ("userId", purpose, "referenceId", "amountMinor", currency,
          status, provider, "providerSessionId", "idempotencyKey",
          "requestHash", metadata, "paidAt", "settlementStatus",
          "settledAt")
       VALUES ($1, 'order', $2, $3, 'EGP', 'paid', 'synthetic-e2e',
               $4, $5, $6, '{}'::jsonb, NOW(), 'settled', NOW())`,
      [
        customerId,
        orderId,
        Math.round(amountEgp * 100),
        `synthetic-session-${stamp}`,
        `synthetic-idem-${stamp}`,
        'a'.repeat(64),
      ],
    );
    expect(r.rowCount).toBe(1);
  } finally {
    await client.end();
  }
}

describe('budget-receivables (ليه وعليه)', () => {
  let owner = '';
  let vTok = '';
  let hTok = '';
  let customer: { id: string; token: string; phone: string };
  let stranger: { id: string; token: string; phone: string };
  let courier: { id: string; token: string; phone: string; courierId: string };
  let restaurant: { vendor: ApiBody; product: ApiBody };
  let hallBookingNo = '';
  let hallBalance = 0;
  let refundNo = '';
  let codOrderNo = '';
  let settlementNet = 0;
  let today = '';

  // Deliver an order whose delivery job already exists (paid
  // online: confirm-payment created it; COD: vendor confirm
  // created it) through the real courier stages + customer code.
  async function deliverViaCourier(orderId: string, vendorPrepZero = false) {
    if (vendorPrepZero) {
      // التاجر يجهّز فورًا: مهمة الطلب المدفوع readyAt بعد تجهيز
      // التاجر الافتراضي، والاستلام قبل الجاهزية 400 — prepMinutes
      // صفر عند التجهيز يعيد حساب جاهزية المهمة pending.
      const prep = await req('PATCH', `/orders/${orderId}/status`, vTok, {
        status: 'preparing',
        prepMinutes: 0,
      });
      expect([200, 201]).toContain(prep.status);
    }
    const pool = await get('/deliveries?status=pending', owner);
    expect(pool.status).toBe(200);
    const job = must(
      (pool.body as unknown as ApiBody[]).find((d) => d.orderId === orderId),
      'job',
    );
    expect(job).toBeTruthy();
    const acc = await req(
      'POST',
      `/deliveries/${job.id}/accept`,
      courier.token,
      {},
    );
    expect([200, 201]).toContain(acc.status);
    for (const stage of ['picked_up', 'on_way', 'delivered']) {
      const st = await req(
        'PATCH',
        `/deliveries/${job.id}/status`,
        courier.token,
        { status: stage },
      );
      expect([200, 201]).toContain(st.status);
    }
    const mine = await get('/deliveries/my-orders', customer.token);
    const code = String(
      must((mine.body as unknown as ApiBody[]).find((d) => d.id === job.id))
        ?.deliveryCode,
    );
    expect(code).toMatch(/^[0-9]{6}$/);
    const del = await req(
      'POST',
      `/deliveries/${job.id}/confirm-code`,
      customer.token,
      { code },
    );
    expect([200, 201]).toContain(del.status);
    expect(del.body.status).toBe('delivered');
  }

  beforeAll(async () => {
    owner = await ownerToken();
    vTok = await vendorToken();
    hTok = await hallToken();
    customer = await freshCustomer();
    stranger = await freshCustomer();
    restaurant = await seededRestaurant();
    today = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Cairo',
    }).format(new Date()); // server asOf is Cairo date, not UTC

    // مندوب جديد تابع لشركة توصيل (F16: company اسم ظاهر، لا قائمة خاصة).
    const courierUser = await freshCustomer();
    const reg = await req('POST', '/couriers/register', courierUser.token, {
      vehicleType: 'motorcycle',
      coverageAreas: ['ديرب نجم'],
      company: 'شركة البراق للتوصيل',
      gpsAcknowledged: true,
    });
    expect([200, 201]).toContain(reg.status);
    expect(reg.body.id).toBeTruthy();
    const ap = await req(
      'PATCH',
      `/couriers/${reg.body.id}/approve`,
      owner,
      {},
    );
    expect([200, 201]).toContain(ap.status);
    courier = { ...courierUser, courierId: reg.body.id };

    // (أ) طلب مدفوع يبقى مباعًا — أساس عمولة الموظف (120 × 2%).
    // عمولة موظف + راتب مجدول: كانا يأتيان من sim-merge.sql خارجي
    // قبل دمج الفروع الشقيقة؛ دلوقتي يُزرعان بالـ APIs الحقيقية
    // (موظف بنسبة 2% جالب للمطعم + مصروف رواتب 5000 بعد 5 أيام).
    const emp = await req('POST', '/admin/employees/with-user', owner, {
      phone: `011${Math.floor(10000000 + Math.random() * 89999999)}`,
      fullName: 'موظف مستحقات اختبار عام',
      jobTitle: 'موظف مبيعات',
    });
    expect([200, 201]).toContain(emp.status);
    const empId = emp.body.employee.id;
    expect(empId).toBeTruthy();
    const rate = await req(
      'PATCH',
      `/admin/employees/${empId}/commission-rate`,
      owner,
      { ratePercent: 2 },
    );
    expect([200, 201]).toContain(rate.status);
    const rec = await req(
      'PATCH',
      `/admin/vendors/${restaurant.vendor.id}/recruiter`,
      owner,
      { employeeId: empId },
    );
    expect([200, 201]).toContain(rec.status);
    const cats = await get('/finance/expense-categories', owner);
    expect(cats.status).toBe(200);
    const salCat = must(
      (cats.body as unknown as ApiBody[]).find(
        (c) => c.name === 'رواتب الموظفين',
      ),
      'salCat',
    );
    expect(salCat).toBeTruthy();
    const salDate = new Date(Date.now() + 5 * 86400000)
      .toISOString()
      .slice(0, 10);
    const sal = await req('POST', '/finance/expenses', owner, {
      date: salDate,
      label: 'رواتب مجدولة اختبار مستحقات',
      amount: 5000,
      categoryId: salCat.id,
    });
    expect([200, 201]).toContain(sal.status);

    const orderA = await makePaidOrder(
      customer.token,
      vTok,
      restaurant.vendor.id,
      restaurant.product.id,
      'A',
    );
    // يُسلَّم فعليًا بالمندوب: التسوية لا تصرف مالًا محصّلًا لدى
    // المنصة إلا بعد الاستحقاق (delivered) — انظر (هـ).
    await deliverViaCourier(orderA.id, true);
    const orderAAmount = Number(orderA.onlinePayableTotal ?? orderA.total);
    expect(orderAAmount).toBe(120);

    // (ب) طلب COD: تأكيد التاجر → مهمة توصيل → المندوب يقبل → يسلّم.
    // النقدية (120) بحوزة شركة البراق حتى تُسلَّم، والطلب مباع (120 × 2% عمولة).
    const cod = await makeOrder(
      customer.token,
      restaurant.vendor.id,
      restaurant.product.id,
      'cash_on_delivery',
    );
    codOrderNo = cod.orderNumber;
    // COD بلا إيصال: التاجر يقبل الطلب بـ PATCH status=confirmed
    // (confirm-payment مسار الأونلاين ويشترط إيصالًا معلّقًا) —
    // القبول يضع الطلب في مجمع التوصيل، ويبقى pending_cod.
    const codConf = await req('PATCH', `/orders/${cod.id}/status`, vTok, {
      status: 'confirmed',
      prepMinutes: 0,
    });
    expect([200, 201]).toContain(codConf.status);
    expect(codConf.body.paymentStatus).toBe('pending_cod');
    expect(codConf.body.status).toBe('confirmed');
    await deliverViaCourier(cod.id);

    // (ج) حجز قاعة: العربون 3000 من الإجمالي (10000 أساسي + علاوة
    // الخميس 20% حسب اليوم — يُقرأ الإجمالي الفعلي لا يُفترض).
    const resList = await get('/resources?type=hall');
    expect(resList.status).toBe(200);
    const hall = must(
      (resList.body as unknown as ApiBody[]).find((r) =>
        r.nameAr.includes('ليالينا'),
      ),
      'hall',
    );
    expect(hall).toBeTruthy();
    expect(Number(hall.depositAmount)).toBe(3000);
    const slotDay = new Date(Date.now() + (30 + (Date.now() % 200)) * 86400000);
    const slotDate = slotDay.toISOString().slice(0, 10);
    const { status: bkStatus, body: booking } = await req(
      'POST',
      '/bookings',
      customer.token,
      {
        resourceId: hall.id,
        date: slotDate,
        startTime: '12:00',
        hoursCount: 1,
        paymentMethod: 'instapay',
      },
    );
    expect([200, 201]).toContain(bkStatus);
    expect(Number(booking.totalPrice)).toBeGreaterThan(3000);
    hallBalance = Number(booking.totalPrice) - 3000;
    hallBookingNo = booking.bookingNumber;
    const brc = await req(
      'POST',
      `/bookings/${booking.id}/receipt`,
      customer.token,
      {
        method: 'instapay',
        receiptNumber: `RCPT-BRC-HALL-${Date.now()}`,
        amount: 3000,
      },
    );
    expect([200, 201]).toContain(brc.status);
    const bconf = await req(
      'POST',
      `/bookings/${booking.id}/confirm-payment`,
      hTok,
    );
    expect([200, 201]).toContain(bconf.status);
    expect(bconf.body.paymentStatus).toBe('partially_paid');

    // (د) طلب مدفوع يُلغى → مسترد معلّق 120 (التاجر مدين للعميل).
    const doomed = await makePaidOrder(
      customer.token,
      vTok,
      restaurant.vendor.id,
      restaurant.product.id,
      'D',
    );
    const cancelled = await req(
      'POST',
      `/orders/${doomed.id}/cancel`,
      customer.token,
      { reason: 'إلغاء اختبار مستحقات' },
    );
    expect([200, 201]).toContain(cancelled.status);
    expect(cancelled.body.refund).toBeTruthy();
    refundNo =
      cancelled.body.refund.requestNumber ??
      cancelled.body.refund.refundRequestNumber;
    expect(refundNo).toBeTruthy();

    // (هـ) تسوية تاجر بانتظار الصرف — calc v2 (b1e3399f): تصرف
    // فقط ما حصّلته المنصة فعلًا. مبيعات المطعم لحد هنا بحوزة
    // التاجر (vodafone_cash + نقدية COD)، فالإنشاء دلوقتي يترفض
    // 400 بصافي 0 (تثبيت اتجاه، كان الـfixture القديم يفترض
    // نجاحها من مبيعات التاجر). بعد زرع جلسة بطاقة مسوّاة
    // synthetic على الطلب (أ) المسلَّم (البوابة OFF — انظر
    // seedSettledCardSession) تنجح بصافٍ 120 بالضبط.
    const period = today.slice(0, 7);
    const refused = await req('POST', '/settlements', owner, {
      vendorId: restaurant.vendor.id,
      period,
    });
    expect(refused.status).toBe(400);
    expect(String(refused.body.message)).toContain('محصّل لدى المنصة');
    expect(String(refused.body.message)).toContain('الصافي المحسوب 0');
    await seedSettledCardSession(orderA.id, customer.id, orderAAmount, 'BRC');
    const st = await req('POST', '/settlements', owner, {
      vendorId: restaurant.vendor.id,
      period,
    });
    expect([200, 201]).toContain(st.status);
    expect(st.body.status).toBe('review');
    settlementNet = Number(st.body.net);
    expect(settlementNet).toBe(120);
  }, 180000);

  async function receivables(token?: string) {
    const r = await get('/finance/receivables', token);
    expect(r.status).toBe(200);
    return r.body;
  }

  test('المالك يرى كل الأنواع السبعة بإجماليات متصالحة', async () => {
    const d = await receivables(owner);
    expect(d.scope).toBe('all');
    expect(d.asOf).toBe(today);
    const kindsToUs = d.dueToUs.items.map((i: ApiBody) => i.kind);
    const kindsFromUs = d.dueFromUs.items.map((i: ApiBody) => i.kind);
    for (const k of ['subscription', 'installment', 'delivery_company'])
      expect(kindsToUs).toContain(k);
    for (const k of [
      'employee_commission',
      'refund',
      'salary_rent',
      'settlement',
    ])
      expect(kindsFromUs).toContain(k);
    // بواقي القسط: الإجمالي − العربون 3000، بتاريخ الحجز ورقمه.
    const inst = must(
      d.dueToUs.items.find((i: ApiBody) => i.kind === 'installment'),
      'inst',
    );
    expect(inst).toBeTruthy();
    expect(Number(inst.amount)).toBe(hallBalance);
    expect(inst.ref).toBe(hallBookingNo);
    expect(inst.creditorId).toBeTruthy();
    // نقدية COD: 120 بحوزة شركة البراق (مال التاجر فقط).
    const cod = must(
      d.dueToUs.items.find((i: ApiBody) => i.kind === 'delivery_company'),
      'cod',
    );
    expect(cod).toBeTruthy();
    expect(Number(cod.amount)).toBe(120);
    expect(cod.debtorName).toBe('شركة البراق للتوصيل');
    expect(cod.ref).toBe(codOrderNo);
    // مسترد معلّق: التاجر مدين للعميل بالمبلغ.
    const rf = must(
      d.dueFromUs.items.find((i: ApiBody) => i.kind === 'refund'),
      'rf',
    );
    expect(rf).toBeTruthy();
    expect(Number(rf.amount)).toBe(120);
    expect(rf.ref).toBe(refundNo);
    expect(rf.debtorId).toBe(restaurant.vendor.id);
    expect(rf.creditorId).toBe(customer.id);
    // عمولة موظف: طلبان مباعان × 120 × 2% = 4.8 (الملغي لا يُحسب).
    const comm = must(
      d.dueFromUs.items.find((i: ApiBody) => i.kind === 'employee_commission'),
      'comm',
    );
    expect(comm).toBeTruthy();
    expect(Number(comm.amount)).toBeCloseTo(4.8, 2);
    expect(comm.creditorName).toBeTruthy();
    // راتب مجدول: 5000 بعد 5 أيام.
    const sal = must(
      d.dueFromUs.items.find((i: ApiBody) => i.kind === 'salary_rent'),
      'sal',
    );
    expect(sal).toBeTruthy();
    expect(Number(sal.amount)).toBe(5000);
    expect(sal.status).toBe('due_soon');
    // تسوية بانتظار الصرف: بنفس صافي الخادم الملتقط عند الإنشاء.
    const stl = must(
      d.dueFromUs.items.find(
        (i: ApiBody) => i.kind === 'settlement' && i.ref === today.slice(0, 7),
      ),
      'stl',
    );
    expect(stl).toBeTruthy();
    expect(Number(stl.amount)).toBe(settlementNet);
    expect(stl.ref).toBe(today.slice(0, 7));
    // الإجماليات = مجموع البنود، والصافي = ليه − عليه.
    const sum = (items: ApiBody[]) =>
      items.reduce((a, i) => a + Number(i.amount), 0);
    expect(Number(d.totals.dueToUs)).toBeCloseTo(sum(d.dueToUs.items), 2);
    expect(Number(d.totals.dueFromUs)).toBeCloseTo(sum(d.dueFromUs.items), 2);
    expect(Number(d.totals.net)).toBeCloseTo(
      Number(d.totals.dueToUs) - Number(d.totals.dueFromUs),
      2,
    );
    expect(d.totals.countToUs).toBe(d.dueToUs.items.length);
    expect(d.totals.countFromUs).toBe(d.dueFromUs.items.length);
    // النموذجان مدمجان: بلا فجوات، وملاحظتا التنسيق موجودتان.
    expect(d.gaps).toEqual([]);
    expect(d.notes.map((n: ApiBody) => n.code).sort()).toEqual([
      'installment_model',
      'refund_loop',
    ]);
  });

  test('اشتراكات متأخرة: المجموع يطابق تقرير المستحقات الحالي', async () => {
    const d = await receivables(owner);
    const subTotal = d.dueToUs.items
      .filter((i: ApiBody) => i.kind === 'subscription')
      .reduce((a: number, i: ApiBody) => a + Number(i.amount), 0);
    expect(subTotal).toBeGreaterThan(0);
    const dues = await get('/admin/reports/dues', owner);
    expect(dues.status).toBe(200);
    expect(typeof dues.body.totalOwed).toBe('number');
    expect(subTotal).toBeCloseTo(Number(dues.body.totalOwed), 2);
    // كل بند اشتراك بتاريخ استحقاق أول الشهر وحالة متأخر/مستحق.
    for (const i of d.dueToUs.items.filter(
      (x: ApiBody) => x.kind === 'subscription',
    )) {
      expect(String(i.dueDate)).toMatch(/^\d{4}-\d{2}-01$/);
      expect(['overdue', 'due']).toContain(i.status);
      expect(Number(i.amount)).toBeGreaterThan(0);
    }
  });

  test('نطاق التاجر: صاحب المطعم يرى مستحقات تجاره هو فقط', async () => {
    const d = await receivables(vTok);
    expect(d.scope).toBe('vendor');
    const kinds = [...d.dueToUs.items, ...d.dueFromUs.items].map(
      (i: ApiBody) => i.kind,
    );
    expect(kinds).toContain('subscription');
    expect(kinds).toContain('refund');
    expect(kinds).toContain('settlement');
    expect(kinds).toContain('delivery_company');
    expect(kinds).not.toContain('installment'); // حجز القاعة لتاجر آخر.
    expect(kinds).not.toContain('salary_rent');
    expect(kinds).not.toContain('employee_commission');
    // بنوده مجموعة جزئية من بنود المالك (نفس المعرفات — لا تسريب).
    const all = await receivables(owner);
    const ownerIds = new Set(
      [...all.dueToUs.items, ...all.dueFromUs.items].map((i: ApiBody) => i.id),
    );
    for (const i of [...d.dueToUs.items, ...d.dueFromUs.items])
      expect(ownerIds.has(i.id)).toBe(true);
    // بنود المطعم نفسه حاضرة (صاحب الحساب يملك أنشطة أخرى أيضًا،
    // فاشتراكاته ليست للمطعم وحده — المجموعة الجزئية هي الضمان).
    expect(
      d.dueToUs.items.some(
        (i: ApiBody) =>
          i.kind === 'subscription' && i.debtorId === restaurant.vendor.id,
      ),
    ).toBe(true);
    expect(
      d.dueFromUs.items.some(
        (i: ApiBody) =>
          i.kind === 'refund' && i.debtorId === restaurant.vendor.id,
      ),
    ).toBe(true);
    expect(
      d.dueFromUs.items.some(
        (i: ApiBody) =>
          i.kind === 'settlement' && i.creditorId === restaurant.vendor.id,
      ),
    ).toBe(true);
    expect(
      d.dueToUs.items.some(
        (i: ApiBody) =>
          i.kind === 'delivery_company' &&
          i.creditorId === restaurant.vendor.id,
      ),
    ).toBe(true);
  });

  test('نطاق تاجر القاعة: يرى باقي قسطه، لا مستحقات المطعم', async () => {
    const d = await receivables(hTok);
    expect(d.scope).toBe('vendor');
    const inst = d.dueToUs.items.filter(
      (i: ApiBody) => i.kind === 'installment',
    );
    expect(inst.length).toBe(1);
    expect(Number(inst[0].amount)).toBe(hallBalance);
    expect(inst[0].ref).toBe(hallBookingNo);
    // لا بند واحد يخص المطعم (اشتراك/مسترد/تسوية/نقدية).
    for (const i of [...d.dueToUs.items, ...d.dueFromUs.items]) {
      expect(i.debtorId).not.toBe(restaurant.vendor.id);
      expect(i.creditorId).not.toBe(restaurant.vendor.id);
    }
    expect(
      d.dueFromUs.items.filter((i: ApiBody) => i.kind === 'refund').length,
    ).toBe(0);
  });

  test('نطاق العميل: يرى مسترداته هو فقط، ولا شيء «ليه»', async () => {
    const d = await receivables(customer.token);
    expect(d.scope).toBe('customer');
    expect(d.dueToUs.items).toEqual([]);
    expect(d.dueFromUs.items.length).toBe(1);
    const rf = d.dueFromUs.items[0];
    expect(rf.kind).toBe('refund');
    expect(rf.ref).toBe(refundNo);
    expect(rf.creditorId).toBe(customer.id);
    expect(Number(rf.amount)).toBe(120);
  });

  test('نطاق المندوب: يرى النقدية التي بحوزته هو فقط', async () => {
    const d = await receivables(courier.token);
    expect(d.scope).toBe('courier');
    expect(d.dueToUs.items.length).toBe(1);
    const cod = d.dueToUs.items[0];
    expect(cod.kind).toBe('delivery_company');
    expect(cod.debtorId).toBe(courier.courierId);
    expect(cod.ref).toBe(codOrderNo);
    expect(d.dueFromUs.items).toEqual([]);
  });

  test('عميل غريب: لا يرى أي مستحق', async () => {
    const d = await receivables(stranger.token);
    expect(d.scope).toBe('customer');
    expect(d.dueToUs.items).toEqual([]);
    expect(d.dueFromUs.items).toEqual([]);
  });

  test('بلا توكن: 401', async () => {
    const r = await get('/finance/receivables');
    expect(r.status).toBe(401);
  });

  test('معادلة الربح الثابتة لم تُمس: التقرير المالي ما زال يصالحها', async () => {
    const r = await get('/finance/report', owner);
    expect(r.status).toBe(200);
    const t = r.body.totals;
    // عمولة الموظفين مصروف قائمة دخل (قرار أحمد 2026-12-08 23:09)
    // — المعادلة تشملها بعد دمج نموذج الإحالة.
    expect(Number(t.employeeCommission)).toBeCloseTo(4.8, 2);
    expect(Number(t.profit)).toBeCloseTo(
      Number(t.commission) +
        Number(t.subscription) +
        Number(t.adRevenue) -
        Number(t.costs) -
        Number(t.employeeCommission ?? 0),
      2,
    );
  });
});
