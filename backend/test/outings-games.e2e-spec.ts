// Outings & Games section (Ahmed 2026-12-09): the 19th section.
// A games venue books on the same hourly engine as a field (day/night
// rate, max 3 hours, 48h/50% refund bands) — but payment is NEVER
// forced full-upfront or single-method: every booking follows the
// venue owner's payment policy (online_full / cash_full / split_cash /
// split_online) frozen in the Booking snapshot. Real HTTP against
// $API_BASE (default http://localhost:3000), like
// vendor-payment-policy.e2e-spec.ts: the local API must be running
// with a seeded DB (SEED=true). OWNER_PASSWORD + SEED_DEFAULT_PASSWORD env.
//
// Rules covered:
//   O1  category 'outings' exists (19th, last) with tier 500 in the plan
//   O2  seeded outings resources: types + subtypes + day/night prices + hours
//   O3  default (no policy): online_full; partial receipt 400; full -> paid;
//       finance report paidOnline = total
//   O4  split_cash: deposit receipt -> partially_paid; online balance -> 400;
//       confirm-cash (vendor) -> paid, paidCash = balance; report splits
//   O5  cash_full: online method at creation -> 400; cash creation ->
//       confirmed + pending_cod; online receipt -> 400; confirm-cash -> paid
//   O6  split_online (playstation): deposit -> partially_paid; balance -> paid
//   O7  same-slot bookings allowed up to venue capacity (kids 3 per
//       half-hour) — 1st/2nd/3rd -> 201, 4th -> 409 resource_capacity_reached;
//       availability then lists the slot as booked
//   O8  hoursCount 4 -> 400 (max 3 hours)
//   O9  hour-product price must match the day/night rate (night slot + day product -> 400; day slot + day product -> 201, total = product x hours)
//   O10 paid booking cancelled >48h ahead -> full refund, rule outings_full_48h
//   O11 resource subtype validation: 41-char subtype -> 400; subtype on a
//       field resource -> 400; valid subtype PATCH round-trips

interface ApiBody {
  balanceDue: unknown;
  balanceMethod: string;
  bookedStartTimes: string;
  bookingNumber: string;
  id: string;
  lines: ApiBodyLines;
  nameAr: string;
  paidAmount: unknown;
  paidCashAmount: unknown;
  paidOnlineAmount: unknown;
  paymentMode: string;
  paymentStatus: string;
  reason: string;
  refund: ApiBodyRefund;
  status: string;
  subtype: string;
  token: string;
  totalPrice: unknown;
  vendorDepositAmount: unknown;
  [key: string]: unknown;
}
type Resources = Record<string, ApiBodyItem>;
interface ApiBodyItem {
  categoryId: unknown;
  id: string;
  maxBookingsPerHalfHour: unknown;
  maxBookingsPerHour: unknown;
  nameAr: string;
  nightPricePerUnit: unknown;
  pricePerUnit: unknown;
  slug: string;
  subtype: string;
  type: string;
  vendorId: string;
  workingHours: ApiBodyItemWorkingHours;
}
type ApiBodyLines = ApiBodyLinesItem[];
interface ApiBodyRefund {
  amount: unknown;
  rule: string;
}
interface ApiBodyItemWorkingHours {
  from: string;
  to: string;
}
interface ApiBodyLinesItem {
  hold: unknown;
  kind: string;
  no: string;
  paid: unknown;
  paidCash: unknown;
  paidOnline: unknown;
}
function asArray(value: ApiBody): ApiBodyItem[];
function asArray<Item>(value: Item[]): Item[];
function asArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('expected an array response');
  return value as unknown[];
}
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
  const body = (await res.json().catch(() => ({}))) as ApiBody;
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

// تفاصيل الدفع الأصلية لمكاني الألعاب (من seed.ts —
// BOOKABLE_SEED_PAYMENTS): whole-object replace في PATCH، فلازم ترجع
// زي ما هي عند الاستعادة.
const SEED_DETAILS: Record<string, Record<string, unknown>> = {
  kids: {
    instapay: 'nogoum-kids@instapay',
    instapayName: 'ملاهي النجوم للأطفال',
  },
  playstation: {
    instapay: 'nogoum-ps@instapay',
    instapayName: 'بلايستيشن النجوم',
  },
};

