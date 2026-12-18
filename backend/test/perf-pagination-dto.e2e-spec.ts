// PERF-PAGINATION-DTO (2026-12-12) — ترقيم صفحات قوائم الكتالوج
// (أنشطة/منتجات/موارد) + DTO نحيف: صورة المنتج الافتراضية SVG
// والروشتة base64 خارج ردود القوائم، والصورة الخاصة تُجلب مفردة
// بنفس حارس قراءة الطلب (الغريب 403).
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
  const text = await res.text();
  let body: any = {};
  try {
    body = JSON.parse(text);
  } catch {
    /* نص خام */
  }
  return { status: res.status, body, bytes: Buffer.byteLength(text) };
}
const get = (path: string, token?: string) => req('GET', path, token);

let phoneSeq = 0;
async function freshCustomer() {
  const phone = `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: 'PAGDTO test user عام',
  });
  expect(status).toBe(201);
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: body.code,
  });
  expect([200, 201]).toContain(v.status);
  return { id: body.id as string, phone, token: v.body.token as string };
}

describe('PERF-PAGINATION-DTO — صفحات + DTO نحيف', () => {
  it('المنتجات: صفحتان منفصلتان بلا تداخل، والسقف يُقصّ', async () => {
    const p1 = await get('/products?limit=5&offset=0');
    const p2 = await get('/products?limit=5&offset=5');
    expect(p1.status).toBe(200);
    expect(p1.body).toHaveLength(5);
    expect(p2.body).toHaveLength(5);
    const ids1 = new Set(p1.body.map((x: any) => x.id));
    for (const x of p2.body) expect(ids1.has(x.id)).toBe(false);
    const capped = await get('/products?limit=99999');
    expect(capped.body.length).toBeLessThanOrEqual(500);
    const byPage = await get('/products?limit=5&page=2');
    expect(byPage.body.map((x: any) => x.id)).toEqual(
      p2.body.map((x: any) => x.id),
    );
  });

  it('الأنشطة والموارد والإعلانات والأخبار تقبل limit/offset', async () => {
    for (const path of [
      '/vendors?limit=3&offset=0',
      '/resources?limit=2&offset=0',
      '/ads/active?limit=2&offset=0',
      '/news?limit=2&offset=0',
    ]) {
      const r = await get(path);
      expect(r.status).toBe(200);
      expect(Array.isArray(r.body)).toBe(true);
      expect(r.body.length).toBeLessThanOrEqual(3);
    }
  });

  it('صورة المنتج الافتراضية SVG لا تسافر في القائمة', async () => {
    const r = await get('/products?limit=500');
    expect(r.status).toBe(200);
    for (const p of r.body) {
      expect(String(p.imageUrl ?? '')).not.toContain(
        'diarb-negm-default-product',
      );
      if (p.imageIsDefault) expect(p.imageUrl).toBeNull();
    }
  });

  it('الروشتة base64 خارج قائمة الطلبات وتُجلب مفردة للمخوّل بس', async () => {
    const cats = await get('/categories');
    const pharmCat = cats.body.find((c: any) => c.slug === 'pharmacies');
    expect(pharmCat).toBeTruthy();
    const vendors = await get(`/vendors?categoryId=${pharmCat.id}&limit=5`);
    expect(vendors.body.length).toBeGreaterThan(0);
    const pharmacy = vendors.body[0];
    const cust = await freshCustomer();
    const stranger = await freshCustomer();
    const rx = `data:image/jpeg;base64,${'A'.repeat(60000)}`;
    const created = await req('POST', '/orders', cust.token, {
      vendorId: pharmacy.id,
      items: [],
      rxImageDataUrl: rx,
      place: 'ديرب نجم',
      notes: 'روشتة اختبار ترقيم الصفحات',
    });
    expect([200, 201]).toContain(created.status);
    const orderId = created.body.id;
    expect(orderId).toBeTruthy();

    const mine = await get('/orders/mine?limit=50', cust.token);
    expect(mine.status).toBe(200);
    const row = mine.body.find((o: any) => o.id === orderId);
    expect(row).toBeTruthy();
    expect(row.hasRxImage).toBe(true);
    expect(row.rxImageDataUrl ?? null).toBeNull();
    expect(mine.bytes).toBeLessThan(60000);

    const img = await get(
      `/orders/${orderId}/private-image?kind=rx`,
      cust.token,
    );
    expect(img.status).toBe(200);
    expect(img.body.image).toBe(rx);

    const denied = await get(
      `/orders/${orderId}/private-image?kind=rx`,
      stranger.token,
    );
    expect(denied.status).toBe(403);
    const anon = await get(`/orders/${orderId}/private-image?kind=rx`);
    expect(anon.status).toBe(401);
  });
});
