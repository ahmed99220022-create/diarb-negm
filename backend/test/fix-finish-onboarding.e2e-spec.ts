// Finish-line onboarding slice — e2e (real HTTP against the throwaway
// backend on $API_BASE, same harness as app.e2e-spec.ts).
//
// Covers the three fixes in this slice:
//  1. Courier delivery-profile gate — an approved courier with no
//     vehicle / no coverage areas sees NO pool, accepts nothing, and
//     never appears in a vendor's free-courier list, until he completes
//     «بيانات التوصيل». The approval notification must say so too.
//  2. Unsupported-payment-method 400 names the real API values
//     (cash_on_delivery, …) instead of claiming «cash» is a method
//     while rejecting the literal value 'cash'.
//  3. Customer journey sanity (phone path, the code the server returns):
//     register → verify → profile → address → COD order → vendor
//     confirm → delivery task in the pool.
//
// Per-test timeout is 60 s: each test builds a whole journey (several
// bcrypt + sequential HTTP calls) and the shared VM is slow.
import { lettersOnlyName } from './letters-name';

/**
 * Shape of the JSON objects this suite reads from the API: every field
 * the suite touches, typed as the suite uses it. List endpoints return
 * ApiBody[] (cast at the call site); nested objects reuse this shape.
 */
interface ApiBody {
  [key: string]: unknown;
  addressId: string;
  bodyAr: string;
  code: string;
  courierId: string;
  id: string;
  message: string;
  orderId: string;
  orderNumber: string;
  phone: string;
  productId: string;
  role: string;
  slug: string;
  status: string;
  titleAr: string;
  token: string;
  vehicleType: string;
  vendorId: string;
}
const BASE = process.env.API_BASE || 'http://localhost:3000';
const T = 60000;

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
const get = (p: string, t?: string) => req('GET', p, t);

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
  expect(body.token).toBeTruthy();
  return body.token;
}

let phoneSeq = 0;
async function freshPhoneUser(fullName: string) {
  fullName = lettersOnlyName(fullName); // R61 letters-only fixture name
  const phone = `010${String(Date.now()).slice(-7)}${phoneSeq++ % 10}`;
  const password = 'OnbTest2026!';
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password,
    fullName,
  });
  expect(status).toBe(201);
  expect(body.code).toBeTruthy();
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: body.code,
  });
  expect([200, 201]).toContain(v.status);
  expect(v.body.token).toBeTruthy();
  return {
    id: v.body.id,
    phone,
    password,
    token: v.body.token,
  };
}

// A courier who joined through the app's join form: GPS ack + optional
// note only — NO vehicle, NO coverage areas (those are completed in
// «بيانات التوصيل» after approval).
async function freshJoinFormCourier() {
  const u = await freshPhoneUser('مندوب بوابة جديد تماما');
  const { status, body } = await req(
    'POST',
    '/couriers/join-request',
    u.token,
    {
      detail: 'معايا موتوسيكل وساكن في وسط البلد',
      gpsAcknowledged: true,
    },
  );
  expect([200, 201]).toContain(status);
  expect(body.status).toBe('pending_approval');
  const admin = await ownerToken();
  const ap = await req('PATCH', `/couriers/${body.id}/approve`, admin, {});
  expect([200, 201]).toContain(ap.status);
  expect(ap.body.status).toBe('approved');
  return { ...u, courierId: body.id };
}

async function freshVendorWithProduct() {
  const u = await freshPhoneUser('تاجر بوابة جديد تماما');
  const cats = await get('/categories');
  expect(cats.status).toBe(200);
  // Round 4 (أقسام بلا دفع، أحمد 2026-12-09): cats[0] هو «الملاعب والرياضة»
  // وهو قسم حجوزات بلا دفع داخل التطبيق — مسار طلب COD يحتاج قسمًا بيعيًا
  // (مطاعم)، فالتاجر هنا مطعم صراحةً مش أول قسم في القائمة.
  const catId = (
    (cats.body as unknown as ApiBody[]).find(
      (c: ApiBody) => c.slug === 'restaurants',
    ) || (cats.body as unknown as ApiBody[])[0]
  ).id;
  const nameAr = `متجر البوابة ${Date.now().toString().slice(-6)}`;
  const { status, body } = await req('POST', '/vendors', u.token, {
    nameAr,
    categoryId: catId,
    phone: u.phone,
    city: 'ديرب نجم',
    area: 'وسط البلد',
    lat: 30.751545,
    lng: 31.457491,
  });
  expect([200, 201]).toContain(status);
  const vendorId = body.id;
  const admin = await ownerToken();
  const ap = await req('POST', `/vendors/${vendorId}/approve`, admin, {});
  expect([200, 201]).toContain(ap.status);
  // «ادفع الاشتراك الأول قبل النشر» (أحمد 2026-12-09): التاجر الجديد لا ينشر
  // منتجًا قبل تأكيد دفع أول اشتراك — المالك يسمح بالنشر الأول هنا عشان
  // الاختبار يختبر مسار الطلب مش البوابة.
  const allow = await req(
    'POST',
    `/subscriptions/vendor/${vendorId}/grant-trial`,
    admin,
    { days: 365 },
  );
  expect([200, 201]).toContain(allow.status);
  const pr = await req('POST', `/vendors/${vendorId}/products`, u.token, {
    description: 'وصف منتج اختبار',
    nameAr: 'منتج البوابة الأول',
    price: 50,
    stock: 10,
    categoryId: catId,
  });
  expect([200, 201]).toContain(pr.status);
  return { ...u, vendorId, productId: pr.body.id };
}

