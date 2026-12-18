// بوابات الأقسام (fix-category-gates، تدقيق 2026-12-11):
// 1) القسم المعطّل كان بيختفي من الرئيسية بس — البحث والرابط
//    المباشر والطلب/الحجز وانضمام تاجر كانوا شغالين.
// 2) createBooking بلا بوابة «قسم بلا دفع» + slug القسم المحظور
//    كان قابلًا للتغيير بيد المالك.
// 3) GET /resources وfollowups العامة كانت بتسرب موارد أنشطة غير
//    معتمدة وحالة متابعات مريض بالاسم للضيف.
// Real HTTP against $API_BASE on a FRESH seed (SEED=true);
// OWNER_PASSWORD + SEED_DEFAULT_PASSWORD env. Every category this
// suite disables is re-enabled in a finally/afterAll.

interface ApiBody {
  followUpCount: unknown;
  id: string | number;
  isActive: boolean;
  patient: ApiBodyPatient;
  status: string;
  token: string;
  [key: string]: unknown;
}
interface Vendor {
  followUpCount: unknown;
  id: string | number;
  kind: string;
  nameAr: string;
  slug: string;
  vendorId: string | number;
}
interface ApiBodyPatient {
  followUpsUsed: number;
  hasPriorConsultation: boolean;
}
function asArray(value: ApiBody): Vendor[];
function asArray<Item>(value: Item[]): Item[];
function asArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('expected an array response');
  return value as unknown[];
}
const BASE = process.env.API_BASE || 'http://localhost:3000';
jest.setTimeout(60000);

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

async function loginAs(phone: string): Promise<string> {
  const pw = process.env.SEED_DEFAULT_PASSWORD;
  if (!pw) throw new Error('SEED_DEFAULT_PASSWORD env var is required');
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password: pw,
  });
  expect([200, 201]).toContain(status);
  return body.token;
}

function futureDate(days: number): string {
  const d = new Date(Date.now() + days * 86400000);
  return d.toISOString().slice(0, 10);
}

