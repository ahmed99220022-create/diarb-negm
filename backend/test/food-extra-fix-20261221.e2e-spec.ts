// Food/restaurants extra audit fixes (2026-12-21) — 9 P1 + 9 P2 from
// diarb-negm-adv-extra-food-2026-12-21.md, proven over real HTTP on a
// fresh seeded DB: table deposit not paid at creation, restaurant
// extras slug, edit-order gates, guests/seats, resource type↔section,
// early complete, table duration/closing, delete-ordered-product,
// availability honesty, fractional kilo + expiry, size prices +
// vendor extras, attached-product suitability. Base 39339b8e.
type ApiRow = {
  [key: string]: unknown;
  code: string;
  depositPaid: number;
  guests: number;
  id: string;
  items: ApiRow[];
  nameAr: string;
  paidAmount: number;
  paymentProof: ApiRow;
  phone: string;
  priceByHour: Record<string, number>;
  slug: string;
  status: string;
  token: string;
  total: number;
  totalPrice: number;
};
const asRows = (v: unknown): ApiRow[] =>
  Array.isArray(v) ? (v as ApiRow[]) : [];
const BASE = process.env.API_BASE || 'http://localhost:3000';
jest.setTimeout(120000);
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
  return {
    status: res.status,
    body: (await res.json().catch(() => ({}))) as ApiRow,
  };
}
let seq = 0;
const uniq = (s: string) => `${s} ${Date.now()}-${seq++}`;
const freshPhone = () =>
  `011${String(Date.now()).slice(-7)}${String(seq++).padStart(2, '0')}`.slice(
    0,
    11,
  );
const day = (n: number) =>
  new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
async function freshUser(name: string) {
  const phone = freshPhone();
  const r = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'Test1234!',
    fullName: `${name} الأول الثاني الثالث`,
  });
  expect(r.status).toBe(201);
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: r.body.code,
  });
  expect([200, 201]).toContain(v.status);
  return { id: r.body.id, phone, token: v.body.token };
}

