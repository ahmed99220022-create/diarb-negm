// Clinic emergency sequence (Ahmed 2026-12-16): multi-doctor clinic,
// secretary scoped to doctor A only, doctor A emergency absence,
// affected + sequential proposals around existing patients, other
// doctor stays bookable, duplicate batch rejected. Emergency
// recovery (same day, later): no booking moves without the
// customer's consent — a secretary batch move of an affected
// booking is 409, the customer is notified of the alternatives and
// chooses the earliest offered slot himself. Real HTTP against a
// locally booted seeded API.
// Seed users only (never 01000000003): clinic owner 01000000005,
// customer 01000000011, secretary 01000000012.
// Typed view of the JSON bodies this suite reads over HTTP: each
// field it touches, in the shape it is used as. The index
// signature keeps untouched fields as plain JSON values.
interface ApiRow {
  [key: string]:
    string | number | boolean | null | ApiRow | ApiRow[] | string[];
  DateTimeFormat: string;
  affected: ApiRow[];
  arrayContaining: string;
  body: string;
  booking: ApiRow;
  bookingId: string;
  categoryId: string;
  confirm_payment: string;
  date: string;
  emergencyRecovery: ApiRow;
  formatToParts: string;
  id: string;
  items: ApiRow[];
  nameAr: string;
  not: string;
  proposedMoves: ApiRow[];
  request: ApiRow;
  reschedule: string;
  resourceScopes: ApiRow[];
  startTime: string;
  status: string;
  token: string;
  totalPrice: number;
  type: string;
  value: string;
  vendorId: string;
  view: string;
  window: ApiRow;
}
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
  const body = (await res.json().catch(() => ({}))) as ApiRow;
  return { status: res.status, body };
}
async function login(phone: string): Promise<string> {
  const pw = process.env.SEED_DEFAULT_PASSWORD;
  if (!pw) throw new Error('SEED_DEFAULT_PASSWORD env var is required');
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password: pw,
  });
  expect([200, 201]).toContain(status);
  return body.token;
}
function cairoDatePlus(days: number): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(Date.now() + days * 86400000));
  const get = (t: string) => parts.find((p) => p.type === t)!.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