async function freshCustomerWithAddress() {
  const u = await freshPhoneUser('عميل بوابة جديد تماما');
  const a = await req('POST', '/addresses', u.token, {
    label: 'البيت',
    city: 'ديرب نجم',
    area: 'وسط البلد',
    street: 'شارع الجمهورية',
    building: '1',
    phone: u.phone,
    isDefault: true,
  });
  expect([200, 201]).toContain(a.status);
  return { ...u, addressId: a.body.id };
}

// One confirmed COD order against the vendor → one pending delivery task.
async function confirmedCodOrder(
  vendorId: string,
  productId: string,
  vendorTok: string,
) {
  const cust = await freshCustomerWithAddress();
  const o = await req('POST', '/orders', cust.token, {
    vendorId,
    items: [{ productId, quantity: 1 }],
    addressId: cust.addressId,
    paymentMethod: 'cash_on_delivery',
    deliveryType: 'delivery',
  });
  expect([200, 201]).toContain(o.status);
  const orderId = o.body.id;
  const conf = await req('PATCH', `/orders/${orderId}/status`, vendorTok, {
    status: 'confirmed',
  });
  expect(conf.status).toBe(200);
  expect(conf.body.status).toBe('confirmed');
  return { orderId, orderNumber: o.body.orderNumber };
}

describe('Finish-line onboarding — courier delivery-profile gate', () => {
  it(
    'approved courier with no vehicle/coverage: pool 403 with the setup message',
    async () => {
      const c = await freshJoinFormCourier();
      const pool = await get('/deliveries/pool', c.token);
      expect(pool.status).toBe(403);
      expect(String(pool.body.message || '')).toContain('أكمل بيانات التوصيل');
    },
    T,
  );

  it(
    'approval notification tells the incomplete courier to complete setup',
    async () => {
      const c = await freshJoinFormCourier();
      const notes = await get('/notifications', c.token);
      expect(notes.status).toBe(200);
      const list = Array.isArray(notes.body)
        ? (notes.body as unknown as ApiBody[])
        : [];
      const approval = list.find(
        (n: ApiBody) => n.titleAr === 'تم اعتماد حساب التوصيل',
      )!;
      expect(approval).toBeTruthy();
      expect(String(approval.bodyAr || '')).toContain('أكمل بيانات التوصيل');
    },
    T,
  );

  it(
    'incomplete courier is hidden from available-couriers and cannot be assigned',
    async () => {
      const v = await freshVendorWithProduct();
      const c = await freshJoinFormCourier();
      const { orderId } = await confirmedCodOrder(
        v.vendorId,
        v.productId,
        v.token,
      );
      const free = await get(
        `/deliveries/available-couriers?vendorId=${v.vendorId}`,
        v.token,
      );
      expect(free.status).toBe(200);
      const rows = Array.isArray(free.body)
        ? (free.body as unknown as ApiBody[])
        : [];
      expect(rows.some((r: ApiBody) => r.id === c.courierId)).toBe(false);
      // The pending task exists (owner pool sees it)…
      const admin = await ownerToken();
      const pool = await get('/deliveries/pool', admin);
      expect(pool.status).toBe(200);
      const task = (pool.body as unknown as ApiBody[]).find(
        (t: ApiBody) => t.orderId === orderId,
      )!;
      expect(task).toBeTruthy();
      // …but offering it to the incomplete courier is refused.
      const asg = await req('POST', `/deliveries/${task.id}/assign`, v.token, {
        courierId: c.courierId,
      });
      expect([400, 403]).toContain(asg.status);
      expect(String(asg.body.message || '')).toContain('أكمل بيانات التوصيل');
    },
    T,
  );

  it(
    'incomplete courier cannot accept a task; completing setup opens the pool',
    async () => {
      const v = await freshVendorWithProduct();
      const c = await freshJoinFormCourier();
      const { orderId } = await confirmedCodOrder(
        v.vendorId,
        v.productId,
        v.token,
      );
      const admin = await ownerToken();
      const pool = await get('/deliveries/pool', admin);
      const task = (pool.body as unknown as ApiBody[]).find(
        (t: ApiBody) => t.orderId === orderId,
      )!;
      expect(task).toBeTruthy();
      const acc0 = await req(
        'POST',
        `/deliveries/${task.id}/accept`,
        c.token,
        {},
      );
      expect(acc0.status).toBe(403);
      expect(String(acc0.body.message || '')).toContain('أكمل بيانات التوصيل');
      // Complete the delivery profile — the same PATCH the setup page uses.
      const saved = await req('PATCH', '/couriers/me', c.token, {
        vehicleType: 'motorcycle',
        coverageAreas: ['ديرب نجم'],
      });
      expect(saved.status).toBe(200);
      expect(saved.body.vehicleType).toBe('motorcycle');
      const pool2 = await get('/deliveries/pool', c.token);
      expect(pool2.status).toBe(200);
      expect(
        (pool2.body as unknown as ApiBody[]).some(
          (t: ApiBody) => t.orderId === orderId,
        ),
      ).toBe(true);
      const acc = await req(
        'POST',
        `/deliveries/${task.id}/accept`,
        c.token,
        {},
      );
      expect([200, 201]).toContain(acc.status);
      const mine = await get('/deliveries/mine', c.token);
      expect(mine.status).toBe(200);
      expect(
        (mine.body as unknown as ApiBody[]).some(
          (t: ApiBody) => t.orderId === orderId,
        ),
      ).toBe(true);
    },
    T,
  );
});

