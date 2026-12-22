// الطلب الدوري المتكرر — «اشتراك الطلب الأسبوعي» (شريحة 6، فرع feat-bf-recurring-order).
// اختبار حي عبر HTTP ضد $API_BASE (نفس نمط feat-ordering.e2e-spec.ts):
// API محلي بقاعدة بيانات جديدة، OWNER_PASSWORD + SEED_DEFAULT_PASSWORD من env.
// يثبت من طرف المستخدم الحقيقي:
//  1. إنشاء اشتراك + فحوصات الإدخال (400/404) وعزله عن عميل آخر.
//  2. لا طلب ولا خصم قبل التأكيد: بعد التوليد لا يوجد طلب في /orders/mine.
//  3. التوليد عند الموعد: مسودة مسعّرة + إشعار تأكيد + انتهاء بعد 12 ساعة.
//  4. التأكيد الصريح وحده ينشئ طلبًا عاديًا (COD — ينتظر الدفع بالإيصال)؛ تأكيد ثانٍ مرفوض.
//  5. الإلغاء يوقف المسودات الجاية فورًا.
// ملاحظة التوقيت: الاشتراك يُضبط على يوم النهارده بتوقيت القاهرة ووقت
// بعد دقيقتين، ثم انتظار ~150 ثانية وتشغيل المسح اليدوي (زر المالك).
// مهمة الفاصلة (15 دقيقة) قد تولّد المسودة أولًا، فالفحص يعتمد على
// قائمة المسودات والإشعارات (لا على عدّاد تقرير المسح).
// Typed view of the JSON bodies this suite reads over HTTP: each
// field it touches, in the shape it is used as. The index
// signature keeps untouched fields as plain JSON values.
interface ApiRow {
  [key: string]:
    string | number | boolean | null | ApiRow | ApiRow[] | string[];
  DateTimeFormat: string;
  base: string;
  body: string;
  bodyAr: string;
  code: string;
  confirmedOrderId: string;
  createdAt: string;
  dayNameAr: string;
  dayOfWeek: string;
  draft: ApiRow;
  e2e: string;
  errors: string;
  expiresAt: string;
  formatToParts: string;
  generated: string;
  getTime: string;
  id: string;
  nameAr: string;
  nextRunAt: string;
  order: string;
  paymentStatus: string;
  price: number;
  recurringOrderId: string;
  setTimeout: string;
  status: string;
  subtotal: number;
  timeOfDay: string;
  token: string;
  total: number;
  ts: string;
  type: string;
  value: string;
  vendorName: string;
}
const BASE = process.env.API_BASE || 'http://localhost:3000';
jest.setTimeout(400000);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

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
async function get(path: string, token?: string) {
  return req('GET', path, token);
}

