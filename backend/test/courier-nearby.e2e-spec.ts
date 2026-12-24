// تنبيه «المندوب قرب منك» (فكرة 8 من better-features-PROPOSAL.md) —
// e2e over real HTTP against the running API (same surface the app
// talks to). Covers the whole chain: order WITH destination coords
// -> vendor confirm -> assign -> accept -> picked_up -> courier posts
// a live location near the destination -> the customer hears
// «المندوب قرب منك» EXACTLY ONCE (bell row), and later location
// updates — near or far — never repeat it; a far-away courier and an
// order with no coords never notify at all; a courier who only
// accepted (has not picked up yet) does not notify either.
//
// The bell row is the durable observable here: web push itself is
// best-effort and VAPID is NOT configured on the throwaway API, so
// sendToUser 503s and is swallowed by design (the location POSTs
// below must still return 200). The push send path (short tag,
// failure isolation) is covered by the delivery-math unit tests +
// push.service.spec.ts.
//
// Run: API_BASE=http://localhost:<port> OWNER_PASSWORD=... SEED_DEFAULT_PASSWORD=...
//   npx jest --config ./test/jest-e2e.json test/courier-nearby.e2e-spec.ts

/**
 * Shape of the JSON objects this suite reads from the API: every field
 * the suite touches, typed as the suite uses it. List endpoints return
 * ApiBody[] (cast at the call site); nested objects reuse this shape.
 */
interface ApiBody {
  [key: string]: unknown;
  bodyAr: string;
  code: string;
  data: ApiBody;
  deliveryCode: string;
  deliveryCodeSet: boolean;
  deliveryId: string;
  deliveryLat: number | null;
  deliveryLng: number | null;
  handoverPending: boolean;
  id: string;
  lat: number;
  lng: number;
  nameAr: string;
  orderId: string;
  orderNumber: string;
  status: string;
  titleAr: string;
  token: string;
  type: string;
}
jest.setTimeout(120000);
const BASE = process.env.API_BASE || 'http://localhost:3000';

// نقطة التوصيل للاختبارات: ~460 م شمال شرق مطعم البذرة (وسط البلد).
const DEST = { lat: 30.755, lng: 31.46 };
const NEAR_DEST = { lat: 30.7552, lng: 31.4602 }; // ~30 م من نقطة التوصيل
const NEAR_DEST_2 = { lat: 30.7553, lng: 31.4601 }; // تحديث ثانٍ قريب
const FAR_AWAY = { lat: 30.8, lng: 31.5 }; // ~6 كم من نقطة التوصيل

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
async function get(path: string) {
  const res = await fetch(BASE + path);
  const body = (await res.json().catch(() => ({}))) as ApiBody;
  return { status: res.status, body };
}

