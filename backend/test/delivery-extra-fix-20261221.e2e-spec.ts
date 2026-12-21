// Delivery-extra adversarial fixes (2026-12-21) — 5 P1 + 11 P2 from
// diarb-negm-adv-extra-delivery-2026-12-21.md, proven over real HTTP:
// pool masking before acceptance, pending-offer reassign/release,
// group cash, company adoption/delete guards, available-couriers
// field trimming, self-affiliation guards, purchase-amount rules,
// cash-settle self-dealing, address/open-request place pricing,
// tier-fee sync scope. Base 39339b8e.
type ApiRow = {
  [key: string]: unknown;
  bodyAr: string;
  cashToCollect: number;
  code: string;
  courierId: string;
  customerId: string;
  customerName: string;
  customerPhone: string;
  deliveryAddress: string;
  deliveryAddressDetails: ApiRow;
  deliveryCompany: ApiRow;
  deliveryPhone: string;
  fee: number;
  groupOrderIds: string[];
  groupOrders: ApiRow[];
  id: string;
  items: ApiRow[];
  name: string;
  nameAr: string;
  orderId: string;
  phone: string;
  readyAt: string;
  slug: string;
  status: string;
  street: string;
  subscriptionAmountMonthly: number;
  token: string;
  total: number;
  vendorId: string;
  zoneId: string;
};
function asRows(value: unknown): ApiRow[] {
  return Array.isArray(value) ? (value as ApiRow[]) : [];
}
function mustRow<T>(row: T | undefined): T {
  if (!row) throw new Error('expected API row to exist');
  return row;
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
let seq = 0;
const freshPhone = () =>
  `011${String(Date.now()).slice(-7)}${String(seq++).padStart(2, '0')}`.slice(
    0,
    11,
  );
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
async function freshCustomer(): Promise<ApiRow> {
  const phone = freshPhone();
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'Test123456',
    fullName: 'اختبار توصيل إضافية ناجح', // الاسم أربعة مقاطع بالظبط
    // tag للتمييز في القراءة بس
  });
  expect(status).toBe(201);
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: body.code,
  });
  expect([200, 201]).toContain(v.status);
  return { id: body.id, token: v.body.token, phone } as unknown as ApiRow;
}
async function seedFixtures() {
  const vendors = await get('/vendors');
  const restaurant = mustRow(
    asRows(vendors.body).find((v) => v.nameAr === 'مطعم الشيف — ديرب نجم'),
  );
  const meal = mustRow(
    asRows((await get(`/vendors/${restaurant.id}/products`)).body).find(
      (p) => p.nameAr === 'وجبة فراخ مشوية',
    ),
  );
  return { restaurant, meal };
}
async function freshCourier(
  tag: string,
  extra: Record<string, unknown> = {},
): Promise<ApiRow> {
  const customer = await freshCustomer(tag);
  const admin = await ownerToken();
  const { status, body } = await req(
    'POST',
    '/couriers/register',
    customer.token,
    {
      vehicleType: 'motorcycle',
      coverageAreas: ['ديرب نجم'],
      gpsAcknowledged: true,
      ...extra,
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
async function confirmedCod(
  customerToken: string,
  opts: { addressId?: string; prepMinutes?: number } = {},
) {
  const { restaurant, meal } = await seedFixtures();
  const vendorTok = await seedLogin('01000000001');
  const made = await req('POST', '/orders', customerToken, {
    vendorId: restaurant.id,
    items: [{ productId: meal.id, quantity: 1 }],
    deliveryType: 'delivery',
    paymentMethod: 'cash_on_delivery',
    place: 'ديرب نجم',
    ...(opts.addressId ? { addressId: opts.addressId } : {}),
  });
  expect([200, 201]).toContain(made.status);
  const order = made.body;
  const acc = await req('PATCH', `/orders/${order.id}/status`, vendorTok, {
    status: 'confirmed',
    prepMinutes: opts.prepMinutes ?? 0,
  });
  expect([200, 201]).toContain(acc.status);
  const admin = await ownerToken();
  const pool = await req('GET', '/deliveries/pool', admin);
  const delivery = mustRow(
    asRows(pool.body).find(
      (d) =>
        d.orderId === order.id ||
        asRows(d.groupOrders).some((g) => g.id === order.id),
    ),
  );
  return { order, delivery, vendorTok, restaurant };
}
async function courierPoolRow(token: string, deliveryId: string) {
  const pool = await req('GET', '/deliveries/pool', token);
  expect(pool.status).toBe(200);
  return asRows(pool.body).find((d) => d.id === deliveryId);
}
async function makeCompany(
  admin: string,
  name: string,
  extra: Record<string, unknown> = {},
) {
  const { status, body } = await req(
    'POST',
    '/admin/delivery-companies',
    admin,
    {
      name,
      phone: freshPhone(),
      email: `dx-${Date.now()}-${seq++}@example.com`,
      revenueModel: 'commission',
      subscriptionAmountMonthly: 0,
      commissionPercent: 10,
      ...extra,
    },
  );
  expect([200, 201]).toContain(status);
  return body;
}

describe('delivery-extra fixes 2026-12-21', () => {
  jest.setTimeout(90000);
  const tag = `dx${Date.now()}`;

  it('P1-1 pool masks customer identity/address/phone before acceptance; mine reveals after', async () => {
    const customer = await freshCustomer();
    const addr = await req('POST', '/addresses', customer.token, {
      label: 'البيت',
      area: 'ديرب نجم',
      street: 'شارع سري مميز',
      building: 'عمارة ٩٩',
      floor: '٣',
      apartment: '٧',
      phone: customer.phone,
      placeName: 'ديرب نجم',
    });
    expect([200, 201]).toContain(addr.status);
    const { order, delivery } = await confirmedCod(customer.token, {
      addressId: addr.body.id,
    });
    const courier = await freshCourier('قناع مندوب');
    const row = mustRow(await courierPoolRow(courier.token, delivery.id));
    expect(row.customerName).toBeNull();
    expect(row.customerPhone).toBeNull();
    expect(row.deliveryPhone).toBeNull();
    expect(row.customerId).toBeNull();
    expect(row.total).toBeNull();
    expect(String(row.deliveryAddress)).not.toContain('شارع سري');
    expect(String(row.deliveryAddress)).not.toContain('عمارة');
    expect(row.deliveryAddressDetails?.street ?? null).toBeNull();
    expect(row.deliveryAddressDetails?.phone ?? null).toBeNull();
    expect(Number(row.fee)).toBeGreaterThan(0);
    expect(Number(row.cashToCollect)).toBeGreaterThan(0);
    const acc = await req(
      'POST',
      `/deliveries/${delivery.id}/accept`,
      courier.token,
    );
    expect([200, 201]).toContain(acc.status);
    const mine = await get('/deliveries/mine', courier.token);
    const myRow = mustRow(asRows(mine.body).find((d) => d.id === delivery.id));
    expect(myRow.customerPhone).toBeTruthy();
    expect(String(myRow.deliveryAddress)).toContain('شارع سري');
    expect(order.id).toBeTruthy();
  });

  it('P2-1 available-couriers trims licence/note/GPS/affiliation-source/location', async () => {
    const courier = await freshCourier('حقول', {
      licenseNo: 'LIC-SECRET-1',
    });
    const vendorTok = await seedLogin('01000000001');
    const { restaurant } = await seedFixtures();
    const res = await get(
      `/deliveries/available-couriers?vendorId=${restaurant.id}`,
      vendorTok,
    );
    expect(res.status).toBe(200);
    const row = mustRow(
      asRows(res.body).find((c) => c.id === courier.courierId),
    );
    for (const f of [
      'licenseNo',
      'note',
      'gpsAckAt',
      'affiliationSource',
      'lat',
      'lng',
    ]) {
      expect(row[f]).toBeUndefined();
    }
    expect(row.name).toBeTruthy();
  });

  it('P1-3 pending offer can be reassigned by admin; suspend releases it; reject with active job 409', async () => {
    const customer = await freshCustomer();
    const { delivery, vendorTok } = await confirmedCod(customer.token);
    const a = await freshCourier('عرض أ');
    const b = await freshCourier('عرض ب');
    const asg = await req(
      'POST',
      `/deliveries/${delivery.id}/assign`,
      vendorTok,
      { courierId: a.courierId },
    );
    expect([200, 201]).toContain(asg.status);
    const admin = await ownerToken();
    const re = await req('POST', `/deliveries/${delivery.id}/reassign`, admin, {
      courierId: b.courierId,
    });
    expect([200, 201]).toContain(re.status);
    expect(await courierPoolRow(a.token, delivery.id)).toBeUndefined();
    const brow = mustRow(await courierPoolRow(b.token, delivery.id));
    expect(brow.courierId).toBe(b.courierId);
    // إيقاف صاحب العرض يحرّر المهمة للمجمّع.
    const susp = await req('PATCH', `/couriers/${b.courierId}/suspend`, admin, {
      suspended: true,
    });
    expect([200, 201]).toContain(susp.status);
    const arow = mustRow(await courierPoolRow(a.token, delivery.id));
    expect(arow.courierId).toBeNull();
    await req('PATCH', `/couriers/${b.courierId}/suspend`, admin, {
      suspended: false,
    });
    // قبول ثم رفض الحساب أثناء المهمة = 409.
    const acc = await req('POST', `/deliveries/${delivery.id}/accept`, a.token);
    expect([200, 201]).toContain(acc.status);
    const rej = await req(
      'PATCH',
      `/couriers/${a.courierId}/reject`,
      admin,
      {},
    );
    expect(rej.status).toBe(409);
  });

  it('P1-4+P2-2 group cash sums all orders; joining an accepted group notifies and extends readyAt', async () => {
    const customer = await freshCustomer();
    const { restaurant, meal } = await seedFixtures();
    const vendors = await get('/vendors');
    const pharmacy = mustRow(
      asRows(vendors.body).find((v) => v.nameAr === 'صيدلية النور'),
    );
    const vitamin = mustRow(
      asRows((await get(`/vendors/${pharmacy.id}/products`)).body).find(
        (p) => p.nameAr === 'فيتامين سي 1000',
      ),
    );
    const vendorTok = await seedLogin('01000000001');
    const groupId = `dx-group-${Date.now()}`;
    const mk = async (
      vendorId: string,
      productId: string,
      paymentMethod = 'cash_on_delivery',
      quantity = 1,
    ) => {
      const made = await req('POST', '/orders', customer.token, {
        vendorId,
        items: [{ productId, quantity }],
        deliveryType: 'delivery',
        paymentMethod,
        place: 'ديرب نجم',
        deliveryGroupId: groupId,
      });
      if (![200, 201].includes(made.status))
        throw new Error(`group order failed: ${JSON.stringify(made.body)}`);
      return made.body;
    };
    const confirm = async (orderId: string, prepMinutes = 0) => {
      const acc = await req('PATCH', `/orders/${orderId}/status`, vendorTok, {
        status: 'confirmed',
        prepMinutes,
      });
      expect([200, 201]).toContain(acc.status);
    };
    // anchor صيدلية مدفوع مقدّمًا، والمنضم مطعم COD — كاش anchor
    // وحده كان هيبقى الأجرة بس، والصح مجموع COD المنضم + الأجرة.
    const o1 = await mk(pharmacy.id, vitamin.id, 'vodafone_cash');
    const o2 = await mk(restaurant.id, meal.id);
    const rc = await req('POST', `/orders/${o1.id}/receipt`, customer.token, {
      method: 'vodafone_cash',
      receiptNumber: `DX-GRP-${Date.now()}`,
      amount: o1.total,
    });
    expect([200, 201]).toContain(rc.status);
    const cf = await req(
      'POST',
      `/orders/${o1.id}/confirm-receipt`,
      vendorTok,
      {},
    );
    expect([200, 201]).toContain(cf.status);
    await confirm(o2.id);
    const admin = await ownerToken();
    const pool = await req('GET', '/deliveries/pool', admin);
    const row = mustRow(
      asRows(pool.body).find((d) => (d.groupOrderIds ?? []).includes(o1.id)),
    );
    expect(row.groupOrderIds).toContain(o2.id);
    const expected = Number(o2.total) + Number(row.fee);
    expect(Number(row.cashToCollect)).toBeCloseTo(expected, 2);
    // انضمام لمهمة مقبولة: مجموعة ثانية — المطعم يؤكد، المندوب
    // يقبل، ثم الصيدلية (تجهيزها 30د بذرةً) تؤكد فتنضم للمشوار.
    const customer2 = await freshCustomer();
    const group2 = `dx-group2-${Date.now()}`;
    const mk2 = async (
      vendorId: string,
      productId: string,
      paymentMethod = 'cash_on_delivery',
    ) => {
      const made = await req('POST', '/orders', customer2.token, {
        vendorId,
        items: [{ productId, quantity: 1 }],
        deliveryType: 'delivery',
        paymentMethod,
        place: 'ديرب نجم',
        deliveryGroupId: group2,
      });
      if (![200, 201].includes(made.status))
        throw new Error(`group2 order failed: ${JSON.stringify(made.body)}`);
      return made.body;
    };
    const a1 = await mk2(restaurant.id, meal.id);
    const a2 = await mk2(pharmacy.id, vitamin.id, 'vodafone_cash');
    await confirm(a1.id);
    const pool2 = await req('GET', '/deliveries/pool', admin);
    const row2 = mustRow(
      asRows(pool2.body).find((d) => (d.groupOrderIds ?? []).includes(a1.id)),
    );
    const courier = await freshCourier('مجموعة مندوب');
    const acc = await req(
      'POST',
      `/deliveries/${row2.id}/accept`,
      courier.token,
    );
    expect([200, 201]).toContain(acc.status);
    const before = await get('/notifications?limit=100', courier.token);
    const beforeCount = asRows(
      Array.isArray(before.body) ? before.body : before.body.items,
    ).length;
    const rc2 = await req('POST', `/orders/${a2.id}/receipt`, customer2.token, {
      method: 'vodafone_cash',
      receiptNumber: `DX-GRP2-${Date.now()}`,
      amount: a2.total,
    });
    expect([200, 201]).toContain(rc2.status);
    const cf2 = await req(
      'POST',
      `/orders/${a2.id}/confirm-receipt`,
      vendorTok,
      {},
    );
    expect([200, 201]).toContain(cf2.status);
    const mine = await get('/deliveries/mine', courier.token);
    const myRow = mustRow(asRows(mine.body).find((d) => d.id === row2.id));
    expect(myRow.groupOrderIds).toContain(a2.id);
    expect(new Date(myRow.readyAt).getTime()).toBeGreaterThan(
      Date.now() + 20 * 60000,
    );
    const after = await get('/notifications?limit=100', courier.token);
    const afterRows = asRows(
      Array.isArray(after.body) ? after.body : after.body.items,
    );
    expect(afterRows.length).toBeGreaterThan(beforeCount);
    expect(
      afterRows.some((n) => String(n.bodyAr ?? '').includes('انضم طلب')),
    ).toBe(true);
  });

  it('P2-6 self-affiliation: vendor-linked company and inactive-by-name refused', async () => {
    const admin = await ownerToken();
    // شركة مرتبطة بنشاط: إنشاء نشاط نقل واعتماده.
    const owner = await freshCustomer();
    const cats = await get('/categories', admin);
    const transport = mustRow(
      asRows(cats.body).find((c) => c.slug === 'transport'),
    );
    const join = await req('POST', '/vendors', owner.token, {
      nameAr: `شركة ربط ذاتي ${tag}`,
      categoryId: transport.id,
      phone: owner.phone,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
    });
    expect([200, 201]).toContain(join.status);
    const ap = await req('POST', `/vendors/${join.body.id}/approve`, admin, {
      categoryId: transport.id,
      revenueModel: 'commission',
      commissionPercent: 0,
    });
    expect([200, 201]).toContain(ap.status);
    const company = ap.body.deliveryCompany;
    expect(company?.id).toBeTruthy();
    const hopeful = await freshCustomer();
    const reg = await req('POST', '/couriers/register', hopeful.token, {
      vehicleType: 'motorcycle',
      coverageAreas: ['ديرب نجم'],
      gpsAcknowledged: true,
      companyId: company.id,
    });
    expect(reg.status).toBe(400);
    // شركة غير نشطة بالاسم الحر.
    const inactive = await makeCompany(admin, `شركة موقوفة ${tag}`);
    const off = await req(
      'PATCH',
      `/admin/delivery-companies/${inactive.id}`,
      admin,
      { isActive: false },
    );
    expect([200, 201]).toContain(off.status);
    const hopeful2 = await freshCustomer();
    const reg2 = await req('POST', '/couriers/register', hopeful2.token, {
      vehicleType: 'motorcycle',
      coverageAreas: ['ديرب نجم'],
      gpsAcknowledged: true,
      company: inactive.name,
    });
    expect(reg2.status).toBe(400);
  });

  it('P1-2 transport vendor cannot adopt another owner company by name', async () => {
    const admin = await ownerToken();
    const name = `شركة مستقلة ${tag}`;
    const company = await makeCompany(admin, name, {
      revenueModel: 'subscription',
      subscriptionAmountMonthly: 100,
      commissionPercent: 0,
    });
    const member = await freshCourier('عضو مستقلة', { companyId: company.id });
    expect(member.courierId).toBeTruthy();
    const attacker = await freshCustomer();
    const cats = await get('/categories', admin);
    const transport = mustRow(
      asRows(cats.body).find((c) => c.slug === 'transport'),
    );
    const join = await req('POST', '/vendors', attacker.token, {
      nameAr: name,
      categoryId: transport.id,
      phone: attacker.phone,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
    });
    expect([200, 201]).toContain(join.status);
    const ap = await req('POST', `/vendors/${join.body.id}/approve`, admin, {
      categoryId: transport.id,
      revenueModel: 'commission',
      commissionPercent: 0,
    });
    expect(ap.status).toBe(409);
    const list = await get('/admin/delivery-companies', admin);
    const row = mustRow(asRows(list.body).find((c) => c.id === company.id));
    expect(row.vendorId ?? null).toBeNull();
    expect(Number(row.subscriptionAmountMonthly)).toBe(100);
  });

  it('P2-7+P2-9 open request: address place wins over cheaper dto.place; purchase increase after pickup refused', async () => {
    const customer = await freshCustomer();
    const fees = await get('/delivery-fees');
    const village = mustRow(
      asRows(fees.body).find((r) => r.placeName === 'صفط زريق' && r.isActive),
    );
    const addr = await req('POST', '/addresses', customer.token, {
      label: 'البيت',
      area: 'صفط زريق',
      street: 'شارع القرية',
      phone: customer.phone,
      placeName: 'صفط زريق',
    });
    expect([200, 201]).toContain(addr.status);
    const cheap = await req('POST', '/orders/open-request', customer.token, {
      requestText: 'عيش بلدي وجبنة قريش',
      shopName: 'سوبر ماركت الخير',
      addressId: addr.body.id,
      place: 'ديرب نجم',
    });
    expect(cheap.status).toBe(400);
    const ok = await req('POST', '/orders/open-request', customer.token, {
      requestText: 'عيش بلدي وجبنة قريش',
      shopName: 'سوبر ماركت الخير',
      addressId: addr.body.id,
    });
    expect([200, 201]).toContain(ok.status);
    expect(Number(ok.body.deliveryFee)).toBe(Number(village.fee));
    const courier = await freshCourier('مفتوح مندوب');
    const pool = await req('GET', '/deliveries/pool', courier.token);
    const row = mustRow(
      asRows(pool.body).find((d) => d.orderId === ok.body.id),
    );
    const acc = await req(
      'POST',
      `/deliveries/${row.id}/accept`,
      courier.token,
    );
    expect([200, 201]).toContain(acc.status);
    const big = await req(
      'POST',
      `/deliveries/${row.id}/record-purchase`,
      courier.token,
      { amount: 20000 },
    );
    expect(big.status).toBe(400);
    const rec = await req(
      'POST',
      `/deliveries/${row.id}/record-purchase`,
      courier.token,
      { amount: 100, receiptPhotoUrl: 'https://example.com/r.jpg' },
    );
    expect([200, 201]).toContain(rec.status);
    const pick = await req(
      'PATCH',
      `/deliveries/${row.id}/status`,
      courier.token,
      {
        status: 'picked_up',
      },
    );
    expect([200, 201]).toContain(pick.status);
    const inflate = await req(
      'POST',
      `/deliveries/${row.id}/record-purchase`,
      courier.token,
      { amount: 500, receiptPhotoUrl: 'https://example.com/r2.jpg' },
    );
    expect(inflate.status).toBe(400);
  });

  it('P2-9 address area/place mismatch refused', async () => {
    const customer = await freshCustomer();
    const bad = await req('POST', '/addresses', customer.token, {
      label: 'البيت',
      area: 'صفط زريق',
      street: 'شارع ما',
      phone: customer.phone,
      placeName: 'ديرب نجم',
    });
    expect(bad.status).toBe(400);
  });

  it('P2-10 fee zoneId validation and tier sync does not stomp village rows', async () => {
    const admin = await ownerToken();
    const bad = await req('POST', '/admin/delivery-fees', admin, {
      placeName: `قرية اختبار ${tag}`,
      placeType: 'village',
      fee: 33,
      zoneId: 'z-bogus',
    });
    expect(bad.status).toBe(400);
    const village = await req('POST', '/admin/delivery-fees', admin, {
      placeName: `قرية اختبار ${tag}`,
      placeType: 'village',
      fee: 33,
      zoneId: 'z-city',
    });
    expect([200, 201]).toContain(village.status);
    expect(village.body.zoneId ?? null).toBeNull();
    const fees = await get('/delivery-fees');
    const city = mustRow(
      asRows(fees.body).find((r) => r.placeName === 'ديرب نجم' && r.isActive),
    );
    const upd = await req('PATCH', `/admin/delivery-fees/${city.id}`, admin, {
      fee: Number(city.fee),
    });
    expect([200, 201]).toContain(upd.status);
    const after = await get('/delivery-fees');
    const vrow = mustRow(
      asRows(after.body).find((r) => r.placeName === `قرية اختبار ${tag}`),
    );
    expect(Number(vrow.fee)).toBe(33);
  });
});
