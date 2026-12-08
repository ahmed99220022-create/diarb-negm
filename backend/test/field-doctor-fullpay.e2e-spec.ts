// قرار أحمد 2026-12-08: حجز الملعب وحجز الدكتور (الكشف) لازم
// يتدفع كامل — مفيش دفع جزئي للاتنين. القاعات (عربون + باقي)
// والطاولات (العربون هو الإجمالي) جزئي بالتصميم ويفضلوا كده.
//
// Real HTTP against $API_BASE (default http://localhost:3000), exactly
// like seed-bookable.e2e-spec.ts: the local API must be running with a
// seeded DB (SEED=true). OWNER_PASSWORD + SEED_DEFAULT_PASSWORD env.
//
// Rules covered:
//   F1  field: partial receipt -> 400 (exact-amount rule, full total)
//   F2  field: mark-paid with a partial amount -> 400
//   F3  field: full receipt + owner confirm -> paid, paidAmount == total
//   F4  doctor: partial receipt -> 400; full receipt + confirm -> paid
//   F5  hall (regression): deposit receipt -> partially_paid, balanceDue
//       tracked; balance receipt -> paid
//   F6  hall in the finance report while partially_paid: hold == balance
//       (the «holds the rest» rule — was 0 before this slice)
//   F7  table (regression): total IS the deposit (50); full receipt ->
//       paid — the deposit flow still works
const BASE = process.env.API_BASE || 'http://localhost:3000';
jest.setTimeout(30000);

async function req(method: string, path: string, token?: string, payload?: unknown) {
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
  if (!pw) throw new Error('SEED_DEFAULT_PASSWORD env var is required');
  return pw;
}

async function loginAs(phone: string): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, { phone, password: seedPassword() });
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  return body.token as string;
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

