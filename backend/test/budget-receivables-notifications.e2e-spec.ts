// Typed view of the JSON this spec reads back from the API: every
// field the assertions below touch, with the type they rely on.
type ApiBody = {
  [key: string]: unknown;
  Client: string;
  DateTimeFormat: string;
  action: string;
  adRevenue: string;
  amount: number;
  asOf: string;
  attempted: boolean;
  bkStatus: string;
  body: ApiBody;
  bodyAr: string;
  booking: string;
  bookingNumber: string;
  checked: number;
  code: string;
  commission: number;
  costs: string;
  created: ApiBody[];
  createdCount: number;
  data: ApiBody;
  deliveryCode: string;
  depositAmount: number;
  details: ApiBody;
  dueFromUs: ApiBody;
  dueToUs: ApiBody;
  employee: ApiBody;
  employeeCommission: number;
  failed: number;
  id: string;
  items: ApiBody[];
  kind: string;
  length: number;
  level: string;
  message: string;
  name: string;
  net: number;
  nameAr: string;
  onlinePayableTotal: number;
  orderId: string;
  orderNumber: string;
  paymentStatus: string;
  product: ApiBody;
  profit: number;
  push: ApiBody;
  receivableId: string;
  recipients: number;
  ref: string;
  refund: ApiBody;
  refundRequestNumber: string;
  requestNumber: string;
  rowCount: number;
  sent: number;
  status: string;
  subscribed: boolean;
  subscription: string;
  subscriptions: number;
  titleAr: string;
  token: string;
  total: number;
  totalPrice: number;
  totals: ApiBody;
  type: string;
  vendor: ApiBody;
};

// find() can miss: fail loudly here instead of dereferencing undefined
// later (the specs assert these rows exist right after looking them up).
const must = <T>(value: T | undefined, label = 'expected row'): T => {
  if (value === undefined) throw new Error(`missing ${label}`);
  return value;
};
// إشعارات المستحقات (متابعة شريحة المستحقات — قاعدة الإشعارات العامة
// Ahmed 2026-12-08 22:26: push + صف جرس لكل طرف معني).
//
// Real HTTP against $API_BASE (default http://localhost:3000).
// The local API must be running with a seeded DB (SEED=true), exactly
// like budget-receivables.e2e-spec.ts, AND with
// (عمولة الموظف والراتب المجدول يُزرعان في beforeAll بالـ APIs
// الحقيقية — كانا يأتيان من sim-merge.sql قبل دمج الفروع.)
// VAPID must be configured in the test backend (boot-api.sh generates
// test keys) so the push attempt is measurable; the owner's push
// subscription uses a dead FCM-shaped endpoint (fake token) — the
// send attempt fails/prunes at FCM and is reported (sent 0, failed 1).
// Every test builds its own fresh customer/orders/booking, so it is
// safe to run alongside the other e2e specs (fresh DB per run).
//
// - Overdue refund: bell reaches BOTH parties (vendor owner + customer),
//   and NOBODY else (not the owner — he is neither debtor nor creditor
//   for a refund — not the stranger, courier, or hall vendor).
// - Due-soon (installment + COD + subscription + settlement + salary +
//   commission): bell reaches the owner + the concerned party.
// - Settlement (calc v2, b1e3399f): a settlement pays out ONLY money
//   the platform actually collected (settled card), never the
//   vendor-collected vodafone_cash sales — creating one before any
//   platform-held money exists is an honest 400 (net 0), pinned
//   below. The card gateway is OFF (no real checkout/webhook in
//   e2e), so the settled card session that makes the delivered
//   order's 120 platform-held is seeded directly in the TEST db
//   (same synthetic precedent as backdateRefund); the order itself
//   is created, paid and delivered through the real APIs, and the
//   settlement + receivable + notification all go through real
//   HTTP. Seeding a settled session does not enable the gateway.
// - Each receivable is notified once per state: a second check sends
//   nothing; a due_soon → overdue transition sends exactly one more.
// - Manual check: owner only (vendor 403, no token 401).
// - Profit formula untouched.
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
    fullName: 'إشعارات مستحقات اختبار عام أول',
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
  const rn = `RCPT-BRCN-${tag}-${Date.now()}`;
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

