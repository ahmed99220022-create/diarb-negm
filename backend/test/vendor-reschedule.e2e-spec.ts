// Typed view of the JSON this spec reads back from the API: every
// field the assertions below touch, with the type they rely on.
type ApiBody = {
  [key: string]: unknown;
  DateTimeFormat: string;
  body: ApiBody;
  bodyAr: string;
  bookingId: string;
  bookingNumber: string;
  code: string;
  closedFrom: boolean;
  closedReason: string;
  closedUntil: boolean;
  count: number;
  customerName: string;
  data: ApiBody;
  date: string;
  id: string;
  items: ApiBody[];
  kind: string;
  kindAr: string;
  length: number;
  message: string;
  nameAr: string;
  requestNumber: string;
  resourceId: string;
  rows: ApiBody[];
  startTime: string;
  status: string;
  titleAr: string;
  token: string;
  totalPrice: number;
  type: string;
  value: string;
  vendorClosed: boolean;
  vendorClosedMessageAr: number;
  vendorId: string;
  vendorWorkingHours: ApiBody;
};

// find() can miss: fail loudly here instead of dereferencing undefined
// later (the specs assert these rows exist right after looking them up).
const must = <T>(value: T | undefined, label = 'expected row'): T => {
  if (value === undefined) throw new Error(`missing ${label}`);
  return value;
};
// إعادة جدولة مواعيد العملاء عند إجازة طارئة (Ahmed 2026-12-09).
//
// Tests the REAL built API over HTTP (http://localhost:3000 by
// default, or $API_BASE) — the same surface the published app talks
// to. The local API must be running first (run-reschedule-verify.sh
// boots it, like test-e2e.py requires). Same pattern as
// fix-zone-fees.e2e-spec.ts: OWNER_PASSWORD +
// SEED_DEFAULT_PASSWORD come from env vars (R35 D-40 — never a
// hardcoded literal).
//
// Flow on the seeded field vendor «ملعب النجوم الخماسي» (owner
// 01000000006, resource 08:00–23:00, 150 EGP/hr, vodafone_cash):
//   1. Affected list: 3 field bookings + 1 viewing request on the
//      closure day, visible to the vendor owner, 403 for a customer.
//   2. Emergency closure: POST /vendors/:id/emergency-closure sets
//      the range (audit 'vendor.emergency_closure_set'), half-range
//      is 400, a non-owner is 403.
//   3. Closed times are not bookable: a new booking on the closure
//      day is 400, availability reports vendorClosed=true.
//   4. Closed vendor takes no orders: an order succeeds before the
//      closure, is 400 while the (restaurant) vendor is closed
//      today, and succeeds again after the closure is cleared.
//   5. Single reschedule: the booking moves, totalPrice is unchanged,
//      the customer gets a «تم تغيير موعد حجزك» notification with
//      the old and new dates, and the audit records
//      'booking.rescheduled'.
//   6. Guards: double-booking 409, vacation day 400, outside vendor
//      hours 400, past date 400, customer reschedule 403 — and the
//      booking is unchanged after each rejected move.
//   7. Batch reschedule: two bookings move together, both customers
//      notified.
//   8. Batch atomicity: one conflicting move fails the whole batch
//      and nothing moves.
//   9. The platform owner can reschedule any booking.
//  10. Clearing the closure reopens booking on that day.
const BASE = process.env.API_BASE || 'http://localhost:3000';

async function get(path: string, token?: string) {
  const res = await fetch(BASE + path, {
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  });
  const body = (await res.json().catch(() => ({}))) as ApiBody;
  return { status: res.status, body };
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
  const body = (await res.json().catch(() => ({}))) as ApiBody;
  return { status: res.status, body };
}

function seedPassword(): string {
  const pw = process.env.SEED_DEFAULT_PASSWORD;
  if (!pw) throw new Error('SEED_DEFAULT_PASSWORD env var is required');
  return pw;
}

async function seedLogin(phone: string): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password: seedPassword(),
  });
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  return body.token;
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
  return body.token;
}

