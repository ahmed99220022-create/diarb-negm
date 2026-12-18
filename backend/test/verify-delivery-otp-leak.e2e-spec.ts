// Typed view of the JSON this spec reads back from the API: every
// field the assertions below touch, with the type they rely on.
type ApiBody = {
  [key: string]: unknown;
  availability: string;
  body: ApiBody;
  bodyAr: string;
  code: string;
  courier: string;
  courierId: string;
  customer: string;
  data: ApiBody;
  delivery: string;
  deliveryCode: string;
  deliveryCodeSet: boolean;
  deliveryId: string;
  handoverPending: boolean;
  id: string;
  length: number;
  nameAr: string;
  order: string;
  orderId: string;
  product: string;
  status: string;
  title: string;
  titleAr: string;
  token: string;
  vendor: string;
  vendorTok: string;
};

// find() can miss: fail loudly here instead of dereferencing undefined
// later (the specs assert these rows exist right after looking them up).
const must = <T>(value: T | undefined, label = 'expected row'): T => {
  if (value === undefined) throw new Error(`missing ${label}`);
  return value;
};
// تحقق S1 (جولة 4): سرية كود التسليم في ردود API + سباق تأكيد الكود.
// DEL-01: رد القبول + قراءات المندوب/التاجر/المالك لا تحمل قيمة الكود.
// DEL-02: ردود المراحل/الاعتذار/الإسناد/الرفض/إعادة الإسناد كذلك،
// والكود يدور مع كل تحرير للمهمة (Gap-ops D): الاعتذار/الرفض/إعادة
// الإسناد تُبطل الكود الحالي والقبول التالي يُصدر جديدًا للعميل وحده
// — القديم ميت عند التأكيد والجديد لا يتسرب لغير العميل.
// DEL-05: 10 محاولات غلط متزامنة تقفل مرة واحدة (لا ضياع عدّاد).
// DEL-06: 6 تأكيدات صحيحة متزامنة = تسليم واحد وإشعار واحد.
// الكود يُجلب من حساب العميل فقط (my-orders) ثم يُبحث عن قيمته نصيًا
// في كل رد لغير العميل. Real HTTP against $API_BASE, seeded DB.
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
  const body = (await res.json().catch(() => ({}))) as ApiBody;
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
  return body.token;
}

