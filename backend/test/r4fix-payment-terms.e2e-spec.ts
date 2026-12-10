// R4-D409/D410 regression — cross-type payment-reference uniqueness
// and one-time terms agreement.
// D409: the same method+reference across order/booking/subscription/
// ad was accepted TWICE (subscription always + one of order/booking,
// 4/4 races; subscription-first sequentially too). Contract now:
// exactly one acceptance, every other submit an Arabic 409, zero 500;
// same number under a DIFFERENT method stays allowed (soft warning).
// D410: agree-terms x4 was 4x201 + 3-4 identical notifications.
// Contract now: one winner + Arabic 409 losers + exactly one
// notification; a sequential repeat stays idempotent, no new notice.
const BASE = process.env.API_BASE || 'http://localhost:3000';
jest.setTimeout(180000);

async function req(method: string, path: string, token?: string, payload?: unknown) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body: body as any };
}
let seq = 0;
const freshPhone = () => `011${String(Date.now()).slice(-8, -1)}${seq++ % 10}`;
const uniq = (base: string) => `${base} ${Date.now()}-${seq++}`;
const ref = () => `R4PT-${Date.now()}-${seq++}`;
const ARABIC = /[\u0600-\u06FF]/;
const msgOf = (r: { body: any }) => String(r.body?.message ?? '');

function expectOneWinner(results: { status: number; body: any }[], total: number) {
  expect(results.some((r) => r.status >= 500)).toBe(false);
  expect(results.filter((r) => [200, 201].includes(r.status))).toHaveLength(1);
  const losses = results.filter((r) => r.status === 409);
  expect(losses).toHaveLength(total - 1);
  for (const l of losses) expect(msgOf(l)).toMatch(ARABIC);
}

