// Part-B D5 — «مراجعة رفض الإيصالات» must list BOOKING receipt
// decisions too, not only order receipts.
//
// Root cause: receiptRejectReview (GET /orders/receipt-reject-review)
// counted only audit rows order.receipt_confirmed /
// order.receipt_rejected. A real booking-receipt rejection writes
// booking.receipt_rejected, so the owner review list stayed empty
// even after a genuine rejection (live check 2026-12-09 04:36 +03:
// vendor rejected receipt 004 for booking BK-MXFGARLT-8JOZ, the
// section still showed no recorded decisions).
//
// The fix counts booking.* decisions as well, mapping each booking
// row to its vendor through vendorIdForBooking. The G5 flag rule is
// unchanged (≥ 5 decisions and reject rate > 2× platform median);
// a vendor with fewer decisions still appears in the list,
// unflagged — the section is a decisions list, not a flagged-only
// list.
jest.setTimeout(30000);

const BASE = process.env.API_BASE || 'http://localhost:3000';

// Typed view of the JSON this spec reads over HTTP. parseApiBody
// validates every field the spec relies on (present fields must
// have the declared type; a mismatch fails the test loudly
// instead of flowing through as `any`), and returns the payload
// itself so array/object shape assertions stay honest.
interface ApiRow {
  [key: string]: unknown;
  decisions?: number;
  flagged?: boolean;
  id?: string;
  nameAr?: string;
  onlinePayableTotal?: number | string;
  paymentStatus?: string;
  rejected?: number;
  status?: string;
  stock?: number;
  totalPrice?: number | string;
  vendorId?: string | null;
  vendors?: ApiRow[];
}
interface ApiBody extends Array<ApiRow>, ApiRow {
  token?: string;
  code?: string;
}
const API_FIELD_KINDS: Record<string, string[]> = {
  boolean: ['flagged'],
  number: ['decisions', 'rejected', 'stock'],
  numeric: ['onlinePayableTotal', 'totalPrice'],
  rows: ['vendors'],
  string: [
    'code',
    'id',
    'nameAr',
    'paymentStatus',
    'status',
    'token',
    'vendorId',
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
          // vendorId is nullable only on the top-level auth user shape
          // (login/register: no vendor yet); nested rows must carry it.
          if (
            typeof value !== 'string' &&
            !(value === null && top && name === 'vendorId')
          )
            throw bad('string');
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

function mustRow(row: ApiRow | undefined, label: string): ApiRow {
  if (!row) throw new Error(`expected API row not found: ${label}`);
  return row;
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
  expect(body.token).toBeTruthy();
  return body.token as string;
}

async function loginAs(phone: string): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password: seedPassword(),
  });
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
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

async function seededRestaurant() {
  const vendors = await get('/vendors');
  expect(vendors.status).toBe(200);
  const vendor = rowsOf(vendors.body).find((v) =>
    (v.nameAr ?? '').includes('الشيف'),
  );
  expect(vendor).toBeTruthy();
  const prods = await get(`/vendors/${vendor?.id}/products`);
  expect(prods.status).toBe(200);
  const product = [...rowsOf(prods.body)].sort(
    (a, b) =>
      Number(b.stockAvailable ?? b.stock ?? 0) -
      Number(a.stockAvailable ?? a.stock ?? 0),
  )[0];
  expect(product).toBeTruthy();
  const vTok = await vendorToken();
  const restock = await req('PATCH', `/products/${product?.id}`, vTok, {
    stock: 100,
  });
  expect([200, 201]).toContain(restock.status);
  return { vendor, product };
}

let receiptSeq = 0;
const receiptNo = () => `PB-${Date.now()}-${receiptSeq++}`;

describe('Part-B D5 — receipt reject review lists booking decisions', () => {
  let owner: string;
  let customer: { id: string; token: string; phone: string };
  let field: ApiRow;
  let fieldOwner: string;

  beforeAll(async () => {
    owner = await ownerToken();
    customer = await freshCustomer();
    fieldOwner = await loginAs('01000000006');
    const r = await get('/resources?type=field', customer.token);
    expect(r.status).toBe(200);
    field = mustRow(
      rowsOf(r.body).find((x) => x.nameAr === 'ملعب أكاديمية المستقبل'),
      'seeded field resource',
    );
    expect(field).toBeTruthy();
  });

  async function reviewRowFor(vendorId: string) {
    const r = await get('/orders/receipt-reject-review', owner);
    expect(r.status).toBe(200);
    const row = (r.body.vendors ?? []).find((v) => v.vendorId === vendorId);
    return { review: r.body, row };
  }

  it('a rejected booking receipt appears in the owner review list', async () => {
    const b = await req('POST', '/bookings', customer.token, {
      resourceId: field.id,
      paymentMethod: 'instapay',
      date: '2027-05-10',
      startTime: '17:00',
      hoursCount: 1,
    });
    expect([200, 201]).toContain(b.status);
    expect(b.body.id).toBeTruthy();
    const total = Number(b.body.totalPrice);
    expect(total).toBe(100);
    const sub = await req(
      'POST',
      `/bookings/${b.body.id}/receipt`,
      customer.token,
      {
        method: 'instapay',
        receiptNumber: receiptNo(),
        amount: total,
      },
    );
    expect([200, 201]).toContain(sub.status);
    expect(sub.body.paymentStatus).toBe('receipt_submitted');
    const rej = await req(
      'POST',
      `/bookings/${b.body.id}/reject-receipt`,
      fieldOwner,
      {
        reason: 'صورة الإيصال مش واضحة',
        reasonCode: 'unclear',
      },
    );
    expect([200, 201]).toContain(rej.status);
    const { row } = await reviewRowFor(field.vendorId ?? '');
    expect(row).toBeTruthy();
    expect(row?.decisions).toBeGreaterThanOrEqual(1);
    expect(row?.rejected).toBeGreaterThanOrEqual(1);
    // A single decision never trips the G5 flag (needs ≥ 5 decisions).
    expect(row?.flagged).toBe(false);
    await req('POST', `/bookings/${b.body.id}/cancel`, customer.token, {});
  });

  it('an order receipt rejection still appears (regression)', async () => {
    const { vendor, product } = await seededRestaurant();
    const o = await req('POST', '/orders', customer.token, {
      vendorId: vendor?.id,
      items: [{ productId: product?.id, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'instapay',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(o.status);
    const sub = await req(
      'POST',
      `/orders/${o.body.id}/receipt`,
      customer.token,
      {
        method: 'instapay',
        receiptNumber: receiptNo(),
        amount: Number(o.body.onlinePayableTotal),
      },
    );
    expect([200, 201]).toContain(sub.status);
    const vTok = await vendorToken();
    const rej = await req('POST', `/orders/${o.body.id}/reject-receipt`, vTok, {
      reason: 'صورة الإيصال مش واضحة',
      reasonCode: 'unclear',
    });
    expect([200, 201]).toContain(rej.status);
    const { row } = await reviewRowFor(vendor?.id ?? '');
    expect(row).toBeTruthy();
    expect(row?.decisions).toBeGreaterThanOrEqual(1);
    expect(row?.rejected).toBeGreaterThanOrEqual(1);
    await req('POST', `/orders/${o.body.id}/cancel`, customer.token, {});
  });
});
