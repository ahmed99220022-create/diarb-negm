// قاعدة أحمد 2026-12-11 19:36 +03 — الإعلانان المجانيان:
// عميل جديد ينشر عقار + سيارة مستعملة من غير تفعيل تاجر، التالتة
// تتمنع خادميًا مع شرح خطوات طلب التاجر، إشعار الرد يوصل للمعلن،
// بعد تفعيل التاجر يكمل بلا حد، عميل آخر عدّاده مستقل، وفئات خارج
// النطاق لا تتأثر. العدّاد مشترك بين الفئتين (مرتين إجمالًا).
// Typed view of the JSON bodies this suite reads over HTTP: each
// field it touches, in the shape it is used as. The index
// signature keeps untouched fields as plain JSON values.
interface ApiRow {
  [key: string]:
    string | number | boolean | null | ApiRow | ApiRow[] | string[];
  body: string;
  bodyAr: string;
  code: string;
  error: string;
  id: string;
  message: string;
  phone: string;
  slug: string;
  status: string;
  titleAr: string;
  token: string;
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

async function login(phone: string, password: string): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password,
  });
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  return body.token;
}
async function ownerToken(): Promise<string> {
  const pw = process.env.OWNER_PASSWORD;
  if (!pw) throw new Error('OWNER_PASSWORD env var is required');
  return login('01000000000', pw);
}