describe('fix-category-gates (disabled / no-payment / public resources)', () => {
  let owner: string;
  let customer: string;
  let courier: string;
  let vendorOwner: string; // مطعم الشيف
  let fieldOwner: string;
  let cats!: ApiBody;
  const catBySlug = (slug: string) => {
    const c = asArray(cats).find((x) => x.slug === slug)!;
    expect(c).toBeTruthy();
    return c;
  };
  const setCategoryActive = async (slug: string, isActive: boolean) => {
    const r = await req('PATCH', `/categories/${catBySlug(slug).id}`, owner, {
      isActive,
    });
    expect([200, 201]).toContain(r.status);
    expect(r.body.isActive).toBe(isActive);
  };

  beforeAll(async () => {
    const ownerPw = process.env.OWNER_PASSWORD;
    if (!ownerPw) throw new Error('OWNER_PASSWORD env var is required');
    const o = await req('POST', '/auth/login', undefined, {
      phone: '01000000000',
      password: ownerPw,
    });
    expect([200, 201]).toContain(o.status);
    owner = o.body.token;
    customer = await loginAs('01000000003');
    courier = await loginAs('01000000004');
    vendorOwner = await loginAs('01000000001');
    fieldOwner = await loginAs('01000000006');
    const c = await req('GET', '/categories');
    expect(c.status).toBe(200);
    cats = c.body;
  });

  afterAll(async () => {
    // Safety net: no seed category stays disabled for a later suite.
    for (const slug of [
      'restaurants',
      'sports',
      'home-services',
      'fashion',
      'doctors',
    ]) {
      await req('PATCH', `/categories/${catBySlug(slug).id}`, owner, {
        isActive: true,
      });
    }
  });

  it('disabled category: search + direct link + products hidden, order + join refused', async () => {
    const vendors = await req(
      'GET',
      '/vendors?q=' + encodeURIComponent('مطعم الشيف'),
    );
    const restaurant = asArray(vendors.body).find((v) =>
      v.nameAr.includes('مطعم الشيف'),
    )!;
    expect(restaurant).toBeTruthy();
    const products = await req('GET', `/products?vendorId=${restaurant.id}`);
    expect(asArray(products.body).length).toBeGreaterThan(0);
    const product = asArray(products.body)[0];

    await setCategoryActive('restaurants', false);
    try {
      // بحث الضيف والعميل المسجل لا يجد النشاط.
      for (const token of [undefined, customer]) {
        const search = await req(
          'GET',
          '/vendors?q=' + encodeURIComponent('مطعم الشيف'),
          token,
        );
        expect(asArray(search.body).some((v) => v.id === restaurant.id)).toBe(
          false,
        );
        const list = await req(
          'GET',
          `/vendors?categoryId=${catBySlug('restaurants').id}`,
          token,
        );
        expect(asArray(list.body).some((v) => v.id === restaurant.id)).toBe(
          false,
        );
      }
      // الرابط المباشر 404 للعامة، وصاحب النشاط والمالك يشوفوه.
      expect((await req('GET', `/vendors/${restaurant.id}`)).status).toBe(404);
      expect(
        (await req('GET', `/vendors/${restaurant.id}`, customer)).status,
      ).toBe(404);
      expect(
        (await req('GET', `/vendors/${restaurant.id}`, vendorOwner)).status,
      ).toBe(200);
      expect(
        (await req('GET', `/vendors/${restaurant.id}`, owner)).status,
      ).toBe(200);
      // المنتجات مخفية قائمةً ورابطًا مباشرًا.
      expect(
        (await req('GET', `/products?vendorId=${restaurant.id}`)).body,
      ).toEqual([]);
      expect((await req('GET', `/products/${product.id}`)).status).toBe(404);
      expect(
        (await req('GET', `/products/${product.id}`, vendorOwner)).status,
      ).toBe(200);
      // الطلب مرفوض خادميًا.
      const order = await req('POST', '/orders', customer, {
        vendorId: restaurant.id,
        items: [{ productId: product.id, quantity: 1 }],
        deliveryType: 'pickup',
        paymentMethod: 'cash_on_delivery',
        place: 'ديرب نجم',
      });
      expect(order.status).toBe(400);
      expect(JSON.stringify(order.body)).toContain('معطّل');
      // انضمام تاجر جديد مرفوض، وإنشاء المالك المباشر برضه.
      const join = await req('POST', '/vendors', customer, {
        nameAr: 'نشاط بوابة معطلة ' + Date.now(),
        categoryId: catBySlug('restaurants').id,
        area: 'وسط البلد',
        lat: 30.751545,
        lng: 31.457491,
      });
      expect(join.status).toBe(400);
      expect(JSON.stringify(join.body)).toContain('معطّل');
      const me = await req('GET', '/auth/me', customer);
      const byOwner = await req('POST', '/vendors/owner', owner, {
        nameAr: 'نشاط مالك بوابة معطلة ' + Date.now(),
        categoryId: catBySlug('restaurants').id,
        ownerId: me.body.id,
        area: 'وسط البلد',
        lat: 30.751545,
        lng: 31.457491,
      });
      expect(byOwner.status).toBe(400);
    } finally {
      await setCategoryActive('restaurants', true);
    }
    // بعد التفعيل يرجع ظاهرًا.
    expect((await req('GET', `/vendors/${restaurant.id}`)).status).toBe(200);
  });

  it('disabled category: resource booking + resource list/direct + create resource refused', async () => {
    const fields = await req('GET', '/resources?type=field');
    const field = asArray(fields.body).find(
      (r) => r.nameAr === 'ملعب النجوم الخماسي',
    )!;
    expect(field).toBeTruthy();

    await setCategoryActive('sports', false);
    try {
      const booking = await req('POST', '/bookings', customer, {
        resourceId: field.id,
        date: futureDate(14),
        startTime: '10:00',
        hoursCount: 1,
        paymentMethod: 'instapay',
      });
      expect(booking.status).toBe(400);
      expect(JSON.stringify(booking.body)).toContain('معطّل');
      const list = await req('GET', '/resources?type=field');
      expect(asArray(list.body).some((r) => r.id === field.id)).toBe(false);
      expect((await req('GET', `/resources/${field.id}`)).status).toBe(404);
      expect(
        (await req('GET', `/resources/${field.id}`, fieldOwner)).status,
      ).toBe(200);
      expect(
        (
          await req(
            'GET',
            `/resources/${field.id}/availability?date=${futureDate(14)}`,
          )
        ).status,
      ).toBe(404);
      const create = await req(
        'POST',
        `/resources/vendor/${field.vendorId}`,
        fieldOwner,
        {
          categoryId: catBySlug('sports').id,
          type: 'field',
          nameAr: 'ملعب بوابة معطلة',
          pricePerUnit: 100,
          workingHours: { from: '08:00', to: '23:00', slotMinutes: 60 },
        },
      );
      expect(create.status).toBe(400);
    } finally {
      await setCategoryActive('sports', true);
    }
  });

  it('disabled category: service booking refused', async () => {
    // نشاط صيانة منازل بذري + منتج خدمة (حجز خدمة بلا مورد).
    const vendors = await req(
      'GET',
      `/vendors?categoryId=${catBySlug('home-services').id}`,
    );
    expect(asArray(vendors.body).length).toBeGreaterThan(0);
    let vendor!: Vendor;
    let service!: Vendor;
    for (const v of asArray(vendors.body)) {
      const ps = await req('GET', `/products?vendorId=${v.id}`);
      const svc = asArray(ps.body).find((p) => p.kind === 'service')!;
      if (svc) {
        vendor = v;
        service = svc;
        break;
      }
    }
    expect(vendor).toBeTruthy();
    expect(service).toBeTruthy();

    await setCategoryActive('home-services', false);
    try {
      const booking = await req('POST', '/bookings/service', customer, {
        vendorId: vendor.id,
        productId: service.id,
        date: futureDate(14),
        timeSlot: 'morning',
        paymentMethod: 'instapay',
      });
      expect(booking.status).toBe(400);
      expect(JSON.stringify(booking.body)).toContain('معطّل');
    } finally {
      await setCategoryActive('home-services', true);
    }
  });

  it('approval into a disabled category is refused until re-enabled', async () => {
    const join = await req('POST', '/vendors', customer, {
      nameAr: 'نشاط اعتماد بوابة ' + Date.now(),
      categoryId: catBySlug('fashion').id,
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
    });
    expect([200, 201]).toContain(join.status);
    const pendingId = join.body.id;
    await setCategoryActive('fashion', false);
    try {
      const approve = await req(
        'POST',
        `/vendors/${pendingId}/approve`,
        owner,
        {},
      );
      expect(approve.status).toBe(400);
      expect(JSON.stringify(approve.body)).toContain('معطّل');
      const status = await req('PATCH', `/vendors/${pendingId}/status`, owner, {
        status: 'approved',
      });
      expect(status.status).toBe(400);
    } finally {
      await setCategoryActive('fashion', true);
    }
    const approve = await req(
      'POST',
      `/vendors/${pendingId}/approve`,
      owner,
      {},
    );
    expect([200, 201]).toContain(approve.status);
  });

  it('protected slug: no-payment category slug cannot change, nor be taken over', async () => {
    const estate = catBySlug('real-estate');
    const rename = await req('PATCH', `/categories/${estate.id}`, owner, {
      slug: 'estate-x',
    });
    expect(rename.status).toBe(400);
    expect(JSON.stringify(rename.body)).toContain('ثابت');
    // الاسم العربي نفسه قابل للتعديل (وإرجاعه).
    const name = await req('PATCH', `/categories/${estate.id}`, owner, {
      nameAr: estate.nameAr,
    });
    expect([200, 201]).toContain(name.status);

    const custom = await req('POST', '/categories', owner, {
      nameAr: 'قسم بوابة اختبار ' + Date.now(),
      slug: 'gate-test-' + Date.now(),
    });
    expect([200, 201]).toContain(custom.status);
    const takeover = await req(
      'PATCH',
      `/categories/${custom.body.id}`,
      owner,
      { slug: 'jobs' },
    );
    expect(takeover.status).toBe(400);
    const ordinary = await req(
      'PATCH',
      `/categories/${custom.body.id}`,
      owner,
      {
        slug: 'gate-test-renamed-' + Date.now(),
      },
    );
    expect([200, 201]).toContain(ordinary.status);
    await req('DELETE', `/categories/${custom.body.id}`, owner);
  });

  it('no-payment category: existing resource cannot take a paid booking', async () => {
    // مورد ملعب حقيقي على نشاط رياضي، ثم المالك ينقل النشاط للعقارات
    // (قسم بلا دفع) — الحجز المدفوع لازم يترفض رغم وجود المورد.
    const me = await req('GET', '/auth/me', fieldOwner);
    const vendor = await req('POST', '/vendors/owner', owner, {
      nameAr: 'ملعب بوابة بلا دفع ' + Date.now(),
      categoryId: catBySlug('sports').id,
      ownerId: me.body.id,
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
      paymentDetails: {
        instapay: 'gate-field@instapay',
        instapayName: 'ملعب بوابة',
      },
    });
    expect([200, 201]).toContain(vendor.status);
    const resource = await req(
      'POST',
      `/resources/vendor/${vendor.body.id}`,
      owner,
      {
        categoryId: catBySlug('sports').id,
        type: 'field',
        nameAr: 'ملعب بوابة بلا دفع',
        pricePerUnit: 100,
        workingHours: { from: '08:00', to: '23:00', slotMinutes: 60 },
      },
    );
    expect([200, 201]).toContain(resource.status);

    const move = await req('PATCH', `/vendors/${vendor.body.id}`, owner, {
      categoryId: catBySlug('real-estate').id,
    });
    expect([200, 201]).toContain(move.status);

    const booking = await req('POST', '/bookings', customer, {
      resourceId: resource.body.id,
      date: futureDate(15),
      startTime: '10:00',
      hoursCount: 1,
      paymentMethod: 'instapay',
    });
    expect(booking.status).toBe(400);
    expect(JSON.stringify(booking.body)).toContain('بلا دفع');
  });

  it('public resources: unapproved vendor resources leak to nobody but owner/admin', async () => {
    const join = await req('POST', '/vendors', customer, {
      nameAr: 'عيادة بوابة غير معتمدة ' + Date.now(),
      categoryId: catBySlug('doctors').id,
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
    });
    expect([200, 201]).toContain(join.status);
    expect(join.body.status).toBe('pending');
    const resource = await req(
      'POST',
      `/resources/vendor/${join.body.id}`,
      owner,
      {
        categoryId: catBySlug('doctors').id,
        type: 'doctor',
        nameAr: 'طبيب بوابة غير معتمد',
        pricePerUnit: 100,
        workingHours: { from: '09:00', to: '17:00', slotMinutes: 60 },
      },
    );
    expect([200, 201]).toContain(resource.status);
    const rid = resource.body.id;

    // ضيف وعميل غريب: لا قائمة ولا مباشر ولا متابعات ولا توفر.
    expect(
      (await req('GET', `/resources?vendorId=${join.body.id}`)).body,
    ).toEqual([]);
    expect(
      (await req('GET', `/resources?vendorId=${join.body.id}`, courier)).body,
    ).toEqual([]);
    const all = await req('GET', '/resources?type=doctor');
    expect(asArray(all.body).some((r) => r.id === rid)).toBe(false);
    expect((await req('GET', `/resources/${rid}`)).status).toBe(404);
    expect((await req('GET', `/resources/${rid}/followups`)).status).toBe(404);
    expect(
      (await req('GET', `/resources/${rid}/availability?date=${futureDate(3)}`))
        .status,
    ).toBe(404);
    // صاحب النشاط والمالك يشوفوا مواردهم.
    const own = await req(
      'GET',
      `/resources?vendorId=${join.body.id}`,
      customer,
    );
    expect(asArray(own.body).some((r) => r.id === rid)).toBe(true);
    const adm = await req('GET', `/resources?vendorId=${join.body.id}`, owner);
    expect(asArray(adm.body).some((r) => r.id === rid)).toBe(true);
    expect((await req('GET', `/resources/${rid}`, customer)).status).toBe(200);
  });

  it('followups: patient state only for the booking account / patient / owner / admin', async () => {
    const doctors = await req('GET', '/resources?type=doctor');
    const doc = asArray(doctors.body).find(
      (r) => r.nameAr === 'د. أحمد — أطفال',
    )!;
    expect(doc).toBeTruthy();
    const patientName = 'مريض بوابة متابعات اختبار';
    const q = `patientName=${encodeURIComponent(patientName)}`;

    // ضيف وحساب غريب: الإعدادات بس، بلا حالة مريض.
    for (const token of [undefined, courier]) {
      const r = await req('GET', `/resources/${doc.id}/followups?${q}`, token);
      expect(r.status).toBe(200);
      expect(r.body.patient).toBeNull();
      expect(r.body.followUpCount).toBe(doc.followUpCount);
    }

    // العميل يحجز كشفًا للمريض ده — بعدها حسابه بس يقرأ الحالة.
    const booking = await req('POST', '/bookings', customer, {
      resourceId: doc.id,
      date: futureDate(16),
      startTime: '10:00',
      paymentMethod: 'instapay',
      visitReason: 'new',
      patientName,
    });
    expect([200, 201]).toContain(booking.status);

    const mine = await req(
      'GET',
      `/resources/${doc.id}/followups?${q}`,
      customer,
    );
    expect(mine.status).toBe(200);
    expect(mine.body.patient).toBeTruthy();
    expect(mine.body.patient.hasPriorConsultation).toBe(true);
    expect(mine.body.patient.followUpsUsed).toBe(0);

    const stranger = await req(
      'GET',
      `/resources/${doc.id}/followups?${q}`,
      courier,
    );
    expect(stranger.body.patient).toBeNull();
    const guest = await req('GET', `/resources/${doc.id}/followups?${q}`);
    expect(guest.body.patient).toBeNull();
    const adm = await req('GET', `/resources/${doc.id}/followups?${q}`, owner);
    expect(adm.body.patient).toBeTruthy();

    await req('POST', `/bookings/${booking.body.id}/cancel`, customer, {});
  });
});
