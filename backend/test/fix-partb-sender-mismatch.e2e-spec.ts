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

let receiptSeq = 0;
const receiptNo = () => `PS-${Date.now()}-${receiptSeq++}`;

describe('Part-B item 3 — sender name mismatch warns, never rejects', () => {
  let owner: string;
  let customer: { id: string; token: string; phone: string };
  let field: any;

  beforeAll(async () => {
    owner = await ownerToken();
    customer = await freshCustomer();
    const r = await get('/resources?type=field', customer.token);
    expect(r.status).toBe(200);
    field = (r.body as any[]).find(
      (x: any) => x.nameAr === 'ملعب أكاديمية المستقبل',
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
    const rows = (r.body as any[]).length
      ? (r.body as any[])
      : ((r.body as any).items ?? []);
    return rows.find((x: any) => x.bookingId === bookingId);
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
    const row = await pendingRowFor(bk.id);
    expect(row).toBeTruthy();
    expect(row.senderMismatch).toBe(true);
    expect(row.senderMismatchDetail).toBe('خالد سعيد');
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
    const row = await pendingRowFor(bk.id);
    expect(row).toBeTruthy();
    expect(row.senderMismatch).toBe(false);
    await req('POST', `/bookings/${bk.id}/cancel`, customer.token, {});
  });
});
