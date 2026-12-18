// Typed view of the JSON this spec reads back from the API: every
// field the assertions below touch, with the type they rely on.
type ApiBody = {
  [key: string]: unknown;
  availability: string;
  body: ApiBody;
  bodyAr: string;
  code: string;
  courierId: string;
  customerName: string;
  data: ApiBody;
  delivery: string;
  deliveryAddress: string;
  deliveryCode: string;
  deliveryCodeSet: boolean;
  deliveryId: string;
  fee: number;
  handoverPending: boolean;
  id: string;
  message: string;
  nameAr: string;
  order: string;
  orderId: string;
  orderNumber: string;
  phone: string;
  pickupAddress: string;
  pickupWindowEnd: string;
  pickupWindowMinutes: number;
  prepMinutes: number;
  product: ApiBody;
  readyAt: string;
  readyInMinutes: number;
  status: string;
  title: string;
  titleAr: string;
  token: string;
  vendor: string;
  vendorName: string;
};

// find() can miss: fail loudly here instead of dereferencing undefined
// later (the specs assert these rows exist right after looking them up).
const must = <T>(value: T | undefined, label = 'expected row'): T => {
  if (value === undefined) throw new Error(`missing ${label}`);
  return value;
};
// بطاقة مهمة المندوب + قفل القبول + مراحل المشوار + كود التسليم
// (أحمد 2026-12-08 — المواصفة courier-jobcard-lock-SPEC.md).
//
// Real HTTP against $API_BASE (default http://localhost:3000).
// The local API must be running with a seeded DB (SEED=true), exactly
// like app.e2e-spec.ts. Every test creates its own fresh customer /
// courier / order, so it is safe to run alongside the other e2e specs.
//
// تغطية المواصفة:
// §1 بطاقة المهمة: من-إلى + الأجرة + وقت الجاهزية + نافذة الاستلام.
// §2 إشعارات القبول الثلاثة (المندوب + العميل + التاجر — بالاسم والرقم).
// §3 وقت التجهيز + نافذة الاستلام (التاجر يحددهما + تجاوز لكل طلب).
// §4 القفل: قبول ثانٍ/إسناد تاجر يترفضان؛ الاعتذار وإعادة الإسناد
//    المخولة تفكانه.
// §5 المراحل بالترتيب + «تم الاستلام» ممنوع قبل الجاهزية +
//    «تم التسليم» تطلب كود العميل (صح/غلط/قفل/فك قفل).
// تصحيح أحمد: القبول قبل الجاهزية مسموح تمامًا — لا منع للقبول.
const BASE = process.env.API_BASE || 'http://localhost:3000';

async function get(path: string, token?: string) {
  const res = await fetch(BASE + path, {
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}) },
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

async function seedLogin(phone: string, password: string): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password,
  });
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  return body.token;
}