describe('field + doctor full-pay rule (Ahmed 2026-12-08)', () => {
  let customer: string;
  let owner: string;
  let resources: Record<string, any>;
  const createdIds: string[] = [];

  beforeAll(async () => {
    customer = await loginAs('01000000003');
    owner = await ownerToken();
    const byType: Record<string, any> = {};
    for (const type of ['field', 'doctor', 'hall', 'table']) {
      const r = await req('GET', `/resources?type=${type}`, customer);
      expect(r.status).toBe(200);
      expect(Array.isArray(r.body)).toBe(true);
      expect(r.body.length).toBeGreaterThan(0);
      byType[type] = r.body;
    }
    resources = {
      field: byType.field.find((x: any) => x.nameAr === 'ملعب أكاديمية المستقبل'),
      doctor: byType.doctor.find((x: any) => x.nameAr === 'عيادة د. أحمد سامي — طب الأطفال'),
      hall: byType.hall.find((x: any) => x.nameAr === 'قاعة ليالينا للأفراح'),
      table: byType.table.find((x: any) => x.nameAr === 'طاولة — مطعم دار الضيافة'),
    };
    for (const [type, res] of Object.entries(resources)) {
      expect(res).toBeTruthy();
    }
  });

  async function cancelQuietly(bookingId: string | undefined) {
    if (!bookingId) return;
    await req('POST', `/bookings/${bookingId}/cancel`, customer, {});
  }

  async function createBooking(resourceId: string, extra: Record<string, unknown>) {
    const { status, body } = await req('POST', '/bookings', customer, {
      resourceId, paymentMethod: 'instapay', ...extra,
    });
    expect([200, 201]).toContain(status);
    expect(body.id).toBeTruthy();
    expect(body.status).toBe('awaiting_payment_confirmation');
    createdIds.push(body.id as string);
    return body;
  }

  async function submitReceipt(bookingId: string, receiptNumber: string, amount: number) {
    return req('POST', `/bookings/${bookingId}/receipt`, customer, {
      method: 'instapay', receiptNumber, amount,
    });
  }

  async function confirmReceipt(bookingId: string) {
    return req('POST', `/bookings/${bookingId}/confirm-receipt`, owner, {});
  }

  it('F1+F2+F3 — field: partial receipt and partial mark-paid are 400; full receipt confirms to paid', async () => {
    const b = await createBooking(resources.field.id, { date: '2027-03-10', startTime: '17:00', hoursCount: 1 });
    const total = Number(b.totalPrice);
    expect(total).toBe(100);
    // جزئي عبر الإيصال -> 400 (المبلغ لازم يساوي الإجمالي كاملًا).
    const partial = await submitReceipt(b.id, 'FP-FIELD-PART', 50);
    expect(partial.status).toBe(400);
    // جزئي عبر mark-paid -> 400.
    const mp = await req('POST', `/bookings/${b.id}/mark-paid`, customer, { receiptNumber: 'FP-FIELD-MP', amount: 50 });
    expect(mp.status).toBe(400);
    // كامل -> يتقبل، وبعد التأكيد يبقى paid بالمبلغ كامل.
    const full = await submitReceipt(b.id, 'FP-FIELD-FULL', total);
    expect([200, 201]).toContain(full.status);
    expect(full.body.paymentStatus).toBe('receipt_submitted');
    const conf = await confirmReceipt(b.id);
    expect([200, 201]).toContain(conf.status);
    expect(conf.body.paymentStatus).toBe('paid');
    expect(Number(conf.body.paidAmount)).toBe(total);
    expect(conf.body.status).toBe('confirmed');
    await cancelQuietly(b.id);
  });

  it('F4 — doctor: partial receipt is 400; full receipt confirms to paid', async () => {
    const b = await createBooking(resources.doctor.id, {
      date: '2027-03-11', startTime: '18:00', patientName: 'أحمد محمد علي حسن',
    });
    const total = Number(b.totalPrice);
    expect(total).toBe(200);
    const partial = await submitReceipt(b.id, 'FP-DOC-PART', 100);
    expect(partial.status).toBe(400);
    const full = await submitReceipt(b.id, 'FP-DOC-FULL', total);
    expect([200, 201]).toContain(full.status);
    expect(full.body.paymentStatus).toBe('receipt_submitted');
    const conf = await confirmReceipt(b.id);
    expect([200, 201]).toContain(conf.status);
    expect(conf.body.paymentStatus).toBe('paid');
    expect(Number(conf.body.paidAmount)).toBe(total);
    expect(conf.body.status).toBe('confirmed');
    await cancelQuietly(b.id);
  });

  it('F5+F6 — hall (regression): deposit confirms to partially_paid, report holds the balance, then balance pays in full', async () => {
    const b = await createBooking(resources.hall.id, { date: '2027-03-12', startTime: '12:00', hoursCount: 1 });
    const total = Number(b.totalPrice);
    const deposit = Number(b.depositAmount);
    expect(total).toBeGreaterThan(0);
    expect(deposit).toBeGreaterThan(0);
    expect(deposit).toBeLessThan(total);
    const balance = total - deposit;
    const dep = await submitReceipt(b.id, 'FP-HALL-DEP', deposit);
    expect([200, 201]).toContain(dep.status);
    const confDep = await confirmReceipt(b.id);
    expect([200, 201]).toContain(confDep.status);
    expect(confDep.body.paymentStatus).toBe('partially_paid');
    expect(Number(confDep.body.depositPaid)).toBe(deposit);
    expect(Number(confDep.body.balanceDue)).toBe(balance);
    // التقرير وهو جزئي: المعلّق = الباقي (مش صفر).
    const rep = await req('GET', '/finance/report?from=2026-01-01&to=2027-12-31', owner);
    expect(rep.status).toBe(200);
    const line = (rep.body.lines as any[]).find((l) => l.kind === 'booking' && l.no === b.bookingNumber);
    expect(line).toBeTruthy();
    expect(Number(line.paid)).toBe(deposit);
    expect(Number(line.hold)).toBe(balance);
    // الباقي -> مدفوع كامل.
    const bal = await submitReceipt(b.id, 'FP-HALL-BAL', balance);
    expect([200, 201]).toContain(bal.status);
    const confBal = await confirmReceipt(b.id);
    expect([200, 201]).toContain(confBal.status);
    expect(confBal.body.paymentStatus).toBe('paid');
    expect(Number(confBal.body.paidAmount)).toBe(total);
    await cancelQuietly(b.id);
  });

  it('F7 — table (regression): total IS the deposit (50); full receipt confirms to paid', async () => {
    const b = await createBooking(resources.table.id, { date: '2027-03-13', startTime: '12:00', hoursCount: 1 });
    const total = Number(b.totalPrice);
    expect(total).toBe(50);
    const full = await submitReceipt(b.id, 'FP-TABLE-FULL', total);
    expect([200, 201]).toContain(full.status);
    const conf = await confirmReceipt(b.id);
    expect([200, 201]).toContain(conf.status);
    expect(conf.body.paymentStatus).toBe('paid');
    expect(Number(conf.body.paidAmount)).toBe(total);
    await cancelQuietly(b.id);
  });
});