describe('food-extra fixes 2026-12-21', () => {
  let admin = '';
  const cats: Record<string, string> = {};

  async function makeVendor(
    owner: Awaited<ReturnType<typeof freshUser>>,
    slug: string,
    name: string,
  ) {
    const join = await req('POST', '/vendors', owner.token, {
      nameAr: name,
      categoryId: cats[slug],
      phone: owner.phone,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.75,
      lng: 31.45,
    });
    expect([200, 201]).toContain(join.status);
    const ap = await req('POST', `/vendors/${join.body.id}/approve`, admin, {
      categoryId: cats[slug],
      revenueModel: 'subscription',
      amountMonthly: 0,
      commissionPercent: 0,
    });
    expect([200, 201]).toContain(ap.status);
    const pd = await req(
      'PATCH',
      `/vendors/${join.body.id}/payment-details`,
      owner.token,
      {
        paymentDetails: {
          instapay: 'food@instapay',
          instapayName: 'صاحب نشاط',
        },
        enabledPaymentMethods: ['instapay', 'cash_on_delivery'],
      },
    );
    expect([200, 201]).toContain(pd.status);
    return join.body;
  }
  async function makeProduct(
    owner: Awaited<ReturnType<typeof freshUser>>,
    vendorId: string,
    slug: string,
    extra: Record<string, unknown> = {},
  ) {
    const r = await req('POST', `/vendors/${vendorId}/products`, owner.token, {
      nameAr: uniq('صنف'),
      description: 'وصف الصنف',
      categoryId: cats[slug],
      price: 100,
      stock: 50,
      kind: 'product',
      ...extra,
    });
    expect([200, 201]).toContain(r.status);
    return r.body;
  }
  async function makeTable(
    owner: Awaited<ReturnType<typeof freshUser>>,
    vendorId: string,
    extra: Record<string, unknown> = {},
  ) {
    const r = await req('POST', `/resources/vendor/${vendorId}`, owner.token, {
      categoryId: cats['restaurants'],
      type: 'table',
      nameAr: uniq('طاولة'),
      pricePerUnit: 0,
      depositAmount: 100,
      seats: 4,
      workingHours: { from: '12:00', to: '23:00', slotMinutes: 60 },
      ...extra,
    });
    expect([200, 201]).toContain(r.status);
    return r.body;
  }

  beforeAll(async () => {
    const pw = process.env.OWNER_PASSWORD;
    if (!pw) throw new Error('OWNER_PASSWORD env var is required');
    const login = await req('POST', '/auth/login', undefined, {
      phone: '01000000000',
      password: pw,
    });
    expect([200, 201]).toContain(login.status);
    admin = login.body.token;
    for (const c of asRows((await req('GET', '/categories', admin)).body))
      cats[c.slug] = c.id;
  });

  it('F-01/F-04/F-07/F-08: table deposit unpaid at creation, guests stored+capped, no early complete, duration cap', async () => {
    const owner = await freshUser('صاحب مطعم طاولات');
    const rest = await makeVendor(owner, 'restaurants', uniq('مطعم طاولات'));
    const table = await makeTable(owner, rest.id);
    const cust = await freshUser('عميل طاولة');
    // guests over seats -> 400
    const over = await req('POST', '/bookings', cust.token, {
      resourceId: table.id,
      vendorId: rest.id,
      date: day(7),
      startTime: '19:00',
      hoursCount: 1,
      guests: 9,
      paymentMethod: 'instapay',
    });
    expect(over.status).toBe(400);
    // 24h table -> 400
    const long = await req('POST', '/bookings', cust.token, {
      resourceId: table.id,
      vendorId: rest.id,
      date: day(7),
      startTime: '12:00',
      hoursCount: 24,
      guests: 2,
      paymentMethod: 'instapay',
    });
    expect(long.status).toBe(400);
    const bk = await req('POST', '/bookings', cust.token, {
      resourceId: table.id,
      vendorId: rest.id,
      date: day(7),
      startTime: '19:00',
      hoursCount: 1,
      guests: 3,
      paymentMethod: 'instapay',
    });
    expect([200, 201]).toContain(bk.status);
    expect(bk.body.guests).toBe(3);
    expect(Number(bk.body.depositPaid)).toBe(0);
    expect(Number(bk.body.paidAmount)).toBe(0);
    expect(bk.body.paymentProof?.fullyPaid).not.toBe(true);
    // early complete -> 400
    const early = await req(
      'POST',
      `/bookings/${bk.body.id}/complete`,
      owner.token,
      {},
    );
    expect(early.status).toBe(400);
    // pay: receipt + confirm -> deposit tracked, fully paid
    const sub = await req(
      'POST',
      `/bookings/${bk.body.id}/receipt`,
      cust.token,
      {
        method: 'instapay',
        receiptNumber: `FOOD-${Date.now()}`,
        amount: Number(bk.body.totalPrice),
      },
    );
    expect([200, 201]).toContain(sub.status);
    const conf = await req(
      'POST',
      `/bookings/${bk.body.id}/confirm-receipt`,
      owner.token,
      {},
    );
    expect([200, 201]).toContain(conf.status);
    expect(Number(conf.body.depositPaid)).toBe(Number(bk.body.totalPrice));
    expect(conf.body.paymentProof?.fullyPaid).toBe(true);
    // F-13 availability: table priceByHour is the deposit
    const av = await req(
      'GET',
      `/resources/${table.id}/availability?date=${day(8)}`,
      cust.token,
    );
    expect([200, 201]).toContain(av.status);
    expect(Number(av.body.priceByHour?.['19'])).toBe(100);
    const past = await req(
      'GET',
      `/resources/${table.id}/availability?date=${day(-2)}`,
      cust.token,
    );
    expect(past.body.bookable).toBe(false);
  });

  it('F-02/F-15: restaurant extras work, vendor extras + size price priced server-side', async () => {
    const owner = await freshUser('صاحب مطعم إضافات');
    const rest = await makeVendor(owner, 'restaurants', uniq('مطعم إضافات'));
    const meal = await makeProduct(owner, rest.id, 'restaurants', {
      sizePrices: [
        { size: 'صغير', price: 80 },
        { size: 'كبير', price: 160 },
      ],
      extras: [{ code: 'extra_1', nameAr: 'جبنة بلدي', price: 25 }],
      menuSection: 'مشويات',
      sortOrder: 1,
    });
    const cust = await freshUser('عميل إضافات');
    const order = await req('POST', '/orders', cust.token, {
      vendorId: rest.id,
      items: [
        {
          productId: meal.id,
          quantity: 1,
          size: 'كبير',
          extras: ['extra_1'],
          extrasTotal: 25,
        },
      ],
      deliveryType: 'pickup',
      paymentMethod: 'instapay',
    });
    expect([200, 201]).toContain(order.status);
    expect(Number(order.body.total)).toBe(185);
    // platform extra not offered on this item -> 400
    const bad = await req('POST', '/orders', cust.token, {
      vendorId: rest.id,
      items: [
        {
          productId: meal.id,
          quantity: 1,
          size: 'صغير',
          extras: ['extra_cheese'],
          extrasTotal: 15,
        },
      ],
      deliveryType: 'pickup',
      paymentMethod: 'instapay',
    });
    expect(bad.status).toBe(400);
    // sized product without size -> 400
    const noSize = await req('POST', '/orders', cust.token, {
      vendorId: rest.id,
      items: [{ productId: meal.id, quantity: 1 }],
      deliveryType: 'pickup',
      paymentMethod: 'instapay',
    });
    expect(noSize.status).toBe(400);
    // plain product: platform catalogue extra succeeds (F-02 slug)
    const plain = await makeProduct(owner, rest.id, 'restaurants');
    const ok = await req('POST', '/orders', cust.token, {
      vendorId: rest.id,
      items: [
        {
          productId: plain.id,
          quantity: 1,
          extras: ['extra_cheese'],
          extrasTotal: 15,
        },
      ],
      deliveryType: 'pickup',
      paymentMethod: 'instapay',
    });
    expect([200, 201]).toContain(ok.status);
  });

  it('F-03/F-12/F-14: edit gates, delete ordered product, fractional kilo + expiry', async () => {
    const owner = await freshUser('صاحب سوبر ماركت');
    const market = await makeVendor(owner, 'supermarkets', uniq('سوبر ماركت'));
    const rice = await makeProduct(owner, market.id, 'supermarkets', {
      price: 40,
      stock: 10.5,
      unit: 'kilo',
    });
    const cust = await freshUser('عميل سوبر');
    const order = await req('POST', '/orders', cust.token, {
      vendorId: market.id,
      items: [{ productId: rice.id, quantity: 0.5 }],
      deliveryType: 'pickup',
      paymentMethod: 'instapay',
    });
    expect([200, 201]).toContain(order.status);
    expect(Number(order.body.total)).toBe(20);
    // extras on supermarket via edit -> 400
    const editExtras = await req(
      'POST',
      `/orders/${order.body.id}/edit`,
      cust.token,
      {
        items: [
          {
            productId: rice.id,
            quantity: 0.5,
            extras: ['extra_cheese'],
            extrasTotal: 15,
          },
        ],
      },
    );
    expect(editExtras.status).toBe(400);
    // delete ordered product -> 409
    const del = await req('DELETE', `/products/${rice.id}`, owner.token);
    expect(del.status).toBe(409);
    // expired product cannot be ordered
    const expired = await makeProduct(owner, market.id, 'supermarkets', {
      expiryDate: day(-1),
      batchCode: 'B-OLD',
    });
    const expOrder = await req('POST', '/orders', cust.token, {
      vendorId: market.id,
      items: [{ productId: expired.id, quantity: 1 }],
      deliveryType: 'pickup',
      paymentMethod: 'instapay',
    });
    expect(expOrder.status).toBe(400);
    // fractional piece -> 400
    const piece = await makeProduct(owner, market.id, 'supermarkets');
    const frac = await req('POST', '/orders', cust.token, {
      vendorId: market.id,
      items: [{ productId: piece.id, quantity: 0.5 }],
      deliveryType: 'pickup',
      paymentMethod: 'instapay',
    });
    expect(frac.status).toBe(400);
  });

  it('F-06/F-18: resource type↔section + attached product suitability', async () => {
    const owner = await freshUser('صاحب سوبر موارد');
    const market = await makeVendor(owner, 'supermarkets', uniq('سوبر موارد'));
    const banana = await req(
      'POST',
      `/resources/vendor/${market.id}`,
      owner.token,
      {
        categoryId: cats['supermarkets'],
        type: 'banana',
        nameAr: uniq('موز'),
        pricePerUnit: 10,
      },
    );
    expect(banana.status).toBe(400);
    const tableAtMarket = await req(
      'POST',
      `/resources/vendor/${market.id}`,
      owner.token,
      {
        categoryId: cats['supermarkets'],
        type: 'table',
        nameAr: uniq('طاولة سوبر'),
        pricePerUnit: 0,
        depositAmount: 50,
      },
    );
    expect(tableAtMarket.status).toBe(400);
    // table booking with attached product -> 400
    const rOwner = await freshUser('صاحب مطعم ملحق');
    const rest = await makeVendor(rOwner, 'restaurants', uniq('مطعم ملحق'));
    const table = await makeTable(rOwner, rest.id);
    const meal = await makeProduct(rOwner, rest.id, 'restaurants');
    const cust = await freshUser('عميل ملحق');
    const attached = await req('POST', '/bookings', cust.token, {
      resourceId: table.id,
      vendorId: rest.id,
      date: day(7),
      startTime: '19:00',
      hoursCount: 1,
      guests: 2,
      productId: meal.id,
      paymentMethod: 'instapay',
    });
    expect(attached.status).toBe(400);
  });
});
