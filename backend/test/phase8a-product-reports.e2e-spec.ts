// Phase8-A product readiness (local, synthetic only): report filters
// by time/date/vendor name/activity/customer/courier/company
// (Ahmed 2026-12-15), multi-activity vendor, guest/customer denial,
// courier+company delivery, booking counted, CSV == JSON totals.
// Real HTTP against $API_BASE; seeded DB; OWNER_PASSWORD env.
import { lettersOnlyName } from './letters-name';
// Typed view of the JSON bodies this suite reads over HTTP: each
// field it touches, in the shape it is used as. The index
// signature keeps untouched fields as plain JSON values.
interface ApiRow {
  [key: string]:
    string | number | boolean | null | ApiRow | ApiRow[] | string[];
  activityId: string;
  body: string;
  bookings: number;
  code: string;
  csv: string;
  customerId: string;
  filters: ApiRow;
  id: string;
  name: string;
  nameAr: string;
  not: string;
  orderId: string;
  orders: number;
  phone: string;
  productId: string;
  rows: ApiRow[];
  setTimeout: string;
  slug: string;
  status: string;
  token: string;
  totals: ApiRow;
  txt: ApiRow[];
  vendorId: string;
}
function rowsOf(body: ApiRow): ApiRow[] {
  return body as unknown as ApiRow[];
}
interface Account {
  id: string;
  phone: string;
  token: string;
  name: string;
}
interface Activity {
  vendorId: string;
  productId: string;
  nameAr: string;
}
const BASE = process.env.API_BASE || 'http://localhost:3000';
jest.setTimeout(180000);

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
  const txt = await res.text();
  let body: ApiRow;
  try {
    body = JSON.parse(txt) as ApiRow;
  } catch {
    body = txt as unknown as ApiRow;
  }
  return { status: res.status, body, txt };
}
let seq = Date.now() % 100000;
const freshPhone = () => `015${String(70000000 + ((seq += 337) % 20000000))}`;
async function customer(name: string) {
  const phone = freshPhone();
  const r = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: lettersOnlyName(name),
  });
  expect(r.status).toBe(201);
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: r.body.code,
  });
  expect([200, 201]).toContain(v.status);
  return {
    id: r.body.id,
    phone,
    token: v.body.token,
    name: lettersOnlyName(name),
  };
}
const enc = encodeURIComponent;