let phoneSeq = 0;
async function freshCustomer() {
  const phone = `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: 'اختبار بطاقة مهمة واحد',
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

async function makeOrder(token: string, vendorId: string, productId: string) {
  const { status, body } = await req('POST', '/orders', token, {
    vendorId,
    items: [{ productId, quantity: 1 }],
    deliveryType: 'delivery',
    paymentMethod: 'cash_on_delivery',
    place: 'ديرب نجم',
  });
  expect([200, 201]).toContain(status);
  expect(body.id).toBeTruthy();
  expect(body.orderNumber).toBeTruthy();
  return body;
}

async function freshCourier() {
  const customer = await freshCustomer();
  const admin = await ownerToken();
  const { status, body } = await req(
    'POST',
    '/couriers/register',
    customer.token,
    {
      vehicleType: 'motorcycle',
      coverageAreas: ['ديرب نجم'],
      gpsAcknowledged: true,
    },
  );
  expect([200, 201]).toContain(status);
  expect(body.id).toBeTruthy();
  const ap = await req('PATCH', `/couriers/${body.id}/approve`, admin, {});
  expect([200, 201]).toContain(ap.status);
  const av = await req('PATCH', '/couriers/me/availability', customer.token, {
    availability: 'available',
  });
  expect([200, 201]).toContain(av.status);
  return { ...customer, courierId: body.id };
}

// طلب COD مؤكد -> مهمة توصيل في المجمّع. prepMinutes اختياري
// (تجاوز وقت التجهيز لهذا الطلب عند التأكيد).
async function confirmedDelivery(
  customerToken: string,
  vendorId: string,
  productId: string,
  prepMinutes?: number,
) {
  const vendorTok = await seedLogin('01000000001', seedPassword());
  const order = await makeOrder(customerToken, vendorId, productId);
  const acc = await req(
    'PATCH',
    `/orders/${order.id}/status`,
    vendorTok,
    prepMinutes === undefined
      ? { status: 'confirmed' }
      : { status: 'confirmed', prepMinutes },
  );
  expect([200, 201]).toContain(acc.status);
  expect(acc.body.status).toBe('confirmed');
  const admin = await ownerToken();
  const pool = await req('GET', '/deliveries/pool', admin);
  expect(pool.status).toBe(200);
  const delivery = must(
    (pool.body as unknown as ApiBody[]).find((d) => d.orderId === order.id),
    'delivery',
  );
  expect(delivery).toBeTruthy();
  return { order, delivery, vendorTok };
}

async function notificationsOf(token: string) {
  const r = await get('/notifications?limit=50', token);
  expect(r.status).toBe(200);
  return r.body as unknown as ApiBody[];
}

function notifText(
  n: Pick<ApiBody, 'body' | 'bodyAr' | 'title' | 'titleAr'>,
): string {
  // حقول الكيان titleAr/bodyAr (الواجهة تعرضهما كـ title/body).
  return `${n.titleAr ?? n.title ?? ''} ${n.bodyAr ?? n.body ?? ''}`;
}

describe('بطاقة مهمة المندوب + قفل القبول (أحمد 2026-12-08)', () => {
  jest.setTimeout(60000);
  it('§1+§3: بطاقة المهمة تحمل من-إلى + الأجرة + وقت الجاهزية + النافذة', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const { order, delivery } = await confirmedDelivery(
      customer.token,
      vendor.id,
      product.id,
    );
    expect(delivery.orderId).toBe(order.id);
    expect(Number(delivery.fee)).toBe(15);
    expect(delivery.pickupAddress || delivery.vendorName).toBeTruthy();
    // «إلى»: عنوان التسليم (إن أدخله العميل) أو اسم العميل نفسه.
    expect(delivery.deliveryAddress || delivery.customerName).toBeTruthy();
    // التجهيز الافتراضي 30 دقيقة: جاهز بعد ~30 دقيقة.
    expect(delivery.readyAt).toBeTruthy();
    expect(typeof delivery.readyInMinutes).toBe('number');
    expect(delivery.readyInMinutes).toBeGreaterThan(0);
    expect(delivery.readyInMinutes).toBeLessThanOrEqual(30);
    expect(delivery.pickupWindowMinutes).toBe(30);
    expect(delivery.pickupWindowEnd).toBeTruthy();
  });

  it('§3: التاجر يحدد وقت التجهيز والنافذة؛ والقيم غير الصالحة 400؛ والغريب 403', async () => {
    const { vendor } = await seededRestaurant();
    const vendorTok = await seedLogin('01000000001', seedPassword());
    const other = await freshCustomer();
    const bad = await req('PATCH', `/vendors/${vendor.id}/prep`, vendorTok, {
      prepMinutes: 999,
    });
    expect(bad.status).toBe(400);
    const bad2 = await req('PATCH', `/vendors/${vendor.id}/prep`, vendorTok, {
      pickupWindowMinutes: 1,
    });
    expect(bad2.status).toBe(400);
    const stranger = await req(
      'PATCH',
      `/vendors/${vendor.id}/prep`,
      other.token,
      { prepMinutes: 10 },
    );
    expect(stranger.status).toBe(403);
    const ok = await req('PATCH', `/vendors/${vendor.id}/prep`, vendorTok, {
      prepMinutes: 45,
      pickupWindowMinutes: 60,
    });
    expect([200, 201]).toContain(ok.status);
    // طلب جديد بعد التغيير: جاهز بعد ~45 دقيقة.
    const customer = await freshCustomer();
    const { delivery } = await confirmedDelivery(
      customer.token,
      vendor.id,
      (await seededRestaurant()).product.id,
    );
    expect(delivery.readyInMinutes).toBeGreaterThan(40);
    expect(delivery.readyInMinutes).toBeLessThanOrEqual(45);
    expect(delivery.pickupWindowMinutes).toBe(60);
    // إعادة الافتراضي لئلا تتأثر اختبارات أخرى.
    const back = await req('PATCH', `/vendors/${vendor.id}/prep`, vendorTok, {
      prepMinutes: 30,
      pickupWindowMinutes: 30,
    });
    expect([200, 201]).toContain(back.status);
  });

  it('§3: تجاوز وقت التجهيز لكل طلب عند التأكيد (prepMinutes=5)', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const { delivery } = await confirmedDelivery(
      customer.token,
      vendor.id,
      product.id,
      5,
    );
    expect(delivery.prepMinutes).toBe(5);
    expect(delivery.readyInMinutes).toBeGreaterThan(0);
    expect(delivery.readyInMinutes).toBeLessThanOrEqual(5);
  });

  it('§2: القبول قبل الجاهزية مسموح + إشعارات الأطراف الثلاثة بالاسم والرقم + كود التسليم', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const vendorTok = await seedLogin('01000000001', seedPassword());
    const courier = await freshCourier();
    const { delivery } = await confirmedDelivery(
      customer.token,
      vendor.id,
      product.id,
    );
    // الجاهزية بعد ~30 دقيقة — القبول مع ذلك مسموح تمامًا.
    expect(delivery.readyInMinutes).toBeGreaterThan(0);
    const acc = await req(
      'POST',
      `/deliveries/${delivery.id}/accept`,
      courier.token,
    );
    expect([200, 201]).toContain(acc.status);
    expect(acc.body.status).toBe('accepted');
    // R4-D404: لا نسخة مرآة للمندوب الفاعل عن قبوله هو.
    const cNotifs = await notificationsOf(courier.token);
    expect(cNotifs.some((n) => notifText(n).includes('تم قبول الطلب'))).toBe(
      false,
    );
    // العميل يعرف اسم المندوب ورقمه («هيروح يجيب الطلب»).
    const custNotifs = await notificationsOf(customer.token);
    const custAcc = must(
      custNotifs.find((n) => notifText(n).includes('قَبِل مسؤول التوصيل')),
      'custAcc',
    );
    expect(custAcc).toBeTruthy();
    expect(notifText(custAcc)).toContain(courier.phone);
    // التاجر يعرف اسم المندوب ورقمه («جاي يستلم»).
    const vNotifs = await notificationsOf(vendorTok);
    const vAcc = must(
      vNotifs.find(
        (n) =>
          notifText(n).includes('قَبِل مسؤول التوصيل') &&
          String(n.data?.deliveryId ?? '') === delivery.id,
      ),
      'vAcc',
    );
    expect(vAcc).toBeTruthy();
    expect(notifText(vAcc)).toContain(courier.phone);
    // كود التسليم وُلد عند القبول ويظهر للعميل صاحب الطلب فقط.
    const mine = await get('/deliveries/my-orders', customer.token);
    expect(mine.status).toBe(200);
    const myD = must(
      (mine.body as unknown as ApiBody[]).find((d) => d.id === delivery.id),
      'myD',
    );
    expect(myD).toBeTruthy();
    expect(myD.deliveryCodeSet).toBe(true);
    expect(String(myD.deliveryCode)).toMatch(/^[0-9]{6}$/);
  });

  it('§4: قبولان متزامنان — واحد يكسب والثاني 409', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const c1 = await freshCourier();
    const c2 = await freshCourier();
    const { delivery } = await confirmedDelivery(
      customer.token,
      vendor.id,
      product.id,
    );
    const [r1, r2] = await Promise.all([
      req('POST', `/deliveries/${delivery.id}/accept`, c1.token),
      req('POST', `/deliveries/${delivery.id}/accept`, c2.token),
    ]);
    const statuses = [r1.status, r2.status].sort();
    // واحد يكسب (200/201) والثاني 409 — لا قبولان متزامنان أبدًا.
    expect(statuses).toContain(409);
    expect(statuses.some((s) => s === 200 || s === 201)).toBe(true);
  });

  it('§4: القفل — قبول ثانٍ وإسناد تاجر يترفضان؛ إعادة إسناد المالك تفك القفل؛ التاجر لا يعيد الإسناد', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const vendorTok = await seedLogin('01000000001', seedPassword());
    const admin = await ownerToken();
    const c1 = await freshCourier();
    const c2 = await freshCourier();
    const c3 = await freshCourier();
    const { delivery } = await confirmedDelivery(
      customer.token,
      vendor.id,
      product.id,
    );
    const acc = await req(
      'POST',
      `/deliveries/${delivery.id}/accept`,
      c1.token,
    );
    expect([200, 201]).toContain(acc.status);
    // مندوب ثانٍ لا يقبل.
    const second = await req(
      'POST',
      `/deliveries/${delivery.id}/accept`,
      c2.token,
    );
    expect(second.status).toBe(409);
    // التاجر لا يسند مهمة مقبولة (الخادم يرفض 400).
    const vAssign = await req(
      'POST',
      `/deliveries/${delivery.id}/assign`,
      vendorTok,
      { courierId: c2.courierId },
    );
    expect(vAssign.status).toBe(400);
    // التاجر لا يعيد الإسناد (403 — القفل يمنعه).
    const vReassign = await req(
      'POST',
      `/deliveries/${delivery.id}/reassign`,
      vendorTok,
      { courierId: c2.courierId },
    );
    expect(vReassign.status).toBe(403);
    // المالك يعيد الإسناد إلى مندوب ثالث: المهمة ترجع pending معروضة عليه.
    const re = await req('POST', `/deliveries/${delivery.id}/reassign`, admin, {
      courierId: c3.courierId,
      reason: 'اختبار إعادة إسناد',
    });
    expect([200, 201]).toContain(re.status);
    expect(re.body.status).toBe('pending');
    expect(re.body.courierId).toBe(c3.courierId);
    // المندوب الأول صار متاحًا مجددًا؛ الثالث يقبل.
    const acc3 = await req(
      'POST',
      `/deliveries/${delivery.id}/accept`,
      c3.token,
    );
    expect([200, 201]).toContain(acc3.status);
  });

  it('§4: اعتذار المندوب بعد القبول يرجع المهمة للمجمّع ويُشعر الأطراف؛ ويقبل مجددًا', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const vendorTok = await seedLogin('01000000001', seedPassword());
    const courier = await freshCourier();
    const { delivery } = await confirmedDelivery(
      customer.token,
      vendor.id,
      product.id,
    );
    const acc = await req(
      'POST',
      `/deliveries/${delivery.id}/accept`,
      courier.token,
    );
    expect([200, 201]).toContain(acc.status);
    const ap = await req(
      'POST',
      `/deliveries/${delivery.id}/apologize`,
      courier.token,
      { reason: 'ظرف طارئ' },
    );
    expect([200, 201]).toContain(ap.status);
    expect(ap.body.status).toBe('pending');
    expect(ap.body.courierId).toBeNull();
    // الاعتذار يُشعر التاجر والعميل.
    const vNotifs = await notificationsOf(vendorTok);
    expect(
      vNotifs.some(
        (n) =>
          notifText(n).includes('اعتذر') &&
          String(n.data?.deliveryId ?? '') === delivery.id,
      ),
    ).toBe(true);
    const custNotifs = await notificationsOf(customer.token);
    expect(
      custNotifs.some(
        (n) =>
          notifText(n).includes('اعتذر') &&
          String(n.data?.deliveryId ?? '') === delivery.id,
      ),
    ).toBe(true);
    // المعتذر قد يقبل المهمة نفسها مجددًا (لا يُمنع كالرافض للعرض).
    const reAcc = await req(
      'POST',
      `/deliveries/${delivery.id}/accept`,
      courier.token,
    );
    expect([200, 201]).toContain(reAcc.status);
    // اعتذار عن مهمة غير مسندة إليه: 403.
    const other = await freshCourier();
    const badAp = await req(
      'POST',
      `/deliveries/${delivery.id}/apologize`,
      other.token,
      {},
    );
    expect(badAp.status).toBe(403);
  });

  it('§5: المراحل بالترتيب + «تم الاستلام» ممنوع قبل الجاهزية', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const courier = await freshCourier();
    const { delivery } = await confirmedDelivery(
      customer.token,
      vendor.id,
      product.id,
    );
    const acc = await req(
      'POST',
      `/deliveries/${delivery.id}/accept`,
      courier.token,
    );
    expect([200, 201]).toContain(acc.status);
    // تخطي مرحلة: on_way من accepted مباشرة مرفوض.
    const skip = await req(
      'PATCH',
      `/deliveries/${delivery.id}/status`,
      courier.token,
      { status: 'on_way' },
    );
    expect(skip.status).toBe(400);
    // «تم الاستلام» قبل الجاهزية (بعد ~30 دقيقة) مرفوض ويرسل وقت الجاهزية.
    const early = await req(
      'PATCH',
      `/deliveries/${delivery.id}/status`,
      courier.token,
      { status: 'picked_up' },
    );
    expect(early.status).toBe(400);
    expect(String(early.body.message ?? '')).toContain('جاهز');
  });

  it('§5: المراحل كاملة بعد الجاهزية + «تم التسليم» تطلب كود العميل', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const courier = await freshCourier();
    // تجهيز فوري (0 دقيقة) فالاستلام مسموح مباشرة.
    const { order, delivery } = await confirmedDelivery(
      customer.token,
      vendor.id,
      product.id,
      0,
    );
    const acc = await req(
      'POST',
      `/deliveries/${delivery.id}/accept`,
      courier.token,
    );
    expect([200, 201]).toContain(acc.status);
    const pick = await req(
      'PATCH',
      `/deliveries/${delivery.id}/status`,
      courier.token,
      { status: 'picked_up' },
    );
    expect([200, 201]).toContain(pick.status);
    const way = await req(
      'PATCH',
      `/deliveries/${delivery.id}/status`,
      courier.token,
      { status: 'on_way' },
    );
    expect([200, 201]).toContain(way.status);
    // كود العميل من /deliveries/my-orders.
    const mine = await get('/deliveries/my-orders', customer.token);
    const myD = must(
      (mine.body as unknown as ApiBody[]).find((d) => d.id === delivery.id),
      'myD',
    );
    expect(myD?.deliveryCodeSet).toBe(true);
    const code = String(myD.deliveryCode);
    expect(code).toMatch(/^[0-9]{6}$/);
    // «تم التسليم» من المندوب لا تُتم التسليم — تطلب الكود.
    const done = await req(
      'PATCH',
      `/deliveries/${delivery.id}/status`,
      courier.token,
      { status: 'delivered' },
    );
    expect([200, 201]).toContain(done.status);
    expect(done.body.status).toBe('on_way');
    expect(done.body.handoverPending).toBe(true);
    const orderNow = await get(`/orders/${order.id}`, customer.token);
    expect(orderNow.body.status).not.toBe('delivered');
    // كود غلط: 400 بلا تأكيد.
    const wrongCode = code === '000000' ? '000001' : '000000';
    const wrong = await req(
      'POST',
      `/deliveries/${delivery.id}/confirm-code`,
      customer.token,
      { code: wrongCode },
    );
    expect(wrong.status).toBe(400);
    // كود غلط من غريب: 403.
    const stranger = await freshCustomer();
    const wrong2 = await req(
      'POST',
      `/deliveries/${delivery.id}/confirm-code`,
      stranger.token,
      { code: wrongCode },
    );
    expect(wrong2.status).toBe(403);
    // الكود الصح: التسليم يتأكد والمندوب يشوفه (status delivered).
    const ok = await req(
      'POST',
      `/deliveries/${delivery.id}/confirm-code`,
      customer.token,
      { code },
    );
    expect([200, 201]).toContain(ok.status);
    expect(ok.body.status).toBe('delivered');
    const orderDone = await get(`/orders/${order.id}`, customer.token);
    expect(orderDone.body.status).toBe('delivered');
    // المندوب صار متاحًا مجددًا.
    const me = await get('/couriers/me', courier.token);
    expect(me.body.availability).toBe('available');
  });

  it('§5: 5 أكواد غلط تقفل الكود وتصعّد للإدارة؛ والمالك يفك القفل بكود جديد', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const courier = await freshCourier();
    const admin = await ownerToken();
    const { delivery } = await confirmedDelivery(
      customer.token,
      vendor.id,
      product.id,
      0,
    );
    await req('POST', `/deliveries/${delivery.id}/accept`, courier.token);
    await req('PATCH', `/deliveries/${delivery.id}/status`, courier.token, {
      status: 'picked_up',
    });
    await req('PATCH', `/deliveries/${delivery.id}/status`, courier.token, {
      status: 'on_way',
    });
    const done = await req(
      'PATCH',
      `/deliveries/${delivery.id}/status`,
      courier.token,
      { status: 'delivered' },
    );
    expect([200, 201]).toContain(done.status);
    const mine = await get('/deliveries/my-orders', customer.token);
    const code = String(
      must(
        (mine.body as unknown as ApiBody[]).find((d) => d.id === delivery.id),
      )?.deliveryCode,
    );
    expect(code).toMatch(/^[0-9]{6}$/);
    const wrongCode = code === '000000' ? '000001' : '000000';
    // 4 محاولات غلط: 400. الخامسة: 403 قفل.
    for (let i = 0; i < 4; i++) {
      const r = await req(
        'POST',
        `/deliveries/${delivery.id}/confirm-code`,
        customer.token,
        { code: wrongCode },
      );
      expect(r.status).toBe(400);
    }
    const fifth = await req(
      'POST',
      `/deliveries/${delivery.id}/confirm-code`,
      customer.token,
      { code: wrongCode },
    );
    expect(fifth.status).toBe(403);
    // الكود الصح بعد القفل مرفوض أيضًا (403).
    const afterLock = await req(
      'POST',
      `/deliveries/${delivery.id}/confirm-code`,
      customer.token,
      { code },
    );
    expect(afterLock.status).toBe(403);
    // التصعيد وصل للإدارة (إشعار للمالك).
    const adminNotifs = await notificationsOf(admin);
    expect(
      adminNotifs.some(
        (n) =>
          notifText(n).includes('اتقفل') || notifText(n).includes('محاولات'),
      ),
    ).toBe(true);
    // فك القفل من المالك يرسل كودًا جديدًا.
    const unlock = await req(
      'POST',
      `/deliveries/${delivery.id}/unlock-code`,
      admin,
      {},
    );
    expect([200, 201]).toContain(unlock.status);
    const mine2 = await get('/deliveries/my-orders', customer.token);
    const fresh = String(
      must(
        (mine2.body as unknown as ApiBody[]).find((d) => d.id === delivery.id),
      )?.deliveryCode,
    );
    expect(fresh).toMatch(/^[0-9]{6}$/);
    const ok = await req(
      'POST',
      `/deliveries/${delivery.id}/confirm-code`,
      customer.token,
      { code: fresh },
    );
    expect([200, 201]).toContain(ok.status);
    expect(ok.body.status).toBe('delivered');
  });
});
