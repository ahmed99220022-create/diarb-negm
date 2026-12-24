// Part-B D4 — server contract the ticket↔order links rely on: a
// ticket created with an order number (DN-…) stores the order id and
// the list/detail payloads carry the orderNumber back, so the
// frontend can render the DN- link (w4MapTicket refCode) and resolve
// the ticket for an order (w4TicketForOrder).
jest.setTimeout(30000);

const BASE = process.env.API_BASE || 'http://localhost:3000';

// Typed view of the JSON this spec reads over HTTP. parseApiBody
// validates every field the spec relies on (present fields must
// have the declared type; a mismatch fails the test loudly
// instead of flowing through as `any`), and returns the payload
// itself so array/object shape assertions stay honest.
interface ApiRow {
  [key: string]: unknown;
  id?: string;
  nameAr?: string;
  orderId?: string | null;
  orderNumber?: string;
  status?: string;
  stock?: number;
}
interface ApiBody extends Array<ApiRow>, ApiRow {
  token?: string;
  code?: string;
}
const API_FIELD_KINDS: Record<string, string[]> = {
  nullableString: ['orderId'],
  number: ['stock'],
  string: ['code', 'id', 'nameAr', 'orderNumber', 'status', 'token'],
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

async function get(path: string, token?: string) {
  return req('GET', path, token);
}

function seedPassword(): string {
  const pw = process.env.SEED_DEFAULT_PASSWORD;
  if (!pw) throw new Error('SEED_DEFAULT_PASSWORD env var is required');
  return pw;
}

async function ownerToken(): Promise<string> {
  const ownerPassword = process.env.OWNER_PASSWORD;
  if (!ownerPassword) throw new Error('OWNER_PASSWORD env var is required');
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone: '01000000000',
    password: ownerPassword,
  });
  expect([200, 201]).toContain(status);
  return body.token as string;
}

async function loginAs(phone: string): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password: seedPassword(),
  });
  expect([200, 201]).toContain(status);
  return body.token as string;
}

let phoneSeq = 0;
async function freshCustomer() {
  const phone = `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: 'عميل اختبار ديرب نجم',
  });
  expect(status).toBe(201);
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: body.code,
  });
  expect([200, 201]).toContain(v.status);
  return { id: body.id as string, token: v.body.token as string, phone };
}

const vendorToken = () => loginAs('01000000001');

describe('Part-B D4 — ticket created by order number carries it back', () => {
  let owner: string;
  let customer: { id: string; token: string; phone: string };

  beforeAll(async () => {
    owner = await ownerToken();
    customer = await freshCustomer();
  });

  it('a ticket linked by DN- number returns orderId + orderNumber in list and detail', async () => {
    const vendors = await get('/vendors');
    expect(vendors.status).toBe(200);
    const vendor = rowsOf(vendors.body).find((v) =>
      (v.nameAr ?? '').includes('الشيف'),
    );
    expect(vendor).toBeTruthy();
    const prods = await get(`/vendors/${vendor?.id}/products`);
    const product = [...rowsOf(prods.body)].sort(
      (a, b) =>
        Number(b.stockAvailable ?? b.stock ?? 0) -
        Number(a.stockAvailable ?? a.stock ?? 0),
    )[0];
    const vTok = await vendorToken();
    await req('PATCH', `/products/${product?.id}`, vTok, { stock: 100 });
    const o = await req('POST', '/orders', customer.token, {
      vendorId: vendor?.id,
      items: [{ productId: product?.id, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'instapay',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(o.status);
    const orderNumber = o.body.orderNumber as string;
    expect(orderNumber).toMatch(/^DN-/);
    const t = await req('POST', '/tickets', customer.token, {
      type: 'order',
      category: 'complaint',
      orderNumber,
      subject: 'مشكلة في الطلب',
      description: 'تفاصيل المشكلة',
    });
    expect([200, 201]).toContain(t.status);
    expect(t.body.orderId).toBe(o.body.id);
    const list = await get('/tickets', owner);
    expect(list.status).toBe(200);
    const row = (rowsOf(list.body) || []).find((x) => x.id === t.body.id);
    expect(row).toBeTruthy();
    expect(row?.orderId).toBe(o.body.id);
    expect(row?.orderNumber).toBe(orderNumber);
    const detail = await get(`/tickets/${t.body.id}`, owner);
    expect(detail.status).toBe(200);
    expect(detail.body.orderId).toBe(o.body.id);
    expect(detail.body.orderNumber).toBe(orderNumber);
    await req('POST', `/orders/${o.body.id}/cancel`, customer.token, {});
  });
});
