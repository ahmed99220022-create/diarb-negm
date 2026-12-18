// سباق آخر قطعة (مرحلة أ-2 + دمج أ) — e2e على API+PG حقيقيين:
// طلبان متزامنان على مخزون محدود = 1: واحد بس ينجح، التاني 400،
// والمخزون يقف عند صفر ولا يصير سالبًا (قفل pessimistic_write على
// صف المنتج). والمفتوحة بمخزون صفر: الطلبان ينجحان ولا تنقص.
const BASE = process.env.API_BASE || 'http://localhost:3000';

// Typed view of the JSON this spec reads over HTTP. parseApiBody
// validates every field the spec relies on (present fields must
// have the declared type; a mismatch fails the test loudly
// instead of flowing through as `any`), and returns the payload
// itself so array/object shape assertions stay honest.
interface ApiRow {
  [key: string]: unknown;
  addressId?: string;
  categoryId?: string;
  id?: string;
  nameAr?: string;
  quantityType?: string | null;
  status?: string;
  stock?: number;
}
interface ApiBody extends Array<ApiRow>, ApiRow {
  token?: string;
  code?: string;
}
const API_FIELD_KINDS: Record<string, string[]> = {
  nullableString: ['quantityType'],
  number: ['stock'],
  record: ['all'],
  string: [
    'addressId',
    'categoryId',
    'code',
    'id',
    'nameAr',
    'status',
    'token',
  ],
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
const get = (path: string, token?: string) => req('GET', path, token);

function ownerPassword(): string {
  const pw = process.env.OWNER_PASSWORD;
  if (!pw) throw new Error('OWNER_PASSWORD env var is required');
  return pw;
}
function seedPassword(): string {
  const pw = process.env.SEED_DEFAULT_PASSWORD;
  if (!pw) throw new Error('SEED_DEFAULT_PASSWORD env var is required');
  return pw;
}
async function login(phone: string, password: string): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password,
  });
  expect([200, 201]).toContain(status);
  return body.token as string;
}
let phoneSeq = 0;
async function freshCustomer() {
  const phone = `011${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: 'عميل سباق آخر قطعة',
  });
  expect(status).toBe(201);
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: body.code,
  });
  expect([200, 201]).toContain(v.status);
  const addr = await req('POST', '/addresses', v.body.token, {
    label: 'البيت',
    city: 'ديرب نجم',
    area: 'ديرب نجم',
    street: 'شارع السباق 1',
    phone,
    isDefault: true,
  });
  expect([200, 201]).toContain(addr.status);
  return { token: v.body.token as string, addressId: addr.body.id as string };
}

describe('phasea last-item race — آخر قطعة والمفتوحة', () => {
  let vendorToken: string;
  let vendorId: string;
  let categoryId: string;
  let limitedProd!: ApiBody;
  let openProd!: ApiBody;

  beforeAll(async () => {
    const adminToken = await login('01000000000', ownerPassword());
    vendorToken = await login('01000000001', seedPassword());
    const { body: vendors } = await get('/vendors');
    const rest = rowsOf(vendors).find((v) =>
      (v.nameAr ?? '').includes('الشيف'),
    );
    expect(rest).toBeTruthy();
    vendorId = rest?.id ?? '';
    categoryId = rest?.categoryId ?? '';
    const allow = await req(
      'POST',
      `/subscriptions/vendor/${vendorId}/grant-trial`,
      adminToken,
      { days: 365 },
    );
    expect([200, 201]).toContain(allow.status);
    const stamp = Date.now().toString().slice(-8);
    const mk = async (nameAr: string, extra: Record<string, unknown>) => {
      const r = await req(
        'POST',
        `/vendors/${vendorId}/products`,
        vendorToken,
        {
          description: 'وصف منتج اختبار',
          nameAr,
          categoryId,
          price: 50,
          unit: 'piece',
          ...extra,
        },
      );
      expect([200, 201]).toContain(r.status);
      return r.body;
    };
    limitedProd = await mk(`آخر قطعة ${stamp}`, {
      stock: 1,
      quantityType: 'limited',
    });
    openProd = await mk(`مفتوحة بلا مخزون ${stamp}`, {
      stock: 0,
      quantityType: 'open',
    });
    expect(limitedProd.quantityType).toBe('limited');
    expect(openProd.quantityType).toBe('open');
  }, 120000);

  async function stockOf(productId: string): Promise<number> {
    const { body: prods } = await get(
      `/vendors/${vendorId}/products`,
      vendorToken,
    );
    const p = rowsOf(prods).find((x) => x.id === productId);
    expect(p).toBeTruthy();
    return Number(p?.stock);
  }
  const order = (c: { token: string; addressId: string }, productId: string) =>
    req('POST', '/orders', c.token, {
      vendorId,
      items: [{ productId, quantity: 1 }],
      addressId: c.addressId,
      deliveryType: 'delivery',
      paymentMethod: 'cash_on_delivery',
      place: 'ديرب نجم',
      useWalletCredit: false,
    });

  test('طلبان متزامنان على آخر قطعة: واحد ينجح وواحد 400 والمخزون صفر', async () => {
    const [c1, c2] = [await freshCustomer(), await freshCustomer()];
    const results = await Promise.all([
      order(c1, limitedProd.id ?? ''),
      order(c2, limitedProd.id ?? ''),
    ]);
    const ok = results.filter((r) => [200, 201].includes(r.status));
    const bad = results.filter((r) => r.status === 400);
    expect(ok).toHaveLength(1);
    expect(bad).toHaveLength(1);
    expect(await stockOf(limitedProd.id ?? '')).toBe(0);
  }, 60000);

  test('مفتوحة بمخزون صفر: طلبان متزامنان ينجحان والمخزون لا ينقص', async () => {
    const [c1, c2] = [await freshCustomer(), await freshCustomer()];
    const results = await Promise.all([
      order(c1, openProd.id ?? ''),
      order(c2, openProd.id ?? ''),
    ]);
    for (const r of results) expect([200, 201]).toContain(r.status);
    expect(await stockOf(openProd.id ?? '')).toBe(0);
  }, 60000);
});