describe('Finish-line onboarding — payment-method error names the real values', () => {
  it(
    "sending paymentMethod 'cash' 400s and the message lists cash_on_delivery",
    async () => {
      const v = await freshVendorWithProduct();
      const cust = await freshCustomerWithAddress();
      const o = await req('POST', '/orders', cust.token, {
        vendorId: v.vendorId,
        items: [{ productId: v.productId, quantity: 1 }],
        addressId: cust.addressId,
        paymentMethod: 'cash',
        deliveryType: 'delivery',
      });
      expect(o.status).toBe(400);
      expect(String(o.body.message || '')).toContain('cash_on_delivery');
    },
    T,
  );
});

describe('Finish-line onboarding — customer first-order journey', () => {
  it(
    'register → verify → address → COD order → vendor confirm → task in pool',
    async () => {
      const v = await freshVendorWithProduct();
      const cust = await freshCustomerWithAddress();
      const me = await get('/auth/me', cust.token);
      expect(me.status).toBe(200);
      expect(me.body.role).toBe('customer');
      const o = await req('POST', '/orders', cust.token, {
        vendorId: v.vendorId,
        items: [{ productId: v.productId, quantity: 1 }],
        addressId: cust.addressId,
        paymentMethod: 'cash_on_delivery',
        deliveryType: 'delivery',
      });
      expect([200, 201]).toContain(o.status);
      expect(o.body.orderNumber).toMatch(/^DN-/);
      const mine = await get('/orders/mine', cust.token);
      expect(mine.status).toBe(200);
      expect(
        (mine.body as unknown as ApiBody[]).some(
          (x: ApiBody) => x.id === o.body.id,
        ),
      ).toBe(true);
      const conf = await req('PATCH', `/orders/${o.body.id}/status`, v.token, {
        status: 'confirmed',
      });
      expect(conf.status).toBe(200);
      // A complete courier sees the confirmed order's task in the pool.
      const c = await freshJoinFormCourier();
      await req('PATCH', '/couriers/me', c.token, {
        vehicleType: 'motorcycle',
        coverageAreas: ['ديرب نجم'],
      });
      const pool = await get('/deliveries/pool', c.token);
      expect(pool.status).toBe(200);
      expect(
        (pool.body as unknown as ApiBody[]).some(
          (t: ApiBody) => t.orderId === o.body.id,
        ),
      ).toBe(true);
    },
    T,
  );
});
