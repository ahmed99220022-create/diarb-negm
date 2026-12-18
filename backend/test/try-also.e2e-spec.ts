// «جرّب كمان» — اقتراحات من سجل الطلبات الحقيقية (مقترح better-features
// فكرة 6). Real HTTP ضد $API_BASE (افتراضي http://localhost:3000) —
// الخادم لازم يكون شغال بـ DB مزروعة (SEED=true)، زي reviews و
// receipt-antifraud. كل اختبار يعمل عملاءه وطلباته بنفسه، فآمن يشتغل
// جنب باقي سويتات e2e على نفس الـ DB.
//
// القواعد المغطاة:
//   1. «طلبته قبل كده» يعكس طلبات حقيقية للعميل الحالي عند نفس التاجر
//      (ومش اللي في السلة حاليًا).
//   2. «اللي اشتروا ده اشتروا كمان» يعكس أزواجًا حقيقية اتطلبت مع بعض
//      (المرساة: سلة العميل + اللي طلبها قبل كده).
//   3. عميل جديد (بلا طلبات) وسلة فاضية -> رد فاضي 200 من غير خطأ.
//   4. مفيش تسرّب بيانات عميل تاني: الرد مفيهوش اسم/موبايل/هوية أي
//      عميل غير الحالي — عدّاد تجميعي بس.
//   5. 401 من غير توكن، 400 من غير vendorId، 404 لتاجر مش موجود،
//      و404 (مش 500) لـ vendorId مش uuid.
import { lettersOnlyName } from './letters-name';
jest.setTimeout(30000);

const BASE = process.env.API_BASE || 'http://localhost:3000';

async function get(path: string) {
  const res = await fetch(BASE + path);
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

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
  if (!pw)
    throw new Error('SEED_DEFAULT_PASSWORD env var is required (R35 D-40)');
  return pw;
}

