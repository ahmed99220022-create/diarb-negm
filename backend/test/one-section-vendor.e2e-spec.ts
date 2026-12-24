// قسم واحد لكل تاجر (أحمد 2026-12-09) + نموذج الإيراد عند الاعتماد — قبول e2e.
// Real HTTP against $API_BASE (default http://localhost:3000), like
// three-changes.e2e-spec.ts: the local API must be running with a
// seeded DB (SEED=true). OWNER_PASSWORD + SEED_DEFAULT_PASSWORD env.
//
// Rules covered:
//   T1  approve with categoryIds (2 sections) -> 400; vendor stays
//       pending, no sibling row created
//   T2  approve single section + revenueModel 'subscription' +
//       amountMonthly -> approved, one row, subscription terms stored
//   T3  approve 'commission' + amountMonthly -> 400
//   T4  approve cars vendor with revenueModel 'both' -> 200
//       (Ahmed 2026-12-09: model open for every section)
//   T5  product in another section -> 400; own section -> 201
//   T6  moving a product to another section (PATCH) -> 400
//   T7  bookable resource in another section -> 400
//   T8  sponsored campaign targeting another section -> 400;
//       own section -> 201 (listings stay exempt — see gate comment)
//   T9  grant sell in 2 sections -> 400; 1 section -> 200
// Typed view of the JSON bodies this suite reads over HTTP: each
// field it touches, in the shape it is used as. The index
// signature keeps untouched fields as plain JSON values.
interface ApiRow {
  [key: string]:
    string | number | boolean | null | ApiRow | ApiRow[] | string[];
  body: string;
  categoryIds: string[];
  code: string;
  commissionPercent: string;
  e2e: string;
  id: string;
  message: string;
  nameAr: string;
  revenueModel: string;
  setTimeout: string;
  slug: string;
  status: string;
  subscription: ApiRow;
  token: string;
  ts: string;
  vendor: ApiRow;
  vendorIds: string[];
}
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
  const body = (await res.json().catch(() => ({}))) as ApiRow;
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
  return body.token;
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
  return body.token;
}

