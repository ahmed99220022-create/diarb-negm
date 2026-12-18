// 3 تعديلات أحمد (2026-12-09) — قبول e2e.
// Real HTTP against $API_BASE (default http://localhost:3000), like
// outings-games.e2e-spec.ts: the local API must be running with a
// seeded DB (SEED=true). OWNER_PASSWORD + SEED_DEFAULT_PASSWORD env.
// كل سويت بيشتغل على قاعدة جديدة (fresh seed) فتواريخ 2027 فاضية.
//
// Rules covered:
//   T1  fields: double booking the same slot -> 409 (the ban is
//       fields-only — Ahmed «الملاعب فقط هي اللي ممنوع حجز مزدوج»)
//   T2  outings capacity: playstation 2/half-hour — 1st/2nd -> 201,
//       3rd -> 409 resource_capacity_reached
//   T3  capacity PATCH by the venue owner + availability carries the
//       effective capacity fields
//   T4  no-payment sections: cars-sale order -> 400; a restaurant
//       order -> 201 (control — payment sections keep working)
//   T5  service bookings: cars maintenance -> 400 (contact-only,
//       like cars sale + real estate); estate service (product
//       created as the estate vendor) -> 400
//   T6  an estate vendor cannot create a bookable resource -> 400
//   T7  guest phones: /vendors + /vendors/:id hide phone (null +
//       phoneVisible false); /vendors?q=<phone> matches nothing for
//       guests; registered users see the phone
//   T8  ads: an approved ad — guest sees contactPhone null,
//       registered sees the number
//   T9  seekers: guest sees phone null, registered sees it
//   T10 estate listing fee: public {fee} only; /payee needs a token
const BASE = process.env.API_BASE || 'http://localhost:3000';
jest.setTimeout(30000);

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
  return { status: res.status, body };
}

function seedPassword(): string {
  const pw = process.env.SEED_DEFAULT_PASSWORD;
  if (!pw) throw new Error('SEED_DEFAULT_PASSWORD env var is required');
  return pw;
}

async function loginAs(phone: string): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password: seedPassword(),
  });
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  return body.token as string;
}

async function ownerToken(): Promise<string> {
  const ownerPassword = process.env.OWNER_PASSWORD;
  if (!ownerPassword) throw new Error('OWNER_PASSWORD env var is required');
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone: '01000000000',
    password: ownerPassword,
  });
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  return body.token as string;
}