function datePlus(days: number): string {
  // Audit R1-D: «اليوم» لازم يكون تاريخ القاهرة (Africa/Cairo) اللي
  // السيرفر مثبّت عليه، مش UTC — toISOString()‎ بيرجع تاريخ UTC،
  // فبين 22:00 و24:00 UTC بيبقى «النهاردة» عند السيرفر (القاهرة)
  // اليوم اللي بعده، وإغلاق «النهاردة» بتاريخ UTC مبيقفلش الطلب
  // (vendorClosedStatus بيقارن بتاريخ القاهرة) فالاختبار كان بيفشل
  // 400≠201 في النافذة دي بس. D0/D1 المستقبلية نفس المشكلة نظريًا
  // فكل التواريخ هنا قاهرة.
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(Date.now() + days * 86400000));
  const get = (t: string) => parts.find((p) => p.type === t)!.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}
function yesterday(): string {
  return datePlus(-1);
}

// R4-D445..D450: نص الإشعار يعرض التاريخ بالعربي («10 فبراير 2027»)
// لا ISO خامًا — التوقع بنفس الصيغة لا أضعف.
const MONTHS_AR_T = [
  'يناير',
  'فبراير',
  'مارس',
  'أبريل',
  'مايو',
  'يونيو',
  'يوليو',
  'أغسطس',
  'سبتمبر',
  'أكتوبر',
  'نوفمبر',
  'ديسمبر',
];
const dateArT = (iso: string) => {
  const [y, m, d] = iso.split('-');
  return `${Number(d)} ${MONTHS_AR_T[Number(m) - 1]} ${y}`;
};

