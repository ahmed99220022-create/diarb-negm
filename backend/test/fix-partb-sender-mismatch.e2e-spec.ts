// Part-B item 3 — sender-vs-customer name warning (WARNING ONLY).
//
// When the OCR-read sender name on a receipt does not fuzzy-match
// the customer's account name, the vendor (and owner) get a warning
// in the pending row + receipt details + notification — and the
// order/booking is NEVER rejected for the name alone: submission
// succeeds normally (paymentStatus receipt_submitted).
//
// Test sender «خالد سعيد» vs customer «عميل اختبار ديرب نجم»:
// tokens and initials (KS vs AADN) share nothing, so it mismatches.
// (The live receipt 005 sender «Ahmed Ali» would NOT warn against
// this customer name — the S4 initials-prefix rule treats AA as a
// prefix of AADN; see the unit spec.)
jest.setTimeout(30000);

const BASE = process.env.API_BASE || 'http://localhost:3000';

// Typed view of the JSON this spec reads over HTTP. parseApiBody
// validates every field the spec relies on (present fields must
// have the declared type; a mismatch fails the test loudly
// instead of flowing through as `any`), and returns the payload
// itself so array/object shape assertions stay honest.
interface ApiRow {
  [key: string]: unknown;
  bookingId?: string | null;
  id?: string;
  items?: ApiRow[];
  nameAr?: string;
  paymentStatus?: string;
  receiptStatus?: string | null;
  senderMismatch?: boolean;
  senderMismatchDetail?: string | null;
  status?: string;
  totalPrice?: number | string;
}
interface ApiBody extends Array<ApiRow>, ApiRow {
  token?: string;
  code?: string;
}
const API_FIELD_KINDS: Record<string, string[]> = {
  boolean: ['senderMismatch'],
  nullableString: ['bookingId', 'senderMismatchDetail'],
  numeric: ['totalPrice'],
  rows: ['items'],
  string: [
    'code',
    'id',
    'nameAr',
    'paymentStatus',
    'receiptStatus',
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
          // a fresh booking has receiptStatus null until a receipt
          // is submitted; nested receipt rows must carry a string.
          if (
            typeof value !== 'string' &&
            !(value === null && top && name === 'receiptStatus')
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

let receiptSeq = 0;
const receiptNo = () => `PS-${Date.now()}-${receiptSeq++}`;

describe('Part-B item 3 — sender name mismatch warns, never rejects', () => {
  let owner: string;
  let customer: { id: string; token: string; phone: string };
  let field: ApiRow;

  beforeAll(async () => {
    owner = await ownerToken();
    customer = await freshCustomer();
    const r = await get('/resources?type=field', customer.token);
    expect(r.status).toBe(200);
    field = mustRow(
      rowsOf(r.body).find((x) => x.nameAr === 'ملعب أكاديمية المستقبل'),
      'seeded field resource',
    );
    expect(field).toBeTruthy();
  });

  async function makeBooking() {
    const b = await req('POST', '/bookings', customer.token, {
      resourceId: field.id,
      paymentMethod: 'instapay',
      date: '2027-05-10',
      startTime: '17:00',
      hoursCount: 1,
    });
    expect([200, 201]).toContain(b.status);
    expect(Number(b.body.totalPrice)).toBe(100);
    return b.body;
  }

  async function pendingRowFor(bookingId: string) {
    const r = await get('/payments/pending-receipts', owner);
    expect(r.status).toBe(200);
    const rows = rowsOf(r.body).length ? rowsOf(r.body) : (r.body.items ?? []);
    return rows.find((x) => x.bookingId === bookingId);
  }

  it('a different sender name flags the receipt but the submission still succeeds', async () => {
    const bk = await makeBooking();
    const sub = await req(
      'POST',
      `/bookings/${bk.id}/receipt`,
      customer.token,
      {
        method: 'instapay',
        receiptNumber: receiptNo(),
        amount: 100,
        ocrText:
          'المرسل: خالد سعيد\nالمستلم: ملعب أكاديمية المستقبل\nالمبلغ: 100',
      },
    );
    expect([200, 201]).toContain(sub.status);
    // Never rejected for the name alone: the receipt is pending, not rejected.
    expect(sub.body.paymentStatus).toBe('receipt_submitted');
    expect(sub.body.receiptStatus).toBe('pending');
    // The vendor/owner pending row carries the warning + the read name.
    const row = await pendingRowFor(bk.id ?? '');
    expect(row).toBeTruthy();
    expect(row?.senderMismatch).toBe(true);
    expect(row?.senderMismatchDetail).toBe('خالد سعيد');
    // The single-read payload (receipt detail dialog) carries it too.
    const one = await get(`/bookings/${bk.id}`, owner);
    expect(one.status).toBe(200);
    expect(one.body.senderMismatch).toBe(true);
    expect(one.body.senderMismatchDetail).toBe('خالد سعيد');
    await req('POST', `/bookings/${bk.id}/cancel`, customer.token, {});
  });

  it('a matching sender name raises no warning', async () => {
    const bk = await makeBooking();
    const sub = await req(
      'POST',
      `/bookings/${bk.id}/receipt`,
      customer.token,
      {
        method: 'instapay',
        receiptNumber: receiptNo(),
        amount: 100,
        ocrText: 'من: عميل اختبار\nإلى: ملعب أكاديمية المستقبل\nالمبلغ: 100',
      },
    );
    expect([200, 201]).toContain(sub.status);
    const row = await pendingRowFor(bk.id ?? '');
    expect(row).toBeTruthy();
    expect(row?.senderMismatch).toBe(false);
    await req('POST', `/bookings/${bk.id}/cancel`, customer.token, {});
  });
});