let phoneSeq = 0;
async function freshCustomer() {
  const phone = `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: 'FREE اثنان test user عام',
  });
  expect(status).toBe(201);
  expect(body.code).toBeTruthy();
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: body.code,
  });
  expect([200, 201]).toContain(v.status);
  expect(v.body.token).toBeTruthy();
  return { id: body.id, phone, token: v.body.token };
}

const uniq = (b: string) => `${b} FREE2 ${Date.now()}-${phoneSeq++}`;

describe('Free listings two rule — estate + used car, then vendor request (Ahmed 2026-12-11)', () => {
  let admin: string;
  let estateCat: ApiRow;
  let carsCat: ApiRow;
  const createdAdIds: string[] = [];

  beforeAll(async () => {
    admin = await ownerToken();
    const cats = await get('/categories');
    expect(cats.status).toBe(200);
    estateCat = (cats.body as unknown as ApiRow[]).find(
      (c) => c.slug === 'real-estate',
    ) as ApiRow;
    carsCat = (cats.body as unknown as ApiRow[]).find(
      (c) => c.slug === 'cars',
    ) as ApiRow;
    expect(estateCat).toBeTruthy();
    expect(carsCat).toBeTruthy();
  });

  afterAll(async () => {
    for (const id of createdAdIds) {
      try {
        await req('DELETE', `/ads/${id}`, admin);
      } catch {
        /* best-effort */
      }
    }
  });

  async function postEstate(token: string, title: string) {
    return req('POST', '/ads', token, {
      package: 'weekly',
      titleAr: title,
      price: 0,
      kind: 'listing',
      itemPrice: 300000,
      targetSectionId: estateCat.id,
      adType: 'شقة للبيع',
      description: 'شقة اختبار قاعدة المرتين',
      contactPhone: '01012345678',
    });
  }
  async function postUsedCar(token: string, title: string) {
    return req('POST', '/ads', token, {
      package: 'weekly',
      titleAr: title,
      price: 0,
      kind: 'listing',
      itemPrice: 250000,
      targetSectionId: carsCat.id,
      adType: 'سيارات ومركبات',
      description: 'سيارة مستعملة اختبار قاعدة المرتين',
      contactPhone: '01012345678',
    });
  }

  it('FREE2-01: new customer publishes estate + used car free, third is blocked server-side with Arabic steps', async () => {
    const cust = await freshCustomer();
    const a1 = await postEstate(cust.token, uniq('شقة المرتين الأولى'));
    expect(a1.status).toBe(201);
    expect(a1.body.status).toBe('pending'); // مراجعة المالك كالمعتاد
    createdAdIds.push(a1.body.id);

    const a2 = await postUsedCar(cust.token, uniq('سيارة المرتين الثانية'));
    expect(a2.status).toBe(201);
    expect(a2.body.status).toBe('pending');
    createdAdIds.push(a2.body.id);

    // التالتة (عقار تاني) تتمنع خادميًا — العدّاد مشترك بين الفئتين.
    const a3 = await postEstate(cust.token, uniq('شقة التالتة الممنوعة'));
    expect(a3.status).toBe(403);
    expect(a3.body.error).toBe('FREE_LISTINGS_LIMIT');
    expect(String(a3.body.message)).toContain('خلصت مرتين النشر المجاني');
    expect(String(a3.body.message)).toContain('ابعت طلب إنك تكون تاجر');
    expect(String(a3.body.message)).toContain('إرسال الرسالة لمالك المنصة');
    expect(String(a3.body.message)).toContain('تتفعّل صلاحيات التاجر');

    // وسيارة مستعملة تالتة كمان تتمنع (مش مرتين لكل فئة).
    const a4 = await postUsedCar(cust.token, uniq('سيارة التالتة الممنوعة'));
    expect(a4.status).toBe(403);
    expect(a4.body.error).toBe('FREE_LISTINGS_LIMIT');

    // مراجعة المالك: اعتماد الأولى ينشرها ويوصل إشعار للمعلن العميل.
    const rev = await req('POST', `/ads/${a1.body.id}/review`, admin, {
      status: 'approved',
    });
    expect([200, 201]).toContain(rev.status);
    const active = await get('/ads/active');
    expect(
      (active.body as unknown as ApiRow[]).some((a) => a.id === a1.body.id),
    ).toBe(true);
    const notifs = await get('/notifications?limit=100', cust.token);
    expect(notifs.status).toBe(200);
    expect(
      (notifs.body as unknown as ApiRow[]).some((n) =>
        String(n.titleAr).includes('تمت الموافقة على إعلانك'),
      ),
    ).toBe(true);

    // إشعار الرد يوصل للمعلن العميل.
    const other = await freshCustomer();
    const reply = await req('POST', `/ads/${a1.body.id}/reply`, other.token, {
      message: 'مهتم بالشقة، هل لسه متاحة؟ FREE2',
    });
    expect([200, 201]).toContain(reply.status);
    const notifs2 = await get('/notifications?limit=100', cust.token);
    expect(
      (notifs2.body as unknown as ApiRow[]).some(
        (n) =>
          String(n.titleAr).includes('رد جديد على إعلانك') &&
          String(n.bodyAr).includes('مهتم بالشقة'),
      ),
    ).toBe(true);

    // الرد على إعلانك أنت مرفوض، والرد على غير المنشور مرفوض.
    const selfReply = await req(
      'POST',
      `/ads/${a1.body.id}/reply`,
      cust.token,
      { message: 'رد على نفسي' },
    );
    expect(selfReply.status).toBe(400);
    const pendingReply = await req(
      'POST',
      `/ads/${a2.body.id}/reply`,
      other.token,
      { message: 'لسه قيد المراجعة' },
    );
    expect(pendingReply.status).toBe(400);

    // بعد تفعيل التاجر (طلب + اعتماد صفر/صفر) يكمل نشر بلا حد المرتين.
    const vend = await req('POST', '/vendors', cust.token, {
      nameAr: uniq('نشاط عقارات المرتين'),
      categoryId: estateCat.id,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
    });
    expect([200, 201]).toContain(vend.status);
    const approve = await req(
      'POST',
      `/vendors/${vend.body.id}/approve`,
      admin,
      {
        ownerId: cust.id,
        amountMonthly: 0,
        commissionPercent: 0,
        categoryId: estateCat.id,
      },
    );
    expect([200, 201]).toContain(approve.status);
    const custTok2 = await login(cust.phone, 'TestPass2026!');
    const a5 = await postEstate(custTok2, uniq('شقة بعد تفعيل التاجر'));
    expect(a5.status).toBe(201);
    createdAdIds.push(a5.body.id);
    const a6 = await postUsedCar(custTok2, uniq('سيارة بعد تفعيل التاجر'));
    expect(a6.status).toBe(201);
    createdAdIds.push(a6.body.id);
  });

  it('FREE2-02: another customer has an independent counter; rejected ad frees its slot', async () => {
    const cust = await freshCustomer();
    const a1 = await postEstate(cust.token, uniq('شقة عميل مستقل'));
    expect(a1.status).toBe(201);
    createdAdIds.push(a1.body.id);
    const a2 = await postUsedCar(cust.token, uniq('سيارة عميل مستقل'));
    expect(a2.status).toBe(201);
    createdAdIds.push(a2.body.id);
    // رفض المالك للأولى يحرر مرة (الأقل إزعاجًا — موثّق).
    const rej = await req('POST', `/ads/${a1.body.id}/review`, admin, {
      status: 'rejected',
      note: 'بيانات ناقصة',
    });
    expect([200, 201]).toContain(rej.status);
    const a3 = await postEstate(cust.token, uniq('شقة بعد الرفض'));
    expect(a3.status).toBe(201);
    createdAdIds.push(a3.body.id);
    const a4 = await postEstate(cust.token, uniq('شقة فوق الحد بعد الرفض'));
    expect(a4.status).toBe(403);
    expect(a4.body.error).toBe('FREE_LISTINGS_LIMIT');
  });

  it('FREE2-03: categories outside scope are unaffected (paid classified + new car keep existing rules)', async () => {
    const cust = await freshCustomer();
    // استهلك المرتين الأول.
    const a1 = await postEstate(cust.token, uniq('شقة خارج النطاق ١'));
    expect(a1.status).toBe(201);
    createdAdIds.push(a1.body.id);
    const a2 = await postUsedCar(cust.token, uniq('سيارة خارج النطاق ٢'));
    expect(a2.status).toBe(201);
    createdAdIds.push(a2.body.id);
    // مبوبة مدفوعة D-05 (أثاث) لسه بتتنشر بالدفع كالمعتاد — مش ممنوعة بالمرتين.
    const paid = await req('POST', '/ads', cust.token, {
      package: 'monthly',
      titleAr: uniq('ثلاجة مبوبة مدفوعة'),
      price: 200,
      paidAmount: 200,
      receiptNumber: `FREE2-${Date.now()}`,
      paymentMethod: 'instapay',
      kind: 'listing',
      itemPrice: 8000,
      adType: 'أثاث مستعمل',
      description: 'ثلاجة بحالة جيدة',
      contactPhone: '01012345678',
    });
    expect(paid.status).toBe(201);
    createdAdIds.push(paid.body.id);
    // سيارة جديدة خارج نطاق المرتين ومش مجانية للمقيم — تحت
    // نشاط سيارات جديدة مفعَّل بس (classifieds-extra P1-2).
    const newCar = await req('POST', '/ads', cust.token, {
      package: 'weekly',
      titleAr: uniq('سيارة جديدة خارج النطاق'),
      price: 0,
      kind: 'listing',
      itemPrice: 900000,
      targetSectionId: carsCat.id,
      adType: 'سيارات جديدة',
      description: 'زيرو',
      contactPhone: '01012345678',
    });
    expect(newCar.status).toBe(403);
  });
});
