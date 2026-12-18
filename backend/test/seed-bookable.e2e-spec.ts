// Final-audit W6 (D-W4-1) — seeded bookable vendors are bookable.
// The seed used to give every BIZ_SEED vendor `paymentDetails: {}`,
// and legacy derive mode then offered COD only — while bookings are
// prepaid-only. So the only lesson resource, the only hall, 3 table
// vendors, 2 doctor vendors and the 2nd field vendor refused EVERY
// payment method. The seed now carries a fixture InstaPay handle for
// those eight vendors; this spec books one resource of each type with
// `instapay` end-to-end (201) on the fresh seeded DB.
const BASE = process.env.API_BASE || 'http://localhost:3000';
jest.setTimeout(30000);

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

function seedPassword(): string {
  const pw = process.env.SEED_DEFAULT_PASSWORD;
  if (!pw) throw new Error('SEED_DEFAULT_PASSWORD env var is required');
  return pw;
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

describe('W6 D-W4-1 — seeded bookable vendors accept a prepaid method', () => {
  let customer: string;
  let resources: Record<string, any>;

  beforeAll(async () => {
    customer = await loginAs('01000000003');
    const byType: Record<string, any> = {};
    for (const type of [
      'lesson',
      'hall',
      'doctor',
      'table',
      'field',
      'outings',
    ]) {
      const r = await req('GET', `/resources?type=${type}`, customer);
      expect(r.status).toBe(200);
      expect(Array.isArray(r.body)).toBe(true);
      expect(r.body.length).toBeGreaterThan(0);
      byType[type] = r.body;
    }
    resources = {
      // The ONLY lesson resource; the ONLY hall resource.
      lesson: byType.lesson.find(
        (x: any) => x.nameAr === 'حصص مركز التفوق التعليمي',
      ),
      hall: byType.hall.find((x: any) => x.nameAr === 'قاعة ليالينا للأفراح'),
      // The seeded doctor vendor (b-doc1), NOT the hand-built clinic.
      doctor: byType.doctor.find(
        (x: any) => x.nameAr === 'عيادة د. أحمد سامي — طب الأطفال',
      ),
      // A seeded table vendor (b-food1), NOT the hand-built restaurant.
      table: byType.table.find(
        (x: any) => x.nameAr === 'طاولة — مطعم دار الضيافة',
      ),
      // The 2nd field vendor (b-sports2 academy), NOT the hand-built field.
      field: byType.field.find(
        (x: any) => x.nameAr === 'ملعب أكاديمية المستقبل',
      ),
      // Outings & Games (2026-12-09): the kids-play venue (b-out1).
      outings: byType.outings.find(
        (x: any) => x.nameAr === 'صالة ألعاب — ملاهي النجوم للأطفال',
      ),
    };
    for (const [type, res] of Object.entries(resources)) {
      expect(res).toBeTruthy();
    }
  });

  async function methodsIncludeInstapay(res: any) {
    const m = await req(
      'GET',
      `/vendors/${res.vendorId}/payment-methods`,
      customer,
    );
    expect(m.status).toBe(200);
    expect(Array.isArray(m.body.paymentMethods)).toBe(true);
    expect(m.body.paymentMethods).toContain('instapay');
  }

  async function cancelQuietly(bookingId: string | undefined) {
    if (!bookingId) return;
    // Best-effort tidy: a cancelled booking leaves no active row for
    // later specs; a failure here must not fail the test itself.
    await req('POST', `/bookings/${bookingId}/cancel`, customer, {});
  }

  it('seeded lesson vendor offers instapay and books with it (zero total auto-confirms)', async () => {
    await methodsIncludeInstapay(resources.lesson);
    const { status, body } = await req('POST', '/bookings', customer, {
      resourceId: resources.lesson.id,
      date: '2027-01-21',
      startTime: '16:00',
      paymentMethod: 'instapay',
    });
    expect([200, 201]).toContain(status);
    expect(body.id).toBeTruthy();
    expect(Number(body.totalPrice)).toBe(0);
    await cancelQuietly(body.id);
  });

  it('seeded hall vendor offers instapay and books with it', async () => {
    await methodsIncludeInstapay(resources.hall);
    const { status, body } = await req('POST', '/bookings', customer, {
      resourceId: resources.hall.id,
      date: '2027-01-22',
      startTime: '12:00',
      hoursCount: 1,
      paymentMethod: 'instapay',
    });
    expect([200, 201]).toContain(status);
    expect(body.id).toBeTruthy();
    expect(body.status).toBe('awaiting_payment_confirmation');
    expect(Number(body.totalPrice)).toBeGreaterThan(0);
    await cancelQuietly(body.id);
  });

  it('seeded doctor vendor offers instapay and books with it', async () => {
    await methodsIncludeInstapay(resources.doctor);
    const { status, body } = await req('POST', '/bookings', customer, {
      resourceId: resources.doctor.id,
      date: '2027-01-21',
      startTime: '18:00',
      paymentMethod: 'instapay',
      patientName: 'أحمد محمد علي حسن',
    });
    expect([200, 201]).toContain(status);
    expect(body.id).toBeTruthy();
    expect(body.status).toBe('awaiting_payment_confirmation');
    expect(Number(body.totalPrice)).toBe(200);
    await cancelQuietly(body.id);
  });

  it('seeded table vendor offers instapay and books with it (deposit total)', async () => {
    await methodsIncludeInstapay(resources.table);
    const { status, body } = await req('POST', '/bookings', customer, {
      resourceId: resources.table.id,
      date: '2027-01-21',
      startTime: '12:00',
      hoursCount: 1,
      paymentMethod: 'instapay',
    });
    expect([200, 201]).toContain(status);
    expect(body.id).toBeTruthy();
    expect(body.status).toBe('awaiting_payment_confirmation');
    expect(Number(body.totalPrice)).toBe(50);
    await cancelQuietly(body.id);
  });

  it('seeded academy field vendor offers instapay and books with it (day rate)', async () => {
    await methodsIncludeInstapay(resources.field);
    const { status, body } = await req('POST', '/bookings', customer, {
      resourceId: resources.field.id,
      date: '2027-01-21',
      startTime: '17:00',
      hoursCount: 1,
      paymentMethod: 'instapay',
    });
    expect([200, 201]).toContain(status);
    expect(body.id).toBeTruthy();
    expect(body.status).toBe('awaiting_payment_confirmation');
    expect(Number(body.totalPrice)).toBe(100);
    await cancelQuietly(body.id);
  });

  it('seeded outings venue offers instapay and books with it (day rate, subtype kids_play)', async () => {
    await methodsIncludeInstapay(resources.outings);
    expect(resources.outings.subtype).toBe('kids_play');
    const { status, body } = await req('POST', '/bookings', customer, {
      resourceId: resources.outings.id,
      date: '2027-01-21',
      startTime: '17:00',
      hoursCount: 1,
      paymentMethod: 'instapay',
    });
    expect([200, 201]).toContain(status);
    expect(body.id).toBeTruthy();
    expect(body.status).toBe('awaiting_payment_confirmation');
    expect(Number(body.totalPrice)).toBe(120);
    await cancelQuietly(body.id);
  });
});