let phoneSeq = 0;
async function freshCustomer(tag: string) {
  const phone = `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
  const fullName = lettersOnlyName(`TryAlso ${tag} customer ألف`);
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName,
  });
  expect(status).toBe(201);
  expect(body.code).toBeTruthy();
  expect(body.id).toBeTruthy();
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: body.code,
  });
  expect([200, 201]).toContain(v.status);
  expect(v.body.token).toBeTruthy();
  return {
    id: body.id as string,
    token: v.body.token as string,
    phone,
    fullName,
  };
}

async function seedLogin(phone: string, password: string): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password,
  });
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  return body.token as string;
}
const vendorToken = () => seedLogin('01000000001', seedPassword());

async function seededRestaurant() {
  const vendors = await get('/vendors');
  expect(vendors.status).toBe(200);
  const vendor = (vendors.body as any[]).find((v) =>
    (v.nameAr as string).includes('دار الضيافة'),
  );
  expect(vendor).toBeTruthy();
  const prods = await get(`/vendors/${vendor.id}/products`);
  expect(prods.status).toBe(200);
  // أعلى 4 منتجات مخزونًا (تشغيلات متكررة تستهلك المخزون — نعيد تعبئته
  // عشان السويت يفضل قابل لإعادة التشغيل على نفس الـ DB).
  const products = [...(prods.body as any[])]
    .filter((p) => p.isAvailable !== false && (p.stock ?? 0) > 0)
    .sort((a, b) => Number(b.stock ?? 0) - Number(a.stock ?? 0))
    .slice(0, 4);
  expect(products.length).toBeGreaterThanOrEqual(4);
  const vTok = await vendorToken();
  for (const p of products) {
    const restock = await req('PATCH', `/products/${p.id}`, vTok, {
      stock: 100,
    });
    expect([200, 201]).toContain(restock.status);
  }
  return { vendor, products };
}

async function makeOrder(
  token: string,
  vendorId: string,
  productIds: string[],
) {
  const { status, body } = await req('POST', '/orders', token, {
    vendorId,
    items: productIds.map((productId) => ({ productId, quantity: 1 })),
    deliveryType: 'delivery',
    paymentMethod: 'cash_on_delivery',
    place: 'ديرب نجم',
  });
  expect([200, 201]).toContain(status);
  expect(body.id).toBeTruthy();
  return body;
}

describe('try-also — «جرّب كمان» (better-features فكرة 6)', () => {
  let vendorId: string;
  let p1: string;
  let p2: string;
  let p3: string;
  let p4: string;
  let custA: { id: string; token: string; phone: string; fullName: string };
  let custB: { id: string; token: string; phone: string; fullName: string };
  let custNew: { id: string; token: string; phone: string; fullName: string };

  beforeAll(async () => {
    const { vendor, products } = await seededRestaurant();
    vendorId = vendor.id as string;
    [p1, p2, p3, p4] = products.map((p) => p.id as string);
    custA = await freshCustomer('A');
    custB = await freshCustomer('B');
    custNew = await freshCustomer('New');
    // سجل طلبات حقيقي عند نفس التاجر:
    //   A: [P1, P2] ثم [P2, P4]
    //   B: [P1, P3]  (عميل تاني — سلوكه يغذي «اشتروا كمان» بس، من غير كشف هويته)
    await makeOrder(custA.token, vendorId, [p1, p2]);
    await makeOrder(custA.token, vendorId, [p2, p4]);
    await makeOrder(custB.token, vendorId, [p1, p3]);
  });

  it('«طلبته قبل كده» يعكس طلبات العميل الحقيقية (ومش اللي في السلة)', async () => {
    const { status, body } = await req(
      'GET',
      `/try-also?vendorId=${vendorId}&cart=${p1}`,
      custA.token,
    );
    expect(status).toBe(200);
    expect(body.vendorId).toBe(vendorId);
    const prevIds = (body.previouslyOrdered as any[]).map((p) => p.id).sort();
    expect(prevIds).toEqual([p2, p4].sort());
    // اللي في السلة (P1) لا يظهر — رغم إن العميل طلبه قبل كده.
    expect(prevIds).not.toContain(p1);
    // ملخص المنتج كامل (اسم + سعر) من غير أي بيانات عميل.
    for (const p of body.previouslyOrdered as any[]) {
      expect(typeof p.nameAr).toBe('string');
      expect(typeof p.price).toBe('number');
      expect(p.userId).toBeUndefined();
    }
  });

  it('«اللي اشتروا ده اشتروا كمان» يعكس أزواجًا حقيقية (P3 مع P1)', async () => {
    const { status, body } = await req(
      'GET',
      `/try-also?vendorId=${vendorId}&cart=${p1}`,
      custA.token,
    );
    expect(status).toBe(200);
    const together = body.boughtTogether as any[];
    const p3row = together.find((p) => p.id === p3);
    // P3 اتطلب مع P1 في طلب حقيقي (طلب B) — يظهر بعدّاد تجميعي.
    expect(p3row).toBeTruthy();
    expect(p3row.timesBoughtTogether).toBeGreaterThanOrEqual(1);
    // لا تكرار مع «طلبته قبل كده» ولا مع السلة.
    const ids = together.map((p) => p.id);
    expect(ids).not.toContain(p1);
    expect(ids).not.toContain(p2);
    expect(ids).not.toContain(p4);
  });

  it('عميل جديد بلا طلبات وسلة فاضية -> رد فاضي 200 من غير خطأ', async () => {
    const { status, body } = await req(
      'GET',
      `/try-also?vendorId=${vendorId}`,
      custNew.token,
    );
    expect(status).toBe(200);
    expect(body.previouslyOrdered).toEqual([]);
    expect(body.boughtTogether).toEqual([]);
  });

  it('مفيش تسرّب بيانات عميل تاني في الرد', async () => {
    const { status, body } = await req(
      'GET',
      `/try-also?vendorId=${vendorId}&cart=${p1}`,
      custA.token,
    );
    expect(status).toBe(200);
    const raw = JSON.stringify(body);
    // اسم وموبايل العميل التاني (B) لا يظهران أبدًا — ولا أي userId.
    expect(raw).not.toContain(custB.phone);
    expect(raw).not.toContain(custB.fullName);
    expect(raw).not.toContain(custB.id);
    expect(raw).not.toContain('userId');
  });

  it('401 من غير توكن، 400 من غير vendorId', async () => {
    const noTok = await req('GET', `/try-also?vendorId=${vendorId}`);
    expect(noTok.status).toBe(401);
    const noVendor = await req('GET', '/try-also', custA.token);
    expect(noVendor.status).toBe(400);
  });

  it('404 لتاجر مش موجود، و404 (مش 500) لـ vendorId مش uuid', async () => {
    const unknown = await req(
      'GET',
      '/try-also?vendorId=00000000-0000-0000-0000-000000000000',
      custA.token,
    );
    expect(unknown.status).toBe(404);
    const bad = await req('GET', '/try-also?vendorId=not-a-uuid', custA.token);
    expect(bad.status).toBe(404);
  });
});
