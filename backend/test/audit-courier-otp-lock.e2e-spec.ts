// تدقيق أخير (المندوب) — قفل كود التسليم لا يُتجاوز بضغطة المندوب.
// العيب: بعد استنفاد 5 محاولات وقفل الكود وتصعيد الإدارة، كانت
// ضغطة المندوب «تم التسليم» مرة تانية تصدر كودًا جديدًا وتمسح
// القفل والعدّاد (issueDeliveryCode بلا فحص قفل) فيسلّم العميل
// بالكود الجديد بلا تدخل الإدارة. الإصلاح: الإصدار يرفض المقفل،
// وضغطة «تم التسليم» على كود مقفل 403، والضغطة المكررة بعد طلب
// تسليم قائم idempotent بلا إشعارات مكررة، وانتقالات المراحل
// مطالبة ذرية (ضغطتان متزامنتان = انتقال واحد وإشعار واحد).
// Real HTTP against $API_BASE, seeded DB.
// Typed view of the JSON bodies this suite reads over HTTP: each
// field it touches, in the shape it is used as. The index
// signature keeps untouched fields as plain JSON values.
interface ApiRow {
  [key: string]:
    string | number | boolean | null | ApiRow | ApiRow[] | string[];
  all: string;
  body: string;
  bodyAr: string;
  code: string;
  customer: string;
  data: ApiRow;
  deliveryCode: string | null;
  deliveryCodeLocked: boolean;
  deliveryCodeSet: boolean;
  deliveryId: string;
  handoverPending: boolean;
  id: string;
  nameAr: string;
  orderId: string;
  setTimeout: string;
  status: string;
  title: string;
  titleAr: string;
  token: string;
}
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
  const body = (await res.json().catch(() => ({}))) as ApiRow;
  return { status: res.status, body };
}
const get = (path: string, token?: string) => req('GET', path, token);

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
async function seedLogin(phone: string): Promise<string> {
  const pw = process.env.SEED_DEFAULT_PASSWORD;
  if (!pw) throw new Error('SEED_DEFAULT_PASSWORD env var is required');
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password: pw,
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
    fullName: 'اختبار قفل كود التسليم',
  });
  expect(status).toBe(201);
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: body.code,
  });
  expect([200, 201]).toContain(v.status);
  return { id: body.id, token: v.body.token, phone };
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
  const ap = await req('PATCH', `/couriers/${body.id}/approve`, admin, {});
  expect([200, 201]).toContain(ap.status);
  const av = await req('PATCH', '/couriers/me/availability', customer.token, {
    availability: 'available',
  });
  expect([200, 201]).toContain(av.status);
  return { ...customer, courierId: body.id };
}

async function jobAtHandover() {
  const vendors = await get('/vendors');
  const vendor = (vendors.body as unknown as ApiRow[]).find((v) =>
    v.nameAr.includes('الشيف'),
  ) as ApiRow;
  expect(vendor).toBeTruthy();
  const prods = await get(`/vendors/${vendor.id}/products`);
  const product = (prods.body as unknown as ApiRow[]).find((p) =>
    p.nameAr.includes('فراخ'),
  ) as ApiRow;
  expect(product).toBeTruthy();
  const customer = await freshCustomer();
  const courier = await freshCourier();
  const vendorTok = await seedLogin('01000000001');
  const { status, body: order } = await req('POST', '/orders', customer.token, {
    vendorId: vendor.id,
    items: [{ productId: product.id, quantity: 1 }],
    deliveryType: 'delivery',
    paymentMethod: 'cash_on_delivery',
    place: 'ديرب نجم',
  });
  expect([200, 201]).toContain(status);
  const acc0 = await req('PATCH', `/orders/${order.id}/status`, vendorTok, {
    status: 'confirmed',
    prepMinutes: 0,
  });
  expect([200, 201]).toContain(acc0.status);
  const admin = await ownerToken();
  const pool = await req('GET', '/deliveries/pool', admin);
  const delivery = (pool.body as unknown as ApiRow[]).find(
    (d) => d.orderId === order.id,
  ) as ApiRow;
  expect(delivery).toBeTruthy();
  const acc = await req(
    'POST',
    `/deliveries/${delivery.id}/accept`,
    courier.token,
  );
  expect([200, 201]).toContain(acc.status);
  return { customer, courier, order, delivery, vendorTok, admin };
}

async function customerRow(customerToken: string, deliveryId: string) {
  const mine = await get('/deliveries/my-orders', customerToken);
  expect(mine.status).toBe(200);
  const row = (mine.body as unknown as ApiRow[]).find(
    (d) => d.id === deliveryId,
  ) as ApiRow;
  expect(row).toBeTruthy();
  return row;
}

async function notificationsOf(token: string) {
  const r = await get('/notifications?limit=200', token);
  expect(r.status).toBe(200);
  return r.body as unknown as ApiRow[];
}
const notifText = (n: ApiRow) =>
  `${n.titleAr ?? n.title ?? ''} ${n.bodyAr ?? n.body ?? ''}`;