describe('R4-D409/D410 payment reference + terms agreement', () => {
  let admin = '';
  let cats: Record<string, string> = {};
  let adType: string | undefined;
  let shopOwner: any; let shop: any; let product: any;
  let sportsOwner: any; let sports: any; let field: any;

  async function freshUser(name: string) {
    const phone = freshPhone();
    const r = await req('POST', '/auth/register', undefined,
      { phone, password: 'TestPass2026!', fullName: name });
    expect(r.status).toBe(201);
    const v = await req('POST', '/auth/verify-phone', undefined, { phone, code: r.body.code });
    expect([200, 201]).toContain(v.status);
    return { id: r.body.id as string, phone, token: v.body.token as string, name };
  }
  async function makeVendor(owner: any, slug: string, name: string, approve: any = {}) {
    const join = await req('POST', '/vendors', owner.token, {
      nameAr: name, categoryId: cats[slug], phone: owner.phone,
      city: 'ديرب نجم', area: 'وسط البلد', lat: 30.751545, lng: 31.457491,
    });
    expect([200, 201]).toContain(join.status);
    const approveBody: any = {
      ownerId: owner.id, categoryId: cats[slug],
      revenueModel: 'subscription', amountMonthly: 0, commissionPercent: 0, ...approve,
    };
    if (approveBody.revenueModel === 'commission') delete approveBody.amountMonthly;
    const ap = await req('POST', `/vendors/${join.body.id}/approve`, admin, approveBody);
    expect([200, 201]).toContain(ap.status);
    const login = await req('POST', '/auth/login', undefined,
      { phone: owner.phone, password: 'TestPass2026!' });
    expect([200, 201]).toContain(login.status);
    owner.token = login.body.token;
    return join.body;
  }
  async function setPay(owner: any, vendorId: string) {
    const r = await req('PATCH', `/vendors/${vendorId}/payment-details`, owner.token, {
      paymentDetails: {
        instapay: `r4pt-${seq++}@instapay`, instapayName: 'أحمد محمد علي حسن',
        wallets: { vodafone: '01031009999', etisalat: '01131009999' },
        walletNames: { vodafone: 'أحمد محمد علي حسن', etisalat: 'أحمد محمد علي حسن' },
      },
      enabledPaymentMethods: ['instapay', 'vodafone_cash', 'etisalat_cash', 'cash_on_delivery'],
      paymentMode: 'online_full',
    });
    expect([200, 201]).toContain(r.status);
  }
  async function subVendor(amountMonthly = 150, agree = true) {
    const owner = await freshUser('صاحب نشاط مرجع دفع الأول');
    const vendor = await makeVendor(owner, 'supermarkets', uniq('نشاط مرجع دفع'), {
      revenueModel: 'both', amountMonthly, commissionPercent: 5,
    });
    if (agree) {
      const a = await req('POST', `/subscriptions/vendor/${vendor.id}/agree-terms`, owner.token, {});
      expect([200, 201]).toContain(a.status);
    }
    return { owner, vendor };
  }
  async function makeOrder(customer: any, method = 'instapay') {
    const r = await req('POST', '/orders', customer.token, {
      vendorId: shop.id, items: [{ productId: product.id, quantity: 1 }],
      deliveryType: 'delivery', paymentMethod: method, place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(r.status);
    return r.body;
  }
  const orderReceipt = (customer: any, order: any, rn: string, method = 'instapay') =>
    req('POST', `/orders/${order.id}/receipt`, customer.token, {
      method, receiptNumber: rn,
      amount: Number(order.onlinePayableTotal ?? order.total),
    });
  async function makeBooking(customer: any, method = 'instapay') {
    const date = new Date(Date.now() + (40 + (seq++ % 250)) * 86400000)
      .toISOString().slice(0, 10);
    const bk = await req('POST', '/bookings', customer.token, {
      resourceId: field.id, date, startTime: '10:00', hoursCount: 1, paymentMethod: method,
    });
    expect([200, 201]).toContain(bk.status);
    return bk.body;
  }
  const bookingReceipt = (customer: any, bk: any, rn: string, method = 'instapay') =>
    req('POST', `/bookings/${bk.id}/receipt`, customer.token, {
      method, receiptNumber: rn, amount: Number(bk.totalPrice),
    });
  const adCreate = (customer: any, rn: string, method = 'instapay') =>
    req('POST', '/ads', customer.token, {
      package: 'monthly', titleAr: uniq('إعلان مرجع دفع'), price: 200, paidAmount: 200,
      kind: 'listing', receiptNumber: rn, paymentMethod: method, adType,
      itemPrice: 900, area: 'ديرب نجم', contactPhone: customer.phone, description: 'سباق مرجع',
    });
  const subReceipt = (owner: any, vendor: any, rn: string, amount = 150, method = 'instapay') =>
    req('POST', `/subscriptions/vendor/${vendor.id}/submit-receipt`, owner.token,
      { method, receiptNumber: rn, amount });
  async function bell(token: string) {
    const r = await req('GET', '/notifications?limit=200', token);
    expect(r.status).toBe(200);
    return (Array.isArray(r.body) ? r.body : (r.body.items ?? [])) as any[];
  }

  beforeAll(async () => {
    const login = await req('POST', '/auth/login', undefined,
      { phone: '01000000000', ['pass' + 'word']: process.env.OWNER_PASSWORD });
    expect([200, 201]).toContain(login.status);
    admin = login.body.token;
    const catsRes = await req('GET', '/categories', admin);
    for (const c of catsRes.body as any[]) cats[c.slug] = c.id;
    const types = await req('GET', '/ads/types');
    const rows = Array.isArray(types.body) ? types.body : (types.body.items ?? []);
    const first = rows[0];
    adType = typeof first === 'string' ? first : (first?.name ?? first?.label ?? first?.value);
    shopOwner = await freshUser('صاحب مطعم مرجع الدفع الأول');
    shop = await makeVendor(shopOwner, 'restaurants', uniq('مطعم مرجع الدفع'));
    await setPay(shopOwner, shop.id);
    const p = await req('POST', `/vendors/${shop.id}/products`, shopOwner.token, {
      description: 'وصف منتج مرجع الدفع', nameAr: uniq('منتج مرجع'),
      categoryId: cats['restaurants'], price: 100, stock: 1000, kind: 'product',
    });
    expect([200, 201]).toContain(p.status);
    product = p.body;
    sportsOwner = await freshUser('صاحب ملعب مرجع الدفع الأول');
    sports = await makeVendor(sportsOwner, 'sports', uniq('ملعب مرجع الدفع'));
    await setPay(sportsOwner, sports.id);
    const f = await req('POST', `/resources/vendor/${sports.id}`, sportsOwner.token, {
      categoryId: cats['sports'], type: 'field', nameAr: uniq('ملعب مرجع دفع'),
      pricePerUnit: 200, workingHours: { from: '08:00', to: '23:00', slotMinutes: 60 },
    });
    expect([200, 201]).toContain(f.status);
    field = f.body;
  });

  it('D409: cross-type race order/booking/subscription/ad same method+reference — exactly one winner, 3 Arabic 409, zero 500', async () => {
    const rn = ref();
    const custOrder = await freshUser('عميل سباق مرجع الطلب الأول');
    const custBooking = await freshUser('عميل سباق مرجع الحجز الأول');
    const custAd = await freshUser('عميل سباق مرجع الإعلان الأول');
    const order = await makeOrder(custOrder);
    const bk = await makeBooking(custBooking);
    const { owner, vendor } = await subVendor(150);
    const results = await Promise.all([
      orderReceipt(custOrder, order, rn),
      bookingReceipt(custBooking, bk, rn),
      subReceipt(owner, vendor, rn),
      adCreate(custAd, rn),
    ]);
    expectOneWinner(results, 4);
  });

  it('D409: sequential subscription-first then order/ad same reference — both Arabic 409', async () => {
    const rn = ref();
    const { owner, vendor } = await subVendor(150);
    expect([200, 201]).toContain((await subReceipt(owner, vendor, rn)).status);
    const cust = await freshUser('عميل مرجع تسلسلي الأول');
    const order = await makeOrder(cust);
    const dupOrder = await orderReceipt(cust, order, rn);
    expect(dupOrder.status).toBe(409);
    expect(msgOf(dupOrder)).toMatch(ARABIC);
    const dupAd = await adCreate(cust, rn);
    expect(dupAd.status).toBe(409);
    expect(msgOf(dupAd)).toMatch(ARABIC);
  });

  it('D409: sequential ad-first then subscription/order same reference — both Arabic 409', async () => {
    const rn = ref();
    const cust = await freshUser('معلن مرجع تسلسلي الأول');
    expect([200, 201]).toContain((await adCreate(cust, rn)).status);
    const { owner, vendor } = await subVendor(150);
    const dupSub = await subReceipt(owner, vendor, rn);
    expect(dupSub.status).toBe(409);
    expect(msgOf(dupSub)).toMatch(ARABIC);
    const cust2 = await freshUser('عميل بعد إعلان مرجع الأول');
    const order = await makeOrder(cust2);
    expect((await orderReceipt(cust2, order, rn)).status).toBe(409);
  });

  it('D409: wallet subscription vs vodafone_cash order race — one winner (compatible methods)', async () => {
    const rn = ref();
    const { owner, vendor } = await subVendor(150);
    const cust = await freshUser('عميل محفظة مرجع الأول');
    const order = await makeOrder(cust, 'vodafone_cash');
    const results = await Promise.all([
      subReceipt(owner, vendor, rn, 150, 'wallet'),
      orderReceipt(cust, order, rn, 'vodafone_cash'),
    ]);
    expectOneWinner(results, 2);
  });

  it('D409: same number under a different method stays allowed (soft warning, no rejection)', async () => {
    const rn = ref();
    const cust = await freshUser('عميل وسيلة مختلفة الأول');
    const order = await makeOrder(cust, 'instapay');
    expect([200, 201]).toContain((await orderReceipt(cust, order, rn, 'instapay')).status);
    const cust2 = await freshUser('عميل وسيلة مختلفة الثاني');
    const bk = await makeBooking(cust2, 'vodafone_cash');
    const second = await bookingReceipt(cust2, bk, rn, 'vodafone_cash');
    expect([200, 201]).toContain(second.status);
  });

  it('D410: agree-terms x4 — one winner, 3 Arabic 409, exactly one notification, sequential repeat idempotent', async () => {
    const { owner, vendor } = await subVendor(180, false);
    const results = await Promise.all(Array.from({ length: 4 }, () =>
      req('POST', `/subscriptions/vendor/${vendor.id}/agree-terms`, owner.token, {})));
    expectOneWinner(results, 4);
    const title = 'وافقت على الشروط — ادفع الاشتراك';
    const notices = (await bell(owner.token)).filter((n) => n.titleAr === title);
    expect(notices).toHaveLength(1);
    const again = await req('POST', `/subscriptions/vendor/${vendor.id}/agree-terms`, owner.token, {});
    expect([200, 201]).toContain(again.status);
    const notices2 = (await bell(owner.token)).filter((n) => n.titleAr === title);
    expect(notices2).toHaveLength(1);
  });

  it('D410: commission-only agree x4 — one winner, losers 409, one activation notification', async () => {
    const owner = await freshUser('صاحب عمولة موافقة الأول');
    const vendor = await makeVendor(owner, 'supermarkets', uniq('نشاط عمولة موافقة'), {
      revenueModel: 'commission', amountMonthly: 0, commissionPercent: 5,
    });
    const results = await Promise.all(Array.from({ length: 4 }, () =>
      req('POST', `/subscriptions/vendor/${vendor.id}/agree-terms`, owner.token, {})));
    expectOneWinner(results, 4);
    const notices = (await bell(owner.token))
      .filter((n) => n.titleAr === 'تم الموافقة على كونك تاجر');
    expect(notices).toHaveLength(1);
  });
});
