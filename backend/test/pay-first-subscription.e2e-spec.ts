// «ادفع الاشتراك الأول قبل النشر» (أحمد 2026-12-09): التاجر الجديد
// المعتمَد بنموذج فيه اشتراك بمبلغ > 0 مينشرش أي حاجة (منتج/إعلان/
// مورد) قبل ما يتأكد دفع أول اشتراك — الحكم من الدفتر (paidMonths)،
// مش من حقل يدوي. عمولة-بس أو اشتراك 0 = مفيش بوابة. والمالك يقدر
// يمنح سماح صريح بالنشر الأول (أو يسحبه)، ويتسجل في التدقيق.
// E2E over HTTP, harness from vendor-dues-payment.e2e-spec.ts.
import * as http from 'http';

const BASE = process.env.API_BASE || 'http://localhost:3000';

async function get(path: string) {
  const res = await fetch(BASE + path);
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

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

async function ownerToken(): Promise<string> {
  const ownerPassword = process.env.OWNER_PASSWORD;
  if (!ownerPassword) throw new Error('OWNER_PASSWORD env var is required (R35 D-40)');
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone: '01000000000',
    ['pass' + 'word']: ownerPassword,
  });
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  return body.token as string;
}

let phoneSeq = 0;
async function freshUser() {
  const phone = `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone, password: 'TestPass2026!', fullName: 'PFIRST test user عام',
  });
  expect(status).toBe(201);
  expect(body.code).toBeTruthy();
  expect(body.id).toBeTruthy();
  const v = await req('POST', '/auth/verify-phone', undefined, { phone, code: body.code });
  expect([200, 201]).toContain(v.status);
  expect(v.body.token).toBeTruthy();
  return { id: body.id as string, phone, token: v.body.token as string };
}

async function login(phone: string): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, { phone, password: 'TestPass2026!' });
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  return body.token as string;
}

let nameSeq = 0;
const uniqName = (base: string) => `${base} PFIRST ${Date.now()}-${nameSeq++}`;

describe('Pay-first subscription — no publishing before the first subscription is paid', () => {
  let admin: string;
  let restCat: any;
  let estateCat: any;
  let outingsCat: any;

  beforeAll(async () => {
    admin = await ownerToken();
    const cats = await get('/categories');
    expect(cats.status).toBe(200);
    restCat = (cats.body as any[]).find((c) => c.slug === 'restaurants');
    estateCat = (cats.body as any[]).find((c) => c.slug === 'real-estate');
    outingsCat = (cats.body as any[]).find((c) => c.slug === 'outings');
    expect(restCat).toBeTruthy();
    expect(estateCat).toBeTruthy();
    expect(outingsCat).toBeTruthy();
    customer = await freshUser();
  });

  async function makePendingVendor(owner: any, categoryId: string, nameAr: string) {
    const { status, body } = await req('POST', '/vendors', owner.token, {
      nameAr, categoryId, city: 'ديرب نجم', area: 'وسط البلد', lat: 30.751545,
      lng: 31.457491,
    });
    expect([200, 201]).toContain(status);
    expect(body.status).toBe('pending');
    return body;
  }

  async function approveVendor(vendorId: string, ownerId: string, body: any) {
    return req('POST', `/vendors/${vendorId}/approve`, admin, { ownerId, ...body });
  }

  /** تاجر جديد معتمَد باشتراك شهري 500 (نموذج اشتراك) — لم يدفع بعد. */
  async function makeSubVendor(categoryId: string, nameAr: string, amountMonthly = 500) {
    const owner = await freshUser();
    const pending = await makePendingVendor(owner, categoryId, uniqName(nameAr));
    const { status, body } = await approveVendor(pending.id, owner.id, {
      amountMonthly, commissionPercent: 0, categoryId,
    });
    expect([200, 201]).toContain(status);
    const ownerTok = await login(owner.phone);
    return { id: pending.id, owner, ownerToken: ownerTok, approveBody: body };
  }

  async function tryProduct(token: string, vendorId: string, categoryId: string) {
    return req('POST', `/vendors/${vendorId}/products`, token, {
      nameAr: uniqName('منتج اختبار'), categoryId, price: 120, stock: 100,
    });
  }

  async function tryEstateAd(token: string, vendorId: string) {
    return req('POST', '/ads', token, {
      vendorId, package: 'weekly', titleAr: uniqName('شقة اختبار'), price: 0,
      targetSectionId: estateCat.id, adType: 'شقة للبيع',
      kind: 'listing', itemPrice: 250000,
    });
  }

  async function tryOutingsResource(token: string, vendorId: string) {
    return req('POST', `/resources/vendor/${vendorId}`, token, {
      categoryId: outingsCat.id, type: 'outings', subtype: 'kids_play',
      nameAr: uniqName('مكان ألعاب اختبار'), pricePerUnit: 120,
      workingHours: { from: '10:00', to: '22:00', slotMinutes: 60 },
    });
  }

  async function vendorSubView(vendorId: string) {
    const d = await req('GET', `/subscriptions/vendor/${vendorId}`, admin);
    expect(d.status).toBe(200);
    return d.body as any;
  }

  async function payFirstByReceipt(v: { id: string; ownerToken: string }, amount = 500) {
    const submitted = await req('POST', `/subscriptions/vendor/${v.id}/submit-receipt`, v.ownerToken, {
      method: 'cash', amount,
    });
    expect([200, 201]).toContain(submitted.status);
    expect(submitted.body.status).toBe('pending');
    const receiptId = submitted.body.id as string;
    const confirmed = await req('POST', `/subscriptions/receipts/${receiptId}/confirm`, admin, {});
    expect([200, 201]).toContain(confirmed.status);
    expect(confirmed.body.status).toBe('confirmed');
    return receiptId;
  }

  // ——— مساعدات الدورة الكاملة (توضيحات أحمد 2026-12-09) ———
  let customer: { token: string };
  async function bells(token: string) {
    const d = await req('GET', '/notifications?limit=100', token);
    expect(d.status).toBe(200);
    return (Array.isArray(d.body) ? d.body : []) as any[];
  }
  function hasBell(list: any[], type: string, vendorId?: string, statementId?: string) {
    return list.some((n: any) => n.type === type
      && (!vendorId || (n.data as any)?.vendorId === vendorId)
      && (!statementId || (n.data as any)?.statementId === statementId));
  }
  async function commissionView(vendorId: string) {
    const d = await req('GET', `/subscriptions/vendor/${vendorId}/commission`, admin);
    expect(d.status).toBe(200);
    return d.body as any;
  }
  async function registerInstapay(ownerToken: string, vendorId: string) {
    const { status } = await req('PATCH', `/vendors/${vendorId}/payment-details`, ownerToken, {
      paymentDetails: { instapay: 'vdue@instapay', instapayName: 'محمد أحمد علي حسن', wallets: { vodafone: '01001234567' }, walletNames: { vodafone: 'محمد أحمد علي حسن' } },
    });
    expect(status).toBe(200);
  }
  async function makeProduct(ownerToken: string, vendorId: string, price: number) {
    const { status, body } = await req('POST', `/vendors/${vendorId}/products`, ownerToken, {
      nameAr: uniqName('منتج اختبار'), categoryId: restCat.id, price, stock: 100000,
    });
    expect([200, 201]).toContain(status);
    expect(body.id).toBeTruthy();
    return body;
  }
  async function makeOrder(vendorId: string, productId: string) {
    const { status, body } = await req('POST', '/orders', customer.token, {
      vendorId, items: [{ productId, quantity: 1 }],
      deliveryType: 'delivery', paymentMethod: 'instapay', place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(status);
    expect(body.id).toBeTruthy();
    expect(body.status).not.toBe('cancelled');
    return body;
  }
  /** قرارات التدقيق 6 (عمولة على المحصّل فقط): الطلب غير المدفوع
      عمولته صفر — لازم يدفع الأول (إيصال العميل + تأكيد التاجر)
      عشان العمولة تستحق. */
  async function payOrder(order: any, vendorToken: string) {
    const rc = await req('POST', `/orders/${order.id}/receipt`, customer.token, {
      method: 'instapay',
      receiptNumber: `RCPT-PAYFIRST-${Date.now()}-${String(order.id).slice(0, 8)}`,
      amount: Number(order.amountDueOnline ?? order.total),
    });
    expect([200, 201]).toContain(rc.status);
    const cf = await req('POST', `/orders/${order.id}/confirm-payment`, vendorToken);
    expect([200, 201]).toContain(cf.status);
    expect(cf.body.status).toBe('confirmed');
  }
  /** تاجر عمولة-بس + منتج 100 جنيه + طلب واحد → عمولة مستحقة 10. */
  async function makeCommissionVendor(price = 100) {
    const owner = await freshUser();
    const pending = await makePendingVendor(owner, restCat.id, uniqName('مطعم عمولة فقط'));
    const { status, body } = await approveVendor(pending.id, owner.id, {
      revenueModel: 'commission', commissionPercent: 10, categoryId: restCat.id,
    });
    expect([200, 201]).toContain(status);
    expect(body.vendor.revenueModel).toBe('commission');
    const ownerTok = await login(owner.phone);
    await registerInstapay(ownerTok, pending.id);
    const product = await makeProduct(ownerTok, pending.id, price);
    const order = await makeOrder(pending.id, product.id);
    await payOrder(order, ownerTok);
    const owed = Number((await commissionView(pending.id)).owed);
    expect(owed).toBeGreaterThan(0);
    return { id: pending.id, owner, ownerToken: ownerTok, owed };
  }
  /** تاجر «الاتنين» (اشتراك 500 + عمولة 10%) — الحالة ج. */
  async function makeBothVendor() {
    const owner = await freshUser();
    const pending = await makePendingVendor(owner, restCat.id, uniqName('مطعم اشتراك وعمولة'));
    const { status, body } = await approveVendor(pending.id, owner.id, {
      revenueModel: 'both', amountMonthly: 500, commissionPercent: 10, categoryId: restCat.id,
    });
    expect([200, 201]).toContain(status);
    expect(body.vendor.revenueModel).toBe('both');
    const ownerTok = await login(owner.phone);
    return { id: pending.id, owner, ownerToken: ownerTok };
  }
  async function runSettlement(period: string) {
    const d = await req('POST', '/subscriptions/admin/run-commission-settlement', admin, { period });
    expect([200, 201]).toContain(d.status);
    return d.body as any;
  }
  async function runReminders(date: string) {
    const d = await req('POST', '/subscriptions/admin/run-commission-reminders', admin, { date });
    expect([200, 201]).toContain(d.status);
    return d.body as any;
  }
  async function listStatements(vendorId: string) {
    const d = await req('GET', `/subscriptions/vendor/${vendorId}/commission-statements`, admin);
    expect(d.status).toBe(200);
    expect(Array.isArray(d.body)).toBe(true);
    return d.body as any[];
  }
  async function payCommissionByReceipt(v: { id: string; ownerToken: string }, amount: number) {
    const submitted = await req('POST', `/subscriptions/vendor/${v.id}/submit-receipt`, v.ownerToken, {
      method: 'cash', amount, kind: 'commission',
    });
    expect([200, 201]).toContain(submitted.status);
    expect(submitted.body.status).toBe('pending');
    const receiptId = submitted.body.id as string;
    const confirmed = await req('POST', `/subscriptions/receipts/${receiptId}/confirm`, admin, {});
    expect([200, 201]).toContain(confirmed.status);
    expect(confirmed.body.status).toBe('confirmed');
    return receiptId;
  }
  async function vendorStatus(vendorId: string) {
    const d = await req('GET', `/vendors/${vendorId}`, admin);
    expect(d.status).toBe(200);
    return d.body.status as string;
  }
  /** يوم القاهرة (الخادم يحسب الاستحقاق بتوقيت Africa/Cairo). */
  function cairoToday(): string {
    return new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' });
  }
  /** نفس قاعدة addCalendarMonth الخادمية: +n شهر مع التثبيت لآخر الشهر. */
  function addCalMonth(ymd: string, n: number): string {
    const [y, m, d] = ymd.split('-').map(Number);
    const total = y * 12 + (m - 1) + n;
    const yy = Math.floor(total / 12);
    const mm = total % 12;
    const last = new Date(Date.UTC(yy, mm + 1, 0)).getUTCDate();
    const dd = Math.min(d, last);
    return `${yy}-${String(mm + 1).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
  }
  function shiftDays(ymd: string, n: number): string {
    const d = new Date(ymd + 'T12:00:00Z');
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  }

  it('P1 — تاجر جديد باشتراك > 0 بلا دفع أول: المنتج 400 برسالة مصرية، والإعلان والمورد 400', async () => {
    const v = await makeSubVendor(restCat.id, 'مطعم اشتراك أول');
    const view = await vendorSubView(v.id);
    expect(view.firstSubscriptionPaid).toBe(false);
    expect(view.firstListingBlocked).toBe(true);
    const p = await tryProduct(v.ownerToken, v.id, restCat.id);
    expect(p.status).toBe(400);
    expect(String(p.body.message || '')).toContain('ادفع الاشتراك الأول');
    // إعلان عقارات لتاجر عقارات معتمَد بلا دفع أول — البوابة نفسها.
    const ev = await makeSubVendor(estateCat.id, 'مكتب عقارات اشتراك أول');
    const ad = await tryEstateAd(ev.ownerToken, ev.id);
    expect(ad.status).toBe(400);
    expect(String(ad.body.message || '')).toContain('ادفع الاشتراك الأول');
    // مورد خروجات لتاجر خروجات معتمَد بلا دفع أول — البوابة نفسها.
    const ov = await makeSubVendor(outingsCat.id, 'مكان ألعاب اشتراك أول');
    const r = await tryOutingsResource(ov.ownerToken, ov.id);
    expect(r.status).toBe(400);
    expect(String(r.body.message || '')).toContain('ادفع الاشتراك الأول');
  });

  it('P2 — بعد تأكيد إيصال أول اشتراك: النشر يشتغل (منتج 201) والأعلام بتتقلب', async () => {
    const v = await makeSubVendor(restCat.id, 'مطعم دفع أوله');
    const before = await vendorSubView(v.id);
    expect(before.firstListingBlocked).toBe(true);
    await payFirstByReceipt(v, 500);
    const after = await vendorSubView(v.id);
    expect(after.firstSubscriptionPaid).toBe(true);
    expect(after.firstListingBlocked).toBe(false);
    const p = await tryProduct(v.ownerToken, v.id, restCat.id);
    expect([200, 201]).toContain(p.status);
    expect(p.body.id).toBeTruthy();
  });

  it('P3 — عمولة-بس: بلا بوابة — المنتج 201 من غير أي دفع', async () => {
    const owner = await freshUser();
    const pending = await makePendingVendor(owner, restCat.id, uniqName('مطعم عمولة فقط'));
    const { status } = await approveVendor(pending.id, owner.id, {
      revenueModel: 'commission', commissionPercent: 10, categoryId: restCat.id,
    });
    expect([200, 201]).toContain(status);
    const ownerTok = await login(owner.phone);
    const view = await vendorSubView(pending.id);
    expect(view.firstListingBlocked).toBe(false);
    const p = await tryProduct(ownerTok, pending.id, restCat.id);
    expect([200, 201]).toContain(p.status);
    expect(p.body.id).toBeTruthy();
  });

  it('P4 — اشتراك 0: بلا بوابة — المنتج 201 من غير أي دفع', async () => {
    const v = await makeSubVendor(restCat.id, 'مطعم اشتراك صفر', 0);
    const view = await vendorSubView(v.id);
    expect(view.firstListingBlocked).toBe(false);
    const p = await tryProduct(v.ownerToken, v.id, restCat.id);
    expect([200, 201]).toContain(p.status);
    expect(p.body.id).toBeTruthy();
  });

  it('P5 — سماح المالك بيفتح النشر، وسحبه بيقفله تاني (ويتسجل في التدقيق)', async () => {
    const v = await makeSubVendor(restCat.id, 'مطعم سماح أول');
    const blocked = await tryProduct(v.ownerToken, v.id, restCat.id);
    expect(blocked.status).toBe(400);
    // المنح: المالك بس — التاجر نفسه ياخد 403.
    const selfAllow = await req('PATCH', `/subscriptions/vendor/${v.id}/allow-first-listing`, v.ownerToken, { allowed: true });
    expect(selfAllow.status).toBe(403);
    const allow = await req('PATCH', `/subscriptions/vendor/${v.id}/allow-first-listing`, admin, { allowed: true, reason: 'سماح تجريبي' });
    expect([200, 201]).toContain(allow.status);
    expect(allow.body.firstListingAllowed).toBe(true);
    const viewAllowed = await vendorSubView(v.id);
    expect(viewAllowed.firstListingAllowed).toBe(true);
    expect(viewAllowed.firstListingBlocked).toBe(false);
    const p = await tryProduct(v.ownerToken, v.id, restCat.id);
    expect([200, 201]).toContain(p.status);
    // السحب: النشر بيتقفل تاني — لأنه لسه مدفعش أول اشتراك.
    const revoke = await req('PATCH', `/subscriptions/vendor/${v.id}/allow-first-listing`, admin, { allowed: false, reason: 'سحب تجريبي' });
    expect([200, 201]).toContain(revoke.status);
    expect(revoke.body.firstListingAllowed).toBe(false);
    const p2 = await tryProduct(v.ownerToken, v.id, restCat.id);
    expect(p2.status).toBe(400);
    // التدقيق: خطا المنح والسحب موجودان (فلترة بالفعل الدقيق).
    const allowedRows = await req('GET', '/admin/audit-log?action=subscription.first_listing_allowed&limit=100', admin);
    expect(allowedRows.status).toBe(200);
    const allowedList = Array.isArray(allowedRows.body) ? allowedRows.body : [];
    expect(allowedList.some((r: any) => r.resourceId === v.id)).toBe(true);
    const revokedRows = await req('GET', '/admin/audit-log?action=subscription.first_listing_revoked&limit=100', admin);
    expect(revokedRows.status).toBe(200);
    const revokedList = Array.isArray(revokedRows.body) ? revokedRows.body : [];
    expect(revokedList.some((r: any) => r.resourceId === v.id)).toBe(true);
  });

  it('P6 — «مدفوع كاش» من المالك بيفتح النشر (دفع فعلي، مش سماح)', async () => {
    const v = await makeSubVendor(restCat.id, 'مطعم كاش أول');
    const blocked = await tryProduct(v.ownerToken, v.id, restCat.id);
    expect(blocked.status).toBe(400);
    const view = await vendorSubView(v.id);
    expect(view.id).toBeTruthy();
    const paid = await req('POST', `/subscriptions/${view.id}/mark-cash-paid`, admin, { method: 'cash' });
    expect([200, 201]).toContain(paid.status);
    const after = await vendorSubView(v.id);
    expect(after.firstSubscriptionPaid).toBe(true);
    expect(after.firstListingBlocked).toBe(false);
    const p = await tryProduct(v.ownerToken, v.id, restCat.id);
    expect([200, 201]).toContain(p.status);
  });

  it('P7 — المالك نفسه يقدر ينشر لصالح التاجر (مستثنى من البوابة)', async () => {
    const v = await makeSubVendor(restCat.id, 'مطعم المالك ينشر له');
    const p = await tryProduct(admin, v.id, restCat.id);
    expect([200, 201]).toContain(p.status);
    expect(p.body.id).toBeTruthy();
  });

  // ——— الدورة الكاملة (توضيح أحمد 2026-12-09): إشعار عند الموافقة،
  // شهر متدحرج من ضغطة «تم الاستلام»، والصفر = سكوت ———
  it('P8 — عند الموافقة (اشتراك > 0): إشعار فوري للتاجر بدفع الاشتراك الأول بالمبلغ', async () => {
    const v = await makeSubVendor(restCat.id, 'مطعم إشعار الموافقة');
    const list = await bells(v.ownerToken);
    const bell = list.find((n: any) => n.type === 'subscription_first_payment_due' && (n.data as any)?.vendorId === v.id);
    expect(bell).toBeTruthy();
    expect(Number((bell.data as any)?.amount)).toBe(500);
  });

  it('P9 — ضغطة «تم الاستلام» تفعّل شهرًا كاملًا من يومها (مش من أول الشهر)', async () => {
    const today = cairoToday();
    const expectedUntil = addCalMonth(today, 1);
    const v = await makeSubVendor(restCat.id, 'مطعم شهر متدحرج');
    await payFirstByReceipt(v, 500);
    const view = await vendorSubView(v.id);
    expect(view.subscriptionPaidUntil).toBe(expectedUntil);
    expect(view.status).toBe('paid');
    expect(String(view.endsAt || '').slice(0, 10)).toBe(expectedUntil);
  });

  it('P10 — اشتراك صفر: بلا إشعار دفع أصلًا وبلا بوابة', async () => {
    const v = await makeSubVendor(restCat.id, 'مطعم صفر بلا إشعار', 0);
    const list = await bells(v.ownerToken);
    expect(hasBell(list, 'subscription_first_payment_due', v.id)).toBe(false);
    const p = await tryProduct(v.ownerToken, v.id, restCat.id);
    expect([200, 201]).toContain(p.status);
  });

  // ——— العمولة آخر الشهر + «الصفر = سكوت» (توضيح أحمد 2026-12-09) ———
  it('P11 — عمولة صفر: التسوية لا تعمل كشفًا ولا إشعارًا', async () => {
    const owner = await freshUser();
    const pending = await makePendingVendor(owner, restCat.id, uniqName('مطعم عمولة صفر'));
    const { status } = await approveVendor(pending.id, owner.id, {
      revenueModel: 'commission', commissionPercent: 10, categoryId: restCat.id,
    });
    expect([200, 201]).toContain(status);
    const ownerTok = await login(owner.phone);
    await runSettlement(cairoToday().slice(0, 7));
    expect(await listStatements(pending.id)).toHaveLength(0);
    const list = await bells(ownerTok);
    expect(hasBell(list, 'commission_monthly_due', pending.id)).toBe(false);
  });

  it('P12 — عمولة > 0 آخر الشهر: كشف شهري + إشعار بالمبلغ', async () => {
    const period = cairoToday().slice(0, 7);
    const v = await makeCommissionVendor(100);
    expect(v.owed).toBeCloseTo(10, 2);
    const res = await runSettlement(period);
    expect(res.period).toBe(period);
    expect(res.created).toBeGreaterThanOrEqual(1);
    const stmts = await listStatements(v.id);
    expect(stmts).toHaveLength(1);
    expect(stmts[0].period).toBe(period);
    expect(Number(stmts[0].amount)).toBeCloseTo(10, 2);
    expect(stmts[0].status).toBe('pending');
    const list = await bells(v.ownerToken);
    const bell = list.find((n: any) => n.type === 'commission_monthly_due' && (n.data as any)?.vendorId === v.id);
    expect(bell).toBeTruthy();
    expect(Number((bell.data as any)?.amount)).toBeCloseTo(10, 2);
  });

  it('P13 — تأخير العمولة: تذكير خلال أسبوع، ثم تصعيد للمالك (أو للمفوَّض) بلا إيقاف تلقائي', async () => {
    const period = cairoToday().slice(0, 7);
    const today = cairoToday();
    const v = await makeCommissionVendor(100);
    await runSettlement(period);
    const stmts = await listStatements(v.id);
    expect(stmts).toHaveLength(1);
    const stmtId = stmts[0].id as string;
    // اليوم نفسه: تذكير للتاجر، وبلا تصعيد.
    const r0 = await runReminders(today);
    expect(r0.reminded).toBeGreaterThanOrEqual(1);
    expect(r0.escalated).toBe(0);
    expect(hasBell(await bells(v.ownerToken), 'commission_due_reminder', v.id, stmtId)).toBe(true);
    expect(hasBell(await bells(admin), 'commission_late_escalation', v.id, stmtId)).toBe(false);
    // بعد 8 أيام: تصعيد واحد للمالك، والتاجر لسه معتمَد (بلا إيقاف).
    const r8 = await runReminders(shiftDays(today, 8));
    expect(r8.escalated).toBeGreaterThanOrEqual(1);
    expect(hasBell(await bells(admin), 'commission_late_escalation', v.id, stmtId)).toBe(true);
    const after = await listStatements(v.id);
    expect(after[0].escalatedAt).toBeTruthy();
    expect(await vendorStatus(v.id)).toBe('approved');
    // المفوَّض: تاجر جديد + كشف جديد + تأخير 8 أيام → التصعيد يروح
    // للمفوَّض وحده، والمالك ميجيلوش تصعيد عن الكشف ده.
    const delegate = await freshUser();
    const setDel = await req('PATCH', '/subscriptions/admin/commission-escalation-delegate', admin, { userId: delegate.id });
    expect([200, 201]).toContain(setDel.status);
    expect(setDel.body.userId).toBe(delegate.id);
    const v2 = await makeCommissionVendor(200);
    await runSettlement(period);
    const stmts2 = await listStatements(v2.id);
    expect(stmts2).toHaveLength(1);
    const stmt2Id = stmts2[0].id as string;
    await runReminders(shiftDays(today, 8));
    expect(hasBell(await bells(delegate.token), 'commission_late_escalation', v2.id, stmt2Id)).toBe(true);
    expect(hasBell(await bells(admin), 'commission_late_escalation', v2.id, stmt2Id)).toBe(false);
    // تنظيف: إلغاء التفويض عشان ميأثرش على سويتات تانية.
    const clearDel = await req('PATCH', '/subscriptions/admin/commission-escalation-delegate', admin, { userId: null });
    expect([200, 201]).toContain(clearDel.status);
    expect(clearDel.body.userId).toBeNull();
  });

  it('P14 — التاجر اللي شهره المدفوع لسه مخلصش ميتوقفش في المهمة اليومية', async () => {
    const v = await makeSubVendor(restCat.id, 'مطعم شهري شغال');
    await payFirstByReceipt(v, 500);
    const view = await vendorSubView(v.id);
    expect(view.subscriptionPaidUntil).toBeTruthy();
    const report = await req('POST', '/subscriptions/admin/run-daily-job', admin, {});
    expect([200, 201]).toContain(report.status);
    const suspended = Array.isArray(report.body.suspended) ? report.body.suspended : [];
    expect(suspended.some((s: any) => (s.vendorId ?? s) === v.id)).toBe(false);
    expect(await vendorStatus(v.id)).toBe('approved');
  });

  // ——— مصفوفة الدفع الكاملة أ/ب/ج (توضيح أحمد 2026-12-09) ———
  it('P15 — الحالة أ (عمولة بمبلغ + اشتراك صفر): تأكيد العمولة يخلي السيستم شغال عادي', async () => {
    const period = cairoToday().slice(0, 7);
    const v = await makeCommissionVendor(100);
    await runSettlement(period);
    const stmts = await listStatements(v.id);
    expect(stmts).toHaveLength(1);
    await payCommissionByReceipt(v, 10);
    const after = await listStatements(v.id);
    expect(after[0].status).toBe('paid');
    expect(Number(after[0].paidAmount)).toBeCloseTo(10, 2);
    // النظام شغال عادي: نشر جديد 201، وحالة الاشتراك 'none' بلا إشعار دفع.
    const p = await tryProduct(v.ownerToken, v.id, restCat.id);
    expect([200, 201]).toContain(p.status);
    const view = await vendorSubView(v.id);
    expect(view.status).toBe('none');
    expect(hasBell(await bells(v.ownerToken), 'subscription_first_payment_due', v.id)).toBe(false);
  });

  it('P16 — الحالة ب (اشتراك بمبلغ + عمولة صفر): إشعار موافقة + تفعيل، وبلا كشف عمولة', async () => {
    const v = await makeSubVendor(restCat.id, 'مطعم حالة ب');
    expect(hasBell(await bells(v.ownerToken), 'subscription_first_payment_due', v.id)).toBe(true);
    await payFirstByReceipt(v, 500);
    const view = await vendorSubView(v.id);
    expect(view.subscriptionPaidUntil).toBeTruthy();
    await runSettlement(cairoToday().slice(0, 7));
    expect(await listStatements(v.id)).toHaveLength(0);
  });

  it('P17 — الحالة ج (اشتراك + عمولة): الاشتراك يفعّل الشهر، والعمولة تُدفع آخر الشهر بلا أثر على التفعيل', async () => {
    const period = cairoToday().slice(0, 7);
    const v = await makeBothVendor();
    expect(hasBell(await bells(v.ownerToken), 'subscription_first_payment_due', v.id)).toBe(true);
    await payFirstByReceipt(v, 500);
    const paidUntil = (await vendorSubView(v.id)).subscriptionPaidUntil as string;
    expect(paidUntil).toBeTruthy();
    // بعد الدفع: النشر يتفتح → منتج + طلب → عمولة 10.
    await registerInstapay(v.ownerToken, v.id);
    const product = await makeProduct(v.ownerToken, v.id, 100);
    const order17 = await makeOrder(v.id, product.id);
    await payOrder(order17, v.ownerToken);
    expect(Number((await commissionView(v.id)).owed)).toBeCloseTo(10, 2);
    await runSettlement(period);
    const stmts = await listStatements(v.id);
    expect(stmts).toHaveLength(1);
    expect(Number(stmts[0].amount)).toBeCloseTo(10, 2);
    expect(hasBell(await bells(v.ownerToken), 'commission_monthly_due', v.id)).toBe(true);
    // تأكيد العمولة: الكشف يتدفع، ونهاية الشهر المفعّل زي ما هي بالظبط.
    await payCommissionByReceipt(v, 10);
    const after = await listStatements(v.id);
    expect(after[0].status).toBe('paid');
    expect((await vendorSubView(v.id)).subscriptionPaidUntil).toBe(paidUntil);
  });

  it('P18 — التجديد المبكر بيتكدّس: إيصال تانٍ في نفس الشهر يشتري شهرًا جديدًا (مش 409)', async () => {
    const today = cairoToday();
    const v = await makeSubVendor(restCat.id, 'مطعم تجديد مبكر');
    await payFirstByReceipt(v, 500);
    const first = (await vendorSubView(v.id)).subscriptionPaidUntil as string;
    expect(first).toBe(addCalMonth(today, 1));
    await payFirstByReceipt(v, 500);
    const second = (await vendorSubView(v.id)).subscriptionPaidUntil as string;
    expect(second).toBe(addCalMonth(first, 1));
    expect(second).toBe(addCalMonth(today, 2));
  });
});