async function ownerToken(): Promise<string> {
  const ownerPassword = process.env.OWNER_PASSWORD;
  if (!ownerPassword) throw new Error('OWNER_PASSWORD env var is required');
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
const vendorToken = () => seedLogin('01000000001');

let phoneSeq = 0;
async function freshCustomer() {
  const phone = `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: 'Nearby test user عام',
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
  return { id: body.id, token: v.body.token };
}

// مندوب جديد معتمد لكل اختبار — بذرة المندوب المشتركة (01000000004)
// قد تكون مشغولة بمهمة من سويت آخر على نفس قاعدة البيانات المشتركة،
// فمندوب جديد يضمن «متاح» عند الـ assign وينظَّف في النهاية.
async function freshCourier(admin: string) {
  const { token } = await freshCustomer();
  const reg = await req('POST', '/couriers/register', token, {
    vehicleType: 'motorcycle',
    coverageAreas: ['ديرب نجم'],
    gpsAcknowledged: true,
  });
  expect([200, 201]).toContain(reg.status);
  expect(reg.body.id).toBeTruthy();
  const appr = await req('PATCH', `/couriers/${reg.body.id}/approve`, admin);
  expect(appr.status).toBe(200);
  return { id: reg.body.id, token };
}
async function deleteCourier(admin: string, courierId: string) {
  // تنظيف فقط — بلا expect: فشل الحذف (مثلًا مهمة ما زالت نشطة بعد
  // فشل اختبار) لا يجب أن يحجب نتيجة الاختبار الحقيقية.
  await req('DELETE', `/couriers/${courierId}`, admin).catch(() => null);
}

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

async function makeOrder(
  token: string,
  vendorId: string,
  productId: string,
  coords?: { lat: number; lng: number },
) {
  const { status, body } = await req('POST', '/orders', token, {
    vendorId,
    items: [{ productId, quantity: 1 }],
    deliveryType: 'delivery',
    paymentMethod: 'cash_on_delivery',
    place: 'ديرب نجم',
    ...(coords ? { deliveryLat: coords.lat, deliveryLng: coords.lng } : {}),
  });
  expect([200, 201]).toContain(status);
  expect(body.id).toBeTruthy();
  return body;
}

// الطلب مؤكد -> مهمة في المجمّع -> إسناد للمندوب الجديد -> قبول.
async function driveToAccepted(
  orderId: string,
  vTok: string,
  admin: string,
  courierId: string,
) {
  // بطاقة مهمة المندوب: تجهيز فوري (prepMinutes 0) فالاستلام
  // (picked_up) مسموح مباشرة — قبل وقت الجاهزية بيترفض 400.
  const acc = await req('PATCH', `/orders/${orderId}/status`, vTok, {
    status: 'confirmed',
    prepMinutes: 0,
  });
  expect([200, 201]).toContain(acc.status);
  const pool = await req('GET', '/deliveries/pool', admin);
  expect(pool.status).toBe(200);
  const task = (pool.body as unknown as ApiBody[]).find(
    (d) => d.orderId === orderId,
  )!;
  expect(task).toBeTruthy();
  const asg = await req('POST', `/deliveries/${task.id}/assign`, vTok, {
    courierId,
  });
  expect([200, 201]).toContain(asg.status);
  return task.id;
}
async function courierAccept(taskId: string, courierTok: string) {
  const ok = await req('POST', `/deliveries/${taskId}/accept`, courierTok);
  expect([200, 201]).toContain(ok.status);
}
async function courierSetStatus(
  taskId: string,
  courierTok: string,
  status: string,
) {
  const r = await req('PATCH', `/deliveries/${taskId}/status`, courierTok, {
    status,
  });
  expect([200, 201]).toContain(r.status);
  return r.body;
}
// إنهاء المهمة على القواعد الحالية: «تم التسليم» (من on_way فقط)
// طلب تسليم، وكود العميل (OTP) هو اللي بيأكد ويحرر المندوب.
async function confirmHandover(
  taskId: string,
  courierTok: string,
  customerTok: string,
) {
  const del = await courierSetStatus(taskId, courierTok, 'delivered');
  expect(del.handoverPending).toBe(true);
  expect(del.status).toBe('on_way');
  const mine = await req('GET', '/deliveries/my-orders', customerTok);
  const myD = (mine.body as unknown as ApiBody[]).find((d) => d.id === taskId)!;
  expect(myD?.deliveryCodeSet).toBe(true);
  const conf = await req(
    'POST',
    `/deliveries/${taskId}/confirm-code`,
    customerTok,
    { code: String(myD.deliveryCode) },
  );
  expect([200, 201]).toContain(conf.status);
  expect(conf.body.status).toBe('delivered');
}
async function postLocation(courierTok: string, lat: number, lng: number) {
  const r = await req('POST', '/couriers/me/location', courierTok, {
    lat,
    lng,
    accuracy: 10,
  });
  // تحديث الموقع لا يفشل أبدًا بسبب الإشعار — حتى مع غياب إعداد VAPID.
  expect([200, 201]).toContain(r.status);
  return r.body;
}
async function bell(token: string) {
  const r = await req('GET', '/notifications?limit=100', token);
  expect(r.status).toBe(200);
  return r.body as unknown as ApiBody[];
}
function nearbyNotes(rows: ApiBody[], orderId: string) {
  return rows.filter(
    (n) => n.type === 'courier_nearby' && n.data?.orderId === orderId,
  );
}

describe('courier nearby (فكرة 8 — تنبيه «المندوب قرب منك»)', () => {
  it('near courier notifies once; later near updates never repeat it', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const vTok = await vendorToken();
    const admin = await ownerToken();
    const courier = await freshCourier(admin);
    try {
      const order = await makeOrder(
        customer.token,
        vendor.id,
        product.id,
        DEST,
      );
      // الإحداثيات تُخزَّن على الطلب فعلًا (decimal يعود نصًا من PG).
      expect(Number(order.deliveryLat)).toBeCloseTo(DEST.lat, 5);
      expect(Number(order.deliveryLng)).toBeCloseTo(DEST.lng, 5);
      const taskId = await driveToAccepted(order.id, vTok, admin, courier.id);
      await courierAccept(taskId, courier.token);
      await courierSetStatus(taskId, courier.token, 'picked_up');
      // التحديث الأول قرب نقطة التوصيل -> إشعار واحد.
      await postLocation(courier.token, NEAR_DEST.lat, NEAR_DEST.lng);
      let notes = nearbyNotes(await bell(customer.token), order.id);
      expect(notes).toHaveLength(1);
      expect(notes[0].titleAr).toBe('المندوب قرب منك');
      expect(notes[0].bodyAr).toContain('دقيقة');
      expect(notes[0].bodyAr).toContain(order.orderNumber);
      expect(notes[0].data.deliveryId).toBe(taskId);
      // تحديث ثانٍ قريب (وتحوّل إلى on_way) -> ما زال إشعارًا واحدًا.
      await courierSetStatus(taskId, courier.token, 'on_way');
      await postLocation(courier.token, NEAR_DEST_2.lat, NEAR_DEST_2.lng);
      notes = nearbyNotes(await bell(customer.token), order.id);
      expect(notes).toHaveLength(1);
      // تحديث ثالث بعيد بعد العبور -> ما زال واحدًا (العلَم يمنع التكرار).
      await postLocation(courier.token, FAR_AWAY.lat, FAR_AWAY.lng);
      notes = nearbyNotes(await bell(customer.token), order.id);
      expect(notes).toHaveLength(1);
      // تنظيف: تسليم المهمة (طلب تسليم + كود العميل) يحرر المندوب.
      await confirmHandover(taskId, courier.token, customer.token);
    } finally {
      await deleteCourier(admin, courier.id);
    }
  }, 120000);

  it('far courier never notifies', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const vTok = await vendorToken();
    const admin = await ownerToken();
    const courier = await freshCourier(admin);
    try {
      const order = await makeOrder(
        customer.token,
        vendor.id,
        product.id,
        DEST,
      );
      const taskId = await driveToAccepted(order.id, vTok, admin, courier.id);
      await courierAccept(taskId, courier.token);
      await courierSetStatus(taskId, courier.token, 'picked_up');
      await postLocation(courier.token, FAR_AWAY.lat, FAR_AWAY.lng);
      expect(nearbyNotes(await bell(customer.token), order.id)).toHaveLength(0);
      await postLocation(courier.token, 30.81, 31.51);
      expect(nearbyNotes(await bell(customer.token), order.id)).toHaveLength(0);
      await courierSetStatus(taskId, courier.token, 'on_way');
      await confirmHandover(taskId, courier.token, customer.token);
    } finally {
      await deleteCourier(admin, courier.id);
    }
  }, 120000);

  it('order without destination coords never notifies, even at the door', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const vTok = await vendorToken();
    const admin = await ownerToken();
    const courier = await freshCourier(admin);
    try {
      const order = await makeOrder(customer.token, vendor.id, product.id);
      expect(order.deliveryLat ?? null).toBeNull();
      const taskId = await driveToAccepted(order.id, vTok, admin, courier.id);
      await courierAccept(taskId, courier.token);
      await courierSetStatus(taskId, courier.token, 'picked_up');
      // المندوب عند باب التاجر — بلا إحداثيات على الطلب لا قرب يُحسب.
      await postLocation(courier.token, 30.7515, 31.4574);
      expect(nearbyNotes(await bell(customer.token), order.id)).toHaveLength(0);
      await courierSetStatus(taskId, courier.token, 'on_way');
      await confirmHandover(taskId, courier.token, customer.token);
    } finally {
      await deleteCourier(admin, courier.id);
    }
  }, 120000);

  it('accepted-but-not-picked-up courier does not notify; pickup arms it', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const vTok = await vendorToken();
    const admin = await ownerToken();
    const courier = await freshCourier(admin);
    try {
      const order = await makeOrder(
        customer.token,
        vendor.id,
        product.id,
        DEST,
      );
      const taskId = await driveToAccepted(order.id, vTok, admin, courier.id);
      await courierAccept(taskId, courier.token);
      // قبل الاستلام: المندوب قرب بيت العميل بالصدفة — بلا إشعار،
      // والقبول وحده لا يستهلك علَم مرة-واحدة.
      await postLocation(courier.token, NEAR_DEST.lat, NEAR_DEST.lng);
      expect(nearbyNotes(await bell(customer.token), order.id)).toHaveLength(0);
      // بعد الاستلام: نفس الموقع يطلق الإشعار مرة واحدة. الخادم
      // يدمج تحديثات GPS داخل 5 ثوانٍ (coalesce) فلا يفحص الإشعار —
      // ننتظر نافذة الدمج زي عميل حقيقي مخنوق على 20 ثانية.
      await courierSetStatus(taskId, courier.token, 'picked_up');
      await new Promise((r) => setTimeout(r, 5100));
      await postLocation(courier.token, NEAR_DEST.lat, NEAR_DEST.lng);
      expect(nearbyNotes(await bell(customer.token), order.id)).toHaveLength(1);
      await courierSetStatus(taskId, courier.token, 'on_way');
      await confirmHandover(taskId, courier.token, customer.token);
    } finally {
      await deleteCourier(admin, courier.id);
    }
  }, 120000);

  it('half a coordinate pair is a 400; out-of-range coords are a 400', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const half = await req('POST', '/orders', customer.token, {
      vendorId: vendor.id,
      items: [{ productId: product.id, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'cash_on_delivery',
      place: 'ديرب نجم',
      deliveryLat: DEST.lat,
    });
    expect(half.status).toBe(400);
    const bad = await req('POST', '/orders', customer.token, {
      vendorId: vendor.id,
      items: [{ productId: product.id, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'cash_on_delivery',
      place: 'ديرب نجم',
      deliveryLat: 91,
      deliveryLng: DEST.lng,
    });
    expect(bad.status).toBe(400);
  }, 120000);
});
