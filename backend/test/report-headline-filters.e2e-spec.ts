// Report headline filters (local, synthetic only): headline
// total/bySection/byType/ordersTotal/ordersCancelled must use the
// EXACT same filter intersection as detail rows/totals — under every
// filter (time/date, vendor name, activity, customer, courier,
// company incl. «حر», category) and combinations. No match = zero,
// never unfiltered. Scoped employee confined (403 outside scope).
// Real HTTP against $API_BASE; seeded DB; OWNER_PASSWORD env.
import { lettersOnlyName } from './letters-name';
interface ApiBody {
  bySection: ApiBodyBySection;
  byType: ApiBodyByType;
  code: unknown;
  id: string;
  name: string;
  ordersCancelled: number;
  ordersTotal: string | number;
  rows: ApiBodyRows;
  tempPassword: string;
  token: string;
  total: number;
  totals: ApiBodyTotals;
  [key: string]: unknown;
}
interface Owner {
  id: string;
  name: string;
  phone: string;
  token: string;
}
interface ActA {
  nameAr: string;
  productId: string;
  vendorId: string;
}
interface ApiBodyItem {
  id: string;
  orderId: string;
  phone: string;
  slug: string;
}
type ApiBodyBySection = Record<string, number>;
type ApiBodyByType = Record<string, number>;
type ApiBodyRows = ApiBodyRowsItem[];
interface ApiBodyTotals {
  bookings: unknown;
  orders: unknown;
}
interface ApiBodyRowsItem {
  bookings: number;
  orders: number;
  vendorId: string;
}
function asArray(value: ApiBody): ApiBodyItem[];
function asArray<Item>(value: Item[]): Item[];
function asArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('expected an array response');
  return value as unknown[];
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
  let body: ApiBody;
  try {
    body = JSON.parse(txt) as ApiBody;
  } catch {
    body = {} as ApiBody;
  }
  return { status: res.status, body, txt };
}
let seq = Date.now() % 100000;
const freshPhone = () => `015${String(71000000 + ((seq += 337) % 20000000))}`;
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