describe('clinic emergency scheduling (Ahmed 2026-12-16)', () => {
  const D = cairoDatePlus(45);
  let owner: string;
  let customer: string;
  let secretary: string;
  let clinicId: string;
  let docA: ApiRow;
  let docB: ApiRow;
  let bA1: ApiRow;
  let bA2: ApiRow;
  let bB: ApiRow;
  let windowId: string;
  let proposals: ApiRow[] = [];

  beforeAll(async () => {
    owner = await login('01000000005');
    customer = await login('01000000011');
    secretary = await login('01000000012');
    const resources = await req('GET', '/resources?type=doctor', customer);
    expect(resources.status).toBe(200);
    docA =
      (resources.body as unknown as ApiRow[]).find(
        (r) => r.nameAr === 'عيادة د. أحمد — أطفال',
      ) ?? (resources.body as unknown as ApiRow[])[0];
    clinicId = docA.vendorId;
    const vendors = await req('GET', '/vendors', customer);
    const clinic = (vendors.body as unknown as ApiRow[]).find(
      (v) => v.id === clinicId,
    ) as ApiRow;
    const created = await req('POST', `/resources/vendor/${clinicId}`, owner, {
      categoryId: clinic.categoryId,
      type: 'doctor',
      nameAr: 'د. سارة — عيادة الاختبار',
      pricePerUnit: 180,
      workingHours: { from: '09:00', to: '17:00', slotMinutes: 60 },
      workingDays: [0, 1, 2, 3, 4, 5, 6],
    });
    expect([200, 201]).toContain(created.status);
    docB = created.body;
    await req('PATCH', `/resources/${docA.id}`, owner, {
      workingHours: { from: '09:00', to: '17:00', slotMinutes: 60 },
      workingDays: [0, 1, 2, 3, 4, 5, 6],
      daysOff: [],
      disabledSlots: [],
    });
    // Secretary scoped to doctor A for view+reschedule.
    const invite = await req('POST', `/vendors/${clinicId}/team`, owner, {
      name: 'صاحب نشاط 4',
      phone: '01000000012',
      role: 'receptionist',
      permissions: [
        'bookings.view',
        'bookings.reschedule',
        'payments.view',
        'bookings.confirm_payment',
        'refunds.view',
      ],
      resourceScopes: {
        'bookings.view': [docA.id],
        'bookings.reschedule': [docA.id],
        'payments.view': [docA.id],
        'bookings.confirm_payment': [docA.id],
        'refunds.view': [docA.id],
      },
    });
    expect([200, 201]).toContain(invite.status);
    const mine = await req('GET', '/team-invitations/mine', secretary);
    const inv = (mine.body as unknown as ApiRow[]).find(
      (x) => x.vendorId === clinicId && x.status === 'pending',
    ) as ApiRow;
    expect(inv).toBeTruthy();
    expect(inv.resourceScopes['bookings.reschedule']).toEqual([docA.id]);
    const accept = await req(
      'POST',
      `/team-invitations/${inv.id}/accept`,
      secretary,
      {},
    );
    expect([200, 201]).toContain(accept.status);

    const book = async (resourceId: string, startTime: string) => {
      const r = await req('POST', '/bookings', customer, {
        resourceId,
        date: D,
        startTime,
        hoursCount: 1,
        paymentMethod: 'orange_cash',
        patientName: 'مريض اختبار عيادة طارئ',
        patientPhone: '01000000011',
      });
      expect([200, 201]).toContain(r.status);
      return r.body;
    };
    bA1 = await book(docA.id, '10:00');
    bA2 = await book(docA.id, '11:00');
    bB = await book(docB.id, '10:00');
    // Existing patient after absence forces proposals to fill around.
    await book(docA.id, '14:00');
  });

  it('secretary sees doctor A affected only, not doctor B', async () => {
    const list = await req(
      'GET',
      `/bookings/affected?vendorId=${clinicId}&from=${D}&to=${D}`,
      secretary,
    );
    expect(list.status).toBe(200);
    const ids = list.body.items.map((x) => x.id);
    expect(ids).toContain(bA1.id);
    expect(ids).not.toContain(bB.id);
    const denied = await req('GET', `/bookings/${bB.id}`, secretary);
    expect(denied.status).toBe(403);
  });

  it('doctor A absence: affected + proposals, B still bookable, A blocked', async () => {
    const res = await req(
      'POST',
      `/resources/${docA.id}/emergency-absence`,
      secretary,
      {
        startsAt: `${D}T08:00:00.000Z`,
        endsAt: `${D}T11:00:00.000Z`,
        reason: 'ظرف طارئ',
      },
    );
    expect([200, 201]).toContain(res.status);
    windowId = res.body.window.id;
    const affectedIds = res.body.affected.map((x) => x.id);
    expect(affectedIds).toEqual(expect.arrayContaining([bA1.id, bA2.id]));
    expect(affectedIds).not.toContain(bB.id);
    proposals = res.body.proposedMoves;
    expect(proposals).toHaveLength(2);
    expect(proposals.every((p) => p.date && p.startTime)).toBe(true);
    // No proposal lands on the existing 14:00 patient.
    expect(proposals.map((p) => p.startTime)).not.toContain('14:00');

    const blocked = await req('POST', '/bookings', customer, {
      resourceId: docA.id,
      date: D,
      startTime: '10:00',
      hoursCount: 1,
      paymentMethod: 'orange_cash',
      patientName: 'مريض اختبار عيادة طارئ',
      patientPhone: '01000000011',
    });
    expect(blocked.status).toBe(400);
    const otherDoctor = await req('POST', '/bookings', customer, {
      resourceId: docB.id,
      date: D,
      startTime: '11:00',
      hoursCount: 1,
      paymentMethod: 'orange_cash',
      patientName: 'مريض اختبار عيادة طارئ',
      patientPhone: '01000000011',
    });
    expect([200, 201]).toContain(otherDoctor.status);
  });

  it('secretary cannot reschedule doctor B; duplicate batch rejected', async () => {
    const denied = await req(
      'POST',
      `/bookings/${bB.id}/reschedule`,
      secretary,
      {
        date: D,
        startTime: '12:00',
      },
    );
    expect(denied.status).toBe(403);
    const dup = await req('POST', '/bookings/reschedule-batch', secretary, {
      vendorId: clinicId,
      reason: 'ظرف طارئ',
      moves: [
        { bookingId: bA1.id, date: D, startTime: '15:00' },
        { bookingId: bA1.id, date: D, startTime: '16:00' },
      ],
    });
    expect(dup.status).toBe(400);
  });

  it('batch cannot move A bookings without customer consent; customer chooses earliest', async () => {
    // Emergency recovery: affected bookings wait for the customer's
    // own choice — even the scoped secretary cannot move them.
    const res = await req('POST', '/bookings/reschedule-batch', secretary, {
      vendorId: clinicId,
      reason: 'ظرف طارئ',
      moves: [
        { bookingId: bA1.id, date: D, startTime: '15:00' },
        { bookingId: bA2.id, date: D, startTime: '16:00' },
      ],
    });
    expect(res.status).toBe(409);
    expect(JSON.stringify(res.body)).toContain('مستني اختيار العميل');
    const notifs = await req('GET', '/notifications', customer);
    const text = JSON.stringify(notifs.body);
    expect(text).toContain('ظرف طارئ');
    // The customer himself accepts the earliest offered slot for
    // each affected booking (the sequential proposals above).
    for (const b of [bA1, bA2]) {
      const p = proposals.find((x) => x.bookingId === b.id) as ApiRow;
      expect(p).toBeTruthy();
      const choice = await req(
        'POST',
        `/bookings/${b.id}/emergency-choice`,
        customer,
        { choice: 'earliest', date: p.date, startTime: p.startTime },
      );
      expect([200, 201]).toContain(choice.status);
      expect(String(choice.body.booking.date).slice(0, 10)).toBe(p.date);
      expect(choice.body.booking.startTime).toBe(p.startTime);
      expect(choice.body.emergencyRecovery.status).toBe('resolved');
    }
    const clear = await req(
      'POST',
      `/resources/${docA.id}/emergency-absence`,
      owner,
      {
        clearWindowId: windowId,
      },
    );
    expect([200, 201]).toContain(clear.status);
  });

  it('money reads narrowed: pending receipts, payments, refunds', async () => {
    const stamp = Date.now().toString().slice(-8);
    for (const [b, n] of [
      [bA1, 'A'],
      [bB, 'B'],
    ] as const) {
      const r = await req('POST', `/bookings/${b.id}/receipt`, customer, {
        method: 'orange_cash',
        receiptNumber: `CLINIC-${n}-${stamp}`,
        amount: Number(b.totalPrice),
      });
      expect([200, 201]).toContain(r.status);
    }
    const pending = await req('GET', '/payments/pending-receipts', secretary);
    expect(pending.status).toBe(200);
    const pendingBookingIds = (pending.body as unknown as ApiRow[])
      .map((x) => x.bookingId)
      .filter(Boolean);
    expect(pendingBookingIds).toContain(bA1.id);
    expect(pendingBookingIds).not.toContain(bB.id);
    for (const b of [bA1, bB]) {
      const c = await req(
        'POST',
        `/bookings/${b.id}/confirm-receipt`,
        owner,
        {},
      );
      expect([200, 201]).toContain(c.status);
    }
    const payments = await req(
      'GET',
      `/payments/vendor?vendorId=${clinicId}`,
      secretary,
    );
    expect(payments.status).toBe(200);
    const paymentIds = (payments.body as unknown as ApiRow[]).map((x) => x.id);
    expect(paymentIds).toContain(bA1.id);
    expect(paymentIds).not.toContain(bB.id);
    const refund = await req('POST', '/refunds', customer, {
      bookingId: bB.id,
      reason: 'اختبار نطاق',
    });
    expect([200, 201]).toContain(refund.status);
    const refundId = refund.body.id ?? refund.body.request?.id;
    const refunds = await req(
      'GET',
      `/refunds?vendorId=${clinicId}`,
      secretary,
    );
    expect(refunds.status).toBe(200);
    const refundIds = (
      Array.isArray(refunds.body) ? refunds.body : (refunds.body.items ?? [])
    ).map((x: ApiRow) => x.id);
    if (refundId) expect(refundIds).not.toContain(refundId);
  });
});