describe('three changes (Ahmed 2026-12-09)', () => {
  let customer: string;
  let owner: string;
  let fieldOwner: string;
  let outingsOwner: string;
  let estateOwner: string;
  let fieldRes: any;
  let playstationRes: any;
  let carSaleVendor: any;
  let carMaintVendor: any;
  let estateVendor: any;
  let restVendor: any;
  let elantra: any;
  let maintService: any;
  let restProduct: any;
  let estateCatId: string;
  const createdBookingIds: string[] = [];
  let createdAdId: string | null = null;

  beforeAll(async () => {
    customer = await loginAs('01000000003');
    owner = await ownerToken();
    fieldOwner = await loginAs('01000000006');
    outingsOwner = await loginAs('01000000011');
    estateOwner = await loginAs('01000000010');

    const fields = await req('GET', '/resources?type=field', customer);
    expect(fields.status).toBe(200);
    fieldRes = (fields.body as any[]).find(
      (x: any) => x.nameAr === 'ملعب النجوم الخماسي',
    );
    expect(fieldRes).toBeTruthy();

    const outs = await req('GET', '/resources?type=outings', customer);
    expect(outs.status).toBe(200);
    playstationRes = (outs.body as any[]).find(
      (x: any) => x.nameAr === 'صالة بلايستيشن — بلايستيشن النجوم',
    );
    expect(playstationRes).toBeTruthy();

    const vendors = await req('GET', '/vendors', customer);
    expect(vendors.status).toBe(200);
    const byName = (n: string) =>
      (vendors.body as any[]).find((v: any) => v.nameAr === n);
    carSaleVendor = byName('معرض النور للسيارات');
    carMaintVendor = byName('مركز الأمان لصيانة السيارات');
    estateVendor = byName('مكتب النجم للعقارات');
    restVendor = byName('مطعم الشيف — ديرب نجم');
    for (const v of [carSaleVendor, carMaintVendor, estateVendor, restVendor])
      expect(v).toBeTruthy();
    // «ادفع الاشتراك الأول قبل النشر» (أحمد 2026-12-09): تاجر
    // العقارات البذري لم يدفع اشتراكًا بعد — المالك يسمح له بالنشر
    // الأول عشان T5/T6 يختبرا قواعد القسم (بلا دفع/بلا حجز) مش البوابة.
    const allowEstate = await req(
      'POST',
      `/subscriptions/vendor/${estateVendor.id}/grant-trial`,
      owner,
      { days: 365 },
    );
    expect([200, 201]).toContain(allowEstate.status);

    const carProds = await req(
      'GET',
      `/vendors/${carSaleVendor.id}/products`,
      customer,
    );
    expect(carProds.status).toBe(200);
    elantra = (carProds.body as any[]).find((p: any) =>
      (p.nameAr as string).includes('إلنترا'),
    );
    expect(elantra).toBeTruthy();
    const maintProds = await req(
      'GET',
      `/vendors/${carMaintVendor.id}/products`,
      customer,
    );
    expect(maintProds.status).toBe(200);
    maintService = (maintProds.body as any[]).find(
      (p: any) => p.kind === 'service',
    );
    expect(maintService).toBeTruthy();
    const restProds = await req(
      'GET',
      `/vendors/${restVendor.id}/products`,
      customer,
    );
    expect(restProds.status).toBe(200);
    restProduct = (restProds.body as any[]).find(
      (p: any) => Number(p.stock) > 0,
    );
    expect(restProduct).toBeTruthy();

    const cats = await req('GET', '/categories', customer);
    expect(cats.status).toBe(200);
    estateCatId = (cats.body as any[]).find(
      (c: any) => c.slug === 'real-estate',
    ).id;
    expect(estateCatId).toBeTruthy();
  });

  afterAll(async () => {
    for (const id of createdBookingIds) {
      await req('POST', `/bookings/${id}/cancel`, customer, {});
    }
    if (createdAdId) await req('DELETE', `/ads/${createdAdId}`, owner);
  });

  async function book(
    resourceId: string,
    date: string,
    startTime: string,
    paymentMethod = 'instapay',
  ) {
    const { status, body } = await req('POST', '/bookings', customer, {
      resourceId,
      date,
      startTime,
      hoursCount: 1,
      paymentMethod,
    });
    expect([200, 201]).toContain(status);
    expect(body.id).toBeTruthy();
    createdBookingIds.push(body.id as string);
    return body;
  }

  it('T1 — field double booking the same slot -> 409 (ban is fields-only)', async () => {
    // ملعب النجوم بيدفع فودافون كاش بس في البذرة (محفظة واحدة).
    await book(fieldRes.id, '2027-05-10', '17:00', 'vodafone_cash');
    const second = await req('POST', '/bookings', customer, {
      resourceId: fieldRes.id,
      date: '2027-05-10',
      startTime: '17:00',
      hoursCount: 1,
      paymentMethod: 'vodafone_cash',
    });
    expect(second.status).toBe(409);
  });

  it('T2 — playstation capacity 2/half-hour: 1st/2nd -> 201, 3rd -> 409', async () => {
    await book(playstationRes.id, '2027-05-12', '17:00');
    await book(playstationRes.id, '2027-05-12', '17:00');
    const third = await req('POST', '/bookings', customer, {
      resourceId: playstationRes.id,
      date: '2027-05-12',
      startTime: '17:00',
      hoursCount: 1,
      paymentMethod: 'instapay',
    });
    expect(third.status).toBe(409);
    expect((third.body as any).reason).toBe('resource_capacity_reached');
  });

  it('T3 — capacity PATCH by the venue owner + availability carries capacity', async () => {
    const patched = await req(
      'PATCH',
      `/resources/${playstationRes.id}`,
      outingsOwner,
      {
        maxBookingsPerHalfHour: 1,
        maxBookingsPerHour: 1,
      },
    );
    expect([200, 201]).toContain(patched.status);
    expect(Number((patched.body as any).maxBookingsPerHalfHour)).toBe(1);
    expect(Number((patched.body as any).maxBookingsPerHour)).toBe(1);
    await book(playstationRes.id, '2027-05-13', '17:00');
    const second = await req('POST', '/bookings', customer, {
      resourceId: playstationRes.id,
      date: '2027-05-13',
      startTime: '17:00',
      hoursCount: 1,
      paymentMethod: 'instapay',
    });
    expect(second.status).toBe(409);
    const av = await req(
      'GET',
      `/resources/${playstationRes.id}/availability?date=2027-05-13`,
      customer,
    );
    expect(av.status).toBe(200);
    expect(Number((av.body as any).maxBookingsPerHalfHour)).toBe(1);
    expect(Number((av.body as any).maxBookingsPerHour)).toBe(1);
    expect((av.body as any).bookedStartTimes as string[]).toContain('17:00');
    // استعادة سعة البلايستيشن للبذرة (2/4).
    const restored = await req(
      'PATCH',
      `/resources/${playstationRes.id}`,
      outingsOwner,
      {
        maxBookingsPerHalfHour: 2,
        maxBookingsPerHour: 4,
      },
    );
    expect([200, 201]).toContain(restored.status);
    expect(Number((restored.body as any).maxBookingsPerHalfHour)).toBe(2);
    expect(Number((restored.body as any).maxBookingsPerHour)).toBe(4);
  });

  it('T4 — cars-sale order -> 400 (no payment); restaurant order -> 201', async () => {
    const car = await req('POST', '/orders', customer, {
      vendorId: carSaleVendor.id,
      items: [{ productId: elantra.id, quantity: 1 }],
      deliveryType: 'pickup',
      paymentMethod: 'cash_on_delivery',
      place: 'ديرب نجم',
    });
    expect(car.status).toBe(400);
    expect(String((car.body as any).message || '')).toContain('بلا دفع');
    const rest = await req('POST', '/orders', customer, {
      vendorId: restVendor.id,
      items: [{ productId: restProduct.id, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'vodafone_cash',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(rest.status);
    expect((rest.body as any).id).toBeTruthy();
  });

  it('T5 — cars maintenance service booking -> 400; estate service -> 400', async () => {
    // صيانة السيارات تواصل بس زي البيع (أحمد 2026-12-09 «حتى الصيانة
    // زيها برده») — حجز خدمة صيانة سيارات مدفوع مرفوض، وبلا إعداد
    // دفع أصلًا (بيانات الدفع نفسها مرفوضة لتاجر قسم بلا دفع).
    const maint = await req('POST', '/bookings/service', customer, {
      vendorId: carMaintVendor.id,
      productId: maintService.id,
      date: '2027-05-20',
      timeSlot: 'morning',
      paymentMethod: 'instapay',
    });
    expect(maint.status).toBe(400);
    expect(String((maint.body as any).message || '')).toContain('بلا دفع');
    // منتج خدمة للعقارات (التاجر نفسه ينشئه) — الحجز عليه مرفوض
    // عشان القسم بلا دفع.
    const prod = await req(
      'POST',
      `/vendors/${estateVendor.id}/products`,
      estateOwner,
      {
        description: 'وصف منتج اختبار',
        nameAr: 'خدمة عقارية — تقييم شقة',
        categoryId: estateCatId,
        price: 100,
        stock: 99,
        kind: 'service',
      },
    );
    expect([200, 201]).toContain(prod.status);
    const est = await req('POST', '/bookings/service', customer, {
      vendorId: estateVendor.id,
      productId: (prod.body as any).id,
      date: '2027-05-20',
      timeSlot: 'morning',
      paymentMethod: 'vodafone_cash',
    });
    expect(est.status).toBe(400);
    expect(String((est.body as any).message || '')).toContain('بلا دفع');
  });

  it('T6 — an estate vendor cannot create a bookable resource -> 400', async () => {
    const r = await req(
      'POST',
      `/resources/vendor/${estateVendor.id}`,
      estateOwner,
      {
        categoryId: estateCatId,
        type: 'table',
        nameAr: 'طاولة اختبار عقارات',
        pricePerUnit: 0,
        workingHours: { from: '10:00', to: '22:00', slotMinutes: 60 },
      },
    );
    expect(r.status).toBe(400);
    expect(String((r.body as any).message || '')).toContain('بلا حجز');
  });

  it('T7 — guest phones: vendors list/detail hide phone; phone search matches nothing for guests', async () => {
    const guestList = await req('GET', '/vendors');
    expect(guestList.status).toBe(200);
    expect((guestList.body as any[]).length).toBeGreaterThan(0);
    for (const v of guestList.body as any[]) {
      expect(v.phone).toBeNull();
      expect(v.phoneVisible).toBe(false);
    }
    const guestOne = await req('GET', `/vendors/${estateVendor.id}`);
    expect(guestOne.status).toBe(200);
    expect((guestOne.body as any).phone).toBeNull();
    expect((guestOne.body as any).phoneVisible).toBe(false);
    // بحث برقم التاجر (جزء من رقمه المخزن «01000000801» — بلا
    // فراغات في القاعدة): الضيف ميلاقيهوش؛ المسجَّل يلاقيه.
    const guestSearch = await req('GET', '/vendors?q=00000801');
    expect(guestSearch.status).toBe(200);
    expect(
      (guestSearch.body as any[] as any[]).some(
        (v: any) => v.id === estateVendor.id,
      ),
    ).toBe(false);
    const authedSearch = await req('GET', '/vendors?q=00000801', customer);
    expect(authedSearch.status).toBe(200);
    expect(
      (authedSearch.body as any[] as any[]).some(
        (v: any) => v.id === estateVendor.id,
      ),
    ).toBe(true);
    const authedOne = await req('GET', `/vendors/${estateVendor.id}`, customer);
    expect(authedOne.status).toBe(200);
    expect((authedOne.body as any).phone).toBeTruthy();
    expect((authedOne.body as any).phoneVisible).toBe(true);
  });

  it('T8 — ads: approved ad — guest sees contactPhone null, registered sees it', async () => {
    const created = await req('POST', '/ads', owner, {
      vendorId: restVendor.id,
      package: 'monthly',
      titleAr: 'إعلان اختبار أرقام TC',
      price: 200,
      paidAmount: 200,
      receiptNumber: 'TC-AD-001',
      paymentMethod: 'vodafone_cash',
      contactPhone: '01000000999',
      idempotencyKey: 'tc-ad-001',
    });
    expect([200, 201]).toContain(created.status);
    createdAdId = (created.body as any).id as string;
    expect(createdAdId).toBeTruthy();
    const review = await req('POST', `/ads/${createdAdId}/review`, owner, {
      status: 'approved',
    });
    expect([200, 201]).toContain(review.status);
    const guestAds = await req('GET', '/ads/active');
    expect(guestAds.status).toBe(200);
    const guestAd = (guestAds.body as any[]).find(
      (a: any) => a.id === createdAdId,
    );
    expect(guestAd).toBeTruthy();
    expect(guestAd.contactPhone).toBeNull();
    expect(guestAd.contactVisible).toBe(false);
    const authedAds = await req('GET', '/ads/active', customer);
    expect(authedAds.status).toBe(200);
    const authedAd = (authedAds.body as any[]).find(
      (a: any) => a.id === createdAdId,
    );
    expect(authedAd).toBeTruthy();
    expect(authedAd.contactPhone).toBe('01000000999');
    expect(authedAd.contactVisible).toBe(true);
  });

  it('T9 — seekers: guest sees phone null, registered sees it', async () => {
    const created = await req('POST', '/jobs/seekers', customer, {
      name: 'باحث اختبار TC',
      specialization: 'كهرباء',
      area: 'صفط زريق',
      phone: '01000000003',
      note: 'اختبار إخفاء الرقم',
    });
    expect([200, 201]).toContain(created.status);
    const seekerId = (created.body as any).id as string;
    expect(seekerId).toBeTruthy();
    const guestList = await req('GET', '/jobs/seekers?specialization=كهرباء');
    expect(guestList.status).toBe(200);
    const guestRow = (guestList.body as any[]).find(
      (s: any) => s.id === seekerId,
    );
    expect(guestRow).toBeTruthy();
    expect(guestRow.phone).toBeNull();
    expect(guestRow.phoneVisible).toBe(false);
    const authedList = await req(
      'GET',
      '/jobs/seekers?specialization=كهرباء',
      customer,
    );
    expect(authedList.status).toBe(200);
    const authedRow = (authedList.body as any[]).find(
      (s: any) => s.id === seekerId,
    );
    expect(authedRow).toBeTruthy();
    expect(authedRow.phone).toBe('01000000003');
    expect(authedRow.phoneVisible).toBe(true);
    const del = await req('DELETE', `/jobs/seekers/${seekerId}`, customer);
    expect(del.status).toBe(200);
  });

  it('T10 — estate listing fee REMOVED (Ahmed 2026-12-09 «شيلها من الكود»): fee path gone, no payee details leak anywhere', async () => {
    // The literal path is gone: a guest hits GET /ads/:id's auth guard
    // (401 — no fee is disclosed publicly anymore); an authed caller
    // gets 404 (no ad with that id, no fee endpoint). The two-segment
    // payee path matches no route at all (404 for everyone).
    const pub = await req('GET', '/ads/estate-listing-fee');
    expect(pub.status).toBe(401);
    const authedFee = await req('GET', '/ads/estate-listing-fee', owner);
    expect(authedFee.status).toBe(404);
    const guestPayee = await req('GET', '/ads/estate-listing-fee/payee');
    expect(guestPayee.status).toBe(404);
    const authedPayee = await req(
      'GET',
      '/ads/estate-listing-fee/payee',
      owner,
    );
    expect(authedPayee.status).toBe(404);
  });
});
