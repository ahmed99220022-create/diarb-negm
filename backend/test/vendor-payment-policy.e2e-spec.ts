// Typed view of the JSON this spec reads back from the API: every
// field the assertions below touch, with the type they rely on.
type ApiBody = {
  [key: string]: unknown;
  balanceDue: number;
  balanceMethod: string;
  balancePaidAt: number;
  balancePaidMethod: string;
  body: ApiBody;
  bookingNumber: string;
  depositAmount: number;
  depositPaid: number;
  doctor: ApiBody;
  field: ApiBody;
  hall: ApiBody;
  hold: number;
  holdCash: number;
  holdOnline: number;
  id: string;
  kind: string;
  length: number;
  lines: ApiBody[];
  nameAr: string;
  no: string;
  paid: number;
  paidAmount: number;
  paidCash: number;
  paidCashAmount: number;
  paidOnline: number;
  paidOnlineAmount: number;
  paymentMode: string;
  paymentStatus: string;
  status: string;
  table: ApiBody[];
  token: string;
  totalPrice: number;
  vendorDepositAmount: number;
  vendorId: string;
};

// find() can miss: fail loudly here instead of dereferencing undefined
// later (the specs assert these rows exist right after looking them up).
const must = <T>(value: T | undefined, label = 'expected row'): T => {
  if (value === undefined) throw new Error(`missing ${label}`);
  return value;
};
// قرار أحمد 2026-12-08 20:24 + 20:26 + 20:29 + 20:30 + 20:31 — يلغي
// قاعدة «ملعب ودكتور = كامل إجباري» (فرع fix-field-booking-fullpay):
// كل تاجر هو اللي يحدد سياسة الدفع بتاعته من 4 اختيارات —
// online_full (كله أونلاين) / cash_full (كله كاش) / split_cash
// (جزء أونلاين + الباقي كاش عند الحضور) / split_online (جزء أونلاين
// + الباقي أونلاين عند الحضور) — والعميل يشوف بس الطرق اللي التاجر
// اختارها. الافتراضي لأي تاجر لسه مظبطش سياسته: online_full.
// التقارير المالية بتعكس التقسيمة لكل الأدوار: مدفوع أونلاين /
// مدفوع كاش / معلّق أونلاين / معلّق كاش، والإجماليات بتتصالح
// (paid = paidOnline + paidCash، hold = holdOnline + holdCash).
// عمولة الموظف على التاجر اللي جابه بتتراكم مع كل دفعة (انظر
// bookingPaymentParts في finance-buckets.spec.ts).
//
// Real HTTP against $API_BASE (default http://localhost:3000), exactly
// like seed-bookable.e2e-spec.ts: the local API must be running with a
// seeded DB (SEED=true). OWNER_PASSWORD + SEED_DEFAULT_PASSWORD env.
//
// Rules covered:
//   P0  default (no policy): field partial receipt -> 400; full -> paid
//   P1  split_online field: deposit via mark-paid -> partially_paid;
//       report paidOnline=50 holdOnline=50; balance receipt -> paid
//   P2  split_cash field: deposit receipt -> partially_paid; report
//       holdCash=50; online balance receipt AND mark-paid -> 400;
//       confirm-cash (vendor) -> paid, paidCash=50, report splits
//   P3  cash_full doctor: online method at creation -> 400; cash
//       creation -> confirmed + pending_cod; online receipt -> 400;
//       confirm-cash (vendor) -> paid, paidCash=200
//   P4  online_full doctor: cash method at creation -> 400; full
//       online receipt -> paid
//   P5  hall explicit split_online (regression): deposit -> partially_paid,
//       balance -> paid (resource deposit, not vendor deposit)
//   P6  table (regression): total IS the deposit (50); full receipt -> paid
//   P7  policy-save validation (vendor owner): split with cash-only
//       methods -> 400; cash_full without cash -> 400; deposit < 10
//       -> 400; unknown mode -> 400; owner changing policy -> 403
//   P8  report splits reconcile over the split lines created here:
//       paid = paidOnline + paidCash, hold = holdOnline + holdCash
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

