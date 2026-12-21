// تدقيق الحجوزات والدفع المقسم الأخير — عيوب مثبتة ومصلحة:
// 1) عربون القاعة كان يُقرأ حيًا من المورد: تعديله بعد الحجز يغيّر
//    مستحق حجز قائم (اللقطة لازم تتجمد وقت الإنشاء).
// 2) فحص فترة القاعة كان قبل القفل الاستشاري ويعدّ الحجز البايت:
//    حجزين متزامنين في نفس الفترة بأوقات مختلفة يعدّوا مع بعض.
// 3) حجز عابر منتصف الليل (23:00 ساعتين) لا يقفل 00:30 اليوم
//    التالي (الفحص كان على نفس التاريخ بس) — حجز مزدوج للملعب.
// 4) إعادة الجدولة كانت بمنع تداخل صلب للكل: ترفض نقلًا داخل
//    سعة التاجر المسموحة (>1).
// 5) PATCH سعة بحقل واحد كان يمسح الحقل التاني لـnull (=1).
// Real HTTP against $API_BASE on a FRESH seed (SEED=true);
// OWNER_PASSWORD + SEED_DEFAULT_PASSWORD env.
// Typed view of the JSON bodies this suite reads over HTTP: each
// field it touches, in the shape it is used as. The index
// signature keeps untouched fields as plain JSON values.
interface ApiRow {
  [key: string]:
    string | number | boolean | null | ApiRow | ApiRow[] | string[];
  all: string;
  amountDueOnline: number;
  body: string;
  bookedStartTimes: ApiRow[];
  depositAmount: number;
  depositPaid: number;
  extra: string;
  id: string;
  maxBookingsPerHalfHour: number;
  maxBookingsPerHour: number;
  nameAr: string;
  patient: string;
  paymentStatus: string;
  setTimeout: string;
  status: string;
  token: string;
  vendorDepositAmount: number;
  vendorId: string;
}
const BASE = process.env.API_BASE || 'http://localhost:3000';
jest.setTimeout(60000);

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

async function loginAs(phone: string): Promise<string> {
  const pw = process.env.SEED_DEFAULT_PASSWORD;
  if (!pw) throw new Error('SEED_DEFAULT_PASSWORD env var is required');
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password: pw,
  });
  expect([200, 201]).toContain(status);
  return body.token;
}

