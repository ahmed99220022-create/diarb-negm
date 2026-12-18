// فريق ٤ جولة ١ (2026-12-12) — صلاحية deliveries.assign الممنوحة
// لموظف فريق التاجر كانت ميتة: قابلة للمنح في صف الفريق، لكن
// PermissionsGuard ما كانش بيحلّ نشاط مسارات التوصيل (لا معرّف في
// GET /deliveries/vendor، و?vendorId= في available-couriers، و:id
// مهمة توصيل في assign) فالموظف ياخد 403 قبل الخدمة، وخدمة
// الإسناد نفسها كانت صاحب-النشاط-بس. الإصلاح: الحارس يحلّ النشاط
// من الاستعلام/المهمة (ومسار القائمة بلا معرّف يكفيه صف فريق نشط
// بالصلاحية لأن الخدمة تنطّق الصفوف)، والإسناد يقبل موظف فريق أي
// تاجر في المهمة بصلاحية deliveries.assign الصريحة.
// HTTP على $API_BASE بقاعدة مزروعة (نفس نمط idea2) — بلا اعتماد
// على بذرة مطعم: النشاط والمنتج يُبنيان هنا.
import { lettersOnlyName } from './letters-name';
const BASE = process.env.API_BASE || 'http://localhost:3000';
jest.setTimeout(90000);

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
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body: body as any };
}
let seq = 0;
const freshPhone = () => `010${String(Date.now()).slice(-8, -1)}${seq++ % 10}`;
async function freshCustomer(name: string) {
  name = lettersOnlyName(name); // R61 letters-only fixture name
  const phone = freshPhone();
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
  return {
    id: r.body.id as string,
    phone,
    token: v.body.token as string,
    name,
  };
}

describe('team4 delivery employee assign (deliveries.assign grant works)', () => {
  let admin = '';
  let cats: Record<string, string> = {};
  const tag = `t4${Date.now()}`;
  let restOwner: any;
  let restVendor: any;
  let product: any;
  let staffAssign: any;
  let staffViewOnly: any;
  let courierId = '';

  beforeAll(async () => {
    const login = await req('POST', '/auth/login', undefined, {
      phone: '01000000000',
      password: process.env.OWNER_PASSWORD,
    });
    expect([200, 201]).toContain(login.status);
    admin = login.body.token;
    for (const c of (await req('GET', '/categories', admin)).body)
      cats[c.slug] = c.id;

    restOwner = await freshCustomer('صاحب مطعم إسناد موظف فريق اربعة');
    const join = await req('POST', '/vendors', restOwner.token, {
      nameAr: `مطعم إسناد موظف ${tag}`,
      categoryId: cats['restaurants'],
      phone: restOwner.phone,
      city: 'ديرب نجم',
      area: 'ديرب نجم',
      lat: 30.751545,
      lng: 31.457491,
      paymentDetails: {
        wallets: { vodafone: '01044444444' },
        walletNames: { vodafone: 'مطعم' },
        instapay: 'team4@instapay',
        instapayName: 'مطعم',
      },
    });
    expect([200, 201]).toContain(join.status);
    restVendor = join.body;
    const ap = await req('POST', `/vendors/${restVendor.id}/approve`, admin, {
      categoryId: cats['restaurants'],
      revenueModel: 'subscription',
      amountMonthly: 0,
      commissionPercent: 0,
    });
    expect([200, 201]).toContain(ap.status);
    const prod = await req(
      'POST',
      `/vendors/${restVendor.id}/products`,
      restOwner.token,
      {
        description: 'وصف منتج اختبار',
        nameAr: 'منتج إسناد موظف',
        categoryId: cats['restaurants'],
        price: 50,
        stock: 100,
      },
    );
    expect([200, 201]).toContain(prod.status);
    product = prod.body;

    async function addStaff(name: string, permissions: string[]) {
      const u = await freshCustomer(name);
      const inv = await req(
        'POST',
        `/vendors/${restVendor.id}/team-invitations`,
        restOwner.token,
        {
          name: u.name,
          phone: u.phone,
          role: 'staff',
          permissions,
        },
      );
      expect([200, 201]).toContain(inv.status);
      const acc = await req(
        'POST',
        `/team-invitations/${inv.body.id}/accept`,
        u.token,
        {},
      );
      expect([200, 201]).toContain(acc.status);
      return u;
    }
    staffAssign = await addStaff('موظف إسناد توصيل فريق اربعة', [
      'deliveries.view',
      'deliveries.assign',
      'orders.view',
    ]);
    staffViewOnly = await addStaff('موظف عرض توصيل فريق اربعة', [
      'deliveries.view',
    ]);

    const courierU = await freshCustomer('مندوب إسناد موظف فريق اربعة');
    const cj = await req('POST', '/couriers/join-request', courierU.token, {
      detail: 'حر',
      gpsAcknowledged: true,
      companyId: null,
    });
    expect([200, 201]).toContain(cj.status);
    courierId = cj.body.id;
    await req('PATCH', `/couriers/${courierId}/approve`, admin, {});
    await req('PATCH', '/couriers/me', courierU.token, {
      vehicleType: 'motorcycle',
      coverageAreas: ['ديرب نجم'],
    });
    await req('PATCH', '/couriers/me/availability', courierU.token, {
      availability: 'available',
    });
  });

  it('موظف deliveries.assign يقرأ مهام نشاطه والمناديب المتاحين ويسند فعليًا', async () => {
    const list = await req('GET', '/deliveries/vendor', staffAssign.token);
    expect(list.status).toBe(200);
    const avail = await req(
      'GET',
      `/deliveries/available-couriers?vendorId=${restVendor.id}`,
      staffAssign.token,
    );
    expect(avail.status).toBe(200);
    expect((avail.body as any[]).some((c) => c.id === courierId)).toBe(true);

    const buyer = await freshCustomer('زبون إسناد موظف فريق اربعة');
    const order = await req('POST', '/orders', buyer.token, {
      vendorId: restVendor.id,
      items: [{ productId: product.id, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'cash_on_delivery',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(order.status);
    await req('PATCH', `/orders/${order.body.id}/status`, restOwner.token, {
      status: 'confirmed',
      prepMinutes: 0,
    });
    const pool = await req('GET', '/deliveries/pool', admin);
    const task = (pool.body as any[]).find((d) => d.orderId === order.body.id);
    expect(task).toBeTruthy();

    // عرض-بس ما يسندش ولا يقرأ قائمة الإسناد.
    expect(
      (await req('GET', '/deliveries/vendor', staffViewOnly.token)).status,
    ).toBe(403);
    expect(
      (
        await req(
          'POST',
          `/deliveries/${task.id}/assign`,
          staffViewOnly.token,
          { courierId },
        )
      ).status,
    ).toBe(403);

    const asg = await req(
      'POST',
      `/deliveries/${task.id}/assign`,
      staffAssign.token,
      { courierId },
    );
    expect([200, 201]).toContain(asg.status);
    expect(asg.body.courierId).toBe(courierId);
  });
});