// تفاصيل الدفع الأصلية للتجار (من seed.ts — BOOKABLE_SEED_PAYMENTS):
// whole-object replace في PATCH، فلازم ترجع زي ما هي عند الاستعادة.
const SEED_DETAILS: Record<string, Record<string, unknown>> = {
  field: { instapay: 'academy@instapay', instapayName: 'أكاديمية النجوم' },
  doctor: {
    instapay: 'dr-ahmed-samy@instapay',
    instapayName: 'دكتور أحمد سامي',
  },
  hall: { instapay: 'layalina-hall@instapay', instapayName: 'قاعة ليالينا' },
};

describe('vendor payment policy (Ahmed 2026-12-08)', () => {
  let customer: string;
  let owner: string;
  let fieldOwner: string;
  let doctorOwner: string;
  let hallOwner: string;
  let resources: Record<string, ApiBody>;
  let vendorIds: Record<string, string>;
  const createdIds: string[] = [];
  const createdNos: string[] = [];

  beforeAll(async () => {
    customer = await loginAs('01000000003');
    owner = await ownerToken();
    fieldOwner = await loginAs('01000000006');
    doctorOwner = await loginAs('01000000005');
    hallOwner = await loginAs('01000000011');
    const byType: Record<string, ApiBody[]> = {};
    for (const type of ['field', 'doctor', 'hall', 'table']) {
      const r = await req('GET', `/resources?type=${type}`, customer);
      expect(r.status).toBe(200);
      expect(Array.isArray(r.body)).toBe(true);
      expect(r.body.length).toBeGreaterThan(0);
      byType[type] = r.body as unknown as ApiBody[];
    }
    resources = {
      field: must(
        byType.field.find(
          (x: ApiBody) => x.nameAr === 'ملعب أكاديمية المستقبل',
        ),
        'field',
      ),
      doctor: must(
        byType.doctor.find(
          (x: ApiBody) => x.nameAr === 'عيادة د. أحمد سامي — طب الأطفال',
        ),
        'doctor',
      ),
      hall: must(
        byType.hall.find((x: ApiBody) => x.nameAr === 'قاعة ليالينا للأفراح'),
        'hall',
      ),
      table: must(
        byType.table.find(
          (x: ApiBody) => x.nameAr === 'طاولة — مطعم دار الضيافة',
        ),
        'table',
      ),
    };
    for (const res of Object.values(resources)) {
      expect(res).toBeTruthy();
    }
    vendorIds = {
      field: resources.field.vendorId,
      doctor: resources.doctor.vendorId,
      hall: resources.hall.vendorId,
    };
  });

  afterAll(async () => {
    // استعادة سياسات التجار التلاتة للأصل (وضع قديم: بلا سياسة +
    // بلا عربون + تفاصيل الـ seed + قائمة مفعّلة null).
    for (const key of ['field', 'doctor', 'hall'] as const) {
      const token =
        key === 'field'
          ? fieldOwner
          : key === 'doctor'
            ? doctorOwner
            : hallOwner;
      await req('PATCH', `/vendors/${vendorIds[key]}/payment-details`, token, {
        paymentDetails: SEED_DETAILS[key],
        enabledPaymentMethods: null,
        paymentMode: null,
        depositAmount: null,
      });
    }
    for (const id of createdIds) {
      await req('POST', `/bookings/${id}/cancel`, customer, {});
    }
  });

  async function setPolicy(
    key: 'field' | 'doctor' | 'hall',
    token: string,
    mode: string | null,
    deposit: number | null,
    enabled: string[],
  ) {
    const { status, body } = await req(
      'PATCH',
      `/vendors/${vendorIds[key]}/payment-details`,
      token,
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
    expectedStatus = 'awaiting_payment_confirmation',
  ) {
    const { status, body } = await req('POST', '/bookings', customer, {
      resourceId,
      paymentMethod: 'instapay',
      ...extra,
    });
    expect([200, 201]).toContain(status);
    expect(body.id).toBeTruthy();
    expect(body.status).toBe(expectedStatus);
    createdIds.push(body.id);
    createdNos.push(body.bookingNumber);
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
    const line = must(
      rep.body.lines.find(
        (l) => l.kind === 'booking' && l.no === bookingNumber,
      ),
      'line',
    );
    expect(line).toBeTruthy();
    return line;
  }

  it('P0 — default: vendor without a policy is online_full; partial receipt 400; full confirms to paid', async () => {
    const b = await createBooking(resources.field.id, {
      date: '2027-04-10',
      startTime: '17:00',
      hoursCount: 1,
    });
    const total = Number(b.totalPrice);
    expect(total).toBe(100);
    // اللقطة بتخزّن الوضع الفعّال: تاجر بلا سياسة = online_full.
    expect(b.paymentMode).toBe('online_full');
    const partial = await submitReceipt(b.id, 'VP-P0-PART', 50);
    expect(partial.status).toBe(400);
    const full = await submitReceipt(b.id, 'VP-P0-FULL', total);
    expect([200, 201]).toContain(full.status);
    expect(full.body.paymentStatus).toBe('receipt_submitted');
    const conf = await confirmReceipt(b.id);
    expect([200, 201]).toContain(conf.status);
    expect(conf.body.paymentStatus).toBe('paid');
    expect(Number(conf.body.paidAmount)).toBe(total);
    expect(Number(conf.body.paidOnlineAmount)).toBe(total);
    expect(Number(conf.body.paidCashAmount)).toBe(0);
    expect(conf.body.status).toBe('confirmed');
  });

  it('P1 — split_online field: deposit via mark-paid -> partially_paid; report paidOnline=50 holdOnline=50; balance receipt -> paid', async () => {
    await setPolicy('field', fieldOwner, 'split_online', 50, ['instapay']);
    const b = await createBooking(resources.field.id, {
      date: '2027-04-11',
      startTime: '17:00',
      hoursCount: 1,
    });
    const total = Number(b.totalPrice);
    expect(total).toBe(100);
    expect(b.paymentMode).toBe('split_online');
    expect(b.balanceMethod).toBe('online');
    expect(Number(b.vendorDepositAmount)).toBe(50);
    // العربون عبر mark-paid (إعلان العميل عن التحويل).
    const mp = await req('POST', `/bookings/${b.id}/mark-paid`, customer, {
      receiptNumber: 'VP-P1-DEP',
      amount: 50,
    });
    expect([200, 201]).toContain(mp.status);
    expect(mp.body.paymentStatus).toBe('receipt_submitted');
    const confDep = await confirmReceipt(b.id);
    expect([200, 201]).toContain(confDep.status);
    expect(confDep.body.paymentStatus).toBe('partially_paid');
    expect(Number(confDep.body.paidAmount)).toBe(50);
    expect(Number(confDep.body.depositPaid)).toBe(50);
    expect(Number(confDep.body.balanceDue)).toBe(50); // total 100 − paid 50
    // التقرير وهو جزئي: مدفوع أونلاين 50، معلّق أونلاين 50، كاش صفر.
    const line = await reportLine(b.bookingNumber);
    expect(Number(line.paid)).toBe(50);
    expect(Number(line.paidOnline)).toBe(50);
    expect(Number(line.paidCash)).toBe(0);
    expect(Number(line.hold)).toBe(50);
    expect(Number(line.holdOnline)).toBe(50);
    expect(Number(line.holdCash)).toBe(0);
    // الباقي أونلاين -> مدفوع كامل.
    const bal = await submitReceipt(b.id, 'VP-P1-BAL', 50);
    expect([200, 201]).toContain(bal.status);
    const confBal = await confirmReceipt(b.id);
    expect([200, 201]).toContain(confBal.status);
    expect(confBal.body.paymentStatus).toBe('paid');
    expect(Number(confBal.body.paidAmount)).toBe(total);
    expect(Number(confBal.body.paidOnlineAmount)).toBe(total);
    const line2 = await reportLine(b.bookingNumber);
    expect(Number(line2.paid)).toBe(100);
    expect(Number(line2.paidOnline)).toBe(100);
    expect(Number(line2.hold)).toBe(0);
  });

  it('P2 — split_cash field: deposit -> partially_paid; report holdCash=50; online balance receipt 400; confirm-cash -> paid, paidCash=50', async () => {
    await setPolicy('field', fieldOwner, 'split_cash', 50, [
      'instapay',
      'cash_on_delivery',
    ]);
    const b = await createBooking(resources.field.id, {
      date: '2027-04-12',
      startTime: '17:00',
      hoursCount: 1,
    });
    const total = Number(b.totalPrice);
    expect(total).toBe(100);
    expect(b.paymentMode).toBe('split_cash');
    expect(b.balanceMethod).toBe('cash_on_delivery');
    const dep = await submitReceipt(b.id, 'VP-P2-DEP', 50);
    expect([200, 201]).toContain(dep.status);
    const confDep = await confirmReceipt(b.id);
    expect([200, 201]).toContain(confDep.status);
    expect(confDep.body.paymentStatus).toBe('partially_paid');
    expect(Number(confDep.body.paidAmount)).toBe(50);
    // التقرير وهو جزئي: مدفوع أونلاين 50، معلّق كاش 50.
    const line = await reportLine(b.bookingNumber);
    expect(Number(line.paid)).toBe(50);
    expect(Number(line.paidOnline)).toBe(50);
    expect(Number(line.paidCash)).toBe(0);
    expect(Number(line.hold)).toBe(50);
    expect(Number(line.holdOnline)).toBe(0);
    expect(Number(line.holdCash)).toBe(50);
    // الباقي كاش: لا إيصال أونلاين ولا إعلان تحويل للباقي.
    const balReceipt = await submitReceipt(b.id, 'VP-P2-BAL', 50);
    expect(balReceipt.status).toBe(400);
    const balMp = await req('POST', `/bookings/${b.id}/mark-paid`, customer, {
      receiptNumber: 'VP-P2-BALMP',
      amount: 50,
    });
    expect(balMp.status).toBe(400);
    // التاجر بيأكد استلام الكاش عند الحضور.
    const cash = await confirmCash(b.id, fieldOwner);
    expect([200, 201]).toContain(cash.status);
    expect(cash.body.paymentStatus).toBe('paid');
    expect(Number(cash.body.paidAmount)).toBe(total);
    expect(Number(cash.body.paidOnlineAmount)).toBe(50);
    expect(Number(cash.body.paidCashAmount)).toBe(50);
    expect(cash.body.balancePaidMethod).toBe('cash_on_delivery');
    expect(cash.body.balancePaidAt).toBeTruthy();
    const line2 = await reportLine(b.bookingNumber);
    expect(Number(line2.paid)).toBe(100);
    expect(Number(line2.paidOnline)).toBe(50);
    expect(Number(line2.paidCash)).toBe(50);
    expect(Number(line2.hold)).toBe(0);
  });

  it('P3 — cash_full doctor: online method at creation 400; cash creation -> confirmed + pending_cod; online receipt 400; confirm-cash -> paid', async () => {
    await setPolicy('doctor', doctorOwner, 'cash_full', null, [
      'cash_on_delivery',
      'instapay',
    ]);
    // أونلاين مرفوض عند الإنشاء لتاجر كله-كاش.
    const bad = await req('POST', '/bookings', customer, {
      resourceId: resources.doctor.id,
      paymentMethod: 'instapay',
      date: '2027-04-13',
      startTime: '18:00',
      patientName: 'أحمد محمد علي حسن',
    });
    expect(bad.status).toBe(400);
    const b = await createBooking(
      resources.doctor.id,
      {
        date: '2027-04-13',
        startTime: '18:00',
        patientName: 'أحمد محمد علي حسن',
        paymentMethod: 'cash_on_delivery',
      },
      'confirmed',
    );
    const total = Number(b.totalPrice);
    expect(total).toBe(200);
    expect(b.paymentMode).toBe('cash_full');
    expect(b.paymentStatus).toBe('pending_cod');
    // مفيش إيصال أونلاين لحجز كله-كاش.
    const rc = await submitReceipt(b.id, 'VP-P3-RC', total);
    expect(rc.status).toBe(400);
    // التاجر بيأكد استلام الكاش عند الحضور.
    const cash = await confirmCash(b.id, doctorOwner);
    expect([200, 201]).toContain(cash.status);
    expect(cash.body.paymentStatus).toBe('paid');
    expect(Number(cash.body.paidAmount)).toBe(total);
    expect(Number(cash.body.paidCashAmount)).toBe(total);
    expect(Number(cash.body.paidOnlineAmount)).toBe(0);
    const line = await reportLine(b.bookingNumber);
    expect(Number(line.paid)).toBe(200);
    expect(Number(line.paidCash)).toBe(200);
    expect(Number(line.paidOnline)).toBe(0);
    expect(Number(line.hold)).toBe(0);
  });

  it('P4 — online_full doctor: cash method at creation 400; full online receipt -> paid', async () => {
    await setPolicy('doctor', doctorOwner, 'online_full', null, ['instapay']);
    const bad = await req('POST', '/bookings', customer, {
      resourceId: resources.doctor.id,
      paymentMethod: 'cash_on_delivery',
      date: '2027-04-14',
      startTime: '18:00',
      patientName: 'أحمد محمد علي حسن',
    });
    expect(bad.status).toBe(400);
    const b = await createBooking(resources.doctor.id, {
      date: '2027-04-14',
      startTime: '18:00',
      patientName: 'أحمد محمد علي حسن',
    });
    const total = Number(b.totalPrice);
    expect(total).toBe(200);
    const full = await submitReceipt(b.id, 'VP-P4-FULL', total);
    expect([200, 201]).toContain(full.status);
    const conf = await confirmReceipt(b.id);
    expect([200, 201]).toContain(conf.status);
    expect(conf.body.paymentStatus).toBe('paid');
    expect(Number(conf.body.paidAmount)).toBe(total);
  });

  it('P5 — hall explicit split_online (regression): deposit -> partially_paid, balance -> paid', async () => {
    // القاعة ليها عربون على المورد نفسه (3000)؛ سياسة التقسيم
    // بتحتاج عربون تاجر صريح دايمًا (10–100000) فبنمرّر نفس الرقم —
    // مسار الحجز للقاعة بيستخدم عربون المورد، وعربون التاجر هنا
    // مجرد استيفاء لقاعدة السياسة الموحّدة.
    await setPolicy('hall', hallOwner, 'split_online', 3000, ['instapay']);
    const b = await createBooking(resources.hall.id, {
      date: '2027-04-15',
      startTime: '12:00',
      hoursCount: 1,
    });
    const total = Number(b.totalPrice);
    const deposit = Number(b.depositAmount);
    expect(total).toBeGreaterThan(0);
    expect(deposit).toBeGreaterThan(0);
    expect(deposit).toBeLessThan(total);
    const balance = total - deposit;
    expect(b.paymentMode).toBe('split_online');
    const dep = await submitReceipt(b.id, 'VP-P5-DEP', deposit);
    expect([200, 201]).toContain(dep.status);
    const confDep = await confirmReceipt(b.id);
    expect([200, 201]).toContain(confDep.status);
    expect(confDep.body.paymentStatus).toBe('partially_paid');
    expect(Number(confDep.body.depositPaid)).toBe(deposit);
    expect(Number(confDep.body.balanceDue)).toBe(balance);
    const line = await reportLine(b.bookingNumber);
    expect(Number(line.paid)).toBe(deposit);
    expect(Number(line.paidOnline)).toBe(deposit);
    expect(Number(line.hold)).toBe(balance);
    expect(Number(line.holdOnline)).toBe(balance);
    expect(Number(line.holdCash)).toBe(0);
    const bal = await submitReceipt(b.id, 'VP-P5-BAL', balance);
    expect([200, 201]).toContain(bal.status);
    const confBal = await confirmReceipt(b.id);
    expect([200, 201]).toContain(confBal.status);
    expect(confBal.body.paymentStatus).toBe('paid');
    expect(Number(confBal.body.paidAmount)).toBe(total);
  });

  it('P6 — table (regression): total IS the deposit (50); full receipt -> paid', async () => {
    const b = await createBooking(resources.table.id, {
      date: '2027-04-16',
      startTime: '12:00',
      hoursCount: 1,
    });
    const total = Number(b.totalPrice);
    expect(total).toBe(50);
    const full = await submitReceipt(b.id, 'VP-P6-FULL', total);
    expect([200, 201]).toContain(full.status);
    const conf = await confirmReceipt(b.id);
    expect([200, 201]).toContain(conf.status);
    expect(conf.body.paymentStatus).toBe('paid');
    expect(Number(conf.body.paidAmount)).toBe(total);
  });

  it('P7 — policy-save validation: bad policies 400; owner changing policy 403', async () => {
    // تقسيم بلا طريقة رقمية (كاش بس) -> 400.
    const noDirect = await req(
      'PATCH',
      `/vendors/${vendorIds.field}/payment-details`,
      fieldOwner,
      {
        paymentDetails: SEED_DETAILS.field,
        enabledPaymentMethods: ['cash_on_delivery'],
        paymentMode: 'split_online',
        depositAmount: 50,
      },
    );
    expect(noDirect.status).toBe(400);
    // كله-كاش بلا كاش مفعّل -> 400.
    const noCash = await req(
      'PATCH',
      `/vendors/${vendorIds.field}/payment-details`,
      fieldOwner,
      {
        paymentDetails: SEED_DETAILS.field,
        enabledPaymentMethods: ['instapay'],
        paymentMode: 'cash_full',
        depositAmount: null,
      },
    );
    expect(noCash.status).toBe(400);
    // عربون أقل من 10 -> 400.
    const smallDep = await req(
      'PATCH',
      `/vendors/${vendorIds.field}/payment-details`,
      fieldOwner,
      {
        paymentDetails: SEED_DETAILS.field,
        enabledPaymentMethods: ['instapay'],
        paymentMode: 'split_cash',
        depositAmount: 5,
      },
    );
    expect(smallDep.status).toBe(400);
    // وضع غير معروف -> 400.
    const badMode = await req(
      'PATCH',
      `/vendors/${vendorIds.field}/payment-details`,
      fieldOwner,
      {
        paymentDetails: SEED_DETAILS.field,
        enabledPaymentMethods: ['instapay'],
        paymentMode: 'half_now',
        depositAmount: null,
      },
    );
    expect(badMode.status).toBe(400);
    // المالك مبيغيرش سياسة التاجر -> 403 (القرار للتاجر).
    const ownerChange = await req(
      'PATCH',
      `/vendors/${vendorIds.field}/payment-details`,
      owner,
      {
        paymentDetails: SEED_DETAILS.field,
        enabledPaymentMethods: ['instapay'],
        paymentMode: 'cash_full',
        depositAmount: null,
      },
    );
    expect(ownerChange.status).toBe(403);
  });

  it('P8 — report splits reconcile over the split lines created here', async () => {
    const rep = await req(
      'GET',
      '/finance/report?from=2026-01-01&to=2027-12-31',
      owner,
    );
    expect(rep.status).toBe(200);
    const mine = rep.body.lines.filter(
      (l) => l.kind === 'booking' && createdNos.includes(l.no),
    );
    expect(mine.length).toBeGreaterThanOrEqual(5);
    let paid = 0,
      paidOnline = 0,
      paidCash = 0,
      hold = 0,
      holdOnline = 0,
      holdCash = 0;
    for (const l of mine) {
      expect(Number(l.paid)).toBe(
        Number(l.paidOnline ?? 0) + Number(l.paidCash ?? 0),
      );
      expect(Number(l.hold)).toBe(
        Number(l.holdOnline ?? 0) + Number(l.holdCash ?? 0),
      );
      paid += Number(l.paid);
      paidOnline += Number(l.paidOnline ?? 0);
      paidCash += Number(l.paidCash ?? 0);
      hold += Number(l.hold);
      holdOnline += Number(l.holdOnline ?? 0);
      holdCash += Number(l.holdCash ?? 0);
    }
    expect(paid).toBe(paidOnline + paidCash);
    expect(hold).toBe(holdOnline + holdCash);
    // فيه كاش فعلي في التقسيمة (P2 + P3).
    expect(paidCash).toBeGreaterThan(0);
  });
});
