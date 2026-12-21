// Typed view of the JSON this spec reads back from the API: every
// field the assertions below touch, with the type they rely on.
type ApiBody = {
  [key: string]: unknown;
  balanceDue: number;
  balanceMethod: string;
  body: ApiBody;
  bookedStartTimes: string[];
  bookingNumber: string;
  carsKind: string;
  commission: number;
  commissionPercent: number;
  from: string;
  id: string;
  kind: string;
  length: number;
  lines: ApiBody[];
  maxBookingsPerHalfHour: number;
  maxBookingsPerHour: number;
  message: string;
  nameAr: string;
  no: string;
  paid: number;
  paidAmount: number;
  paidCashAmount: number;
  paidOnlineAmount: number;
  paymentMode: string;
  paymentStatus: string;
  price: number;
  pricePerUnit: number;
  revenueModel: string;
  slug: string;
  status: string;
  subscription: string;
  to: string;
  token: string;
  totalPrice: number;
  type: string;
  vendor: ApiBody;
  vendorDepositAmount: number;
  vendorId: string;
  workingHours: ApiBody;
};

// find() can miss: fail loudly here instead of dereferencing undefined
// later (the specs assert these rows exist right after looking them up).
const must = <T>(value: T | undefined, label = 'expected row'): T => {
  if (value === undefined) throw new Error(`missing ${label}`);
  return value;
};
// Cars section split into 4 subtypes (Ahmed 2026-12-09).
// Real HTTP against $API_BASE (default http://localhost:3000), like
// outings-games.e2e-spec.ts: the local API must be running with a
// seeded DB (SEED=true). OWNER_PASSWORD + SEED_DEFAULT_PASSWORD env.
// كل سويت بيشتغل على قاعدة جديدة (fresh seed) فتواريخ 2027 فاضية.
//
// Rules covered:
//   C1  seeded cars vendors carry carsKind: used / new / rental /
//       workshop (b-car1 / b-car3 / b-car4 / b-car2)
//   C2  used-car ad: free (price 0, paid 0, no receipt) + owner
//       approval passes WITHOUT the D-05 payment gate (like estate)
//   C3  new-car ad: resident 403; new-cars vendor free + D-05 exempt
//   C4  a rental vendor's car ad is NOT free: unpaid creation -> 400
//       (D-05 at creation); paid creation (150 + receipt) -> 201 at
//       150, then owner approval passes
//   C5  seeded rental resource: type 'rental', 800 EGP/day, hours
//       09:00–21:00, capacity 1
//   C6  rental booking by the day: total = daily rate (800); a second
//       booking the same day -> 409 (one car = one booking per day)
//   C7  availability after a rental booking: the whole day is closed
//       (all 24 hours in bookedStartTimes)
//   C8  vendor policy (split_cash + deposit 300): deposit receipt ->
//       partially_paid; vendor confirm-cash -> paid, paidCash = 500
//   C9  commission snapshot: rental vendor on commission 10% -> a
//       paid rental booking reports commission 80 in finance
//   C10 payment-details gates: used / new / workshop vendors -> 400;
//       rental vendor -> 200 (restored after)
//   C11 resource gates: 'rental' resource on a used vendor -> 400;
//       on the rental vendor -> 201
//   C12 workshop service booking -> 400 (contact-only, like estate)
//   C13 approval with carsKind + revenue-model gate: rental vendor
//       approved with commission -> 200; used vendor approved with
//       commission -> 400; carsKind on a non-cars join -> 400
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

// تفاصيل الدفع الأصلية لمكتب التأجير (من seed.ts —
// BOOKABLE_SEED_PAYMENTS): whole-object replace في PATCH، فلازم ترجع
// زي ما هي عند الاستعادة.
const RENTAL_SEED_DETAILS = {
  instapay: 'nour-rental@instapay',
  instapayName: 'مكتب النور لتأجير السيارات',
};