describe('تدقيق المندوب: قفل كود التسليم وضغطة «تم التسليم» المكررة', () => {
  jest.setTimeout(90000);

  it('بعد القفل: ضغطة المندوب «تم التسليم» لا تصدر كودًا جديدًا ولا تمسح القفل — الفك للإدارة وحدها', async () => {
    const { customer, courier, delivery, admin } = await jobAtHandover();
    for (const s of ['picked_up', 'on_way', 'delivered']) {
      const r = await req(
        'PATCH',
        `/deliveries/${delivery.id}/status`,
        courier.token,
        { status: s },
      );
      expect([200, 201]).toContain(r.status);
    }
    const code = String(
      (await customerRow(customer.token, delivery.id)).deliveryCode,
    );
    expect(code).toMatch(/^[0-9]{6}$/);
    const wrong = code === '000000' ? '000001' : '000000';
    for (let i = 0; i < 5; i++) {
      const r = await req(
        'POST',
        `/deliveries/${delivery.id}/confirm-code`,
        customer.token,
        { code: wrong },
      );
      expect([400, 403]).toContain(r.status);
    }
    // الكود مقفل: العميل لا يرى كودًا فعّالًا.
    const lockedRow = await customerRow(customer.token, delivery.id);
    expect(lockedRow.deliveryCodeSet).toBe(false);
    expect(lockedRow.deliveryCode).toBeNull();
    expect(lockedRow.deliveryCodeLocked).toBe(true);

    // ضغطة المندوب مرة تانية: 403، ولا كود جديد يصل العميل.
    const again = await req(
      'PATCH',
      `/deliveries/${delivery.id}/status`,
      courier.token,
      { status: 'delivered' },
    );
    expect(again.status).toBe(403);
    const stillLocked = await customerRow(customer.token, delivery.id);
    expect(stillLocked.deliveryCodeSet).toBe(false);
    expect(stillLocked.deliveryCode).toBeNull();
    expect(stillLocked.deliveryCodeLocked).toBe(true);
    expect(stillLocked.status).toBe('on_way');
    // والكود الأصلي الصحيح ما زال مرفوضًا.
    const confirmOld = await req(
      'POST',
      `/deliveries/${delivery.id}/confirm-code`,
      customer.token,
      { code },
    );
    expect(confirmOld.status).toBe(403);

    // فك الإدارة وحده يصدر كودًا جديدًا يسلّم.
    const unlock = await req(
      'POST',
      `/deliveries/${delivery.id}/unlock-code`,
      admin,
      {},
    );
    expect([200, 201]).toContain(unlock.status);
    const fresh = String(
      (await customerRow(customer.token, delivery.id)).deliveryCode,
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

  it('ضغطة «تم التسليم» المكررة idempotent: لا إشعار وصول مكرر للعميل ولا كود جديد', async () => {
    const { customer, courier, delivery } = await jobAtHandover();
    for (const s of ['picked_up', 'on_way']) {
      const r = await req(
        'PATCH',
        `/deliveries/${delivery.id}/status`,
        courier.token,
        { status: s },
      );
      expect([200, 201]).toContain(r.status);
    }
    const first = await req(
      'PATCH',
      `/deliveries/${delivery.id}/status`,
      courier.token,
      { status: 'delivered' },
    );
    expect([200, 201]).toContain(first.status);
    expect(first.body.handoverPending).toBe(true);
    const code = String(
      (await customerRow(customer.token, delivery.id)).deliveryCode,
    );

    const second = await req(
      'PATCH',
      `/deliveries/${delivery.id}/status`,
      courier.token,
      { status: 'delivered' },
    );
    expect([200, 201]).toContain(second.status);
    expect(second.body.handoverPending).toBe(true);
    // نفس الكود، وإشعار وصول واحد فقط.
    expect(
      String((await customerRow(customer.token, delivery.id)).deliveryCode),
    ).toBe(code);
    const arrived = (await notificationsOf(customer.token)).filter(
      (n) =>
        String(n.data?.deliveryId ?? '') === delivery.id &&
        notifText(n).includes('المندوب وصل'),
    );
    expect(arrived.length).toBe(1);
  });

  it('ضغطتا «تم الاستلام» متزامنتان: انتقال واحد ناجح وإشعار استلام واحد للعميل', async () => {
    const { customer, courier, delivery } = await jobAtHandover();
    const results = await Promise.all([
      req('PATCH', `/deliveries/${delivery.id}/status`, courier.token, {
        status: 'picked_up',
      }),
      req('PATCH', `/deliveries/${delivery.id}/status`, courier.token, {
        status: 'picked_up',
      }),
    ]);
    const wins = results.filter((r) => r.status === 200 || r.status === 201);
    expect(wins.length).toBe(1);
    expect(results.filter((r) => r.status === 400).length).toBe(1);
    const picked = (await notificationsOf(customer.token)).filter(
      (n) =>
        String(n.data?.deliveryId ?? '') === delivery.id &&
        notifText(n).includes('استلم مسؤول التوصيل طلبك'),
    );
    expect(picked.length).toBe(1);
    // والتسلسل يكمل طبيعيًا بعدها.
    const way = await req(
      'PATCH',
      `/deliveries/${delivery.id}/status`,
      courier.token,
      { status: 'on_way' },
    );
    expect([200, 201]).toContain(way.status);
  });
});