describe('audit-booking-final (snapshot / hall period / midnight / reschedule capacity)', () => {
  let customer: string;
  let owner: string;
  let fieldOwner: string;
  let doctorOwner: string;
  let hallOwner: string;
  let field: ApiRow;
  let doctor: ApiRow;
  let hall: ApiRow;
  const createdIds: string[] = [];

  beforeAll(async () => {
    customer = await loginAs('01000000003');
    const ownerPw = process.env.OWNER_PASSWORD;
    if (!ownerPw) throw new Error('OWNER_PASSWORD env var is required');
    const o = await req('POST', '/auth/login', undefined, {
      phone: '01000000000',
      password: ownerPw,
    });
    expect([200, 201]).toContain(o.status);
    owner = o.body.token;
    fieldOwner = await loginAs('01000000006');
    doctorOwner = await loginAs('01000000005');
    hallOwner = await loginAs('01000000011');
    const byName = async (type: string, name: string) => {
      const r = await req('GET', `/resources?type=${type}`, customer);
      expect(r.status).toBe(200);
      const found = (r.body as unknown as ApiRow[]).find(
        (x) => x.nameAr === name,
      ) as ApiRow;
      expect(found).toBeTruthy();
      return found;
    };
    field = await byName('field', 'ملعب أكاديمية المستقبل');
    doctor = await byName('doctor', 'عيادة د. أحمد سامي — طب الأطفال');
    hall = await byName('hall', 'قاعة ليالينا للأفراح');
  });

  afterAll(async () => {
    for (const id of createdIds)
      await req('POST', `/bookings/${id}/cancel`, customer, {});
    await req('PATCH', `/resources/${hall.id}`, hallOwner, {
      depositAmount: Number(hall.depositAmount),
    });
    await req('PATCH', `/resources/${field.id}`, fieldOwner, {
      workingHours: { from: '16:00', to: '22:00', slotMinutes: 60 },
    });
    await req('PATCH', `/resources/${doctor.id}`, doctorOwner, {
      maxBookingsPerHalfHour: null,
      maxBookingsPerHour: null,
    });
    await req('PATCH', `/vendors/${hall.vendorId}/payment-details`, hallOwner, {
      paymentDetails: {
        instapay: 'layalina-hall@instapay',
        instapayName: 'قاعة ليالينا',
      },
      enabledPaymentMethods: null,
      paymentMode: null,
      depositAmount: null,
    });
  });

  async function createBooking(
    resourceId: string,
    extra: Record<string, unknown>,
  ) {
    const r = await req('POST', '/bookings', customer, {
      resourceId,
      paymentMethod: 'instapay',
      ...extra,
    });
    if (r.body?.id) createdIds.push(r.body.id);
    return r;
  }

  it('hall deposit snapshot: editing the resource deposit after booking does not change the due deposit', async () => {
    const pol = await req(
      'PATCH',
      `/vendors/${hall.vendorId}/payment-details`,
      hallOwner,
      {
        paymentDetails: {
          instapay: 'layalina-hall@instapay',
          instapayName: 'قاعة ليالينا',
        },
        enabledPaymentMethods: ['instapay'],
        paymentMode: 'split_online',
        depositAmount: 3000,
      },
    );
    expect([200, 201]).toContain(pol.status);
    const created = await createBooking(hall.id, {
      date: '2027-05-10',
      startTime: '12:00',
      hoursCount: 1,
    });
    expect([200, 201]).toContain(created.status);
    const deposit = Number(created.body.depositAmount);
    expect(deposit).toBeGreaterThan(0);
    expect(Number(created.body.vendorDepositAmount)).toBe(deposit);
    // التاجر يرفع عربون المورد بعد الحجز — المستحق لا يتغير.
    const upd = await req('PATCH', `/resources/${hall.id}`, hallOwner, {
      depositAmount: deposit + 500,
    });
    expect([200, 201]).toContain(upd.status);
    const read = await req('GET', `/bookings/${created.body.id}`, customer);
    expect(read.status).toBe(200);
    expect(Number(read.body.depositAmount)).toBe(deposit);
    expect(Number(read.body.amountDueOnline)).toBe(deposit);
    const receipt = await req(
      'POST',
      `/bookings/${created.body.id}/receipt`,
      customer,
      {
        method: 'instapay',
        receiptNumber: 'ABF-HALL-DEP',
        amount: deposit,
      },
    );
    expect([200, 201]).toContain(receipt.status);
    const conf = await req(
      'POST',
      `/bookings/${created.body.id}/confirm-receipt`,
      owner,
      {},
    );
    expect([200, 201]).toContain(conf.status);
    expect(conf.body.paymentStatus).toBe('partially_paid');
    expect(Number(conf.body.depositPaid)).toBe(deposit);
  });

  it('hall period race: two concurrent same-period bookings at different times — exactly one wins', async () => {
    const [a, b] = await Promise.all([
      createBooking(hall.id, {
        date: '2027-05-12',
        startTime: '10:00',
        hoursCount: 1,
      }),
      createBooking(hall.id, {
        date: '2027-05-12',
        startTime: '13:00',
        hoursCount: 1,
      }),
    ]);
    const statuses = [a.status, b.status].sort();
    expect([200, 201]).toContain(statuses[0]);
    expect(statuses[1]).toBe(409);
  });

  it('midnight spill: a 23:00 2h field booking blocks 00:00 next day, frees 01:00', async () => {
    const upd = await req('PATCH', `/resources/${field.id}`, fieldOwner, {
      workingHours: null,
    });
    expect([200, 201]).toContain(upd.status);
    const late = await createBooking(field.id, {
      date: '2027-05-14',
      startTime: '23:00',
      hoursCount: 2,
    });
    expect([200, 201]).toContain(late.status);
    const clash = await createBooking(field.id, {
      date: '2027-05-15',
      startTime: '00:00',
      hoursCount: 1,
    });
    expect(clash.status).toBe(409);
    const free = await createBooking(field.id, {
      date: '2027-05-15',
      startTime: '01:00',
      hoursCount: 1,
    });
    expect([200, 201]).toContain(free.status);
    const avail = await req(
      'GET',
      `/resources/${field.id}/availability?date=2027-05-15`,
      customer,
    );
    expect(avail.status).toBe(200);
    expect(avail.body.bookedStartTimes).toContain('00:00');
  });

  it('reschedule honours vendor capacity > 1; partial capacity PATCH keeps the other field', async () => {
    const half = await req('PATCH', `/resources/${doctor.id}`, doctorOwner, {
      maxBookingsPerHalfHour: 2,
    });
    expect([200, 201]).toContain(half.status);
    const hour = await req('PATCH', `/resources/${doctor.id}`, doctorOwner, {
      maxBookingsPerHour: 2,
    });
    expect([200, 201]).toContain(hour.status);
    const readRes = await req('GET', `/resources/${doctor.id}`, customer);
    expect(Number(readRes.body.maxBookingsPerHalfHour)).toBe(2);
    expect(Number(readRes.body.maxBookingsPerHour)).toBe(2);

    const patient = { patientName: 'أحمد محمد علي حسن', visitReason: 'new' };
    const a = await createBooking(doctor.id, {
      date: '2027-05-17',
      startTime: '18:00',
      hoursCount: 1,
      ...patient,
    });
    expect([200, 201]).toContain(a.status);
    const c = await createBooking(doctor.id, {
      date: '2027-05-17',
      startTime: '19:00',
      hoursCount: 1,
      ...patient,
    });
    expect([200, 201]).toContain(c.status);
    // النقل داخل السعة (2) مسموح رغم التداخل مع حجز قائم.
    const moved = await req(
      'POST',
      `/bookings/${c.body.id}/reschedule`,
      owner,
      {
        date: '2027-05-17',
        startTime: '18:00',
      },
    );
    expect([200, 201]).toContain(moved.status);
    // حجز ثالث في نفس الموعد فوق السعة مرفوض.
    const third = await createBooking(doctor.id, {
      date: '2027-05-17',
      startTime: '18:00',
      hoursCount: 1,
      ...patient,
    });
    expect(third.status).toBe(409);
  });
});