// A syntactically valid subscription whose endpoint refuses connections
// instantly (port 9, discard) — the send attempt fails fast, offline
// (same trick as push-prep.e2e-spec.ts).
function deadEndpoint(tag: string) {
  return {
    endpoint: `https://fcm.googleapis.com/fcm/send/rcn-${tag}`,
    keys: {
      p256dh:
        'BGsX0fLhLEJH-Lzm5WOkQPJ3A32BLeszoPShOUXYmMKWT-NC4v4af5uO5-tKfA-eFivOM1drMV7Oy7ZAaDe_UfU',
      auth: 'tBHItJI5svbpez7KI4CCXg',
    },
    userAgent: 'rcn-e2e',
  };
}

// Backdate a refund request in the TEST db only (no API exposes
// createdAt): a fresh pending refund becomes overdue (age > 7 days).
// Needs E2E_DB_* env (set by run-e2e.sh). The refund id comes from the
// receivables item id (`ref:<uuid>`).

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

async function testDbClient(): Promise<PgClient> {
  const { Client } = (await import('pg')) as unknown as {
    Client: PgClientCtor;
  };
  const client = new Client({
    host: process.env.E2E_DB_HOST || '127.0.0.1',
    port: Number(process.env.E2E_DB_PORT || '5517'),
    user: process.env.E2E_DB_USER || 'diarbnegm',
    database: process.env.E2E_DB_NAME || 'diarbnegm_budgetrcn',
  });
  await client.connect();
  return client;
}

async function backdateRefund(refundItemId: string, days: number) {
  const client = await testDbClient();
  try {
    const id = refundItemId.replace(/^ref:/, '');
    const r = await client.query(
      'UPDATE refund_requests SET "createdAt" = NOW() - ($1 || \' days\')::interval WHERE id = $2',
      [String(days), id],
    );
    expect(r.rowCount).toBe(1);
  } finally {
    await client.end();
  }
}