describe('phase8a product reports filters', () => {
  let admin = '';
  const cats: Record<string, string> = {};
  let owner: Account;
  let actA: Activity;
  let actB: Activity;
  let cust1: Account;
  let cust2: Account;
  let courier: Account;
  let courierId = '';
  let company: ApiRow;
  const tag = String(Date.now() % 100000);

  async function makeActivity(nameAr: string, slug: string, price: number) {
    const join = await req('POST', '/vendors', owner.token, {
      nameAr,
      categoryId: cats[slug],
      phone: owner.phone,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
    });
    expect([200, 201]).toContain(join.status);
    const vendorId = join.body.id;
    expect([200, 201]).toContain(
      (await req('POST', `/vendors/${vendorId}/approve`, admin, {})).status,
    );
    await req('POST', `/subscriptions/vendor/${vendorId}/grant-trial`, admin, {
      days: 365,
    });
    await req('PATCH', `/vendors/${vendorId}/payment-details`, owner.token, {
      paymentDetails: {},
      enabledPaymentMethods: ['cash_on_delivery'],
    });
    const prod = await req(
      'POST',
      `/vendors/${vendorId}/products`,
      owner.token,
      {
        nameAr: `منتج ${nameAr}`,
        price,
        stock: 50,
        description: 'وصف',
        categoryId: cats[slug],
      },
    );
    expect([200, 201]).toContain(prod.status);
    return { vendorId, productId: prod.body.id, nameAr };
  }
  async function order(
    cust: Account,
    act: Activity,
    qty: number,
    deliveryType: string,
  ) {
    const o = await req('POST', '/orders', cust.token, {
      vendorId: act.vendorId,
      items: [{ productId: act.productId, quantity: qty }],
      paymentMethod: 'cash_on_delivery',
      deliveryType,
      place: 'ديرب نجم',
    });
    if (![200, 201].includes(o.status))
      throw new Error('order ' + o.status + ' ' + JSON.stringify(o.body));
    return o.body;
  }
  const report = async (qs: string) => {
    const r = await req('GET', `/admin/reports/bookings-counts?${qs}`, admin);
    expect(r.status).toBe(200);
    return r.body;
  };

  beforeAll(async () => {
    const login = await req('POST', '/auth/login', undefined, {
      phone: '01000000000',
      password: process.env.OWNER_PASSWORD,
    });
    expect([200, 201]).toContain(login.status);
    admin = login.body.token;
    for (const c of rowsOf((await req('GET', '/categories', admin)).body))
      cats[c.slug] = c.id;
    expect(Object.keys(cats).length).toBeGreaterThanOrEqual(18);

    owner = await customer(`تاجر مرحلة ثمانية ألفا ${tag}`);
    actA = await makeActivity(`مطعم مرحلة ثمانية ${tag}`, 'restaurants', 100);
    actB = await makeActivity(
      `سوبر ماركت مرحلة ثمانية ${tag}`,
      'supermarkets',
      50,
    );
    cust1 = await customer(`عميل مرحلة ثمانية واحد ${tag}`);
    cust2 = await customer(`عميل مرحلة ثمانية اثنين ${tag}`);

    // cust1: pickup order on A (200), delivered. cust2: delivery order
    // on B (50) carried by a company courier.
    const o1 = await order(cust1, actA, 2, 'pickup');
    for (const st of ['confirmed', 'delivered']) {
      expect(
        (
          await req('PATCH', `/orders/${o1.id}/status`, owner.token, {
            status: st,
          })
        ).status,
      ).toBe(200);
    }
    const co = await req('POST', '/admin/delivery-companies', admin, {
      name: `شركة مرحلة ثمانية ${tag}`,
      revenueModel: 'commission',
      commissionPercent: 10,
    });
    expect([200, 201]).toContain(co.status);
    company = co.body;
    courier = await customer(`مندوب مرحلة ثمانية ${tag}`);
    const join = await req('POST', '/couriers/join-request', courier.token, {
      detail: 'شركة',
      gpsAcknowledged: true,
      companyId: company.id,
    });
    expect([200, 201]).toContain(join.status);
    courierId = join.body.id;
    expect([200, 201]).toContain(
      (await req('PATCH', `/couriers/${courierId}/approve`, admin, {})).status,
    );
    await req('PATCH', '/couriers/me', courier.token, {
      vehicleType: 'motorcycle',
      coverageAreas: ['ديرب نجم'],
    });
    await req('PATCH', '/couriers/me/availability', courier.token, {
      availability: 'available',
    });

    const o2 = await order(cust2, actB, 1, 'delivery');
    expect(
      (
        await req('PATCH', `/orders/${o2.id}/status`, owner.token, {
          status: 'confirmed',
          prepMinutes: 0,
        })
      ).status,
    ).toBe(200);
    const pool = await req('GET', '/deliveries/pool', admin);
    const task = (pool.body as unknown as ApiRow[]).find(
      (d) => d.orderId === o2.id,
    ) as ApiRow;
    expect(task).toBeTruthy();
    expect([200, 201]).toContain(
      (
        await req('POST', `/deliveries/${task.id}/assign`, owner.token, {
          courierId,
        })
      ).status,
    );
    expect([200, 201]).toContain(
      (await req('POST', `/deliveries/${task.id}/accept`, courier.token))
        .status,
    );
  });

  it('guest + customer cannot read admin reports', async () => {
    expect((await req('GET', '/admin/reports/bookings-counts')).status).toBe(
      401,
    );
    expect(
      (await req('GET', '/admin/reports/bookings-counts', cust1.token)).status,
    ).toBe(403);
    expect(
      (await req('GET', '/admin/reports/revenue', cust1.token)).status,
    ).toBe(403);
    expect(
      (await req('GET', '/admin/reports/bookings-counts.csv', cust1.token))
        .status,
    ).toBe(403);
  });

  it('vendorName spans both activities of the one account; activity narrows to one', async () => {
    const both = await report(`vendorName=${enc(owner.name)}`);
    expect(both.totals.orders).toBe(2);
    expect(both.rows.map((r: ApiRow) => r.vendorId).sort()).toEqual(
      [actA.vendorId, actB.vendorId].sort(),
    );
    const onlyB = await report(`activity=${enc(actB.nameAr)}`);
    expect(onlyB.totals.orders).toBe(1);
    expect(onlyB.rows).toHaveLength(1);
    expect(onlyB.rows[0].vendorId).toBe(actB.vendorId);
    const byId = await report(`activityId=${actA.vendorId}`);
    expect(byId.totals.orders).toBe(1);
    expect(byId.filters.activityId).toBe(actA.vendorId);
  });

  it('customer id/name filters; unknown customer matches nothing', async () => {
    const c1 = await report(`customerId=${cust1.id}`);
    expect(c1.totals.orders).toBe(1);
    expect(c1.rows[0].vendorId).toBe(actA.vendorId);
    const c2 = await report(`customerName=${enc(cust2.name)}`);
    expect(c2.totals.orders).toBe(1);
    expect(c2.rows[0].vendorId).toBe(actB.vendorId);
    const none = await report(`customerName=${enc('عميل لا يوجد أبدًا')}`);
    expect(none.totals.orders).toBe(0);
    expect(none.rows).toEqual([]);
  });

  it('courier + company filters hit only the delivered-by-him order', async () => {
    for (const qs of [
      `courierId=${courierId}`,
      `courierId=${courier.id}`,
      `courierName=${enc(courier.name)}`,
      `companyId=${company.id}`,
      `companyName=${enc(company.name)}`,
    ]) {
      const r = await report(qs);
      expect(r.totals.orders).toBe(1);
      expect(r.rows[0].vendorId).toBe(actB.vendorId);
      expect(r.totals.bookings).toBe(0);
    }
    const free = await report(
      `companyName=${enc('حر')}&vendorName=${enc(owner.name)}`,
    );
    expect(free.totals.orders).toBe(0); // pickup order has no courier at all
    const clash = await report(`courierId=${courierId}&customerId=${cust1.id}`);
    expect(clash.totals.orders).toBe(0); // intersection, not union
  });

  it('date + time filters; invalid time is 400', async () => {
    const today = new Date().toLocaleDateString('en-CA', {
      timeZone: 'Africa/Cairo',
    });
    const inDay = await report(
      `vendorName=${enc(owner.name)}&from=${today}&to=${today}`,
    );
    expect(inDay.totals.orders).toBe(2);
    const allDay = await report(
      `vendorName=${enc(owner.name)}&timeFrom=00:00&timeTo=23:59`,
    );
    expect(allDay.totals.orders).toBe(2);
    // A one-minute window far from now: pick 03:00-03:01 unless now is there.
    const nowH = Number(
      new Date().toLocaleString('en-GB', {
        timeZone: 'Africa/Cairo',
        hour: '2-digit',
        hour12: false,
      }),
    );
    const far = nowH === 3 ? '15:00' : '03:00';
    const farTo = nowH === 3 ? '15:01' : '03:01';
    const none = await report(
      `vendorName=${enc(owner.name)}&timeFrom=${far}&timeTo=${farTo}`,
    );
    expect(none.totals.orders).toBe(0);
    expect(
      (await req('GET', '/admin/reports/bookings-counts?timeFrom=25:00', admin))
        .status,
    ).toBe(400);
    expect(
      (
        await req(
          'GET',
          '/admin/reports/bookings-counts?timeFrom=18:00&timeTo=09:00',
          admin,
        )
      ).status,
    ).toBe(400);
  });

  it('revenue + CSV carry the same filters and totals', async () => {
    const qs = `customerId=${cust1.id}`;
    const rev = await req('GET', `/admin/reports/revenue?${qs}`, admin);
    expect(rev.status).toBe(200);
    expect(rev.body.totals.orders).toBe(1);
    expect(rev.body.filters.customerId).toBe(cust1.id);
    const csv = await req(
      'GET',
      `/admin/reports/bookings-counts.csv?${qs}`,
      admin,
    );
    expect(csv.status).toBe(200);
    expect(csv.txt).toContain(actA.nameAr);
    expect(csv.txt).not.toContain(actB.nameAr);
    // Prio-reports (2026-12-15): every windows section + owed money
    // columns are in the file, so CSV reconciles with JSON/screen.
    for (const label of [
      'قاعات',
      'دروس',
      'خروجات وألعاب',
      'تأجير سيارات',
      'مستردات معتمدة لسه ما اتدفعتش',
      'مستحق معلّق',
    ]) {
      expect(csv.txt).toContain(label);
    }
  });
});