let phoneSeq = 0;
async function freshCustomer() {
  const phone = `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: 'اختبار سرية كود التسليم',
  });
  expect(status).toBe(201);
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: body.code,
  });
  expect([200, 201]).toContain(v.status);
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
  const product = must(
    (prods.body as unknown as ApiBody[]).find((p) => p.nameAr.includes('فراخ')),
    'product',
  );
  expect(product).toBeTruthy();
  return { vendor, product };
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

// طلب COD مؤكد بتجهيز فوري -> مهمة في المجمّع.
async function confirmedDelivery(
  customerToken: string,
  vendorId: string,
  productId: string,
) {
  const vendorTok = await seedLogin('01000000001');
  const { status, body: order } = await req('POST', '/orders', customerToken, {
    vendorId,
    items: [{ productId, quantity: 1 }],
    deliveryType: 'delivery',
    paymentMethod: 'cash_on_delivery',
    place: 'ديرب نجم',
  });
  expect([200, 201]).toContain(status);
  const acc = await req('PATCH', `/orders/${order.id}/status`, vendorTok, {
    status: 'confirmed',
    prepMinutes: 0,
  });
  expect([200, 201]).toContain(acc.status);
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

async function customerCode(
  customerToken: string,
  deliveryId: string,
): Promise<string> {
  const mine = await get('/deliveries/my-orders', customerToken);
  expect(mine.status).toBe(200);
  const myD = must(
    (mine.body as unknown as ApiBody[]).find((d) => d.id === deliveryId),
    'myD',
  );
  expect(myD).toBeTruthy();
  expect(myD.deliveryCodeSet).toBe(true);
  expect(String(myD.deliveryCode)).toMatch(/^[0-9]{6}$/);
  return String(myD.deliveryCode);
}

// إزالة الحقول التي قد تحمل سلاسل أرقام بريئة (هواتف/أرقام طلبات/
// معرّفات/طوابع) قبل البحث النصي عن قيمة الكود، حتى لا يكون التطابق
// مصادفة — التسريب الحقيقي يظهر في حقل deliveryCode نفسه أو نص حر.
function scrub(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scrub);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (/phone|ordernumber|groupordernumbers/i.test(k)) continue;
      if (/(^id$|Id$|Ids$|At$)/.test(k) && k !== 'deliveryCode') continue;
      out[k] = scrub(v);
    }
    return out;
  }
  return value;
}

function expectNoCode(body: unknown, code: string, label: string) {
  if (
    body &&
    typeof body === 'object' &&
    !Array.isArray(body) &&
    'deliveryCode' in body
  ) {
    expect({ label, deliveryCode: body.deliveryCode }).toEqual({
      label,
      deliveryCode: null,
    });
  }
  const text = JSON.stringify(scrub(body));
  const standalone = new RegExp(`(?<!\\d)${code}(?!\\d)`);
  expect({ label, leaked: standalone.test(text) }).toEqual({
    label,
    leaked: false,
  });
}

async function notificationsOf(token: string) {
  const r = await get('/notifications?limit=200', token);
  expect(r.status).toBe(200);
  return r.body as unknown as ApiBody[];
}
const notifText = (n: Pick<ApiBody, 'body' | 'bodyAr' | 'title' | 'titleAr'>) =>
  `${n.titleAr ?? n.title ?? ''} ${n.bodyAr ?? n.body ?? ''}`;

async function jobAtHandover() {
  const { vendor, product } = await seededRestaurant();
  const customer = await freshCustomer();
  const courier = await freshCourier();
  const { order, delivery, vendorTok } = await confirmedDelivery(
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
  for (const s of ['picked_up', 'on_way', 'delivered']) {
    const r = await req(
      'PATCH',
      `/deliveries/${delivery.id}/status`,
      courier.token,
      { status: s },
    );
    expect([200, 201]).toContain(r.status);
  }
  const code = await customerCode(customer.token, delivery.id);
  return { customer, courier, order, delivery, vendorTok, code };
}

describe('S1: سرية كود التسليم + سباق التأكيد (DEL-01/02/05/06)', () => {
  jest.setTimeout(90000);

  it('DEL-01+02: قيمة الكود غائبة من ردود القبول والمراحل وقراءات غير العميل وإشعاراتهم', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const courier = await freshCourier();
    const admin = await ownerToken();
    const { delivery, vendorTok } = await confirmedDelivery(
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
    const code = await customerCode(customer.token, delivery.id); // العميل وحده يراه
    expectNoCode(acc.body, code, 'accept');
    expect(acc.body.deliveryCodeSet).toBe(true);

    const pick = await req(
      'PATCH',
      `/deliveries/${delivery.id}/status`,
      courier.token,
      { status: 'picked_up' },
    );
    expect([200, 201]).toContain(pick.status);
    expectNoCode(pick.body, code, 'picked_up');
    const way = await req(
      'PATCH',
      `/deliveries/${delivery.id}/status`,
      courier.token,
      { status: 'on_way' },
    );
    expect([200, 201]).toContain(way.status);
    expectNoCode(way.body, code, 'on_way');
    const done = await req(
      'PATCH',
      `/deliveries/${delivery.id}/status`,
      courier.token,
      { status: 'delivered' },
    );
    expect([200, 201]).toContain(done.status);
    expect(done.body.handoverPending).toBe(true);
    expectNoCode(done.body, code, 'handover-request');

    // قراءات المندوب/التاجر/المالك لنفس المهمة.
    const mine = await get('/deliveries/mine', courier.token);
    expectNoCode(
      must(
        (mine.body as unknown as ApiBody[]).find((d) => d.id === delivery.id),
      ),
      code,
      'courier-mine',
    );
    const vList = await get('/deliveries/vendor', vendorTok);
    expectNoCode(
      must(
        (vList.body as unknown as ApiBody[]).find((d) => d.id === delivery.id),
      ),
      code,
      'vendor-list',
    );
    const oList = await get('/deliveries', admin);
    expectNoCode(
      must(
        (oList.body as unknown as ApiBody[]).find((d) => d.id === delivery.id),
      ),
      code,
      'owner-list',
    );

    // إشعارات غير العميل: لا قيمة الكود في النص ولا في data.
    for (const [label, tok] of [
      ['courier', courier.token],
      ['vendor', vendorTok],
      ['owner', admin],
    ] as const) {
      const ns = (await notificationsOf(tok)).filter(
        (n) => String(n.data?.deliveryId ?? '') === delivery.id,
      );
      for (const n of ns) {
        expectNoCode(
          { text: notifText(n), data: n.data },
          code,
          `notif-${label}`,
        );
      }
    }
    // شاهد إيجابي: إشعار العميل يحمل الكود في النص فقط، لا في data.
    const custNs = (await notificationsOf(customer.token)).filter(
      (n) => String(n.data?.deliveryId ?? '') === delivery.id,
    );
    expect(custNs.some((n) => notifText(n).includes(code))).toBe(true);
    for (const n of custNs)
      expectNoCode({ data: n.data }, code, 'notif-customer-data');
  });

  it('DEL-02: الاعتذار/الإسناد/الرفض/إعادة الإسناد تُبطل الكود وتدوّره بلا تسريب للقديم ولا الجديد', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const c1 = await freshCourier();
    const c2 = await freshCourier();
    const admin = await ownerToken();
    const { delivery, vendorTok } = await confirmedDelivery(
      customer.token,
      vendor.id,
      product.id,
    );
    // بعد تحرير المهمة لا كود فعّال أصلًا — حتى العميل لا يرى قيمة.
    const expectCodeVoided = async (label: string) => {
      const mine = await get('/deliveries/my-orders', customer.token);
      expect(mine.status).toBe(200);
      const row = must(
        (mine.body as unknown as ApiBody[]).find((d) => d.id === delivery.id),
        'row',
      );
      expect(row).toBeTruthy();
      expect({
        label,
        set: row.deliveryCodeSet,
        code: row.deliveryCode ?? null,
      }).toEqual({ label, set: false, code: null });
    };

    const acc = await req(
      'POST',
      `/deliveries/${delivery.id}/accept`,
      c1.token,
    );
    expect([200, 201]).toContain(acc.status);
    const code1 = await customerCode(customer.token, delivery.id);
    expectNoCode(acc.body, code1, 'accept');

    // الاعتذار يُبطل كود c1 (Gap-ops D) — لا يرثه المندوب التالي.
    const ap = await req(
      'POST',
      `/deliveries/${delivery.id}/apologize`,
      c1.token,
      { reason: 'ظرف طارئ' },
    );
    expect([200, 201]).toContain(ap.status);
    expect(ap.body.status).toBe('pending');
    expect(ap.body.deliveryCodeSet).toBe(false);
    expectNoCode(ap.body, code1, 'apologize');
    await expectCodeVoided('after-apologize');

    const pool = await get('/deliveries/pool', c2.token);
    const poolRow = must(
      (pool.body as unknown as ApiBody[]).find((d) => d.id === delivery.id),
      'poolRow',
    );
    expect(poolRow).toBeTruthy();
    expect(poolRow.deliveryCodeSet).toBe(false);
    expectNoCode(poolRow, code1, 'pool-after-apologize');

    const assign = await req(
      'POST',
      `/deliveries/${delivery.id}/assign`,
      vendorTok,
      { courierId: c2.courierId },
    );
    expect([200, 201]).toContain(assign.status);
    expect(assign.body.deliveryCodeSet).toBe(false);
    expectNoCode(assign.body, code1, 'assign-to-vendor');

    const rej = await req(
      'POST',
      `/deliveries/${delivery.id}/reject`,
      c2.token,
    );
    expect([200, 201]).toContain(rej.status);
    expect(rej.body.deliveryCodeSet).toBe(false);
    expectNoCode(rej.body, code1, 'reject');
    await expectCodeVoided('after-reject');

    // القبول التالي يُصدر كودًا جديدًا مختلفًا، للعميل وحده.
    const reAcc = await req(
      'POST',
      `/deliveries/${delivery.id}/accept`,
      c1.token,
    );
    expect([200, 201]).toContain(reAcc.status);
    expect(reAcc.body.deliveryCodeSet).toBe(true);
    const code2 = await customerCode(customer.token, delivery.id);
    expect(code2).not.toBe(code1);
    expectNoCode(reAcc.body, code1, 're-accept-old');
    expectNoCode(reAcc.body, code2, 're-accept-new');

    // c2 رفض العرض قبل كده — إعادة الإسناد له مرفوضة بالتصميم
    // (S10-D2: الرافض مستبعد من إعادة الإسناد) وبلا تسريب برضه،
    // والرفض لا يُبطل الكود الساري.
    const reassignDeclined = await req(
      'POST',
      `/deliveries/${delivery.id}/reassign`,
      admin,
      { courierId: c2.courierId, reason: 'اختبار' },
    );
    expect(reassignDeclined.status).toBe(400);
    expectNoCode(reassignDeclined.body, code2, 'reassign-to-declined');
    expect(await customerCode(customer.token, delivery.id)).toBe(code2);

    // إعادة الإسناد الناجحة تُبطل code2 بدورها قبل قبول c3.
    const c3 = await freshCourier();
    const reassign = await req(
      'POST',
      `/deliveries/${delivery.id}/reassign`,
      admin,
      { courierId: c3.courierId, reason: 'اختبار' },
    );
    expect([200, 201]).toContain(reassign.status);
    expect(reassign.body.deliveryCodeSet).toBe(false);
    expectNoCode(reassign.body, code2, 'reassign-to-owner');
    await expectCodeVoided('after-reassign');

    const acc2 = await req(
      'POST',
      `/deliveries/${delivery.id}/accept`,
      c3.token,
    );
    expect([200, 201]).toContain(acc2.status);
    expect(acc2.body.deliveryCodeSet).toBe(true);
    const code3 = await customerCode(customer.token, delivery.id);
    expect(code3).not.toBe(code2);
    expectNoCode(acc2.body, code2, 'accept-after-reassign-old');
    expectNoCode(acc2.body, code3, 'accept-after-reassign-new');

    // شاهد إيجابي: إشعار العميل يحمل الكود الجديد في النص فقط.
    const custNs = (await notificationsOf(customer.token)).filter(
      (n) => String(n.data?.deliveryId ?? '') === delivery.id,
    );
    expect(custNs.some((n) => notifText(n).includes(code3))).toBe(true);
    for (const n of custNs)
      expectNoCode({ data: n.data }, code3, 'notif-customer-data-rotated');

    // إثبات الإبطال فعليًا عند التسليم: القديمَان مرفوضان والجديد يسلّم.
    for (const s of ['picked_up', 'on_way', 'delivered']) {
      const r = await req(
        'PATCH',
        `/deliveries/${delivery.id}/status`,
        c3.token,
        { status: s },
      );
      expect([200, 201]).toContain(r.status);
      expectNoCode(r.body, code3, `stage-${s}`);
    }
    // (لو أعاد الإصدار نفس أرقام كود أقدم مصادفةً فهو الكود الجديد
    // نفسه لا القديم الحي — الإبطال مثبت أصلًا بحالة الفراغ فوق.)
    for (const [label, old] of [
      ['code1', code1],
      ['code2', code2],
    ] as const) {
      if (old === code3) continue;
      const stale = await req(
        'POST',
        `/deliveries/${delivery.id}/confirm-code`,
        customer.token,
        { code: old },
      );
      expect({ label, status: stale.status }).toEqual({ label, status: 400 });
    }
    const ok = await req(
      'POST',
      `/deliveries/${delivery.id}/confirm-code`,
      customer.token,
      { code: code3 },
    );
    expect([200, 201]).toContain(ok.status);
    expect(ok.body.status).toBe('delivered');
  });

  it('DEL-05: 10 محاولات غلط متزامنة تقفل الكود مرة واحدة بلا 500 ولا ضياع عدّاد', async () => {
    const { customer, delivery, code } = await jobAtHandover();
    const admin = await ownerToken();
    const wrong = code === '000000' ? '000001' : '000000';
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        req('POST', `/deliveries/${delivery.id}/confirm-code`, customer.token, {
          code: wrong,
        }),
      ),
    );
    const statuses = results.map((r) => r.status);
    expect(statuses.every((s) => s === 400 || s === 403)).toBe(true); // صفر 500
    expect(statuses).toContain(403); // القفل حدث فعلًا عند الخامسة
    // بعد القفل الكود الصحيح نفسه مرفوض 403.
    const after = await req(
      'POST',
      `/deliveries/${delivery.id}/confirm-code`,
      customer.token,
      { code },
    );
    expect(after.status).toBe(403);
    // تصعيد واحد فقط للإدارة عن هذه المهمة.
    const adminNs = (await notificationsOf(admin)).filter(
      (n) =>
        String(n.data?.deliveryId ?? '') === delivery.id &&
        notifText(n).includes('اتقفل'),
    );
    expect(adminNs.length).toBe(1);
    // فك القفل من المالك يرسل كودًا جديدًا يسلّم.
    const unlock = await req(
      'POST',
      `/deliveries/${delivery.id}/unlock-code`,
      admin,
      {},
    );
    expect([200, 201]).toContain(unlock.status);
    const fresh = await customerCode(customer.token, delivery.id);
    const ok = await req(
      'POST',
      `/deliveries/${delivery.id}/confirm-code`,
      customer.token,
      { code: fresh },
    );
    expect([200, 201]).toContain(ok.status);
    expect(ok.body.status).toBe('delivered');
  });

  it('DEL-06: 6 تأكيدات صحيحة متزامنة = تسليم واحد وإشعار واحد والباقي 400', async () => {
    const { customer, courier, order, delivery, vendorTok, code } =
      await jobAtHandover();
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        req('POST', `/deliveries/${delivery.id}/confirm-code`, customer.token, {
          code,
        }),
      ),
    );
    const statuses = results.map((r) => r.status);
    const wins = statuses.filter((s) => s === 200 || s === 201);
    expect(wins.length).toBe(1);
    expect(statuses.filter((s) => s === 400).length).toBe(5); // لا 500 ولا نجاح مكرر
    const orderNow = await get(`/orders/${order.id}`, customer.token);
    expect(orderNow.body.status).toBe('delivered');
    const me = await get('/couriers/me', courier.token);
    expect(me.body.availability).toBe('available');
    const custNs = (await notificationsOf(customer.token)).filter(
      (n) =>
        String(n.data?.orderId ?? '') === order.id &&
        notifText(n).includes('تم توصيل طلبك'),
    );
    expect(custNs.length).toBe(1);
    const vendNs = (await notificationsOf(vendorTok)).filter(
      (n) =>
        String(n.data?.orderId ?? '') === order.id &&
        notifText(n).includes('تم توصيل الطلب'),
    );
    expect(vendNs.length).toBe(1);
  });
});