// Seed ONE settled card checkout session in the TEST db only,
// simulating the gateway webhook having settled this order's money
// to the platform merchant account (settlementStatus='settled' is
// the ground truth computeSettlement reads for platform-held
// money). The card gateway stays OFF: no checkout is created, no
// provider is called, no card data exists — this row is the
// synthetic stand-in for a collection that cannot happen while the
// gateway is disabled, exactly like backdateRefund stands in for
// the passage of time. Without it there is honestly nothing for a
// settlement to pay out (vendor-collected sales are the vendor's
// already), which the fixture pins as a 400 before seeding.
async function seedSettledCardSession(
  orderId: string,
  customerId: string,
  amountEgp: number,
  tag: string,
) {
  const client = await testDbClient();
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

describe('budget-receivables-notifications (إشعارات المستحقات)', () => {
  jest.setTimeout(60000);
  let owner = '';
  let vTok = '';
  let hTok = '';
  let customer: { id: string; token: string; phone: string };
  let stranger: { id: string; token: string; phone: string };
  let courier: { id: string; token: string; phone: string; courierId: string };
  let restaurant: { vendor: ApiBody; product: ApiBody };
  let hallBookingNo = '';
  let codOrderNo = '';
  let refundNo1 = '';
  let refundItemId1 = '';
  let refundNo2 = '';
  let refundItemId2 = '';
  let installmentItemId = '';
  let codItemId = '';
  let settlementItemId = '';
  let today = '';

  // Deliver an order whose delivery job already exists (paid online:
  // confirm-payment created it; COD: vendor confirm created it)
  // through the real courier stages + customer code.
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
    // مراحل بطاقة المهمة (أحمد 2026-12-08): قبول ← استلام ← على
    // الطريق ← «تم التسليم» تطلب كود العميل، والتأكيد بالكود يُتمّ
    // التسليم (القفز المباشر لـ delivered صار 400 — توقع هارنس قديم).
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

    // اشتراك push ميت للمالك: محاولة الإرسال تُقاس (تُرفض فورًا).
    const sub = await req(
      'POST',
      '/push/subscriptions',
      owner,
      deadEndpoint(`owner-${Date.now()}`),
    );
    expect([200, 201]).toContain(sub.status);
    expect(sub.body.subscribed).toBe(true);

    // مندوب جديد تابع لشركة توصيل.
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

    // (أ) طلب مدفوع يبقى مباعًا — أساس عمولة الموظف.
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
    // الطلب (أ) يُسلَّم فعليًا بالمندوب: التسوية لا تصرف مالًا
    // محصّلًا لدى المنصة إلا بعد الاستحقاق (delivered) — التسليم
    // الحقيقي هنا، وجلسة البطاقة المسوّاة تُزرع لاحقًا عند (و).
    await deliverViaCourier(orderA.id, true);
    const orderAAmount = Number(orderA.onlinePayableTotal ?? orderA.total);
    expect(orderAAmount).toBe(120);

    // (ب) طلب COD: تأكيد التاجر → مهمة توصيل → المندوب يقبل → يسلّم.
    // النقدية (120) بحوزة شركة البراق، والاستحقاق اليوم (قادم).
    const cod = await makeOrder(
      customer.token,
      restaurant.vendor.id,
      restaurant.product.id,
      'cash_on_delivery',
    );
    codOrderNo = cod.orderNumber;
    const codConf = await req('PATCH', `/orders/${cod.id}/status`, vTok, {
      status: 'confirmed',
      prepMinutes: 0,
    });
    expect([200, 201]).toContain(codConf.status);
    expect(codConf.body.paymentStatus).toBe('pending_cod');
    await deliverViaCourier(cod.id);

    // (ج) حجز قاعة بعد 3 أيام: العربون 3000 من الإجمالي — الباقي
    // قسط قادم خلال 7 أيام (المدين العميل، والدائن تاجر القاعة).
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
    const slotDay = new Date(Date.now() + 3 * 86400000);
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
    hallBookingNo = booking.bookingNumber;
    const brc = await req(
      'POST',
      `/bookings/${booking.id}/receipt`,
      customer.token,
      {
        method: 'instapay',
        receiptNumber: `RCPT-BRCN-HALL-${Date.now()}`,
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

    // (د) مسترد معلّق 120 (التاجر مدين للعميل) — يُرجَع 10 أيام
    // فيصبح متأخرًا (العمر > 7 أيام).
    const doomed1 = await makePaidOrder(
      customer.token,
      vTok,
      restaurant.vendor.id,
      restaurant.product.id,
      'D1',
    );
    const cancelled1 = await req(
      'POST',
      `/orders/${doomed1.id}/cancel`,
      customer.token,
      { reason: 'إلغاء اختبار إشعارات 1' },
    );
    expect([200, 201]).toContain(cancelled1.status);
    expect(cancelled1.body.refund).toBeTruthy();
    refundNo1 =
      cancelled1.body.refund.requestNumber ??
      cancelled1.body.refund.refundRequestNumber;
    expect(refundNo1).toBeTruthy();

    // (هـ) مسترد ثانٍ حديث (قادم أولًا) — لاختبار الانتقال
    // قادم ← متأخر في فحص لاحق.
    const doomed2 = await makePaidOrder(
      customer.token,
      vTok,
      restaurant.vendor.id,
      restaurant.product.id,
      'D2',
    );
    const cancelled2 = await req(
      'POST',
      `/orders/${doomed2.id}/cancel`,
      customer.token,
      { reason: 'إلغاء اختبار إشعارات 2' },
    );
    expect([200, 201]).toContain(cancelled2.status);
    expect(cancelled2.body.refund).toBeTruthy();
    refundNo2 =
      cancelled2.body.refund.requestNumber ??
      cancelled2.body.refund.refundRequestNumber;
    expect(refundNo2).toBeTruthy();

    // (و) تسوية تاجر بانتظار الصرف — calc v2 (b1e3399f): التسوية
    // تصرف فقط ما حصّلته المنصة فعلًا. كل مبيعات المطعم لحد هنا
    // بحوزة التاجر (vodafone_cash + نقدية COD عند الشركة)، فإنشاء
    // تسوية دلوقتي لازم يترفض 400 بصافي محسوب 0 — ده تثبيت اتجاه
    // التسوية، مش عيب (كان الـfixture القديم يتوقع نجاحها بصافٍ
    // 120 من مبيعات التاجر نفسها، فبقى 0/9).
    const period = today.slice(0, 7);
    const refused = await req('POST', '/settlements', owner, {
      vendorId: restaurant.vendor.id,
      period,
    });
    expect(refused.status).toBe(400);
    expect(String(refused.body.message)).toContain('محصّل لدى المنصة');
    expect(String(refused.body.message)).toContain('الصافي المحسوب 0');
    // مال محصّل لدى المنصة فعلًا: جلسة بطاقة مسوّاة synthetic في
    // DB الاختبار فقط (البوابة OFF — انظر seedSettledCardSession)
    // على الطلب (أ) المسلَّم، بمبلغه 120. دلوقتي بس التسوية تنجح
    // وبصافٍ 120 بالضبط — لا عمولة مخصومة هنا (العمولة دفتر
    // مستحقات لوحده) ولا مبيعات تاجر مدفوعة تاني.
    await seedSettledCardSession(orderA.id, customer.id, orderAAmount, 'BRCN');
    const st = await req('POST', '/settlements', owner, {
      vendorId: restaurant.vendor.id,
      period,
    });
    expect([200, 201]).toContain(st.status);
    expect(st.body.status).toBe('review');
    expect(Number(st.body.net)).toBe(120);

    // معرّفات بنود المستردات/القسط/COD من نقطة المستحقات نفسها
    // (المعرّف المستقر هو مفتاح الحالة المرسلة).
    const d = await get('/finance/receivables', owner);
    expect(d.status).toBe(200);
    const all = [...d.body.dueToUs.items, ...d.body.dueFromUs.items];
    const rf1 = must(
      all.find((i: ApiBody) => i.kind === 'refund' && i.ref === refundNo1),
      'rf1',
    );
    expect(rf1).toBeTruthy();
    refundItemId1 = rf1.id;
    const rf2 = must(
      all.find((i: ApiBody) => i.kind === 'refund' && i.ref === refundNo2),
      'rf2',
    );
    expect(rf2).toBeTruthy();
    refundItemId2 = rf2.id;
    const inst = must(
      all.find(
        (i: ApiBody) => i.kind === 'installment' && i.ref === hallBookingNo,
      ),
      'inst',
    );
    expect(inst).toBeTruthy();
    installmentItemId = inst.id;
    const codItem = must(
      all.find(
        (i: ApiBody) => i.kind === 'delivery_company' && i.ref === codOrderNo,
      ),
      'codItem',
    );
    expect(codItem).toBeTruthy();
    codItemId = codItem.id;
    const setl = must(
      all.find((i: ApiBody) => i.kind === 'settlement'),
      'setl',
    );
    expect(setl).toBeTruthy();
    expect(Number(setl.amount)).toBe(120);
    settlementItemId = setl.id;

    // إرجاع المسترد الأول 10 أيام → متأخر قبل أول فحص.
    await backdateRefund(refundItemId1, 10);
    const d2 = await get('/finance/receivables', owner);
    expect(d2.status).toBe(200);
    const rf1b = must(
      [...d2.body.dueToUs.items, ...d2.body.dueFromUs.items].find(
        (i: ApiBody) => i.id === refundItemId1,
      ),
      'rf1b',
    );
    expect(rf1b).toBeTruthy();
    expect(rf1b.status).toBe('overdue');
  }, 180000);

  // صفوف جرس مستخدم ما من نوع receivable_alert.
  async function bell(token: string) {
    const r = await get('/notifications?limit=100', token);
    expect(r.status).toBe(200);
    expect(Array.isArray(r.body)).toBe(true);
    return (r.body as unknown as ApiBody[]).filter(
      (n) => n.type === 'receivable_alert',
    );
  }
  const bellHas = (rows: ApiBody[], receivableId: string, level?: string) =>
    rows.some(
      (n) =>
        n.data?.receivableId === receivableId &&
        (level === undefined || n.data?.level === level),
    );

  async function check(token: string) {
    return req('POST', '/finance/receivables/check', token, {});
  }

  test('الفحص اليدوي يرسل تنبيهات جديدة مع ملخص push', async () => {
    // إشعارات الإعداد (تسليم/تسوية) أرسلت لاشتراك المالك الميت
    // فحذفه الـprune الصحيح (404/410 من FCM الوهمي) قبل الفحص —
    // إعادة اشتراك قبل الفحص اليدوي كما في budget-alerts، حتى
    // تُقاس محاولة push الفحص نفسه لا أثر إشعارات سابقة.
    const resub = await req(
      'POST',
      '/push/subscriptions',
      owner,
      deadEndpoint(`owner-check-${Date.now()}`),
    );
    expect([200, 201]).toContain(resub.status);
    expect(resub.body.subscribed).toBe(true);
    const r = await check(owner);
    expect([200, 201]).toContain(r.status);
    expect(r.body.asOf).toBe(today);
    expect(Number(r.body.createdCount)).toBeGreaterThan(0);
    expect(r.body.checked).toBeGreaterThan(0);
    const created = r.body.created;
    // المسترد المتأخر حاضر (مرة واحدة، بمستوى متأخر).
    const over = created.filter((c) => c.receivableId === refundItemId1);
    expect(over).toHaveLength(1);
    expect(over[0].level).toBe('overdue');
    expect(Number(over[0].amount)).toBe(120);
    // القادم حاضر: القسط + نقدية COD + المسترد الحديث.
    const soon = created
      .filter((c) => c.level === 'due_soon')
      .map((c) => c.receivableId);
    expect(soon).toContain(installmentItemId);
    expect(soon).toContain(codItemId);
    expect(soon).toContain(refundItemId2);
    // اشتراك الشهر الحالي + تسوية + راتب مجدول + عمولة
    // موظف — كلها قادمة وتصل للمالك.
    const kinds = created.map((c) => c.kind);
    expect(kinds).toContain('subscription');
    expect(kinds).toContain('settlement');
    // بند التسوية نفسه: مرة واحدة، قادم، وبمبلغ الصافي المحصّل
    // لدى المنصة (120) لا بمبيعات التاجر.
    const setlCreated = created.filter(
      (c) => c.receivableId === settlementItemId,
    );
    expect(setlCreated).toHaveLength(1);
    expect(setlCreated[0].kind).toBe('settlement');
    expect(setlCreated[0].level).toBe('due_soon');
    expect(Number(setlCreated[0].amount)).toBe(120);
    expect(kinds).toContain('salary_rent');
    expect(kinds).toContain('employee_commission');
    // محاولة push فعلية خرجت لاشتراك المالك الميت (يرفض الاتصال):
    // تنبيه قادم واحد على الأقل يحمل attempted=true مع اشتراك واحد
    // مرسَل إليه وفشل واحد — جهاز حقيقي مشترك كان سيستلمها.
    const withPush = must(
      created.find((c) => c.push?.attempted === true),
      'withPush',
    );
    expect(withPush).toBeTruthy();
    expect(Number(withPush.push.subscriptions)).toBeGreaterThanOrEqual(1);
    expect(Number(withPush.push.sent)).toBe(0);
    expect(Number(withPush.push.failed)).toBeGreaterThanOrEqual(1);
  });

  test('إشعار المتأخر يصل للطرفين في الجرس: التاجر المدين + العميل الدائن', async () => {
    const vBell = await bell(vTok);
    expect(bellHas(vBell, refundItemId1, 'overdue')).toBe(true);
    const cBell = await bell(customer.token);
    expect(bellHas(cBell, refundItemId1, 'overdue')).toBe(true);
    // نص الإشعار عربي ويذكر المبلغ والطرفين.
    const row = must(
      cBell.find((n) => n.data?.receivableId === refundItemId1),
      'row',
    );
    expect(row.titleAr).toContain('متأخر');
    expect(row.bodyAr).toContain('120');
  });

  test('إشعار المتأخر لا يصل لغير المعنيين: لا المالك ولا الغريب ولا المندوب ولا تاجر القاعة', async () => {
    // المالك ليس طرفًا في مسترد (المدين التاجر والدائن العميل).
    expect(bellHas(await bell(owner), refundItemId1, 'overdue')).toBe(false);
    expect(bellHas(await bell(stranger.token), refundItemId1, 'overdue')).toBe(
      false,
    );
    expect(bellHas(await bell(courier.token), refundItemId1, 'overdue')).toBe(
      false,
    );
    expect(bellHas(await bell(hTok), refundItemId1, 'overdue')).toBe(false);
  });

  test('إشعار القادم يصل للمالك والطرف المعني: القسط والتوصيل', async () => {
    // القسط: المالك + العميل المدين + تاجر القاعة الدائن.
    expect(bellHas(await bell(owner), installmentItemId, 'due_soon')).toBe(
      true,
    );
    expect(
      bellHas(await bell(customer.token), installmentItemId, 'due_soon'),
    ).toBe(true);
    expect(bellHas(await bell(hTok), installmentItemId, 'due_soon')).toBe(true);
    // القسط لا يصل لتاجر المطعم (تاجر آخر) ولا للغريب.
    expect(bellHas(await bell(vTok), installmentItemId, 'due_soon')).toBe(
      false,
    );
    expect(
      bellHas(await bell(stranger.token), installmentItemId, 'due_soon'),
    ).toBe(false);
    // نقدية COD: المالك + المندوب المدين + تاجر المطعم الدائن.
    expect(bellHas(await bell(owner), codItemId, 'due_soon')).toBe(true);
    expect(bellHas(await bell(courier.token), codItemId, 'due_soon')).toBe(
      true,
    );
    expect(bellHas(await bell(vTok), codItemId, 'due_soon')).toBe(true);
    expect(bellHas(await bell(stranger.token), codItemId, 'due_soon')).toBe(
      false,
    );
  });

  test('إشعار التسوية يصل للمالك والتاجر الدائن فقط', async () => {
    // المنصة مدينة للتاجر بالتسوية: المالك + تاجر المطعم.
    expect(bellHas(await bell(owner), settlementItemId, 'due_soon')).toBe(true);
    expect(bellHas(await bell(vTok), settlementItemId, 'due_soon')).toBe(true);
    // لا العميل ولا تاجر القاعة ولا المندوب ولا الغريب.
    expect(
      bellHas(await bell(customer.token), settlementItemId, 'due_soon'),
    ).toBe(false);
    expect(bellHas(await bell(hTok), settlementItemId, 'due_soon')).toBe(false);
    expect(
      bellHas(await bell(courier.token), settlementItemId, 'due_soon'),
    ).toBe(false);
    expect(
      bellHas(await bell(stranger.token), settlementItemId, 'due_soon'),
    ).toBe(false);
    // نص الإشعار عربي ويذكر مبلغ التسوية.
    const row = must(
      (await bell(vTok)).find((n) => n.data?.receivableId === settlementItemId),
      'settlement bell row',
    );
    expect(row.bodyAr).toContain('120');
  });

  test('فحص ثانٍ فورًا لا يرسل شيئًا — لا تكرار، والجرس ثابت', async () => {
    const beforeV = (await bell(vTok)).length;
    const beforeC = (await bell(customer.token)).length;
    const r = await check(owner);
    expect([200, 201]).toContain(r.status);
    expect(Number(r.body.createdCount)).toBe(0);
    expect(r.body.created).toEqual([]);
    expect((await bell(vTok)).length).toBe(beforeV);
    expect((await bell(customer.token)).length).toBe(beforeC);
  });

  test('انتقال قادم ← متأخر يرسل تنبيهًا ثانيًا مرة واحدة فقط', async () => {
    // المسترد الثاني أُرسل قادمًا في الفحص الأول.
    expect(bellHas(await bell(customer.token), refundItemId2, 'due_soon')).toBe(
      true,
    );
    expect(bellHas(await bell(customer.token), refundItemId2, 'overdue')).toBe(
      false,
    );
    await backdateRefund(refundItemId2, 10);
    const r = await check(owner);
    expect([200, 201]).toContain(r.status);
    expect(Number(r.body.createdCount)).toBe(1);
    expect(r.body.created[0].receivableId).toBe(refundItemId2);
    expect(r.body.created[0].level).toBe('overdue');
    // الطرفان الآن يحملان المستويين معًا — لا ثالث لهما.
    const cBell = await bell(customer.token);
    expect(bellHas(cBell, refundItemId2, 'due_soon')).toBe(true);
    expect(bellHas(cBell, refundItemId2, 'overdue')).toBe(true);
    expect(
      cBell.filter((n) => n.data?.receivableId === refundItemId2),
    ).toHaveLength(2);
    const vBell = await bell(vTok);
    expect(
      vBell.filter((n) => n.data?.receivableId === refundItemId2),
    ).toHaveLength(2);
    // فحص ثالث فورًا: صفر مجددًا.
    const r2 = await check(owner);
    expect([200, 201]).toContain(r2.status);
    expect(Number(r2.body.createdCount)).toBe(0);
  });

  test('الفحص اليدوي: 403 للتاجر و401 بلا توكن', async () => {
    const asVendor = await check(vTok);
    expect(asVendor.status).toBe(403);
    const noToken = await check(undefined as unknown as string);
    expect(noToken.status).toBe(401);
  });

  test('التدقيق يسجل الفحص والإرسال', async () => {
    const a = await get('/admin/audit-log', owner);
    expect(a.status).toBe(200);
    expect(Array.isArray(a.body)).toBe(true);
    const actions = (a.body as unknown as ApiBody[]).map((r) => r.action);
    expect(actions).toContain('receivables.alerts_checked');
    expect(actions).toContain('receivables.alert_sent');
    const sent = must(
      (a.body as unknown as ApiBody[]).find(
        (r) =>
          r.action === 'receivables.alert_sent' &&
          r.details?.receivableId === refundItemId1,
      ),
      'sent',
    );
    expect(sent).toBeTruthy();
    expect(Number(sent.details?.recipients)).toBe(2);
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
