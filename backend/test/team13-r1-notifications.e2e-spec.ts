// فريق 13 — جولة 1/3 إشعارات (2026-12-12) على main 03a8caa.
// بيئة اختبار فقط: API_BASE + قاعدة خاصة (E2E_DB_*) وبذرة طازجة.
// يغطي: إشعار كل خطوة طلب لكل طرف بلا تكرار، تذكير الطلب القديم
// (مرة ثم بعد 6 ساعات، لا تكرار فوري)، صفر رسوم بلا إشعارات دفع،
// كتم التجميد عن إشعارات النشاط مع وصول إشعارات المستحقات
// (تغيير الرسوم وقت التجميد — عيب الجولة، كان يتكتم).
import { lettersOnlyName } from './letters-name';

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
  id: string;
  items: ApiBody[];
  length: number;
  nameAr: string;
  onlinePayableTotal: number;
  orderId: string;
  phone: string;
  slug: string;
  status: string;
  titleAr: string;
  token: string;
  total: number;
  type: string;
  vendor: ApiBody;
}
jest.setTimeout(180000);
const BASE = process.env.API_BASE || 'http://127.0.0.1:3613';
let seq = 0;

async function req(
  method: string,
  path: string,
  token?: string,
  payload?: unknown,
) {
  let res: Response;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      res = await fetch(BASE + path, {
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
      });
      break;
    } catch (e) {
      if (attempt === 3) throw e;
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  const body = (await res!.json().catch(() => ({}))) as ApiBody;
  return { status: res!.status, body };
}
async function login(phone: string, password: string) {
  const r = await req('POST', '/auth/login', undefined, { phone, password });
  expect([200, 201]).toContain(r.status);
  return r.body.token;
}
async function freshUser(name: string) {
  name = lettersOnlyName(name); // R61 letters-only fixture name
  const phone = `010${String(Date.now()).slice(-7)}${seq++ % 10}`;
  const r = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: name,
  });
  expect(r.status).toBe(201);
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: r.body.code,
  });
  expect([200, 201]).toContain(v.status);
  return { id: r.body.id, phone, token: v.body.token };
}
async function bell(token: string): Promise<ApiBody[]> {
  const r = await req('GET', '/notifications?limit=100', token);
  expect(r.status).toBe(200);
  return Array.isArray(r.body) ? r.body : (r.body.items ?? []);
}
type Users = Record<string, { token: string }>;
async function snapshot(users: Users) {
  const s: Record<string, Set<string>> = {};
  for (const [k, u] of Object.entries(users))
    s[k] = new Set((await bell(u.token)).map((n) => n.id));
  return s;
}
async function delta(users: Users, before: Record<string, Set<string>>) {
  const d: Record<string, ApiBody[]> = {};
  for (const [k, u] of Object.entries(users)) {
    d[k] = (await bell(u.token)).filter((n) => !before[k].has(n.id));
  }
  return d;
}
async function db(sql: string, params: unknown[]) {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { Client } = require('pg') as {
    Client: new (config: Record<string, unknown>) => {
      connect: () => Promise<void>;
      query: (sql: string, params: unknown[]) => Promise<unknown>;
      end: () => Promise<void>;
    };
  };
  const c = new Client({
    host: process.env.E2E_DB_HOST || '127.0.0.1',
    port: Number(process.env.E2E_DB_PORT || '5513'),
    user: process.env.E2E_DB_USER || 'diarbnegm',
    database: process.env.E2E_DB_NAME || 'team13_r1_notifs',
  });
  await c.connect();
  try {
    await c.query(sql, params);
  } finally {
    await c.end();
  }
}

