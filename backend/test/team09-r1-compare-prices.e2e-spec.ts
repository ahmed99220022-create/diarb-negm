// team09-r1 sections 1-6 audit (2026-12-12, main 03a8caa):
// GET /products/compare 500'd on EVERY call — the category-gates
// EXISTS compared categories.id (uuid) to vendors."categoryId"
// (varchar) with no cast: "operator does not exist: uuid =
// character varying". Fixed with c.id::text (same cast admin/people
// already use). Real HTTP against $API_BASE on a fresh seed.
const BASE = process.env.API_BASE || 'http://localhost:3000';
jest.setTimeout(60000);

// Typed view of the JSON this spec reads over HTTP. parseApiBody
// validates every field the spec relies on (present fields must
// have the declared type; a mismatch fails the test loudly
// instead of flowing through as `any`), and returns the payload
// itself so array/object shape assertions stay honest.
interface ApiRow {
  [key: string]: unknown;
  id?: string;
  price?: number | string;
  productId?: string;
  status?: string;
  vendorId?: string;
  vendorName?: string;
}
interface ApiBody extends Array<ApiRow>, ApiRow {
  token?: string;
  code?: string;
}
const API_FIELD_KINDS: Record<string, string[]> = {
  numeric: ['price'],
  string: ['id', 'productId', 'status', 'vendorId', 'vendorName'],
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

describe('team09-r1 — product price comparison (mobiles/fashion/…)', () => {
  it('compare returns seeded same-name products cheapest-first, never 500', async () => {
    const res = await fetch(
      BASE +
        '/products/compare?nameAr=' +
        encodeURIComponent('سماعات بلوتوث لاسلكية'),
    );
    expect(res.status).toBe(200);
    const body = parseApiBody(await res.json());
    expect(Array.isArray(body)).toBe(true);
    expect(body.length).toBeGreaterThanOrEqual(2);
    const prices = body.map((r) => Number(r.price));
    expect(prices).toEqual([...prices].sort((a, b) => a - b));
    for (const row of body) {
      expect(row.productId).toBeTruthy();
      expect(row.vendorId).toBeTruthy();
      expect(row.vendorName).toBeTruthy();
    }
  });

  it('compare with no match is 200 [] and empty name is 400, not 500', async () => {
    const none = await fetch(
      BASE +
        '/products/compare?nameAr=' +
        encodeURIComponent('منتج-غير-موجود-أبدًا-ت09'),
    );
    expect(none.status).toBe(200);
    expect(parseApiBody(await none.json())).toEqual([]);
    const empty = await fetch(BASE + '/products/compare');
    expect(empty.status).toBe(400);
  });
});