describe('vendor emergency reschedule (Ahmed 2026-12-09)', () => {
  const D0 = datePlus(60); // closure day
  const D1 = datePlus(61); // move target
  const TODAY = datePlus(0);
  let customer: string;
  let fieldOwner: string;
  let restOwner: string;
  let admin: string;
  let field: ApiBody;
  let fieldVendorId: string;
  let restVendorId: string;
  let restProductId: string;
  let b1: ApiBody;
  let b2: ApiBody;
  let b3: ApiBody;
  let b4: ApiBody;
  let vr1: ApiBody;
  const createdBookingIds: string[] = [];

  async function book(date: string, startTime: string) {
    const { status, body } = await req('POST', '/bookings', customer, {
      resourceId: field.id,
      date,
      startTime,
      hoursCount: 1,
      paymentMethod: 'vodafone_cash',
    });
    expect([200, 201]).toContain(status);
    expect(body.id).toBeTruthy();
    createdBookingIds.push(body.id);
    return body;
  }

  beforeAll(async () => {
    customer = await seedLogin('01000000003');
    fieldOwner = await seedLogin('01000000006');
    restOwner = await seedLogin('01000000001');
    admin = await ownerToken();
    const resources = await get('/resources?type=field', customer);
    expect(resources.status).toBe(200);
    field = must(
      (resources.body as unknown as ApiBody[]).find(
        (x: ApiBody) => x.nameAr === 'ملعب النجوم الخماسي',
      ),
      'field',
    );
    expect(field).toBeTruthy();
    fieldVendorId = field.vendorId;
    const vendors = await get('/vendors', customer);
    expect(vendors.status).toBe(200);
    const rest = must(
      (vendors.body as unknown as ApiBody[]).find((v: ApiBody) =>
        v.nameAr.includes('الشيف'),
      ),
      'rest',
    );
    expect(rest).toBeTruthy();
    restVendorId = rest.id;
    const prods = await get(`/products?vendorId=${restVendorId}`, customer);
    expect(prods.status).toBe(200);
    const dish = must(
      (prods.body as unknown as ApiBody[]).find((p: ApiBody) =>
        p.nameAr.includes('فراخ'),
      ),
      'dish',
    );
    expect(dish).toBeTruthy();
    restProductId = dish.id;
    // Vendor working hours 08:00–23:00 every day — the reschedule
    // target slots (10:00/12:00/14:00/15:00) are inside, 07:00 is not.
    const wh = await req('PATCH', `/vendors/${fieldVendorId}`, fieldOwner, {
      workingDays: [0, 1, 2, 3, 4, 5, 6],
      workingHours: { from: '08:00', to: '23:00' },
    });
    expect(wh.status).toBe(200);
    // Viewing hours on the field vendor so a viewing request can be
    // created for the affected-list check (09:00–18:00, hourly).
    const vh = await req(
      'PATCH',
      `/vendors/${fieldVendorId}/viewing-hours`,
      fieldOwner,
      {
        fromTime: '09:00',
        toTime: '18:00',
        days: [0, 1, 2, 3, 4, 5, 6],
        slotMinutes: 60,
      },
    );
    expect([200, 201]).toContain(vh.status);
    b1 = await book(D0, '10:00');
    b2 = await book(D0, '12:00');
    b3 = await book(D0, '14:00');
    const vr = await req('POST', '/viewing-requests', customer, {
      vendorId: fieldVendorId,
      date: D0,
      startTime: '10:00',
    });
    expect(vr.status).toBe(201);
    vr1 = vr.body;
  });

  afterAll(async () => {
    for (const id of createdBookingIds) {
      await req('POST', `/bookings/${id}/cancel`, customer, {});
    }
    if (vr1?.id) {
      await req('PATCH', `/viewing-requests/${vr1.id}/status`, admin, {
        status: 'cancelled',
      });
    }
    // Restore the field vendor's hours/closure to the seed state.
    await req('PATCH', `/vendors/${fieldVendorId}`, fieldOwner, {
      workingDays: null,
      workingHours: null,
      closedFrom: null,
      closedUntil: null,
      closedReason: null,
    });
    await req('POST', `/vendors/${restVendorId}/emergency-closure`, restOwner, {
      closedFrom: null,
      closedUntil: null,
      closedReason: null,
    });
  });

  it('affected list shows the 3 bookings + viewing; customer is 403', async () => {
    const list = await get(
      `/bookings/affected?vendorId=${fieldVendorId}&from=${D0}&to=${D0}`,
      fieldOwner,
    );
    expect(list.status).toBe(200);
    const items = list.body.items;
    expect(list.body.count).toBe(4);
    expect(
      items
        .filter((x) => x.kind === 'booking')
        .map((x) => x.bookingNumber)
        .sort(),
    ).toEqual([b1.bookingNumber, b2.bookingNumber, b3.bookingNumber].sort());
    expect(
      items
        .filter((x) => x.kind === 'booking')
        .every((x) => x.kindAr === 'ملعب'),
    ).toBe(true);
    expect(
      items.filter((x) => x.kind === 'booking').every((x) => x.customerName),
    ).toBe(true);
    const viewing = must(
      items.find((x) => x.kind === 'viewing'),
      'viewing',
    );
    expect(viewing).toBeTruthy();
    expect(viewing.requestNumber).toBe(vr1.requestNumber);
    expect(viewing.kindAr).toBe('معاينة');
    const denied = await get(
      `/bookings/affected?vendorId=${fieldVendorId}&from=${D0}&to=${D0}`,
      customer,
    );
    expect(denied.status).toBe(403);
  });

  it('emergency closure: half-range 400, non-owner 403, set + audit', async () => {
    const half = await req(
      'POST',
      `/vendors/${fieldVendorId}/emergency-closure`,
      fieldOwner,
      {
        closedFrom: D0,
      },
    );
    expect(half.status).toBe(400);
    const denied = await req(
      'POST',
      `/vendors/${fieldVendorId}/emergency-closure`,
      customer,
      {
        closedFrom: D0,
        closedUntil: D0,
        closedReason: 'ظرف طارئ',
      },
    );
    expect(denied.status).toBe(403);
    const set = await req(
      'POST',
      `/vendors/${fieldVendorId}/emergency-closure`,
      fieldOwner,
      {
        closedFrom: D0,
        closedUntil: D0,
        closedReason: 'ظرف طارئ',
      },
    );
    expect([200, 201]).toContain(set.status);
    expect(set.body.closedFrom).toBe(D0);
    expect(set.body.closedUntil).toBe(D0);
    expect(set.body.closedReason).toBe('ظرف طارئ');
    const audit = await get(
      '/admin/audit-log?action=vendor.emergency_closure_set&limit=50',
      admin,
    );
    expect(audit.status).toBe(200);
    const rows = audit.body.rows ?? audit.body;
    expect(rows.some((r: ApiBody) => r.resourceId === fieldVendorId)).toBe(
      true,
    );
  });

  it('closed times are not bookable: booking 400, availability vendorClosed', async () => {
    const blocked = await req('POST', '/bookings', customer, {
      resourceId: field.id,
      date: D0,
      startTime: '16:00',
      hoursCount: 1,
      paymentMethod: 'vodafone_cash',
    });
    expect(blocked.status).toBe(400);
    const av = await get(
      `/resources/${field.id}/availability?date=${D0}`,
      customer,
    );
    expect(av.status).toBe(200);
    expect(av.body.vendorClosed).toBe(true);
    expect(typeof av.body.vendorClosedMessageAr).toBe('string');
    expect(av.body.vendorWorkingHours).toEqual({
      from: '08:00',
      to: '23:00',
    });
    const avOpen = await get(
      `/resources/${field.id}/availability?date=${D1}`,
      customer,
    );
    expect(avOpen.status).toBe(200);
    expect(avOpen.body.vendorClosed).toBe(false);
  });

  it('closed vendor takes no orders: 201 before, 400 while closed today, cleared after', async () => {
    const ok = await req('POST', '/orders', customer, {
      vendorId: restVendorId,
      items: [{ productId: restProductId, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'cash_on_delivery',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(ok.status);
    const set = await req(
      'POST',
      `/vendors/${restVendorId}/emergency-closure`,
      restOwner,
      {
        closedFrom: TODAY,
        closedUntil: TODAY,
        closedReason: 'إجازة طارئة',
      },
    );
    expect([200, 201]).toContain(set.status);
    const blocked = await req('POST', '/orders', customer, {
      vendorId: restVendorId,
      items: [{ productId: restProductId, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'cash_on_delivery',
      place: 'ديرب نجم',
    });
    expect(blocked.status).toBe(400);
    expect(String(blocked.body.message ?? '')).toContain('مغلق');
    const cleared = await req(
      'POST',
      `/vendors/${restVendorId}/emergency-closure`,
      restOwner,
      {
        closedFrom: null,
        closedUntil: null,
        closedReason: null,
      },
    );
    expect([200, 201]).toContain(cleared.status);
    expect(cleared.body.closedFrom).toBeNull();
  });

  it('single reschedule moves the booking, price unchanged, customer notified, audit recorded', async () => {
    const moved = await req(
      'POST',
      `/bookings/${b1.id}/reschedule`,
      fieldOwner,
      {
        date: D1,
        startTime: '10:00',
      },
    );
    expect([200, 201]).toContain(moved.status);
    expect(moved.body.date).toBe(D1);
    expect(moved.body.startTime).toBe('10:00');
    expect(Number(moved.body.totalPrice)).toBe(150);
    expect(Number(moved.body.totalPrice)).toBe(Number(b1.totalPrice));
    const bell = await get('/notifications?limit=100', customer);
    expect(bell.status).toBe(200);
    const note = must(
      (bell.body as unknown as ApiBody[]).find(
        (n: ApiBody) =>
          n.data?.bookingId === b1.id && n.titleAr === 'تم تغيير موعد حجزك',
      ),
      'note',
    );
    expect(note).toBeTruthy();
    expect(note.bodyAr).toContain(dateArT(D1));
    expect(note.bodyAr).toContain(dateArT(D0));
    expect(note.bodyAr).toContain(b1.bookingNumber);
    const audit = await get(
      '/admin/audit-log?action=booking.rescheduled&limit=50',
      admin,
    );
    expect(audit.status).toBe(200);
    const rows = audit.body.rows ?? audit.body;
    expect(rows.some((r: ApiBody) => r.resourceId === b1.id)).toBe(true);
  });

  it('reschedule guards: 409 double-booking, 400 vacation / outside hours / past, 403 stranger customer', async () => {
    const clash = await req(
      'POST',
      `/bookings/${b2.id}/reschedule`,
      fieldOwner,
      { date: D1, startTime: '10:00' },
    );
    expect(clash.status).toBe(409);
    const vacation = await req(
      'POST',
      `/bookings/${b2.id}/reschedule`,
      fieldOwner,
      { date: D0, startTime: '10:00' },
    );
    expect(vacation.status).toBe(400);
    const outside = await req(
      'POST',
      `/bookings/${b2.id}/reschedule`,
      fieldOwner,
      { date: D1, startTime: '07:00' },
    );
    expect(outside.status).toBe(400);
    const past = await req(
      'POST',
      `/bookings/${b2.id}/reschedule`,
      fieldOwner,
      { date: yesterday(), startTime: '10:00' },
    );
    expect(past.status).toBe(400);
    // Customer SELF-reschedule of his own booking is a deliberate
    // feature (Money-adv6); the guard is that a STRANGER customer
    // cannot move someone else's booking.
    const strangerPhone = `010${String(Date.now()).slice(-8)}`;
    const reg = await req('POST', '/auth/register', undefined, {
      phone: strangerPhone,
      password: seedPassword(),
      fullName: 'عميل غريب اختبار عام',
    });
    expect(reg.status).toBe(201);
    const ver = await req('POST', '/auth/verify-phone', undefined, {
      phone: strangerPhone,
      code: reg.body.code,
    });
    expect([200, 201]).toContain(ver.status);
    const denied = await req(
      'POST',
      `/bookings/${b2.id}/reschedule`,
      ver.body.token,
      { date: D1, startTime: '12:00' },
    );
    expect(denied.status).toBe(403);
    const unchanged = await get(`/bookings/${b2.id}`, fieldOwner);
    expect(unchanged.status).toBe(200);
    expect(unchanged.body.date).toBe(D0);
    expect(unchanged.body.startTime).toBe('12:00');
  });

  it('batch reschedule moves both bookings together, both customers notified', async () => {
    const batch = await req('POST', '/bookings/reschedule-batch', fieldOwner, {
      vendorId: fieldVendorId,
      moves: [
        { bookingId: b2.id, date: D1, startTime: '12:00' },
        { bookingId: b3.id, date: D1, startTime: '14:00' },
      ],
    });
    expect([200, 201]).toContain(batch.status);
    expect(Array.isArray(batch.body)).toBe(true);
    expect((batch.body as unknown as ApiBody[]).length).toBe(2);
    expect(
      (batch.body as unknown as ApiBody[]).every((x: ApiBody) => x.date === D1),
    ).toBe(true);
    const bell = await get('/notifications?limit=100', customer);
    expect(bell.status).toBe(200);
    for (const id of [b2.id, b3.id]) {
      expect(
        (bell.body as unknown as ApiBody[]).some(
          (n: ApiBody) =>
            n.data?.bookingId === id && n.titleAr === 'تم تغيير موعد حجزك',
        ),
      ).toBe(true);
    }
  });

  it('batch atomicity: one conflicting move fails the whole batch, nothing moves', async () => {
    const batch = await req('POST', '/bookings/reschedule-batch', fieldOwner, {
      vendorId: fieldVendorId,
      moves: [
        { bookingId: b2.id, date: D1, startTime: '10:00' }, // taken by b1
        { bookingId: b3.id, date: D1, startTime: '16:00' },
      ],
    });
    expect(batch.status).toBe(409);
    const b3Now = await get(`/bookings/${b3.id}`, fieldOwner);
    expect(b3Now.status).toBe(200);
    expect(b3Now.body.date).toBe(D1);
    expect(b3Now.body.startTime).toBe('14:00');
  });

  it('owner can reschedule any booking', async () => {
    const moved = await req('POST', `/bookings/${b3.id}/reschedule`, admin, {
      date: D1,
      startTime: '15:00',
    });
    expect([200, 201]).toContain(moved.status);
    expect(moved.body.date).toBe(D1);
    expect(moved.body.startTime).toBe('15:00');
  });

  it('clearing the closure reopens booking on that day', async () => {
    const cleared = await req(
      'POST',
      `/vendors/${fieldVendorId}/emergency-closure`,
      fieldOwner,
      {
        closedFrom: null,
        closedUntil: null,
        closedReason: null,
      },
    );
    expect([200, 201]).toContain(cleared.status);
    expect(cleared.body.closedFrom).toBeNull();
    b4 = await book(D0, '16:00');
    expect(b4.date).toBe(D0);
    const av = await get(
      `/resources/${field.id}/availability?date=${D0}`,
      customer,
    );
    expect(av.status).toBe(200);
    expect(av.body.vendorClosed).toBe(false);
  });
});
