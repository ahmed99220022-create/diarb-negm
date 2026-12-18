// Guest/customer round 1 (2026-12-12) — empty-items order gate.
// An order with no items is a prescription (Rx) order and must only be
// accepted by a pharmacy. Before the fix, a customer could create a
// zero-total item-less order at a restaurant (201, verified on the
// isolated test env), polluting the vendor panel/notifications.
const BASE = process.env.API_BASE || 'http://localhost:3000';
jest.setTimeout(30000);

// Typed view of the JSON this spec reads over HTTP. parseApiBody
// validates every field the spec relies on (present fields must
// have the declared type; a mismatch fails the test loudly
// instead of flowing through as `any`), and returns the payload
// itself so array/object shape assertions stay honest.
interface ApiRow {
  [key: string]: unknown;
  categoryId?: string;
  id?: string;
  message?: string | string[];
  slug?: string;
  status?: string;
}
interface ApiBody extends Array<ApiRow>, ApiRow {
  token?: string;
  code?: string;
}
const API_FIELD_KINDS: Record<string, string[]> = {
  message: ['message'],
  string: ['categoryId', 'code', 'id', 'slug', 'status', 'token'],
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
function rowsOf(value: unknown): ApiRow[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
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
  const body: unknown = await res.json().catch(() => ({}));
  return { status: res.status, body: parseApiBody(body) };
}

let seq = 0;
async function freshCustomer() {
  const phone = `010${String(Date.now()).slice(-7)}${seq++ % 10}`;
  const reg = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: 'عميل روشتة اختبار جولة',
  });
  expect(reg.status).toBe(201);
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: reg.body.code,
  });
  expect([200, 201]).toContain(v.status);
  return v.body.token as string;
}

describe('guest-r1: empty-items (Rx) orders are pharmacies-only', () => {
  it('empty order at a restaurant is 400; at a pharmacy it still works', async () => {
    const token = await freshCustomer();
    const cats = await req('GET', '/categories');
    const slugOf = new Map(rowsOf(cats.body).map((c) => [c.id, c.slug]));
    const vendors = await req('GET', '/vendors');
    const restaurant = rowsOf(vendors.body).find(
      (v) => slugOf.get(v.categoryId) === 'restaurants',
    );
    const pharmacy = rowsOf(vendors.body).find(
      (v) => slugOf.get(v.categoryId) === 'pharmacies',
    );
    expect(restaurant).toBeTruthy();
    expect(pharmacy).toBeTruthy();

    const bad = await req('POST', '/orders', token, {
      vendorId: restaurant?.id,
      items: [],
      deliveryType: 'delivery',
      place: 'ديرب نجم',
      notes: 'روشتة مرفوعة: test.jpg',
    });
    expect(bad.status).toBe(400);
    expect(String(bad.body.message)).toContain('روشتة');

    const ok = await req('POST', '/orders', token, {
      vendorId: pharmacy?.id,
      items: [],
      deliveryType: 'delivery',
      place: 'ديرب نجم',
      notes: 'روشتة مرفوعة: test.jpg',
    });
    expect([200, 201]).toContain(ok.status);
    expect(ok.body.id).toBeTruthy();
  });
});