function ownerPassword(): string {
  const pw = process.env.OWNER_PASSWORD;
  if (!pw) throw new Error('OWNER_PASSWORD env var is required');
  return pw;
}
async function ownerToken(): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone: '01000000000',
    password: ownerPassword(),
  });
  expect([200, 201]).toContain(status);
  return body.token;
}
let phoneSeq = 0;
async function freshCustomer() {
  const phone = `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: 'عميل اختبار طلب أسبوعي',
  });
  expect(status).toBe(201);
  expect(body.code).toBeTruthy();
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: body.code,
  });
  expect([200, 201]).toContain(v.status);
  expect(v.body.token).toBeTruthy();
  return { phone, token: v.body.token };
}
async function seededRestaurant() {
  const vendors = await get('/vendors');
  expect(vendors.status).toBe(200);
  const vendor = (vendors.body as unknown as ApiRow[]).find((v) =>
    v.nameAr.includes('الشيف'),
  ) as ApiRow;
  expect(vendor).toBeTruthy();
  const prods = await get(`/vendors/${vendor.id}/products`);
  expect(prods.status).toBe(200);
  const product = (prods.body as unknown as ApiRow[]).find((p) =>
    p.nameAr.includes('فراخ'),
  ) as ApiRow;
  expect(product).toBeTruthy();
  return { vendor, product };
}
async function makeAddress(token: string) {
  const r = await req('POST', '/addresses', token, {
    label: 'البيت',
    street: 'شارع الاختبار 1',
    phone: '01098765432', // not LEGACY_PLACEHOLDER_PHONE (realPhone rejects it)
    city: 'ديرب نجم',
    area: 'ديرب نجم',
    placeName: 'ديرب نجم',
    isDefault: true,
  });
  expect([200, 201]).toContain(r.status);
  return r.body as { id: string };
}
/** يوم الأسبوع + وقت «بعد دقيقتين» بتوقيت القاهرة — لاشتراك يستحق قريبًا. */
function cairoDueIn(minutes: number): { dayOfWeek: number; timeOfDay: string } {
  const target = new Date(Date.now() + minutes * 60 * 1000);
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const parts = new Map(
    fmt.formatToParts(target).map((p) => [p.type, p.value]),
  );
  const dayOfWeek = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(
    parts.get('weekday') ?? '',
  );
  const hh = parts.get('hour') === '24' ? '00' : parts.get('hour');
  return { dayOfWeek, timeOfDay: `${hh}:${parts.get('minute')}` };
}

describe('recurring-orders: اشتراك الطلب الأسبوعي', () => {
  it('إنشاء + فحوصات + عزل بين العملاء', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const other = await freshCustomer();
    const addr = await makeAddress(customer.token);
    const base = {
      name: 'طلب الخميس من سوبر ماركت الخير',
      vendorId: vendor.id,
      items: [{ productId: product.id, quantity: 1 }],
      dayOfWeek: 4,
      timeOfDay: '10:00',
      addressId: addr.id,
      deliveryType: 'delivery',
      paymentMethod: 'cash_on_delivery',
    };
    // فحوصات الإدخال: يوم غير صحيح، سلة فارغة، توصيل بلا عنوان، تاجر مجهول.
    expect(
      (
        await req('POST', '/recurring-orders', customer.token, {
          ...base,
          dayOfWeek: 7,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await req('POST', '/recurring-orders', customer.token, {
          ...base,
          items: [],
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await req('POST', '/recurring-orders', customer.token, {
          ...base,
          addressId: undefined,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await req('POST', '/recurring-orders', customer.token, {
          ...base,
          vendorId: '00000000-0000-4000-8000-000000000000',
        })
      ).status,
    ).toBe(404);
    // إنشاء صحيح: نشط، والموعد الجاي في المستقبل، واليوم بالعربية.
    const created = await req(
      'POST',
      '/recurring-orders',
      customer.token,
      base,
    );
    expect([200, 201]).toContain(created.status);
    expect(created.body.status).toBe('active');
    expect(created.body.dayNameAr).toBe('الخميس');
    expect(new Date(created.body.nextRunAt).getTime()).toBeGreaterThan(
      Date.now(),
    );
    expect(created.body.vendorName).toBeTruthy();
    // قوائمي: يظهر لي، ولا يظهر لعميل آخر (403 على القراءة والإلغاء).
    const mine = await get('/recurring-orders/mine', customer.token);
    expect(mine.status).toBe(200);
    expect(
      (mine.body as unknown as ApiRow[]).some((s) => s.id === created.body.id),
    ).toBe(true);
    expect(
      (await get(`/recurring-orders/${created.body.id}`, other.token)).status,
    ).toBe(403);
    expect(
      (
        await req(
          'PATCH',
          `/recurring-orders/${created.body.id}/cancel`,
          other.token,
          {},
        )
      ).status,
    ).toBe(403);
    // بلا تأكيد: لا طلبات إطلاقًا لهذا العميل.
    const orders = await get('/orders/mine', customer.token);
    expect(orders.status).toBe(200);
    expect((orders.body as unknown as ApiRow[]).length).toBe(0);
    // تنظيف: إلغاء الاشتراك حتى لا يولّد مسودات في اختبارات لاحقة.
    const cancelled = await req(
      'PATCH',
      `/recurring-orders/${created.body.id}/cancel`,
      customer.token,
      {},
    );
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.status).toBe('cancelled');
  }, 120000);

  it('توليد عند الموعد → مسودة + إشعار بلا طلب؛ تأكيد صريح → طلب عادي؛ إلغاء يوقف الجاي', async () => {
    const { vendor, product } = await seededRestaurant();
    const owner = await ownerToken();
    const customer = await freshCustomer();
    const addr = await makeAddress(customer.token);
    const due = cairoDueIn(2);
    const price = Number(product.price);
    const mkSub = (name: string) =>
      req('POST', '/recurring-orders', customer.token, {
        name,
        vendorId: vendor.id,
        items: [{ productId: product.id, quantity: 2 }],
        dayOfWeek: due.dayOfWeek,
        timeOfDay: due.timeOfDay,
        addressId: addr.id,
        deliveryType: 'delivery',
        paymentMethod: 'cash_on_delivery',
      });
    const subA = await mkSub('طلب أسبوعي أ — للتأكيد');
    expect([200, 201]).toContain(subA.status);
    const subB = await mkSub('طلب أسبوعي ب — للإلغاء');
    expect([200, 201]).toContain(subB.status);
    // ب يُلغى قبل موعده: لن تتولد له مسودة أبدًا.
    const cancelB = await req(
      'PATCH',
      `/recurring-orders/${subB.body.id}/cancel`,
      customer.token,
      {},
    );
    expect(cancelB.status).toBe(200);
    // قبل الموعد: لا مسودات ولا طلبات.
    expect(
      (await get('/recurring-orders/drafts/mine', customer.token)).body,
    ).toEqual([]);
    // انتظار تجاوز الموعد، ثم تشغيل المسح اليدوي (زر المالك).
    await sleep(150000);
    const sweep = await req(
      'POST',
      '/recurring-orders/admin/run-sweep',
      owner,
      {},
    );
    expect([200, 201]).toContain(sweep.status);
    expect(sweep.body.errors).toEqual([]);
    // مسودة واحدة فقط (لأ): مسعّرة من الأسعار الحية، وتنتهي بعد 12 ساعة.
    const drafts = await get('/recurring-orders/drafts/mine', customer.token);
    expect(drafts.status).toBe(200);
    expect(drafts.body as unknown as ApiRow[]).toHaveLength(1);
    const draft = (drafts.body as unknown as ApiRow[])[0];
    expect(draft.recurringOrderId).toBe(subA.body.id);
    expect(draft.status).toBe('pending');
    expect(Number(draft.subtotal)).toBe(price * 2);
    const expiresInH =
      (new Date(draft.expiresAt).getTime() -
        new Date(draft.createdAt).getTime()) /
      3600000;
    expect(expiresInH).toBeCloseTo(12, 1);
    // إشعار التأكيد وصل للعميل.
    const notifs = await get('/notifications?limit=50', customer.token);
    expect(notifs.status).toBe(200);
    const note = (notifs.body as unknown as ApiRow[]).find(
      (n) => n.type === 'recurring-order' && String(n.bodyAr).includes('جاهز'),
    ) as ApiRow;
    expect(note).toBeTruthy();
    // قاعدة الفلوس: رغم التوليد، لا طلب إطلاقًا قبل التأكيد.
    expect((await get('/orders/mine', customer.token)).body).toEqual([]);
    // مسح ثانٍ لا يولّد مسودة مكررة.
    const sweep2 = await req(
      'POST',
      '/recurring-orders/admin/run-sweep',
      owner,
      {},
    );
    expect(sweep2.body.generated).toEqual([]);
    expect(
      (await get('/recurring-orders/drafts/mine', customer.token)).body,
    ).toHaveLength(1);
    // التأكيد الصريح: ينشئ طلبًا عاديًا (COD — ينتظر الدفع بالإيصال).
    const confirmed = await req(
      'POST',
      `/recurring-orders/drafts/${draft.id}/confirm`,
      customer.token,
      { paymentMethod: 'cash_on_delivery' },
    );
    expect([200, 201]).toContain(confirmed.status);
    expect(confirmed.body.draft.status).toBe('confirmed');
    expect(confirmed.body.order).toBeTruthy();
    const orders = await get('/orders/mine', customer.token);
    expect(orders.body as unknown as ApiRow[]).toHaveLength(1);
    const order = (orders.body as unknown as ApiRow[])[0];
    expect(order.id).toBe(confirmed.body.draft.confirmedOrderId);
    expect(Number(order.total)).toBe(price * 2);
    expect(order.paymentStatus).toBe('pending_cod');
    // تأكيد ثانٍ لنفس المسودة مرفوض — طلب واحد فقط لكل مسودة.
    expect(
      (
        await req(
          'POST',
          `/recurring-orders/drafts/${draft.id}/confirm`,
          customer.token,
          { paymentMethod: 'cash_on_delivery' },
        )
      ).status,
    ).toBe(400);
    // تنظيف: إلغاء اشتراك أ حتى لا يولّد في اختبارات لاحقة.
    await req(
      'PATCH',
      `/recurring-orders/${subA.body.id}/cancel`,
      customer.token,
      {},
    );
  }, 300000);

  it('زر المسح اليدوي للمالك فقط', async () => {
    const customer = await freshCustomer();
    expect(
      (
        await req(
          'POST',
          '/recurring-orders/admin/run-sweep',
          customer.token,
          {},
        )
      ).status,
    ).toBe(403);
    expect(
      (await req('POST', '/recurring-orders/admin/run-sweep', undefined, {}))
        .status,
    ).toBe(401);
  }, 60000);
});
