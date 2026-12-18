// Slice B finance filters (local, synthetic only): GET /finance/report,
// /finance/ledger and their CSV exports honour the same narrow filter
// intersection as admin reports (vendor name across activities,
// activity, customer, courier, company incl. «حر», Cairo time).
// Totals/byVendor/byCustomer/reconciliation derive from the filtered
// lines; no match = empty, never unfiltered; scoped callers cannot
// widen by naming someone else. Real HTTP; seeded DB; OWNER_PASSWORD.
import { lettersOnlyName } from './letters-name';

/** Counters the report reconciles against its own lines. */
interface ApiReconciliation {
  byCustomer: number;
  bySection: number;
  byVendor: number;
  lines: number;
}

/**
 * Shape of the JSON objects this suite reads from the API: every field
 * the suite touches, typed as the suite uses it. List endpoints return
 * ApiBody[] (cast at the call site); nested objects reuse this shape.
 */
interface ApiBody {
  [key: string]: unknown;
  byCustomer: ApiBody[];
  bySection: Record<string, number>;
  byVendor: ApiBody[];
  code: string;
  costs: number;
  count: number;
  customerId: string;
  filters: ApiBody;
  gross: number;
  id: string;
  items: ApiBody[];
  length: number;
  lines: ApiBody[];
  name: string;
  nameAr: string;
  narrowActive: boolean;
  orderId: string;
  phone: string;
  productId: string;
  reconciliation: ApiReconciliation;
  slug: string;
  status: string;
  token: string;
  total: number;
  totals: ApiBody;
  vendorId: string;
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
    body = txt as unknown as ApiBody;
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

describe('slice B finance report/ledger filters', () => {
  let admin = '';
  const cats: Record<string, string> = {};
  type TestUser = Awaited<ReturnType<typeof customer>>;
  type Activity = Awaited<ReturnType<typeof makeActivity>>;
  let owner: TestUser;
  let actA: Activity;
  let actB: Activity;
  let cust1: TestUser;
  let cust2: TestUser;
  let coCourier: TestUser;
  let coCourierId = '';
  let company: ApiBody;
  let freeCourier: TestUser;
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
  async function order(cust: TestUser, act: Activity, deliveryType: string) {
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
    courier: TestUser,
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
    const task = (pool.body as unknown as ApiBody[]).find(
      (d) => d.orderId === orderId,
    )!;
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
  const fin = async (qs: string, token = admin) => {
    const r = await req('GET', `/finance/report?${qs}`, token);
    expect(r.status).toBe(200);
    return r.body;
  };
  const ledger = async (qs: string, token = admin) => {
    const r = await req('GET', `/finance/ledger?${qs}`, token);
    expect(r.status).toBe(200);
    return r.body;
  };
  // Every surface derives from the same filtered lines.
  const reconciles = (r: ApiBody) => {
    expect(r.totals.count).toBe(r.lines.length);
    expect(r.reconciliation.lines).toBe(r.lines.length);
    expect(r.reconciliation.byVendor).toBe(r.lines.length);
    expect(r.reconciliation.byCustomer).toBe(r.lines.length);
    expect(r.reconciliation.bySection).toBe(r.lines.length);
    const gross =
      Math.round(
        r.lines.reduce((a: number, l: ApiBody) => a + l.gross, 0) * 100,
      ) / 100;
    expect(r.totals.gross).toBe(gross);
  };

  beforeAll(async () => {
    const login = await req('POST', '/auth/login', undefined, {
      phone: '01000000000',
      password: process.env.OWNER_PASSWORD,
    });
    expect([200, 201]).toContain(login.status);
    admin = login.body.token;
    for (const c of (await req('GET', '/categories', admin))
      .body as unknown as ApiBody[])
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

  it('vendorName spans both activities; activity/customer narrow exactly', async () => {
    const both = await fin(`vendorName=${enc(owner.name)}`);
    reconciles(both);
    expect(both.lines).toHaveLength(4);
    expect(both.filters.narrowActive).toBe(true);
    expect(both.totals.costs).toBe(0);
    const onlyB = await fin(`activity=${enc(actB.nameAr)}`);
    reconciles(onlyB);
    expect(onlyB.lines).toHaveLength(2);
    expect(onlyB.byVendor).toHaveLength(1);
    expect(onlyB.byVendor[0].id).toBe(actB.vendorId);
    const c1 = await fin(
      `customerName=${enc(cust1.name)}&vendorName=${enc(owner.name)}`,
    );
    reconciles(c1);
    expect(c1.lines).toHaveLength(2);
    expect(c1.lines.every((l: ApiBody) => l.customerId === cust1.id)).toBe(
      true,
    );
    const none = await fin(`customerName=${enc('عميل لا يوجد أبدًا')}`);
    reconciles(none);
    expect(none.lines).toHaveLength(0);
    expect(none.totals.gross).toBe(0);
  });

  it('courier/company incl. «حر» intersect; time window; invalid time 400', async () => {
    for (const [qs, n] of [
      [`courierId=${coCourierId}`, 1],
      [`courierName=${enc(coCourier.name)}`, 1],
      [`companyId=${company.id}`, 1],
      [`companyName=${enc(company.name)}`, 1],
      [`companyName=${enc('حر')}&vendorName=${enc(owner.name)}`, 1],
      [`companyId=${company.id}&companyName=${enc('حر')}`, 0],
      [`courierId=${coCourierId}&customerId=${cust1.id}`, 0],
    ] as const) {
      const r = await fin(qs);
      reconciles(r);
      expect(r.lines).toHaveLength(n);
    }
    const allDay = await fin(
      `vendorName=${enc(owner.name)}&timeFrom=00:00&timeTo=23:59`,
    );
    reconciles(allDay);
    expect(allDay.lines).toHaveLength(4);
    expect(
      (await req('GET', '/finance/report?timeFrom=25:00', admin)).status,
    ).toBe(400);
    expect((await req('GET', '/finance/ledger?timeTo=9am', admin)).status).toBe(
      400,
    );
    expect(
      (await req('GET', '/finance/report?timeFrom=18:00&timeTo=09:00', admin))
        .status,
    ).toBe(400);
  });

  it('ledger + exports use the same intersection', async () => {
    const mine = await ledger(
      `customerName=${enc(cust1.name)}&vendorName=${enc(owner.name)}`,
    );
    expect(mine.total).toBe(mine.items.length);
    expect(mine.items.length).toBeGreaterThanOrEqual(1);
    expect(mine.items.every((r: ApiBody) => r.customerId === cust1.id)).toBe(
      true,
    );
    const other = await ledger(
      `customerName=${enc(cust2.name)}&vendorName=${enc(owner.name)}`,
    );
    expect(other.total).toBe(0);
    const csv = await req(
      'GET',
      `/finance/export/ledger.csv?customerName=${enc(cust1.name)}&vendorName=${enc(owner.name)}`,
      admin,
    );
    expect(csv.status).toBe(200);
    const csvNone = await req(
      'GET',
      `/finance/export/ledger.csv?customerName=${enc('عميل لا يوجد أبدًا')}`,
      admin,
    );
    expect(csvNone.status).toBe(200);
    expect(csv.txt.length).toBeGreaterThan(csvNone.txt.length);
    const repCsv = await req(
      'GET',
      `/finance/export/report.csv?activity=${enc(actB.nameAr)}`,
      admin,
    );
    expect(repCsv.status).toBe(200);
    expect(repCsv.txt).toContain(actB.nameAr);
  });

  it('scoped callers cannot widen by naming someone else', async () => {
    const asCust1 = await fin(`customerName=${enc(cust2.name)}`, cust1.token);
    expect(asCust1.lines).toHaveLength(0);
    const own = await fin(`customerName=${enc(cust1.name)}`, cust1.token);
    expect(own.lines.length).toBeGreaterThanOrEqual(2);
    expect(own.lines.every((l: ApiBody) => l.customerId === cust1.id)).toBe(
      true,
    );
  });
});