describe('report headline filters == filtered detail', () => {
  let admin = '';
  const cats: Record<string, string> = {};
  let owner!: Owner;
  let actA!: ActA;
  let actB!: ActA;
  let cust1!: Owner;
  let cust2!: Owner;
  let coCourier!: Owner;
  let coCourierId = '';
  let company!: ApiBody;
  let freeCourier!: Owner;
  let freeCourierId = '';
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
  async function order(cust: Owner, act: ActA, deliveryType: string) {
    const o = await req('POST', '/orders', cust.token, {
      vendorId: act.vendorId,
      items: [{ productId: act.productId, quantity: 1 }],
      paymentMethod: 'cash_on_delivery',
      deliveryType,
      place: 'ديرب نجم',
    });
    if (![200, 201].includes(o.status))
      throw new Error('order ' + o.status + ' ' + JSON.stringify(o.body));
    return o.body;
  }
  async function assignCourier(
    orderId: string,
    courierId: string,
    courier: Owner,
  ) {
    expect(
      (
        await req('PATCH', `/orders/${orderId}/status`, owner.token, {
          status: 'confirmed',
          prepMinutes: 0,
        })
      ).status,
    ).toBe(200);
    const pool = await req('GET', '/deliveries/pool', admin);
    const task = asArray(pool.body).find((d) => d.orderId === orderId)!;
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
  }
  const report = async (qs: string, token = admin) => {
    const r = await req('GET', `/admin/reports/bookings-counts?${qs}`, token);
    expect(r.status).toBe(200);
    return r.body;
  };
  // The core invariant, checked under EVERY filter/combination below.
  const headlineEqDetail = (r: ApiBody) => {
    expect(r.ordersTotal).toBe(r.totals.orders);
    expect(r.total).toBe(r.totals.bookings);
    expect(Object.values(r.bySection).reduce((a: number, b) => a + b, 0)).toBe(
      r.total,
    );
    expect(
      Object.values(r.byType).reduce((a: number, b) => a + b, 0),
    ).toBeLessThanOrEqual(r.total);
    expect(r.rows.reduce((a: number, x) => a + x.orders, 0)).toBe(
      r.ordersTotal,
    );
    expect(r.rows.reduce((a: number, x) => a + x.bookings, 0)).toBe(r.total);
  };

  beforeAll(async () => {
    const login = await req('POST', '/auth/login', undefined, {
      phone: '01000000000',
      password: process.env.OWNER_PASSWORD,
    });
    expect([200, 201]).toContain(login.status);
    admin = login.body.token;
    for (const c of asArray((await req('GET', '/categories', admin)).body))
      cats[c.slug] = c.id;

    owner = await customer(`تاجر عنوان التقارير ${tag}`);
    actA = await makeActivity(`مطعم عنوان التقارير ${tag}`, 'restaurants', 100);
    actB = await makeActivity(`سوبر عنوان التقارير ${tag}`, 'supermarkets', 50);
    cust1 = await customer(`عميل عنوان واحد ${tag}`);
    cust2 = await customer(`عميل عنوان اثنين ${tag}`);

    const co = await req('POST', '/admin/delivery-companies', admin, {
      name: `شركة عنوان التقارير ${tag}`,
      revenueModel: 'commission',
      commissionPercent: 10,
    });
    expect([200, 201]).toContain(co.status);
    company = co.body;
    coCourier = await customer(`مندوب شركة عنوان ${tag}`);
    const join1 = await req('POST', '/couriers/join-request', coCourier.token, {
      detail: 'شركة',
      gpsAcknowledged: true,
      companyId: company.id,
    });
    expect([200, 201]).toContain(join1.status);
    coCourierId = join1.body.id;
    expect([200, 201]).toContain(
      (await req('PATCH', `/couriers/${coCourierId}/approve`, admin, {}))
        .status,
    );
    await req('PATCH', '/couriers/me', coCourier.token, {
      vehicleType: 'motorcycle',
      coverageAreas: ['ديرب نجم'],
    });
    await req('PATCH', '/couriers/me/availability', coCourier.token, {
      availability: 'available',
    });

    freeCourier = await customer(`مندوب حر عنوان ${tag}`);
    const join2 = await req(
      'POST',
      '/couriers/join-request',
      freeCourier.token,
      {
        detail: 'حر',
        gpsAcknowledged: true,
        companyId: null,
      },
    );
    expect([200, 201]).toContain(join2.status);
    freeCourierId = join2.body.id;
    expect([200, 201]).toContain(
      (await req('PATCH', `/couriers/${freeCourierId}/approve`, admin, {}))
        .status,
    );
    await req('PATCH', '/couriers/me', freeCourier.token, {
      vehicleType: 'motorcycle',
      coverageAreas: ['ديرب نجم'],
    });
    await req('PATCH', '/couriers/me/availability', freeCourier.token, {
      availability: 'available',
    });

    // cust1 pickup on A (no courier); cust2 delivery on B via company
    // courier; cust2 delivery on A via freelance courier; cust1 order
    // on B then cancelled.
    const o1 = await order(cust1, actA, 'pickup');
    for (const st of ['confirmed', 'delivered']) {
      expect(
        (
          await req('PATCH', `/orders/${o1.id}/status`, owner.token, {
            status: st,
          })
        ).status,
      ).toBe(200);
    }
    const o2 = await order(cust2, actB, 'delivery');
    await assignCourier(o2.id, coCourierId, coCourier);
    const o3 = await order(cust2, actA, 'delivery');
    await assignCourier(o3.id, freeCourierId, freeCourier);
    const o4 = await order(cust1, actB, 'pickup');
    expect(
      (
        await req('PATCH', `/orders/${o4.id}/status`, owner.token, {
          status: 'cancelled',
        })
      ).status,
    ).toBe(200);
  });

  it('unfiltered + vendorName/activity/category: headline == detail, exact counts', async () => {
    headlineEqDetail(await report(''));
    const both = await report(`vendorName=${enc(owner.name)}`);
    headlineEqDetail(both);
    expect(both.ordersTotal).toBe(3);
    expect(both.ordersCancelled).toBe(1);
    expect(both.total).toBe(0);
    expect(both.bySection).toEqual({});
    const onlyB = await report(`activity=${enc(actB.nameAr)}`);
    headlineEqDetail(onlyB);
    expect(onlyB.ordersTotal).toBe(1);
    expect(onlyB.ordersCancelled).toBe(1);
    const onlyA = await report(`activityId=${actA.vendorId}`);
    headlineEqDetail(onlyA);
    expect(onlyA.ordersTotal).toBe(2);
    expect(onlyA.ordersCancelled).toBe(0);
    const cat = await report(
      `vendorName=${enc(owner.name)}&category=restaurants`,
    );
    headlineEqDetail(cat);
    expect(cat.ordersTotal).toBe(2);
    expect(cat.ordersCancelled).toBe(0);
    const badCat = await report(
      `vendorName=${enc(owner.name)}&category=no-such-section`,
    );
    headlineEqDetail(badCat);
    expect(badCat.ordersTotal).toBe(0);
    expect(badCat.ordersCancelled).toBe(0);
    expect(badCat.total).toBe(0);
  });

  it('customer/courier/company incl. «حر»: headline == detail, exact counts', async () => {
    const c1 = await report(`customerId=${cust1.id}`);
    headlineEqDetail(c1);
    expect(c1.ordersTotal).toBe(1);
    expect(c1.ordersCancelled).toBe(1);
    const c2 = await report(`customerName=${enc(cust2.name)}`);
    headlineEqDetail(c2);
    expect(c2.ordersTotal).toBe(2);
    expect(c2.ordersCancelled).toBe(0);
    for (const [qs, n] of [
      [`courierId=${coCourierId}`, 1],
      [`courierId=${coCourier.id}`, 1],
      [`courierName=${enc(coCourier.name)}`, 1],
      [`companyId=${company.id}`, 1],
      [`companyName=${enc(company.name)}`, 1],
      [`companyId=${company.id}&companyName=${enc(company.name)}`, 1],
      [`courierId=${freeCourierId}`, 1],
    ] as const) {
      const r = await report(qs);
      headlineEqDetail(r);
      expect(r.ordersTotal).toBe(n);
      expect(r.ordersCancelled).toBe(0);
      expect(r.total).toBe(0); // bookings carry no courier
    }
    // «حر» positive: only the freelance-carried order (seed may add
    // other freelance deliveries, so pin via vendorName intersection).
    const free = await report(
      `companyName=${enc('حر')}&vendorName=${enc(owner.name)}`,
    );
    headlineEqDetail(free);
    expect(free.ordersTotal).toBe(1);
    expect(free.rows[0].vendorId).toBe(actA.vendorId);
    // companyId ∩ «حر» and companyId ∩ wrong name: empty, never union.
    for (const qs of [
      `companyId=${company.id}&companyName=${enc('حر')}`,
      `companyId=${company.id}&companyName=${enc('شركة لا توجد أبدًا')}`,
      `courierId=${coCourierId}&customerId=${cust1.id}`,
      `customerName=${enc('عميل لا يوجد أبدًا')}`,
      `vendorName=${enc('تاجر لا يوجد أبدًا')}`,
    ]) {
      const r = await report(qs);
      headlineEqDetail(r);
      expect(r.ordersTotal).toBe(0);
      expect(r.ordersCancelled).toBe(0);
      expect(r.total).toBe(0);
      expect(r.bySection).toEqual({});
    }
  });

  it('date/time (Cairo) + combinations: headline == detail', async () => {
    const today = new Date().toLocaleDateString('en-CA', {
      timeZone: 'Africa/Cairo',
    });
    const inDay = await report(
      `vendorName=${enc(owner.name)}&from=${today}&to=${today}`,
    );
    headlineEqDetail(inDay);
    expect(inDay.ordersTotal).toBe(3);
    expect(inDay.ordersCancelled).toBe(1);
    const past = await report(
      `vendorName=${enc(owner.name)}&from=2020-01-01&to=2020-01-02`,
    );
    headlineEqDetail(past);
    expect(past.ordersTotal).toBe(0);
    expect(past.ordersCancelled).toBe(0);
    const allDay = await report(
      `vendorName=${enc(owner.name)}&timeFrom=00:00&timeTo=23:59`,
    );
    headlineEqDetail(allDay);
    expect(allDay.ordersTotal).toBe(3);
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
    headlineEqDetail(none);
    expect(none.ordersTotal).toBe(0);
    expect(none.ordersCancelled).toBe(0);
    // Combination: vendor + customer + company + date + time.
    const combo = await report(
      `vendorName=${enc(owner.name)}&customerId=${cust2.id}&companyId=${company.id}` +
        `&from=${today}&to=${today}&timeFrom=00:00&timeTo=23:59`,
    );
    headlineEqDetail(combo);
    expect(combo.ordersTotal).toBe(1);
    const comboFree = await report(
      `activityId=${actA.vendorId}&customerId=${cust2.id}&companyName=${enc('حر')}`,
    );
    headlineEqDetail(comboFree);
    expect(comboFree.ordersTotal).toBe(1);
  });

  it('scoped employee: headline confined to scope; outside scope 403; narrow filters only narrow', async () => {
    const role = await req('POST', '/admin/roles', admin, {
      name: `role-headline-${tag}`,
      permissions: ['admin.reports'],
      description: 'headline',
    });
    expect(role.status).toBe(201);
    const phone = freshPhone();
    const emp = await req('POST', '/admin/employees/with-user', admin, {
      fullName: lettersOnlyName('موظف عنوان مقيد'),
      phone,
      jobTitle: 'محاسب',
    });
    expect([200, 201]).toContain(emp.status);
    const users = await req('GET', '/admin/users', admin);
    const row = asArray(users.body).find((u) => u.phone === phone)!;
    const asg = await req('POST', `/admin/users/${row.id}/assign-role`, admin, {
      customRoleId: role.body.id,
      scopeVendorId: actA.vendorId,
    });
    expect([200, 201]).toContain(asg.status);
    const l1 = await req('POST', '/auth/login', undefined, {
      phone,
      password: emp.body.tempPassword,
    });
    await req('POST', '/auth/change-password', l1.body.token, {
      currentPassword: emp.body.tempPassword,
      newPassword: 'ProbePass2026!',
    });
    const l2 = await req('POST', '/auth/login', undefined, {
      phone,
      password: 'ProbePass2026!',
    });
    const scoped = l2.body.token;
    expect(scoped).toBeTruthy();

    const own = await report('', scoped);
    headlineEqDetail(own);
    expect(own.ordersTotal).toBe(2); // activity A only, never platform/B
    expect(own.ordersCancelled).toBe(0);
    expect(own.rows.every((r) => r.vendorId === actA.vendorId)).toBe(true);
    // Narrow filter inside scope narrows headline too.
    const narrowed = await report(`customerId=${cust2.id}`, scoped);
    headlineEqDetail(narrowed);
    expect(narrowed.ordersTotal).toBe(1);
    const freeScoped = await report(`companyName=${enc('حر')}`, scoped);
    headlineEqDetail(freeScoped);
    expect(freeScoped.ordersTotal).toBe(1);
    // Name filter pointing at B intersects to empty (no leak).
    const leak = await report(`activity=${enc(actB.nameAr)}`, scoped);
    headlineEqDetail(leak);
    expect(leak.ordersTotal).toBe(0);
    // Explicit other activity/vendor: 403.
    expect(
      (
        await req(
          'GET',
          `/admin/reports/bookings-counts?activityId=${actB.vendorId}`,
          scoped,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await req(
          'GET',
          `/admin/reports/bookings-counts?vendorId=${actB.vendorId}`,
          scoped,
        )
      ).status,
    ).toBe(403);
  });
});