describe('outings & games (Ahmed 2026-12-09)', () => {
  let customer: string;
  let owner: string;
  let outingsOwner: string;
  let resources!: Resources;
  let vendorIds: Record<string, string>;
  let hourProductId: string;
  const createdIds: string[] = [];

  beforeAll(async () => {
    customer = await loginAs('01000000003');
    owner = await ownerToken();
    outingsOwner = await loginAs('01000000011');
    const r = await req('GET', '/resources?type=outings', customer);
    expect(r.status).toBe(200);
    expect(Array.isArray(r.body)).toBe(true);
    expect(asArray(r.body).length).toBeGreaterThanOrEqual(2);
    resources = {
      kids: asArray(r.body).find(
        (x) => x.nameAr === 'صالة ألعاب — ملاهي النجوم للأطفال',
      )!,
      playstation: asArray(r.body).find(
        (x) => x.nameAr === 'صالة بلايستيشن — بلايستيشن النجوم',
      )!,
    };
    for (const res of Object.values(resources)) {
      expect(res).toBeTruthy();
    }
    vendorIds = {
      kids: resources.kids.vendorId,
      playstation: resources.playstation.vendorId,
    };
    const prods = await req(
      'GET',
      `/products?vendorId=${vendorIds.kids}`,
      customer,
    );
    expect(prods.status).toBe(200);
    const hourProd = asArray(prods.body).find(
      (p) => p.nameAr === 'حجز ملاهي أطفال — ساعة',
    )!;
    expect(hourProd).toBeTruthy();
    hourProductId = hourProd.id;
  });

  afterAll(async () => {
    // استعادة سياستي مكاني الألعاب للأصل (بلا سياسة + بلا عربون +
    // تفاصيل الـ seed + قائمة مفعّلة null).
    for (const key of ['kids', 'playstation'] as const) {
      await req(
        'PATCH',
        `/vendors/${vendorIds[key]}/payment-details`,
        outingsOwner,
        {
          paymentDetails: SEED_DETAILS[key],
          enabledPaymentMethods: null,
          paymentMode: null,
          depositAmount: null,
        },
      );
    }
    for (const id of createdIds) {
      await req('POST', `/bookings/${id}/cancel`, customer, {});
    }
  });

  async function setPolicy(
    key: 'kids' | 'playstation',
    mode: string | null,
    deposit: number | null,
    enabled: string[],
  ) {
    const { status, body } = await req(
      'PATCH',
      `/vendors/${vendorIds[key]}/payment-details`,
      outingsOwner,
      {
        paymentDetails: SEED_DETAILS[key],
        enabledPaymentMethods: enabled,
        paymentMode: mode,
        depositAmount: deposit,
      },
    );
    expect([200, 201]).toContain(status);
    expect(body.paymentMode ?? null).toBe(mode);
    return body;
  }

  async function createBooking(
    resourceId: string,
    extra: Record<string, unknown>,
    paymentMethod = 'instapay',
    expectedStatus = 'awaiting_payment_confirmation',
  ) {
    const { status, body } = await req('POST', '/bookings', customer, {
      resourceId,
      paymentMethod,
      ...extra,
    });
    expect([200, 201]).toContain(status);
    expect(body.id).toBeTruthy();
    expect(body.status).toBe(expectedStatus);
    createdIds.push(body.id);
    return body;
  }

  async function submitReceipt(
    bookingId: string,
    receiptNumber: string,
    amount: number,
  ) {
    return req('POST', `/bookings/${bookingId}/receipt`, customer, {
      method: 'instapay',
      receiptNumber,
      amount,
    });
  }

  async function confirmReceipt(bookingId: string, token: string = owner) {
    return req('POST', `/bookings/${bookingId}/confirm-receipt`, token, {});
  }

  async function confirmCash(bookingId: string, token: string) {
    return req('POST', `/bookings/${bookingId}/confirm-cash`, token, {});
  }

  async function reportLine(bookingNumber: string) {
    const rep = await req(
      'GET',
      '/finance/report?from=2026-01-01&to=2027-12-31',
      owner,
    );
    expect(rep.status).toBe(200);
    const line = rep.body.lines.find(
      (l) => l.kind === 'booking' && l.no === bookingNumber,
    )!;
    expect(line).toBeTruthy();
    return line;
  }

  it('O1 — category outings exists as the 19th section', async () => {
    const r = await req('GET', '/categories', customer);
    expect(r.status).toBe(200);
    expect(Array.isArray(r.body)).toBe(true);
    // 19 sections total, news owner-hidden (isActive=false) -> customer sees 18.
    expect(asArray(r.body).length).toBe(18);
    expect(asArray(r.body).some((c) => c.slug === 'news')).toBe(false);
    const out = asArray(r.body).find((c) => c.slug === 'outings')!;
    expect(out).toBeTruthy();
    expect(out.nameAr).toBe('الخروجات والألعاب');
    expect(asArray(r.body)[asArray(r.body).length - 1].slug).toBe('outings');
  });

  it('O2 — seeded outings resources carry type + subtype + day/night prices + hours', async () => {
    expect(resources.kids.type).toBe('outings');
    expect(resources.kids.subtype).toBe('kids_play');
    expect(Number(resources.kids.pricePerUnit)).toBe(120);
    expect(Number(resources.kids.nightPricePerUnit)).toBe(180);
    expect(resources.kids.workingHours.from).toBe('10:00');
    expect(resources.kids.workingHours.to).toBe('23:00');
    expect(resources.playstation.type).toBe('outings');
    expect(resources.playstation.subtype).toBe('playstation');
    expect(Number(resources.playstation.pricePerUnit)).toBe(60);
    expect(Number(resources.playstation.nightPricePerUnit)).toBe(80);
    expect(resources.playstation.workingHours.from).toBe('12:00');
    // أحمد 2026-12-09 (3 تعديلات — سعة الحجز): الملاهي 3 كل نص
    // ساعة و6 في الساعة؛ البلايستيشن 2 كل نص ساعة و4 في الساعة.
    expect(Number(resources.kids.maxBookingsPerHalfHour)).toBe(3);
    expect(Number(resources.kids.maxBookingsPerHour)).toBe(6);
    expect(Number(resources.playstation.maxBookingsPerHalfHour)).toBe(2);
    expect(Number(resources.playstation.maxBookingsPerHour)).toBe(4);
    // صاحب المكان يظهر بلقبه الصح.
    const v = await req('GET', `/vendors/${vendorIds.kids}`, customer);
    expect(v.status).toBe(200);
    expect(v.body.nameAr).toBe('ملاهي النجوم للأطفال');
  });

  it('O3 — default: no policy = online_full; partial receipt 400; full -> paid; report paidOnline = total', async () => {
    const b = await createBooking(resources.kids.id, {
      date: '2027-04-10',
      startTime: '17:00',
      hoursCount: 1,
    });
    expect(Number(b.totalPrice)).toBe(120);
    expect(b.paymentMode).toBe('online_full');
    const partial = await submitReceipt(b.id, 'OUT-O3-PART', 50);
    expect(partial.status).toBe(400);
    const full = await submitReceipt(b.id, 'OUT-O3-FULL', 120);
    expect([200, 201]).toContain(full.status);
    const conf = await confirmReceipt(b.id);
    expect([200, 201]).toContain(conf.status);
    expect(conf.body.paymentStatus).toBe('paid');
    expect(Number(conf.body.paidOnlineAmount)).toBe(120);
    expect(Number(conf.body.paidCashAmount)).toBe(0);
    const line = await reportLine(b.bookingNumber);
    expect(Number(line.paid)).toBe(120);
    expect(Number(line.paidOnline)).toBe(120);
    expect(Number(line.hold)).toBe(0);
  });

  it('O4 — split_cash: deposit -> partially_paid; online balance 400; confirm-cash -> paid, paidCash = balance', async () => {
    await setPolicy('kids', 'split_cash', 50, ['instapay']);
    const b = await createBooking(resources.kids.id, {
      date: '2027-04-11',
      startTime: '17:00',
      hoursCount: 1,
    });
    expect(Number(b.totalPrice)).toBe(120);
    expect(b.paymentMode).toBe('split_cash');
    expect(b.balanceMethod).toBe('cash_on_delivery');
    expect(Number(b.vendorDepositAmount)).toBe(50);
    const dep = await submitReceipt(b.id, 'OUT-O4-DEP', 50);
    expect([200, 201]).toContain(dep.status);
    const confDep = await confirmReceipt(b.id);
    expect([200, 201]).toContain(confDep.status);
    expect(confDep.body.paymentStatus).toBe('partially_paid');
    expect(Number(confDep.body.paidAmount)).toBe(50);
    expect(Number(confDep.body.balanceDue)).toBe(70);
    // الباقي كاش — إيصال أونلاين للباقي مرفوض.
    const balOnline = await submitReceipt(b.id, 'OUT-O4-BAL-ONLINE', 70);
    expect(balOnline.status).toBe(400);
    // تأكيد الكاش من التاجر يكمل الدفع.
    const cc = await confirmCash(b.id, outingsOwner);
    expect([200, 201]).toContain(cc.status);
    expect(cc.body.paymentStatus).toBe('paid');
    expect(Number(cc.body.paidOnlineAmount)).toBe(50);
    expect(Number(cc.body.paidCashAmount)).toBe(70);
    const line = await reportLine(b.bookingNumber);
    expect(Number(line.paid)).toBe(120);
    expect(Number(line.paidOnline)).toBe(50);
    expect(Number(line.paidCash)).toBe(70);
    expect(Number(line.hold)).toBe(0);
  });

  it('O5 — cash_full: online method at creation 400; cash creation -> confirmed + pending_cod; confirm-cash -> paid', async () => {
    await setPolicy('kids', 'cash_full', null, ['cash_on_delivery']);
    const online = await req('POST', '/bookings', customer, {
      resourceId: resources.kids.id,
      date: '2027-04-12',
      startTime: '17:00',
      hoursCount: 1,
      paymentMethod: 'instapay',
    });
    expect(online.status).toBe(400);
    const b = await createBooking(
      resources.kids.id,
      { date: '2027-04-12', startTime: '17:00', hoursCount: 1 },
      'cash_on_delivery',
      'confirmed',
    );
    expect(b.paymentMode).toBe('cash_full');
    expect(b.paymentStatus).toBe('pending_cod');
    expect(Number(b.totalPrice)).toBe(120);
    // إيصال أونلاين على حجز كاش مرفوض.
    const onlineReceipt = await submitReceipt(b.id, 'OUT-O5-ONLINE', 120);
    expect(onlineReceipt.status).toBe(400);
    const cc = await confirmCash(b.id, outingsOwner);
    expect([200, 201]).toContain(cc.status);
    expect(cc.body.paymentStatus).toBe('paid');
    expect(Number(cc.body.paidCashAmount)).toBe(120);
    expect(Number(cc.body.paidOnlineAmount)).toBe(0);
  });

  it('O6 — split_online playstation: deposit -> partially_paid; balance receipt -> paid', async () => {
    await setPolicy('playstation', 'split_online', 30, ['instapay']);
    const b = await createBooking(resources.playstation.id, {
      date: '2027-04-13',
      startTime: '17:00',
      hoursCount: 1,
    });
    expect(Number(b.totalPrice)).toBe(60);
    expect(b.paymentMode).toBe('split_online');
    expect(Number(b.vendorDepositAmount)).toBe(30);
    const dep = await req('POST', `/bookings/${b.id}/mark-paid`, customer, {
      receiptNumber: 'OUT-O6-DEP',
      amount: 30,
    });
    expect([200, 201]).toContain(dep.status);
    const confDep = await confirmReceipt(b.id);
    expect([200, 201]).toContain(confDep.status);
    expect(confDep.body.paymentStatus).toBe('partially_paid');
    const bal = await submitReceipt(b.id, 'OUT-O6-BAL', 30);
    expect([200, 201]).toContain(bal.status);
    const confBal = await confirmReceipt(b.id);
    expect([200, 201]).toContain(confBal.status);
    expect(confBal.body.paymentStatus).toBe('paid');
    expect(Number(confBal.body.paidOnlineAmount)).toBe(60);
  });

  it('O7 — same-slot bookings allowed up to capacity (kids 3/half-hour), 4th -> 409', async () => {
    // O5 خلّت سياسة مكان الأطفال cash_full — رجّعها للافتراضي
    // (online_full) قبل اختبارات الحجز العادي دي.
    await setPolicy('kids', null, null, ['instapay']);
    // أحمد 2026-12-09 (3 تعديلات): منع الحجز المزدوج للملاعب بس —
    // مكان الألعاب يقبل لحد سعته (3 في نفس النص ساعة) وبعدها 409.
    for (let i = 0; i < 3; i++) {
      const b = await createBooking(resources.kids.id, {
        date: '2027-04-15',
        startTime: '17:00',
        hoursCount: 1,
      });
      expect(b.id).toBeTruthy();
    }
    const fourth = await req('POST', '/bookings', customer, {
      resourceId: resources.kids.id,
      date: '2027-04-15',
      startTime: '17:00',
      hoursCount: 1,
      paymentMethod: 'instapay',
    });
    expect(fourth.status).toBe(409);
    expect(fourth.body.reason).toBe('resource_capacity_reached');
    // التوافر بعد امتلاء السعة: الخانة 17:00 محجوزة.
    const av = await req(
      'GET',
      `/resources/${resources.kids.id}/availability?date=2027-04-15`,
      customer,
    );
    expect(av.status).toBe(200);
    expect(av.body.bookedStartTimes).toContain('17:00');
  });

  it('O8 — hoursCount 4 -> 400 (max 3 hours)', async () => {
    const r = await req('POST', '/bookings', customer, {
      resourceId: resources.kids.id,
      date: '2027-04-16',
      startTime: '17:00',
      hoursCount: 4,
      paymentMethod: 'instapay',
    });
    expect(r.status).toBe(400);
  });

  it('O9 — hour product must match the day/night rate', async () => {
    // منتج الساعة النهاري (120) على موعد ليلي (180/ساعة) مرفوض.
    const night = await req('POST', '/bookings', customer, {
      resourceId: resources.kids.id,
      date: '2027-04-17',
      startTime: '19:00',
      hoursCount: 1,
      paymentMethod: 'instapay',
      productId: hourProductId,
    });
    expect(night.status).toBe(400);
    // نفس المنتج على موعد نهاري (15:00 ساعتين — الساعتين نهاري،
    // 120+120) يمشي، والإجمالي = سعر المنتج × الساعات.
    const day = await createBooking(resources.kids.id, {
      date: '2027-04-18',
      startTime: '15:00',
      hoursCount: 2,
      productId: hourProductId,
    });
    expect(Number(day.totalPrice)).toBe(240);
  });

  it('O10 — paid booking cancelled >48h ahead -> full refund, rule outings_full_48h', async () => {
    const b = await createBooking(resources.playstation.id, {
      date: '2027-04-19',
      startTime: '17:00',
      hoursCount: 1,
    });
    expect(Number(b.totalPrice)).toBe(60);
    const full = await submitReceipt(b.id, 'OUT-O10-FULL', 60);
    expect([200, 201]).toContain(full.status);
    const conf = await confirmReceipt(b.id);
    expect(conf.body.paymentStatus).toBe('paid');
    const cancel = await req('POST', `/bookings/${b.id}/cancel`, customer, {});
    expect([200, 201]).toContain(cancel.status);
    expect(cancel.body.status).toBe('cancelled');
    expect(Number(cancel.body.refund.amount)).toBe(60);
    expect(cancel.body.refund.rule).toBe('outings_full_48h');
  });

  it('O11 — subtype validation on resources', async () => {
    // نوع أطول من 40 حرف على مورد outings -> 400.
    const tooLong = await req(
      'POST',
      `/resources/vendor/${vendorIds.kids}`,
      outingsOwner,
      {
        categoryId: resources.kids.categoryId,
        type: 'outings',
        subtype: 'x'.repeat(41),
        nameAr: 'مكان تجريبي — نوع طويل',
        pricePerUnit: 10,
      },
    );
    expect(tooLong.status).toBe(400);
    // subtype على مورد مش مكان ألعاب -> 400.
    const onField = await req(
      'POST',
      `/resources/vendor/${vendorIds.kids}`,
      outingsOwner,
      {
        categoryId: resources.kids.categoryId,
        type: 'field',
        subtype: 'kids_play',
        nameAr: 'ملعب تجريبي — subtype',
        pricePerUnit: 10,
      },
    );
    expect(onField.status).toBe(400);
    // PATCH بنوع صحيح يمشي ويرجع — ثم الاستعادة.
    const patched = await req(
      'PATCH',
      `/resources/${resources.playstation.id}`,
      outingsOwner,
      { subtype: 'bowling' },
    );
    expect([200, 201]).toContain(patched.status);
    expect(patched.body.subtype).toBe('bowling');
    const restored = await req(
      'PATCH',
      `/resources/${resources.playstation.id}`,
      outingsOwner,
      { subtype: 'playstation' },
    );
    expect([200, 201]).toContain(restored.status);
    expect(restored.body.subtype).toBe('playstation');
  });
});
