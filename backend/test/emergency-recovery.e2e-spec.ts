// Emergency recovery (Ahmed 2026-12-16): patient booked 11:00, doctor
// emergency, week full — customer chooses substitute at same time /
// priority waitlist first-cancellation / extra insert-between slot /
// full refund. No silent move, nobody displaced.
// Seed users only (never 01000000003): clinic owner 01000000005,
// customer 01000000011.
// Typed view of the JSON bodies this suite reads over HTTP: each
// field it touches, in the shape it is used as. The index
// signature keeps untouched fields as plain JSON values.
interface ApiRow {
  [key: string]:
    string | number | boolean | null | ApiRow | ApiRow[] | string[];
  DateTimeFormat: string;
  affected: ApiRow[];
  body: string;
  booking: ApiRow;
  categoryId: string;
  date: string;
  emergencyRecovery: ApiRow;
  endTime: string;
  formatToParts: string;
  id: string;
  insertBetween: boolean;
  likelyDelayMins: number;
  movedCount: number;
  nameAr: string;
  notifiedPatients: boolean;
  offeredTo: number;
  overlapping: number;
  patientsInHour: number;
  patientsInTargetHourAfter: number;
  resourceId: string;
  startTime: string;
  status: string;
  substitutes: ApiRow[];
  token: string;
  type: string;
  value: string;
  vendorId: string;
  waitlistOffer: ApiRow;
  warning: ApiRow[];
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
  return {
    status: res.status,
    body: (await res.json().catch(() => ({}))) as ApiRow,
  };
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

describe('emergency recovery customer consent (Ahmed 2026-12-16)', () => {
  const D = cairoDatePlus(60);
  const D1 = cairoDatePlus(61);
  let owner: string;
  let customer: string;
  let clinicId: string;
  let docA: ApiRow;
  let docB: ApiRow;
  let bSub: ApiRow;
  let bWait: ApiRow;
  let bExtra: ApiRow;
  let bBlocker: ApiRow;

  beforeAll(async () => {
    owner = await login('01000000005');
    customer = await login('01000000011');
    const resources = await req('GET', '/resources?type=doctor', customer);
    docA =
      (resources.body as unknown as ApiRow[]).find(
        (r) => r.nameAr === 'د. أحمد — أطفال',
      ) ?? (resources.body as unknown as ApiRow[])[0];
    clinicId = docA.vendorId;
    const vendors = await req('GET', '/vendors', customer);
    const clinic = (vendors.body as unknown as ApiRow[]).find(
      (v) => v.id === clinicId,
    ) as ApiRow;
    const created = await req('POST', `/resources/vendor/${clinicId}`, owner, {
      categoryId: clinic.categoryId,
      type: 'doctor',
      nameAr: 'د. بديل — عيادة الاسترداد الطارئ',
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
    const book = async (date: string, startTime: string) => {
      const r = await req('POST', '/bookings', customer, {
        resourceId: docA.id,
        date,
        startTime,
        hoursCount: 1,
        paymentMethod: 'orange_cash',
        patientName: 'مريض اختبار استرداد طارئ',
        patientPhone: '01000000011',
      });
      expect([200, 201]).toContain(r.status);
      return r.body;
    };
    bSub = await book(D, '11:00');
    bWait = await book(D, '12:00');
    bExtra = await book(D, '13:00');
    await book(D, '14:00');
    const filler = await book(D, '16:00');
    // Awaiting-payment cap (MAX_AWAITING_BOOKINGS_PER_USER=5): the
    // five bookings above already fill it, so confirm the filler's
    // payment before booking the blocker.
    const rc = await req('POST', `/bookings/${filler.id}/receipt`, customer, {
      method: 'orange_cash',
      receiptNumber: `EMG-REC-FILLER-${Date.now()}`,
      amount: Number(filler.totalPrice),
    });
    expect([200, 201]).toContain(rc.status);
    const cf = await req(
      'POST',
      `/bookings/${filler.id}/confirm-payment`,
      owner,
      {},
    );
    expect([200, 201]).toContain(cf.status);
    bBlocker = await book(D1, '10:00');
  });

  it('absence offers substitute same time; vendor cannot move silently', async () => {
    const res = await req(
      'POST',
      `/resources/${docA.id}/emergency-absence`,
      owner,
      {
        startsAt: `${D}T09:00:00.000Z`,
        endsAt: `${D}T12:00:00.000Z`,
        reason: 'ظرف طارئ',
      },
    );
    expect([200, 201]).toContain(res.status);
    const affected = res.body.affected;
    const sub = affected.find((x) => x.id === bSub.id) as ApiRow;
    expect(sub.emergencyRecovery.status).toBe('awaiting_customer');
    expect(
      sub.emergencyRecovery.substitutes.map((x: ApiRow) => x.resourceId),
    ).toContain(docB.id);
    expect(sub.emergencyRecovery.substitutes[0].startTime).toBe('11:00');
    const silent = await req('POST', '/bookings/reschedule-batch', owner, {
      vendorId: clinicId,
      moves: [{ bookingId: bSub.id, date: D1, startTime: '11:00' }],
    });
    expect(silent.status).toBe(409);
  });

  it('customer chooses substitute at the same time', async () => {
    const r = await req(
      'POST',
      `/bookings/${bSub.id}/emergency-choice`,
      customer,
      {
        choice: 'substitute',
        resourceId: docB.id,
        date: D,
        startTime: '11:00',
      },
    );
    expect([200, 201]).toContain(r.status);
    expect(r.body.booking.resourceId).toBe(docB.id);
    expect(String(r.body.booking.date).slice(0, 10)).toBe(D);
    expect(r.body.booking.startTime).toBe('11:00');
    expect(r.body.emergencyRecovery.status).toBe('resolved');
  });

  it('waitlist priority: first cancellation offered, then accepted', async () => {
    const w = await req(
      'POST',
      `/bookings/${bWait.id}/emergency-choice`,
      customer,
      { choice: 'waitlist' },
    );
    expect([200, 201]).toContain(w.status);
    expect(w.body.emergencyRecovery.status).toBe('waitlisted');
    const cancel = await req(
      'POST',
      `/bookings/${bBlocker.id}/cancel`,
      customer,
      { reason: 'إلغاء اختبار' },
    );
    expect([200, 201]).toContain(cancel.status);
    const mine = await req('GET', '/bookings/mine', customer);
    const row = (mine.body as unknown as ApiRow[]).find(
      (x) => x.id === bWait.id,
    ) as ApiRow;
    expect(row.emergencyRecovery.waitlistOffer.date).toBe(D1);
    expect(row.emergencyRecovery.waitlistOffer.startTime).toBe('10:00');
    const acc = await req(
      'POST',
      `/bookings/${bWait.id}/emergency-choice`,
      customer,
      { choice: 'waitlist_offer', date: D1, startTime: '10:00' },
    );
    expect([200, 201]).toContain(acc.status);
    expect(String(acc.body.booking.date).slice(0, 10)).toBe(D1);
    expect(acc.body.booking.startTime).toBe('10:00');
  });

  it('extra insert-between slot fits freed time, nobody displaced', async () => {
    const open = await req(
      'POST',
      `/resources/${docA.id}/emergency-extra-slot`,
      owner,
      { date: D, startTime: '15:00', durationMins: 30 },
    );
    expect([200, 201]).toContain(open.status);
    expect(open.body.insertBetween).toBe(true);
    expect(open.body.offeredTo).toBeGreaterThanOrEqual(1);
    // No free time: preview warns patients-in-hour + likely delay,
    // insertion still allowed; patients notified ONLY if doctor
    // explicitly chooses (Ahmed 2026-12-16).
    const prev = await req(
      'POST',
      `/resources/${docA.id}/emergency-extra-slot`,
      owner,
      { date: D, startTime: '14:30', durationMins: 30, preview: true },
    );
    expect([200, 201]).toContain(prev.status);
    expect(prev.body.patientsInHour).toBe(1);
    expect(prev.body.overlapping).toBe(1);
    expect(prev.body.likelyDelayMins).toBe(30);
    expect(prev.body.warning).toContain('مريض محجوز في الساعة دي');
    const overlap = await req(
      'POST',
      `/resources/${docA.id}/emergency-extra-slot`,
      owner,
      { date: D, startTime: '14:30', durationMins: 30 },
    );
    expect([200, 201]).toContain(overlap.status);
    expect(overlap.body.notifiedPatients).toBe(false);
    const r = await req(
      'POST',
      `/bookings/${bExtra.id}/emergency-choice`,
      customer,
      { choice: 'extra', date: D, startTime: '15:00' },
    );
    expect([200, 201]).toContain(r.status);
    expect(r.body.booking.startTime).toBe('15:00');
    expect(r.body.booking.endTime).toBe('15:30');
  });

  it('doctor regroups an hour into a chosen hour, notify required', async () => {
    // Preview: warning with count in target hour + likely wait.
    const prev = await req(
      'POST',
      `/resources/${docA.id}/emergency-regroup`,
      owner,
      {
        sourceDate: D,
        sourceHour: 14,
        targetDate: D,
        targetStartTime: '16:00',
        minutesPerPatient: 10,
        preview: true,
      },
    );
    expect([200, 201]).toContain(prev.status);
    expect(prev.body.movedCount).toBe(1);
    expect(prev.body.warning).toContain('هيوصل لكل مريض إشعار');
    // Without explicitly choosing to notify: refused.
    const refused = await req(
      'POST',
      `/resources/${docA.id}/emergency-regroup`,
      owner,
      {
        sourceDate: D,
        sourceHour: 14,
        targetDate: D,
        targetStartTime: '16:00',
        minutesPerPatient: 10,
      },
    );
    expect(refused.status).toBe(400);
    const done = await req(
      'POST',
      `/resources/${docA.id}/emergency-regroup`,
      owner,
      {
        sourceDate: D,
        sourceHour: 14,
        targetDate: D,
        targetStartTime: '16:00',
        minutesPerPatient: 10,
        notifyPatients: true,
      },
    );
    expect([200, 201]).toContain(done.status);
    expect(done.body.movedCount).toBe(1);
    expect(done.body.notifiedPatients).toBe(true);
    // Target hour now deliberately holds the regrouped patient too.
    expect(done.body.patientsInTargetHourAfter).toBeGreaterThanOrEqual(2);
  });
});