describe('cars subtypes (Ahmed 2026-12-09)', () => {
  let customer: string;
  let owner: string;
  let carsOwner: string;
  let vendorsByName: Record<string, ApiBody>;
  let rentalRes: ApiBody;
  let carsCatId: string;
  let rentalTermsBefore: { revenueModel: string; commissionPercent: number };
  const createdIds: string[] = [];

  beforeAll(async () => {
    customer = await loginAs('01000000003');
    owner = await ownerToken();
    carsOwner = await loginAs('01000000010');
    const vendors = await req('GET', '/vendors', customer);
    expect(vendors.status).toBe(200);
    vendorsByName = {};
    for (const v of vendors.body as unknown as ApiBody[])
      vendorsByName[v.nameAr] = v;
    for (const n of [
      'معرض النور للسيارات',
      'معرض الفجر للسيارات الجديدة',
      'مكتب النور لتأجير السيارات',
      'مركز الأمان لصيانة السيارات',
    ]) {
      expect(vendorsByName[n]).toBeTruthy();
    }
    const res = await req('GET', '/resources?type=rental', customer);
    expect(res.status).toBe(200);
    rentalRes = must(
      (res.body as unknown as ApiBody[]).find(
        (x: ApiBody) => x.nameAr === 'تويوتا كورولا 2022 — للإيجار',
      ),
      'rentalRes',
    );
    expect(rentalRes).toBeTruthy();
    const cats = await req('GET', '/categories', customer);
    expect(cats.status).toBe(200);
    carsCatId = must(
      (cats.body as unknown as ApiBody[]).find(
        (c: ApiBody) => c.slug === 'cars',
      ),
    ).id;
    expect(carsCatId).toBeTruthy();
    // شروط مكتب التأجير قبل التعديل — للاستعادة في afterAll.
    const rv = await req(
      'GET',
      `/vendors/${vendorsByName['مكتب النور لتأجير السيارات'].id}`,
      customer,
    );
    expect(rv.status).toBe(200);
    rentalTermsBefore = {
      revenueModel: rv.body.revenueModel ?? 'subscription',
      commissionPercent: Number(rv.body.commissionPercent ?? 0),
    };
  });

  afterAll(async () => {
    // استعادة سياسة مكتب التأجير + شروطه للأصل.
    const rentalId = vendorsByName['مكتب النور لتأجير السيارات'].id;
    await req('PATCH', `/vendors/${rentalId}/payment-details`, carsOwner, {
      paymentDetails: RENTAL_SEED_DETAILS,
      enabledPaymentMethods: null,
      paymentMode: null,
      depositAmount: null,
    });
    await req('PATCH', `/vendors/${rentalId}/terms`, owner, {
      revenueModel: rentalTermsBefore.revenueModel,
      commissionPercent: rentalTermsBefore.commissionPercent,
    });
    for (const id of createdIds) {
      await req('POST', `/bookings/${id}/cancel`, customer, {});
    }
  });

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

  it('C1 — seeded cars vendors carry carsKind (used / new / rental / workshop)', async () => {
    expect(vendorsByName['معرض النور للسيارات'].carsKind).toBe('used');
    expect(vendorsByName['معرض الفجر للسيارات الجديدة'].carsKind).toBe('new');
    expect(vendorsByName['مكتب النور لتأجير السيارات'].carsKind).toBe('rental');
    expect(vendorsByName['مركز الأمان لصيانة السيارات'].carsKind).toBe(
      'workshop',
    );
    const one = await req(
      'GET',
      `/vendors/${vendorsByName['مكتب النور لتأجير السيارات'].id}`,
      customer,
    );
    expect(one.status).toBe(200);
    expect(one.body.carsKind).toBe('rental');
  });

  it('C2 — used-car ad is free (price 0, paid 0) and owner approval skips D-05', async () => {
    const ad = await req('POST', '/ads', customer, {
      package: 'weekly',
      titleAr: 'هيونداي إلنترا 2018 — فابريكة',
      price: 0,
      kind: 'listing',
      itemPrice: 250000,
      targetSectionId: carsCatId,
      adType: 'سيارات ومركبات',
      description: 'مستعملة بحالة ممتازة',
      contactPhone: '01000000003',
      idempotencyKey: 'cars-c2-used',
    });
    expect([200, 201]).toContain(ad.status);
    expect(Number(ad.body.price)).toBe(0);
    expect(Number(ad.body.paidAmount ?? 0)).toBe(0);
    const review = await req('POST', `/ads/${ad.body.id}/review`, owner, {
      status: 'approved',
    });
    expect([200, 201]).toContain(review.status);
    expect(review.body.status).toBe('approved');
  });

  it('C3 — new-car ad: resident rejected, new-cars vendor free + D-05 exempt', async () => {
    // Classifieds-extra P1-2: المقيم بلا نشاط سيارات جديدة مفعَّل
    // لا ينشر «جديدة» مجانًا.
    const resident = await req('POST', '/ads', customer, {
      package: 'weekly',
      titleAr: 'تويوتا كورولا 2026 — زيرو مقيم',
      price: 0,
      kind: 'listing',
      itemPrice: 950000,
      targetSectionId: carsCatId,
      adType: 'سيارات جديدة',
      description: 'جديدة زيرو من الوكيل',
      contactPhone: '01000000003',
      idempotencyKey: 'cars-c3-new-resident',
    });
    expect(resident.status).toBe(403);
    const ad = await req('POST', '/ads', carsOwner, {
      package: 'weekly',
      titleAr: 'تويوتا كورولا 2026 — زيرو',
      price: 0,
      kind: 'listing',
      vendorId: vendorsByName['معرض الفجر للسيارات الجديدة'].id,
      itemPrice: 950000,
      targetSectionId: carsCatId,
      adType: 'سيارات جديدة',
      description: 'جديدة زيرو من الوكيل',
      contactPhone: '01000000010',
      idempotencyKey: 'cars-c3-new',
    });
    expect([200, 201]).toContain(ad.status);
    expect(Number(ad.body.price)).toBe(0);
    expect(Number(ad.body.paidAmount ?? 0)).toBe(0);
    const review = await req('POST', `/ads/${ad.body.id}/review`, owner, {
      status: 'approved',
    });
    expect([200, 201]).toContain(review.status);
    expect(review.body.status).toBe('approved');
  });

  it('C4 — a rental vendor car ad is NOT free: unpaid creation -> 400; paid creation -> 201 at 200, then approval passes', async () => {
    const rentalId = vendorsByName['مكتب النور لتأجير السيارات'].id;
    // لا فترة تجربة هنا: أيام التجربة بلا رسوم، فكانت هتصفّر عمولة
    // C9. التاجر البذري مفعّل أصلًا (activationState=active) فبوابة
    // النشر مفتوحة، والـ400 بلا دفع سببه D-05 فعلًا.
    // بلا دفع عند الإنشاء -> 400 (D-05 وقت الإنشاء: السعر لازم يبقى
    // سعر الباقة + paidAmount مساوٍ + إيصال + طريقة).
    const unpaid = await req('POST', '/ads', carsOwner, {
      package: 'weekly',
      titleAr: 'عربية للبيع من مكتب تأجير',
      price: 0,
      kind: 'listing',
      vendorId: rentalId,
      itemPrice: 300000,
      targetSectionId: carsCatId,
      adType: 'سيارات ومركبات',
      description: 'إعلان تجريبي — مكتب تأجير',
      contactPhone: '01000000010',
      idempotencyKey: 'cars-c4-rental-ad-unpaid',
    });
    expect(unpaid.status).toBe(400);
    // بالدفع الكامل عند الإنشاء -> يمشي بسعر الباقة، والاعتماد يمشي.
    const ad = await req('POST', '/ads', carsOwner, {
      package: 'monthly',
      titleAr: 'عربية للبيع من مكتب تأجير',
      price: 200,
      kind: 'listing',
      vendorId: rentalId,
      itemPrice: 300000,
      targetSectionId: carsCatId,
      adType: 'سيارات ومركبات',
      description: 'إعلان تجريبي — مكتب تأجير',
      contactPhone: '01000000010',
      paidAmount: 200,
      receiptNumber: 'CARS-C4-RCPT',
      paymentMethod: 'instapay',
      idempotencyKey: 'cars-c4-rental-ad',
    });
    expect([200, 201]).toContain(ad.status);
    expect(Number(ad.body.price)).toBe(200);
    expect(Number(ad.body.paidAmount ?? 0)).toBe(200);
    const review = await req('POST', `/ads/${ad.body.id}/review`, owner, {
      status: 'approved',
    });
    expect([200, 201]).toContain(review.status);
    expect(review.body.status).toBe('approved');
  });

  it('C5 — seeded rental resource: type rental, 800/day, 09:00–21:00, capacity 1', () => {
    expect(rentalRes.type).toBe('rental');
    expect(Number(rentalRes.pricePerUnit)).toBe(800);
    expect(rentalRes.workingHours.from).toBe('09:00');
    expect(rentalRes.workingHours.to).toBe('21:00');
    expect(Number(rentalRes.maxBookingsPerHalfHour ?? 1)).toBe(1);
    expect(Number(rentalRes.maxBookingsPerHour ?? 1)).toBe(1);
    expect(rentalRes.vendorId).toBe(
      vendorsByName['مكتب النور لتأجير السيارات'].id,
    );
  });

  it('C6 — rental booking by the day: total = daily rate; same-day second booking -> 409', async () => {
    const b = await createBooking(rentalRes.id, {
      date: '2027-06-10',
      startTime: '10:00',
      hoursCount: 1,
    });
    expect(Number(b.totalPrice)).toBe(800);
    expect(b.paymentMode).toBe('online_full');
    const second = await req('POST', '/bookings', customer, {
      resourceId: rentalRes.id,
      date: '2027-06-10',
      startTime: '14:00',
      hoursCount: 1,
      paymentMethod: 'instapay',
    });
    expect(second.status).toBe(409);
    expect(String(second.body.message || '')).toContain(
      'محجوزة بالفعل في هذا اليوم',
    );
  });

  it('C7 — availability after a rental booking: the whole day is closed', async () => {
    const av = await req(
      'GET',
      `/resources/${rentalRes.id}/availability?date=2027-06-10`,
      customer,
    );
    expect(av.status).toBe(200);
    const booked = av.body.bookedStartTimes;
    expect(Array.isArray(booked)).toBe(true);
    expect(booked.length).toBe(24);
    expect(booked).toContain('10:00');
    expect(booked).toContain('23:00');
  });

  it('C8 — split_cash policy: deposit receipt -> partially_paid; confirm-cash -> paid, paidCash = 500', async () => {
    const rentalId = vendorsByName['مكتب النور لتأجير السيارات'].id;
    const pol = await req(
      'PATCH',
      `/vendors/${rentalId}/payment-details`,
      carsOwner,
      {
        paymentDetails: RENTAL_SEED_DETAILS,
        enabledPaymentMethods: ['instapay'],
        paymentMode: 'split_cash',
        depositAmount: 300,
      },
    );
    expect([200, 201]).toContain(pol.status);
    expect(pol.body.paymentMode).toBe('split_cash');
    const b = await createBooking(rentalRes.id, {
      date: '2027-06-11',
      startTime: '10:00',
      hoursCount: 1,
    });
    expect(Number(b.totalPrice)).toBe(800);
    expect(b.paymentMode).toBe('split_cash');
    expect(Number(b.vendorDepositAmount)).toBe(300);
    expect(b.balanceMethod).toBe('cash_on_delivery');
    const dep = await submitReceipt(b.id, 'CARS-C8-DEP', 300);
    expect([200, 201]).toContain(dep.status);
    const confDep = await confirmReceipt(b.id);
    expect([200, 201]).toContain(confDep.status);
    expect(confDep.body.paymentStatus).toBe('partially_paid');
    expect(Number(confDep.body.paidAmount)).toBe(300);
    expect(Number(confDep.body.balanceDue)).toBe(500);
    const cc = await req(
      'POST',
      `/bookings/${b.id}/confirm-cash`,
      carsOwner,
      {},
    );
    expect([200, 201]).toContain(cc.status);
    expect(cc.body.paymentStatus).toBe('paid');
    expect(Number(cc.body.paidOnlineAmount)).toBe(300);
    expect(Number(cc.body.paidCashAmount)).toBe(500);
  });

  it('C9 — commission snapshot: rental vendor on commission 10% -> paid booking reports commission 80', async () => {
    const rentalId = vendorsByName['مكتب النور لتأجير السيارات'].id;
    // السياسة رجعت للافتراضي (online_full) في afterAll فقط — هنا
    // C8 غيّرها لـ split_cash، فرجّعها الأول قبل اختبار العمولة.
    const pol = await req(
      'PATCH',
      `/vendors/${rentalId}/payment-details`,
      carsOwner,
      {
        paymentDetails: RENTAL_SEED_DETAILS,
        enabledPaymentMethods: ['instapay'],
        paymentMode: null,
        depositAmount: null,
      },
    );
    expect([200, 201]).toContain(pol.status);
    const terms = await req('PATCH', `/vendors/${rentalId}/terms`, owner, {
      revenueModel: 'commission',
      commissionPercent: 10,
    });
    expect([200, 201]).toContain(terms.status);
    const b = await createBooking(rentalRes.id, {
      date: '2027-06-12',
      startTime: '10:00',
      hoursCount: 1,
    });
    expect(Number(b.totalPrice)).toBe(800);
    const full = await submitReceipt(b.id, 'CARS-C9-FULL', 800);
    expect([200, 201]).toContain(full.status);
    const conf = await confirmReceipt(b.id);
    expect([200, 201]).toContain(conf.status);
    expect(conf.body.paymentStatus).toBe('paid');
    const line = await reportLine(b.bookingNumber);
    expect(Number(line.paid)).toBe(800);
    expect(Number(line.commission)).toBe(80);
  });

  it('C10 — payment-details gates: used / new / workshop -> 400; rental -> 200', async () => {
    const usedId = vendorsByName['معرض النور للسيارات'].id;
    const newId = vendorsByName['معرض الفجر للسيارات الجديدة'].id;
    const wsId = vendorsByName['مركز الأمان لصيانة السيارات'].id;
    const rentalId = vendorsByName['مكتب النور لتأجير السيارات'].id;
    const details = {
      paymentDetails: { instapay: 'x@test', instapayName: 'تجريبي' },
      enabledPaymentMethods: ['instapay'],
    };
    for (const id of [usedId, newId, wsId]) {
      const r = await req(
        'PATCH',
        `/vendors/${id}/payment-details`,
        carsOwner,
        details,
      );
      expect(r.status).toBe(400);
    }
    const ok = await req(
      'PATCH',
      `/vendors/${rentalId}/payment-details`,
      carsOwner,
      {
        paymentDetails: RENTAL_SEED_DETAILS,
        enabledPaymentMethods: ['instapay'],
      },
    );
    expect([200, 201]).toContain(ok.status);
  });

  it('C11 — resource gates: rental resource on a used vendor -> 400; on the rental vendor -> 201', async () => {
    const usedId = vendorsByName['معرض النور للسيارات'].id;
    const rentalId = vendorsByName['مكتب النور لتأجير السيارات'].id;
    const bad = await req('POST', `/resources/vendor/${usedId}`, carsOwner, {
      categoryId: carsCatId,
      type: 'rental',
      nameAr: 'عربية تجريبية — مستعمل',
      pricePerUnit: 500,
      workingHours: { from: '09:00', to: '21:00', slotMinutes: 60 },
    });
    expect(bad.status).toBe(400);
    const good = await req('POST', `/resources/vendor/${rentalId}`, carsOwner, {
      categoryId: carsCatId,
      type: 'rental',
      nameAr: 'هيونداي إلنترا 2020 — للإيجار (اختبار)',
      pricePerUnit: 600,
      workingHours: { from: '09:00', to: '21:00', slotMinutes: 60 },
    });
    expect([200, 201]).toContain(good.status);
    expect(good.body.type).toBe('rental');
    expect(Number(good.body.pricePerUnit)).toBe(600);
  });

  it('C12 — workshop service booking -> 400 (contact-only, like estate)', async () => {
    const wsId = vendorsByName['مركز الأمان لصيانة السيارات'].id;
    const prods = await req('GET', `/vendors/${wsId}/products`, customer);
    expect(prods.status).toBe(200);
    const svc = must(
      (prods.body as unknown as ApiBody[]).find(
        (p: ApiBody) => p.kind === 'service',
      ),
      'svc',
    );
    expect(svc).toBeTruthy();
    const r = await req('POST', '/bookings/service', customer, {
      vendorId: wsId,
      productId: svc.id,
      date: '2027-06-13',
      timeSlot: 'morning',
      paymentMethod: 'instapay',
    });
    expect(r.status).toBe(400);
    expect(String(r.body.message || '')).toContain('بلا دفع');
  });

  it('C13 — approval with carsKind + revenue-model gate', async () => {
    // carsKind في قسم تاني مرفوضة.
    const cats = await req('GET', '/categories', customer);
    const restCatId = must(
      (cats.body as unknown as ApiBody[]).find(
        (c: ApiBody) => c.slug === 'restaurants',
      ),
    ).id;
    const wrongCat = await req('POST', '/vendors', customer, {
      nameAr: 'مطعم تجريبي — نوع سيارات',
      categoryId: restCatId,
      carsKind: 'rental',
      phone: '01000000991',
      area: 'وسط البلد',
      lat: 30.75,
      lng: 31.45,
    });
    expect(wrongCat.status).toBe(400);
    // تأجير + عمولة عند الاعتماد -> يمشي.
    const rentalJoin = await req('POST', '/vendors', customer, {
      nameAr: 'مكتب تجريبي للتأجير',
      categoryId: carsCatId,
      carsKind: 'rental',
      phone: '01000000992',
      area: 'وسط البلد',
      lat: 30.75,
      lng: 31.45,
    });
    expect([200, 201]).toContain(rentalJoin.status);
    const rentalVendorId = rentalJoin.body.id;
    expect(rentalVendorId).toBeTruthy();
    const ok = await req('POST', `/vendors/${rentalVendorId}/approve`, owner, {
      revenueModel: 'commission',
      commissionPercent: 10,
    });
    expect([200, 201]).toContain(ok.status);
    const got = await req('GET', `/vendors/${rentalVendorId}`, customer);
    expect(got.status).toBe(200);
    expect(got.body.carsKind).toBe('rental');
    expect(got.body.status).toBe('approved');
    // مستعملة + عمولة عند الاعتماد -> يمشي (الخيار مفتوح لكل تاجر،
    // أحمد 2026-12-09).
    const usedJoin = await req('POST', '/vendors', customer, {
      nameAr: 'معرض تجريبي مستعمل',
      categoryId: carsCatId,
      carsKind: 'used',
      phone: '01000000993',
      area: 'وسط البلد',
      lat: 30.75,
      lng: 31.45,
    });
    expect([200, 201]).toContain(usedJoin.status);
    const usedVendorId = usedJoin.body.id;
    const okUsed = await req(
      'POST',
      `/vendors/${usedVendorId}/approve`,
      owner,
      {
        revenueModel: 'commission',
        commissionPercent: 10,
      },
    );
    expect([200, 201]).toContain(okUsed.status);
    expect(okUsed.body.vendor.revenueModel).toBe('commission');
    expect(Number(okUsed.body.vendor.commissionPercent)).toBe(10);
    expect(okUsed.body.subscription).toBeFalsy();
  });

  it('C14 — default for used/new approval: no revenueModel typed -> subscription, commission 0 (Ahmed 2026-12-09)', async () => {
    for (const [name, kind, phone] of [
      ['معرض تجريبي مستعمل — افتراضي', 'used', '01000000989'],
      ['معرض تجريبي جديد — افتراضي', 'new', '01000000988'],
    ] as const) {
      const join = await req('POST', '/vendors', customer, {
        nameAr: name,
        categoryId: carsCatId,
        carsKind: kind,
        phone,
        area: 'وسط البلد',
        lat: 30.75,
        lng: 31.45,
      });
      expect([200, 201]).toContain(join.status);
      const res = await req('POST', `/vendors/${join.body.id}/approve`, owner, {
        amountMonthly: 400,
      });
      expect([200, 201]).toContain(res.status);
      expect(res.body.vendor.revenueModel).toBe('subscription');
      expect(Number(res.body.vendor.commissionPercent)).toBe(0);
      expect(res.body.subscription).toBeTruthy();
    }
  });
});