describe('one section per vendor (Ahmed 2026-12-09)', () => {
  let customer: string;
  let owner: string;
  let customerId: string;
  const cats: Record<string, string> = {};
  let restVendor: ApiRow;
  let restProduct: ApiRow;
  const createdAdIds: string[] = [];

  beforeAll(async () => {
    customer = await loginAs('01000000003');
    owner = await ownerToken();
    const me = await req('GET', '/auth/me', customer);
    expect(me.status).toBe(200);
    customerId = me.body.id;
    expect(customerId).toBeTruthy();
    const catsRes = await req('GET', '/categories', customer);
    expect(catsRes.status).toBe(200);
    for (const c of catsRes.body as unknown as ApiRow[]) cats[c.slug] = c.id;
    for (const s of [
      'restaurants',
      'cars',
      'real-estate',
      'fashion',
      'sports',
    ]) {
      expect(cats[s]).toBeTruthy();
    }
  });

  afterAll(async () => {
    for (const id of createdAdIds) {
      await req('DELETE', `/ads/${id}`, owner);
    }
  });

  async function createPendingVendor(nameAr: string, catSlug: string) {
    const { status, body } = await req('POST', '/vendors', customer, {
      nameAr,
      categoryId: cats[catSlug],
      phone: '01000000003',
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
    });
    expect([200, 201]).toContain(status);
    expect(body.id).toBeTruthy();
    // الحالة الافتراضية للطلب الجديد: pending — بانتظار موافقة المالك.
    expect(body.status).toBe('pending');
    return body;
  }

  // «ادفع الاشتراك الأول قبل النشر» (أحمد 2026-12-09): تاجر
  // الاختبار ده معتمَد باشتراك ولم يدفع بعد — المالك يسمح له بالنشر
  // الأول عشان اختبارات القسم الواحد تختبر القسم مش البوابة.
  async function allowFirstListing(vendorId: string) {
    const res = await req(
      'POST',
      `/subscriptions/vendor/${vendorId}/grant-trial`,
      owner,
      { days: 365 },
    );
    expect([200, 201]).toContain(res.status);
  }

  it('T1 — approve with categoryIds (2 sections) -> 400; vendor stays pending, no sibling', async () => {
    const v = await createPendingVendor(
      'مطعم القسم الواحد — اختبار 1',
      'restaurants',
    );
    const res = await req('POST', `/vendors/${v.id}/approve`, owner, {
      categoryId: cats['restaurants'],
      categoryIds: [cats['restaurants'], cats['cars']],
      revenueModel: 'subscription',
      amountMonthly: 500,
      commissionPercent: 0,
    });
    expect(res.status).toBe(400);
    expect(String(res.body.message || '')).toContain('قسم واحد');
    const after = await req('GET', `/vendors/${v.id}`, owner);
    expect(after.body.status).toBe('pending');
    // لا صف أخ: مفيش تاجر تاني بنفس الاسم في قسم السيارات.
    const list = await req('GET', '/vendors', owner);
    expect(list.status).toBe(200);
    const twins = (list.body as unknown as ApiRow[]).filter(
      (x: ApiRow) => x.nameAr === 'مطعم القسم الواحد — اختبار 1',
    );
    expect(twins.length).toBe(1);
  });

  it('T2 — approve single section + subscription terms -> approved with terms', async () => {
    const v = await createPendingVendor(
      'مطعم القسم الواحد — اختبار 2',
      'restaurants',
    );
    const res = await req('POST', `/vendors/${v.id}/approve`, owner, {
      categoryId: cats['restaurants'],
      revenueModel: 'subscription',
      amountMonthly: 500,
      commissionPercent: 0,
    });
    expect([200, 201]).toContain(res.status);
    expect(res.body.vendor.status).toBe('approved');
    expect(res.body.vendor.revenueModel).toBe('subscription');
    expect(res.body.subscription).toBeTruthy();
    restVendor = res.body.vendor;
    await allowFirstListing(restVendor.id);
  });

  it('T3 — approve commission-only + amountMonthly -> 400', async () => {
    const v = await createPendingVendor(
      'مطعم القسم الواحد — اختبار 3',
      'restaurants',
    );
    const res = await req('POST', `/vendors/${v.id}/approve`, owner, {
      categoryId: cats['restaurants'],
      revenueModel: 'commission',
      amountMonthly: 500,
      commissionPercent: 5,
    });
    expect(res.status).toBe(400);
  });

  it('T4 — approve cars vendor with revenue model both -> 200 (model open for every section, Ahmed 2026-12-09)', async () => {
    const v = await createPendingVendor('ورشة القسم الواحد — اختبار 4', 'cars');
    const res = await req('POST', `/vendors/${v.id}/approve`, owner, {
      categoryId: cats['cars'],
      revenueModel: 'both',
      amountMonthly: 400,
      commissionPercent: 5,
    });
    expect([200, 201]).toContain(res.status);
    expect(res.body.vendor.revenueModel).toBe('both');
    expect(Number(res.body.vendor.commissionPercent)).toBe(5);
    expect(res.body.subscription).toBeTruthy();
  });

  it('T5 — product in another section -> 400; own section -> 201', async () => {
    const wrong = await req(
      'POST',
      `/vendors/${restVendor.id}/products`,
      customer,
      {
        description: 'وصف منتج اختبار',
        nameAr: 'منتج في قسم غلط',
        categoryId: cats['cars'],
        price: 50,
        stock: 10,
        kind: 'product',
      },
    );
    expect(wrong.status).toBe(400);
    const right = await req(
      'POST',
      `/vendors/${restVendor.id}/products`,
      customer,
      {
        description: 'وصف منتج اختبار',
        nameAr: 'منتج في قسمه',
        categoryId: cats['restaurants'],
        price: 50,
        stock: 10,
        kind: 'product',
      },
    );
    expect([200, 201]).toContain(right.status);
    restProduct = right.body;
  });

  it('T6 — moving a product to another section -> 400', async () => {
    const res = await req('PATCH', `/products/${restProduct.id}`, customer, {
      categoryId: cats['cars'],
    });
    expect(res.status).toBe(400);
  });

  it('T7 — bookable resource in another section -> 400', async () => {
    const res = await req(
      'POST',
      `/resources/vendor/${restVendor.id}`,
      customer,
      {
        categoryId: cats['cars'],
        type: 'table',
        nameAr: 'طاولة في قسم غلط',
        pricePerUnit: 0,
        workingHours: { from: '10:00', to: '22:00', slotMinutes: 60 },
      },
    );
    expect(res.status).toBe(400);
  });

  it('T8 — sponsored campaign targeting another section -> 400; own section -> 201', async () => {
    const wrong = await req('POST', '/ads', customer, {
      vendorId: restVendor.id,
      package: 'monthly',
      titleAr: 'حملة في قسم غلط',
      price: 200,
      paidAmount: 200,
      receiptNumber: 'OS-T8-WRONG-1',
      paymentMethod: 'instapay',
      targetSectionId: cats['cars'],
    });
    expect(wrong.status).toBe(400);
    const right = await req('POST', '/ads', customer, {
      vendorId: restVendor.id,
      package: 'monthly',
      titleAr: 'حملة في قسمه',
      price: 200,
      paidAmount: 200,
      receiptNumber: 'OS-T8-RIGHT-1',
      paymentMethod: 'instapay',
      targetSectionId: cats['restaurants'],
    });
    expect([200, 201]).toContain(right.status);
    createdAdIds.push(right.body.id);
  });

  it('T9 — grant sell in 2 sections -> 400; 1 section -> 200', async () => {
    // Fresh user with NO existing activity: the seed customer already
    // owns vendors in other sections, so a fashion grant to him is
    // itself a second section and rightly refused.
    const phone = `010${String(Date.now()).slice(-8)}`;
    const reg = await req('POST', '/auth/register', undefined, {
      phone,
      password: seedPassword(),
      fullName: 'بائع قسم واحد اختبار عام',
    });
    expect(reg.status).toBe(201);
    const ver = await req('POST', '/auth/verify-phone', undefined, {
      phone,
      code: reg.body.code,
    });
    expect([200, 201]).toContain(ver.status);
    const me = await req('GET', '/auth/me', ver.body.token);
    const freshId = me.body.id;
    expect(freshId).toBeTruthy();
    const two = await req('POST', `/admin/users/${freshId}/grant`, owner, {
      kind: 'sell',
      categoryIds: [cats['fashion'], cats['sports']],
    });
    expect(two.status).toBe(400);
    const one = await req('POST', `/admin/users/${freshId}/grant`, owner, {
      kind: 'sell',
      categoryId: cats['fashion'],
    });
    if (![200, 201].includes(one.status))
      throw new Error(
        `grant one section failed ${one.status}: ${JSON.stringify(one.body)}`,
      );
    expect(one.body.vendorIds.length).toBe(1);
    expect(one.body.categoryIds.length).toBe(1);
  });
});
