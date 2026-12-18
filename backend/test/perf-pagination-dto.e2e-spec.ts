// PERF-PAGINATION-DTO (2026-12-12) — ترقيم صفحات قوائم الكتالوج
// (أنشطة/منتجات/موارد) + DTO نحيف: صورة المنتج الافتراضية SVG
// والروشتة base64 خارج ردود القوائم، والصورة الخاصة تُجلب مفردة
// بنفس حارس قراءة الطلب (الغريب 403).
const BASE = process.env.API_BASE || 'http://localhost:3000';

// Typed view of the JSON this spec reads over HTTP. parseApiBody
// validates every field the spec relies on (present fields must
// have the declared type; a mismatch fails the test loudly
// instead of flowing through as `any`), and returns the payload
// itself so array/object shape assertions stay honest.
interface ApiRow {
  [key: string]: unknown;
  hasRxImage?: boolean;
  id?: string;
  image?: string;
  imageIsDefault?: boolean;
  imageUrl?: string | null;
  rxImageDataUrl?: string | null;
  slug?: string;
  status?: string;
}
interface ApiBody extends Array<ApiRow>, ApiRow {
  token?: string;
  code?: string;
}
const API_FIELD_KINDS: Record<string, string[]> = {
  boolean: ['hasRxImage', 'imageIsDefault'],
  nullableString: ['imageUrl', 'rxImageDataUrl'],
  string: ['code', 'id', 'image', 'slug', 'status', 'token'],
};
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function checkApiRecord(record: Record<string, unknown>, top: boolean): void {
  for (const [kind, names] of Object.entries(API_FIELD_KINDS)) {
    for (const name of names) {
      if (!top && (name === 'token' || name === 'code')) continue;
      const value = record[name];
      if (value === undefined || kind === 'unknown') continue;
      const bad = (want: string): TypeError =>
        new TypeError(`API field ${name}: expected ${want}`);
      switch (kind) {
        case 'string':
          if (typeof value !== 'string') throw bad('string');
          break;
        case 'nullableString':
          if (value !== null && typeof value !== 'string')
            throw bad('string | null');
          break;
        case 'number':
          if (typeof value !== 'number') throw bad('number');
          break;
        case 'numeric':
          if (typeof value !== 'number' && typeof value !== 'string')
            throw bad('number | string');
          break;
        case 'nullableNumeric':
          if (
            value !== null &&
            typeof value !== 'number' &&
            typeof value !== 'string'
          )
            throw bad('number | string | null');
          break;
        case 'nullableNumber':
          if (value !== null && typeof value !== 'number')
            throw bad('number | null');
          break;
        case 'boolean':
          if (typeof value !== 'boolean') throw bad('boolean');
          break;
        case 'message':
          if (
            typeof value !== 'string' &&
            !(Array.isArray(value) && value.every((v) => typeof v === 'string'))
          )
            throw bad('string | string[]');
          break;
        case 'strings':
          if (
            !Array.isArray(value) ||
            !value.every((v) => typeof v === 'string')
          )
            throw bad('string[]');
          break;
        case 'rows':
          if (!Array.isArray(value)) throw bad('array');
          for (const row of value) {
            if (!isRecord(row)) throw bad('array of objects');
            checkApiRecord(row, false);
          }
          break;
        case 'record':
          if (value !== null) {
            if (!isRecord(value)) throw bad('object | null');
            checkApiRecord(value, false);
          }
          break;
        case 'sections':
          if (!isRecord(value)) throw bad('object');
          for (const v of Object.values(value))
            if (typeof v !== 'number') throw bad('Record<string, number>');
          break;
      }
    }
  }
}
function parseApiBody(value: unknown): ApiBody {
  if (Array.isArray(value)) {
    for (const row of value) {
      if (!isRecord(row)) throw new TypeError('API list row: expected object');
      checkApiRecord(row, false);
    }
    return value as ApiBody;
  }
  if (isRecord(value)) {
    checkApiRecord(value, true);
    return value as ApiBody;
  }
  return parseApiBody({});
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
  const text = await res.text();
  let body: unknown = {};
  try {
    body = JSON.parse(text);
  } catch {
    /* نص خام */
  }
  return {
    status: res.status,
    body: parseApiBody(body),
    bytes: Buffer.byteLength(text),
  };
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
    const ids1 = new Set(p1.body.map((x) => x.id));
    for (const x of p2.body) expect(ids1.has(x.id)).toBe(false);
    const capped = await get('/products?limit=99999');
    expect(capped.body.length).toBeLessThanOrEqual(500);
    const byPage = await get('/products?limit=5&page=2');
    expect(byPage.body.map((x) => x.id)).toEqual(p2.body.map((x) => x.id));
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
    const pharmCat = cats.body.find((c) => c.slug === 'pharmacies');
    expect(pharmCat).toBeTruthy();
    const vendors = await get(`/vendors?categoryId=${pharmCat?.id}&limit=5`);
    expect(vendors.body.length).toBeGreaterThan(0);
    const pharmacy = vendors.body[0];
    const cust = await freshCustomer();
    const stranger = await freshCustomer();
    const rx = `data:image/jpeg;base64,${'A'.repeat(60000)}`;
    const created = await req('POST', '/orders', cust.token, {
      vendorId: pharmacy?.id,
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
    const row = mine.body.find((o) => o.id === orderId);
    expect(row).toBeTruthy();
    expect(row?.hasRxImage).toBe(true);
    expect(row?.rxImageDataUrl ?? null).toBeNull();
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