describe('team13 r1 notifications', () => {
  let admin: { token: string };
  let vendorOwner: { token: string };
  let customer: { id: string; phone: string; token: string };
  let restaurant: ApiBody;
  let product: ApiBody;
  let users: Users;

  beforeAll(async () => {
    admin = { token: await login('01000000000', process.env.OWNER_PASSWORD!) };
    vendorOwner = {
      token: await login('01000000001', process.env.SEED_DEFAULT_PASSWORD!),
    };
    customer = await freshUser('عميل فريق الإشعارات الأول');
    const vendors = (await req('GET', '/vendors')).body as unknown as ApiBody[];
    restaurant = vendors.find((v: ApiBody) => v.nameAr.includes('الشيف'))!;
    expect(restaurant).toBeTruthy();
    const prods = (await req('GET', `/vendors/${restaurant.id}/products`))
      .body as unknown as ApiBody[];
    product = prods.find((p: ApiBody) => p.nameAr.includes('فراخ')) ?? prods[0];
    users = { admin, vendor: vendorOwner, customer };
  });

  async function makeOrder() {
    const r = await req('POST', '/orders', customer.token, {
      vendorId: restaurant.id,
      items: [{ productId: product.id, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'instapay',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(r.status);
    return r.body;
  }

  it('order lifecycle notifies every party at every step, once each', async () => {
    let before = await snapshot(users);
    const order = await makeOrder();
    let d = await delta(users, before);
    for (const k of ['vendor', 'customer', 'admin']) {
      expect(d[k].filter((n) => n.data?.orderId === order.id)).toHaveLength(1);
    }

    before = await snapshot(users);
    const rc = await req(
      'POST',
      `/orders/${order.id}/receipt`,
      customer.token,
      {
        method: 'instapay',
        receiptNumber: `T13-${Date.now()}`,
        amount: Number(order.onlinePayableTotal ?? order.total),
      },
    );
    expect([200, 201]).toContain(rc.status);
    d = await delta(users, before);
    expect(d.vendor.some((n) => n.type === 'payment')).toBe(true);

    before = await snapshot(users);
    const conf = await req(
      'POST',
      `/orders/${order.id}/confirm-receipt`,
      vendorOwner.token,
      {},
    );
    expect([200, 201]).toContain(conf.status);
    d = await delta(users, before);
    expect(d.customer.filter((n) => n.data?.orderId === order.id)).toHaveLength(
      1,
    );
    expect(d.admin.length).toBeGreaterThanOrEqual(1);

    // Order-sequence audit 2026-12-14: on_way via PATCH needs a courier
    // who actually picked up; vendor hand-over is preparing -> delivered.
    for (const status of ['preparing', 'delivered']) {
      before = await snapshot(users);
      const r = await req(
        'PATCH',
        `/orders/${order.id}/status`,
        vendorOwner.token,
        { status },
      );
      expect([200, 201]).toContain(r.status);
      d = await delta(users, before);
      expect(
        d.customer.filter((n) => n.data?.orderId === order.id),
      ).toHaveLength(1);
    }
    expect(d.admin.some((n) => n.data?.orderId === order.id)).toBe(true);
  });

  it('stale order reminder reaches all parties, no instant dup, repeats after 6h', async () => {
    const order = await makeOrder();
    await db(
      'UPDATE orders SET "createdAt" = NOW() - interval \'25 hours\' WHERE id=$1',
      [order.id],
    );
    let before = await snapshot(users);
    const sweep = await req(
      'POST',
      '/orders/admin/run-stale-order-sweep',
      admin.token,
      {},
    );
    expect([200, 201]).toContain(sweep.status);
    let d = await delta(users, before);
    for (const k of ['customer', 'vendor', 'admin']) {
      expect(
        d[k].some(
          (n) => /متأخر|تذكير/.test(n.titleAr) && n.data?.orderId === order.id,
        ),
      ).toBe(true);
    }
    before = await snapshot(users);
    await req('POST', '/orders/admin/run-stale-order-sweep', admin.token, {});
    d = await delta(users, before);
    expect(
      [...d.customer, ...d.vendor, ...d.admin].some(
        (n) => /متأخر|تذكير/.test(n.titleAr) && n.data?.orderId === order.id,
      ),
    ).toBe(false);

    await db(
      'UPDATE orders SET "staleRemindedAt" = NOW() - interval \'7 hours\' WHERE id=$1',
      [order.id],
    );
    before = await snapshot(users);
    await req('POST', '/orders/admin/run-stale-order-sweep', admin.token, {});
    d = await delta(users, before);
    expect(d.customer.some((n) => /متأخر|تذكير/.test(n.titleAr))).toBe(true);
    // إلغاء العميل يوقف التذكير ويُشعر التاجر والمالك.
    before = await snapshot(users);
    const cancel = await req(
      'POST',
      `/orders/${order.id}/cancel`,
      customer.token,
      { reason: 'اختبار' },
    );
    expect([200, 201]).toContain(cancel.status);
    d = await delta(users, before);
    expect(d.vendor.some((n) => n.data?.orderId === order.id)).toBe(true);
    expect(d.admin.some((n) => n.data?.orderId === order.id)).toBe(true);
  });

  it('zero fees: one informational notice, no payment/agree demand', async () => {
    const cats = (await req('GET', '/categories')).body;
    const cat =
      (Array.isArray(cats) ? (cats as unknown as ApiBody[]) : cats.items).find(
        (c: ApiBody) => c.slug === 'supermarkets',
      ) ??
      (Array.isArray(cats) ? (cats as unknown as ApiBody[]) : cats.items)[0];
    const owner = await freshUser('صاحب نشاط صفر رسوم الأول');
    const join = await req('POST', '/vendors', owner.token, {
      nameAr: `نشاط صفر رسوم ${Date.now()}`,
      categoryId: cat.id,
      phone: owner.phone,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
    });
    expect([200, 201]).toContain(join.status);
    const beforeIds = new Set((await bell(owner.token)).map((n) => n.id));
    const ap = await req(
      'POST',
      `/vendors/${join.body.id}/approve`,
      admin.token,
      {
        ownerId: owner.id,
        categoryId: cat.id,
        revenueModel: 'subscription',
        amountMonthly: 0,
        commissionPercent: 0,
      },
    );
    expect([200, 201]).toContain(ap.status);
    owner.token = await login(owner.phone, 'TestPass2026!');
    const fresh = (await bell(owner.token)).filter((n) => !beforeIds.has(n.id));
    expect(fresh.filter((n) => /تاجر|الموافقة/.test(n.titleAr))).toHaveLength(
      1,
    );
    expect(
      fresh.some((n) =>
        /اضغط «موافق»|ادفع الاشتراك|أرسل الإيصال/.test(n.bodyAr),
      ),
    ).toBe(false);

    // تغيير لرسوم مدفوعة ثم الرجوع لصفر/صفر: إشعار إعلامي واحد.
    const today = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Cairo',
    }).format(new Date()); // server = Cairo day; jest may be UTC
    const fc1 = await req(
      'POST',
      `/subscriptions/vendor/${join.body.id}/change-fees`,
      admin.token,
      {
        revenueModel: 'both',
        amountMonthly: 100,
        commissionPercent: 5,
        effectiveDate: today,
      },
    );
    expect([200, 201]).toContain(fc1.status);
    await req(
      'POST',
      `/subscriptions/vendor/${join.body.id}/agree-terms`,
      owner.token,
      {},
    );
    const b2 = new Set((await bell(owner.token)).map((n) => n.id));
    const fc0 = await req(
      'POST',
      `/subscriptions/vendor/${join.body.id}/change-fees`,
      admin.token,
      {
        revenueModel: 'both',
        amountMonthly: 0,
        commissionPercent: 0,
        effectiveDate: today,
      },
    );
    expect([200, 201]).toContain(fc0.status);
    const zeroNotices = (await bell(owner.token)).filter((n) => !b2.has(n.id));
    expect(zeroNotices).toHaveLength(1);
    expect(zeroNotices[0].bodyAr).not.toMatch(
      /اضغط «موافق»|ادفع الاشتراك|أرسل الإيصال/,
    );
  });

  it('freeze mutes activity notices but dues (fee change) still reach the vendor', async () => {
    const order = await makeOrder();
    await db(
      'UPDATE orders SET "createdAt" = NOW() - interval \'25 hours\' WHERE id=$1',
      [order.id],
    );
    const fz = await req(
      'POST',
      `/subscriptions/vendor/${restaurant.id}/freeze`,
      admin.token,
      { frozen: true, reason: 'اختبار كتم' },
    );
    expect([200, 201]).toContain(fz.status);
    try {
      let before = await snapshot(users);
      const cancel = await req(
        'POST',
        `/orders/${order.id}/cancel`,
        customer.token,
        { reason: 'اختبار' },
      );
      expect([200, 201]).toContain(cancel.status);
      let d = await delta(users, before);
      expect(d.vendor.some((n) => n.data?.orderId === order.id)).toBe(false);
      expect(d.admin.some((n) => n.data?.orderId === order.id)).toBe(true);
      expect(d.customer.some((n) => n.data?.orderId === order.id)).toBe(true);

      before = await snapshot(users);
      const fc = await req(
        'POST',
        `/subscriptions/vendor/${restaurant.id}/change-fees`,
        admin.token,
        {
          revenueModel: 'both',
          amountMonthly: 100 + (Date.now() % 400),
          commissionPercent: 3,
          effectiveDate: new Date(Date.now() + 86400000)
            .toISOString()
            .slice(0, 10),
        },
      );
      expect([200, 201]).toContain(fc.status);
      d = await delta(users, before);
      expect(d.vendor.some((n) => n.type === 'vendor_fee_change')).toBe(true);
    } finally {
      const un = await req(
        'POST',
        `/subscriptions/vendor/${restaurant.id}/freeze`,
        admin.token,
        { frozen: false },
      );
      expect([200, 201]).toContain(un.status);
    }
  });
});
