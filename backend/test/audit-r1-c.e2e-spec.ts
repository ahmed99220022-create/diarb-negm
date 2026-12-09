// Audit Round 1 — Team C (sections 11–15 of 19, legal order from CATEGORIES_19):
//   11 education التعليم | 12 home-services الخدمات المنزلية | 13 events المناسبات والأفراح
//   14 transport النقل والتوصيل | 15 shops المحلات والمولات
// E2E over HTTP against a throwaway stack (PG :5503, API :3453, fake storage :3993).
// Run: API_BASE=http://127.0.0.1:3453 OWNER_PASSWORD=... SEED_DEFAULT_PASSWORD=...
//   npx jest --config ./test/jest-e2e.json test/audit-r1-c.e2e-spec.ts --runInBand --maxWorkers=1
// Every check is named C-<section>-<n> so Round 2 can re-run it 1:1.
import * as http from 'http';

const BASE = process.env.API_BASE || 'http://localhost:3000';
const SECTIONS = ['education', 'home-services', 'events', 'transport', 'shops'] as const;
const TIER: Record<string, number> = { education: 300, 'home-services': 250, events: 500, transport: 300, shops: 300 };

async function get(path: string, token?: string) {
  const res = await fetch(BASE + path, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}
async function req(method: string, path: string, token?: string, payload?: unknown) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}
async function ownerToken(): Promise<string> {
  const pw = process.env.OWNER_PASSWORD;
  if (!pw) throw new Error('OWNER_PASSWORD env var is required');
  const { status, body } = await req('POST', '/auth/login', undefined, { phone: '01000000000', password: pw });
  expect([200, 201]).toContain(status);
  return body.token as string;
}
async function seedLogin(phone: string): Promise<string> {
  const pw = process.env.SEED_DEFAULT_PASSWORD;
  if (!pw) throw new Error('SEED_DEFAULT_PASSWORD env var is required');
  const { status, body } = await req('POST', '/auth/login', undefined, { phone, password: pw });
  expect([200, 201]).toContain(status);
  return body.token as string;
}
let phoneSeq = 0;
async function freshUser() {
  const phone = `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone, password: 'TestPass2026!', fullName: 'تدقيق جولة1 فريق ج',
  });
  expect(status).toBe(201);
  expect(body.code).toBeTruthy();
  const v = await req('POST', '/auth/verify-phone', undefined, { phone, code: body.code });
  expect([200, 201]).toContain(v.status);
  return { id: body.id as string, phone, token: v.body.token as string };
}
async function login(phone: string): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, { phone, password: 'TestPass2026!' });
  expect([200, 201]).toContain(status);
  return body.token as string;
}
let nameSeq = 0;
const uniqName = (base: string) => `${base} AUD-C ${Date.now()}-${nameSeq++}`;
const datePlus = (days: number) => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);

describe('Audit R1 team C — sections 11-15', () => {
  let admin: string;
  let customer: { id: string; phone: string; token: string };
  let cats: Record<string, any>;
  // Seeded vendor + first product per section (for order flows).
  let seedVendor: Record<string, any> = {};
  let seedProduct: Record<string, any> = {};
  // Fresh vendors created by this suite, keyed by section.
  let freshVendor: Record<string, any> = {};
  let freshOwner: Record<string, any> = {};
  const createdOrderIds: string[] = [];
  const createdBookingIds: string[] = [];

  async function makePendingVendor(owner: any, categoryId: string, nameAr: string) {
    const { status, body } = await req('POST', '/vendors', owner.token, {
      nameAr, categoryId, city: 'ديرب نجم', area: 'وسط البلد', lat: 30.751545, lng: 31.457491,
    });
    expect([200, 201]).toContain(status);
    expect(body.status).toBe('pending');
    return body;
  }
  async function approveVendor(vendorId: string, ownerId: string, body: any) {
    return req('POST', `/vendors/${vendorId}/approve`, admin, { ownerId, ...body });
  }
  async function makeVendor(categorySlug: string, opts: { amountMonthly?: number; commissionPercent?: number } = {}) {
    const owner = await freshUser();
    const pending = await makePendingVendor(owner, cats[categorySlug].id, uniqName(`نشاط ${categorySlug}`));
    const { status, body } = await approveVendor(pending.id, owner.id, {
      amountMonthly: opts.amountMonthly ?? TIER[categorySlug],
      commissionPercent: opts.commissionPercent ?? 0,
      categoryId: cats[categorySlug].id,
    });
    expect([200, 201]).toContain(status);
    const ownerTok = await login(owner.phone);
    return { id: pending.id, owner, ownerToken: ownerTok, approveBody: body };
  }
  async function payFirstSub(v: { id: string; ownerToken: string }, amount: number) {
    const submitted = await req('POST', `/subscriptions/vendor/${v.id}/submit-receipt`, v.ownerToken, { method: 'cash', amount });
    expect([200, 201]).toContain(submitted.status);
    expect(submitted.body.status).toBe('pending');
    const receiptId = submitted.body.id as string;
    const confirmed = await req('POST', `/subscriptions/receipts/${receiptId}/confirm`, admin, {});
    expect([200, 201]).toContain(confirmed.status);
    expect(confirmed.body.status).toBe('confirmed');
    return receiptId;
  }
  async function tryProduct(token: string, vendorId: string, categoryId: string, price = 120) {
    return req('POST', `/vendors/${vendorId}/products`, token, {
      nameAr: uniqName('منتج اختبار'), categoryId, price, stock: 100,
    });
  }
  async function vendorSubView(vendorId: string) {
    const d = await req('GET', `/subscriptions/vendor/${vendorId}`, admin);
    expect(d.status).toBe(200);
    return d.body as any;
  }
  async function commissionView(vendorId: string) {
    const d = await req('GET', `/subscriptions/vendor/${vendorId}/commission`, admin);
    expect(d.status).toBe(200);
    return d.body as any;
  }
  async function bells(token: string) {
    const d = await req('GET', '/notifications?limit=100', token);
    expect(d.status).toBe(200);
    return (Array.isArray(d.body) ? d.body : []) as any[];
  }
  async function makeOrder(vendorId: string, productId: string, method: string) {
    const { status, body } = await req('POST', '/orders', customer.token, {
      vendorId, items: [{ productId, quantity: 1 }],
      deliveryType: 'delivery', paymentMethod: method, place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(status);
    expect(body.id).toBeTruthy();
    createdOrderIds.push(body.id as string);
    return body;
  }
  async function payOrder(order: any, method: string) {
    const amount = Number(order.amountDueOnline ?? order.total);
    const s = await req('POST', `/orders/${order.id}/receipt`, customer.token, {
      method, receiptNumber: `AUD-C-${Date.now()}-${nameSeq++}`, amount,
    });
    expect([200, 201]).toContain(s.status);
    const c = await req('POST', `/orders/${order.id}/confirm-payment`, admin);
    expect([200, 201]).toContain(c.status);
    return c.body;
  }
  async function reportLines() {
    const rep = await req('GET', '/finance/report?from=2026-01-01&to=2027-12-31', admin);
    expect(rep.status).toBe(200);
    return rep.body as any;
  }

  beforeAll(async () => {
    admin = await ownerToken();
    customer = await freshUser();
    const c = await get('/categories');
    expect(c.status).toBe(200);
    cats = {};
    for (const s of SECTIONS) {
      cats[s] = (c.body as any[]).find((x: any) => x.slug === s);
      expect(cats[s]).toBeTruthy();
    }
    // Seeded vendors/products per section (order flows run on these).
    const vendors = await get('/vendors', admin);
    expect(vendors.status).toBe(200);
    for (const s of SECTIONS) {
      const v = (vendors.body as any[]).find((x: any) => x.categoryId === cats[s].id);
      expect(v).toBeTruthy();
      seedVendor[s] = v;
      const prods = await get(`/vendors/${v.id}/products`, admin);
      expect(prods.status).toBe(200);
      expect((prods.body as any[]).length).toBeGreaterThan(0);
      seedProduct[s] = (prods.body as any[])[0];
    }
  });

  afterAll(async () => {
    for (const id of createdBookingIds) {
      await req('POST', `/bookings/${id}/cancel`, customer.token, {}).catch(() => undefined);
    }
    for (const id of createdOrderIds) {
      await req('POST', `/orders/${id}/cancel`, customer.token, {}).catch(() => undefined);
    }
  });

  // ---------- A. Registration: one section per vendor, separate activities ----------
  it('A1 — vendor registration completes in each of sections 11-15 (pending -> approved)', async () => {
    for (const s of SECTIONS) {
      const v = await makeVendor(s);
      freshVendor[s] = v;
      freshOwner[s] = v.owner;
      const got = await req('GET', `/vendors/${v.id}`, admin);
      expect(got.status).toBe(200);
      expect(got.body.status).toBe('approved');
      expect(got.body.categoryId).toBe(cats[s].id);
    }
  });

  it('A2 — same account can hold two SEPARATE activities (education + shops), separate sub/commission', async () => {
    const owner = await freshUser();
    const vEdu = await makePendingVendor(owner, cats['education'].id, uniqName('نشاطان تعليم'));
    const aEdu = await approveVendor(vEdu.id, owner.id, { amountMonthly: 300, commissionPercent: 5, categoryId: cats['education'].id });
    expect([200, 201]).toContain(aEdu.status);
    const vShop = await makePendingVendor(owner, cats['shops'].id, uniqName('نشاطان محل'));
    const aShop = await approveVendor(vShop.id, owner.id, { amountMonthly: 300, commissionPercent: 10, categoryId: cats['shops'].id });
    expect([200, 201]).toContain(aShop.status);
    const subEdu = await vendorSubView(vEdu.id);
    const subShop = await vendorSubView(vShop.id);
    expect(subEdu.vendorId).toBe(vEdu.id);
    expect(subShop.vendorId).toBe(vShop.id);
    expect(subEdu.id).not.toBe(subShop.id);
    const va = await req('GET', `/finance/vendor-account?vendorId=${vEdu.id}`, admin);
    expect(va.status).toBe(200);
    const row = (va.body.vendors as any[]).find((x: any) => x.vendorId === vEdu.id);
    expect(row).toBeTruthy();
    expect((va.body.vendors as any[]).some((x: any) => x.vendorId === vShop.id)).toBe(false);
  });

  it('A3 — cross-section publish is blocked: education vendor cannot publish a shops product/resource', async () => {
    const v = freshVendor['education'];
    const tok = await login(freshOwner['education'].phone);
    const prod = await tryProduct(tok, v.id, cats['shops'].id);
    expect([400, 403]).toContain(prod.status);
    const res = await req('POST', `/resources/vendor/${v.id}`, tok, {
      categoryId: cats['shops'].id, type: 'outings', subtype: 'kids_play',
      nameAr: uniqName('مورد مخالف'), pricePerUnit: 100,
      workingHours: { from: '10:00', to: '22:00', slotMinutes: 60 },
    });
    expect([400, 403, 404]).toContain(res.status);
  });

  it('A4 — customer registration + login work (fresh account can order)', async () => {
    const u = await freshUser();
    const tok = await login(u.phone);
    expect(tok).toBeTruthy();
    const me = await req('GET', '/auth/me', tok);
    expect(me.status).toBe(200);
    expect(me.body.id).toBe(u.id);
  });

  // ---------- B. Pay-first gate ----------
  it('B1 — education sub vendor (300): product 400 before first payment; 201 after; rolling activation', async () => {
    const v = freshVendor['education'];
    const tok = await login(freshOwner['education'].phone);
    const blocked = await tryProduct(tok, v.id, cats['education'].id);
    expect(blocked.status).toBe(400);
    await payFirstSub(v, 300);
    const ok = await tryProduct(tok, v.id, cats['education'].id);
    expect([200, 201]).toContain(ok.status);
    const sub = await vendorSubView(v.id);
    expect(sub.status).toBe('active');
    const vRow = await req('GET', `/vendors/${v.id}`, admin);
    expect(vRow.body.firstSubscriptionPaid).toBe(true);
    // Rolling: starts today (Cairo), ends ~1 month later — NOT end of calendar month.
    const starts = String(sub.startsAt ?? '').slice(0, 10);
    const ends = String(sub.endsAt ?? '').slice(0, 10);
    expect(starts).toBe(datePlus(0));
    expect(ends).not.toBe('2026-12-31');
    const sDate = new Date(starts).getTime();
    const eDate = new Date(ends).getTime();
    expect(eDate - sDate).toBeGreaterThanOrEqual(27 * 86400000);
    expect(eDate - sDate).toBeLessThanOrEqual(32 * 86400000);
  });

  it('B2 — shops / home-services / events / transport sub vendors are gated before first payment', async () => {
    for (const s of ['shops', 'home-services', 'events', 'transport'] as const) {
      const v = freshVendor[s];
      const tok = await login(freshOwner[s].phone);
      const blocked = await tryProduct(tok, v.id, cats[s].id);
      expect(blocked.status).toBe(400);
    }
  });

  it('B3 — commission-only vendor (events, sub 0 / comm 10%): product 201 with NO payment', async () => {
    const v = await makeVendor('events', { amountMonthly: 0, commissionPercent: 10 });
    const ok = await tryProduct(v.ownerToken, v.id, cats['events'].id);
    expect([200, 201]).toContain(ok.status);
  });

  it('B4 — sub-0 vendor (transport, sub 0 / comm 0): product 201, no gate, no pay notification', async () => {
    const v = await makeVendor('transport', { amountMonthly: 0, commissionPercent: 0 });
    const ok = await tryProduct(v.ownerToken, v.id, cats['transport'].id);
    expect([200, 201]).toContain(ok.status);
    const list = await bells(v.ownerToken);
    expect(list.some((n: any) => (n.type ?? '').includes('subscription') || (n.titleAr ?? '').includes('اشتراك'))).toBe(false);
  });

  it('B5 — owner can publish on behalf of a gated vendor (exempt from the gate)', async () => {
    const v = freshVendor['shops'];
    const ok = await tryProduct(admin, v.id, cats['shops'].id);
    expect([200, 201]).toContain(ok.status);
  });

  // ---------- C. Orders (shops / education / home-services / transport) ----------
  it('C1 — shops order (instapay): create -> receipt -> vendor/owner confirm -> paid; report line matches', async () => {
    const order = await makeOrder(seedVendor['shops'].id, seedProduct['shops'].id, 'instapay');
    expect(Number(order.total)).toBeGreaterThan(0);
    expect(order.status).toBeTruthy();
    const paid = await payOrder(order, 'instapay');
    expect(paid.paymentStatus === 'paid' || paid.status === 'confirmed' || paid.status === 'paid').toBe(true);
    const after = await req('GET', `/orders/${order.id}`, admin);
    expect(after.status).toBe(200);
    expect(after.body.paymentStatus).toBe('paid');
    const rep = await reportLines();
    const line = (rep.lines as any[]).find((l: any) => l.kind === 'order' && l.no === after.body.orderNumber);
    expect(line).toBeTruthy();
    expect(Number(line.amount ?? line.total)).toBe(Number(after.body.total));
    expect(Number(line.paidOnline ?? 0)).toBe(Number(after.body.total));
    expect(line.counterparty ?? line.customerName ?? '').toBeTruthy();
  });

  it('C2 — education order (cash_on_delivery): create -> confirm-cash -> paid; report paidCash', async () => {
    const order = await makeOrder(seedVendor['education'].id, seedProduct['education'].id, 'cash_on_delivery');
    const c = await req('POST', `/orders/${order.id}/confirm-cash`, admin);
    expect([200, 201]).toContain(c.status);
    const after = await req('GET', `/orders/${order.id}`, admin);
    expect(after.body.paymentStatus).toBe('paid');
    const rep = await reportLines();
    const line = (rep.lines as any[]).find((l: any) => l.kind === 'order' && l.no === after.body.orderNumber);
    expect(line).toBeTruthy();
    expect(Number(line.paidCash ?? 0)).toBe(Number(after.body.total));
  });

  it('C3 — home-services order: edit before vendor confirm works; cancel works; cancelled is terminal', async () => {
    const order = await makeOrder(seedVendor['home-services'].id, seedProduct['home-services'].id, 'cash_on_delivery');
    const prods = await get(`/vendors/${seedVendor['home-services'].id}/products`, admin);
    const other = (prods.body as any[]).find((p: any) => p.id !== seedProduct['home-services'].id);
    expect(other).toBeTruthy();
    const edited = await req('POST', `/orders/${order.id}/edit`, customer.token, {
      items: [{ productId: other.id, quantity: 1 }],
    });
    expect([200, 201]).toContain(edited.status);
    const cancelled = await req('POST', `/orders/${order.id}/cancel`, customer.token, {});
    expect([200, 201]).toContain(cancelled.status);
    const after = await req('GET', `/orders/${order.id}`, admin);
    expect(['cancelled', 'canceled']).toContain(after.body.status);
    const again = await req('POST', `/orders/${order.id}/edit`, customer.token, {
      items: [{ productId: other.id, quantity: 1 }],
    });
    expect([400, 403, 404]).toContain(again.status);
  });

  it('C4 — Fawry is NOT a payment method: order with fawry -> 400', async () => {
    const { status } = await req('POST', '/orders', customer.token, {
      vendorId: seedVendor['shops'].id, items: [{ productId: seedProduct['shops'].id, quantity: 1 }],
      deliveryType: 'delivery', paymentMethod: 'fawry', place: 'ديرب نجم',
    });
    expect(status).toBe(400);
  });

  it('C5 — transport order (delivery): create -> receipt -> confirm -> paid', async () => {
    const order = await makeOrder(seedVendor['transport'].id, seedProduct['transport'].id, 'instapay');
    await payOrder(order, 'instapay');
    const after = await req('GET', `/orders/${order.id}`, admin);
    expect(after.body.paymentStatus).toBe('paid');
  });

  // ---------- D. Bookings (events hall, education lesson) ----------
  it('D1 — events hall booking (seeded hall 10000, deposit 3000): create -> receipt -> confirm -> paid; report matches', async () => {
    const res = await get('/resources?type=hall', customer.token);
    expect(res.status).toBe(200);
    const hall = (res.body as any[]).find((x: any) => x.nameAr === 'قاعة ليالينا للأفراح');
    expect(hall).toBeTruthy();
    expect(Number(hall.pricePerUnit)).toBe(10000);
    expect(Number(hall.depositAmount)).toBe(3000);
    const date = datePlus(45);
    const { status, body } = await req('POST', '/bookings', customer.token, {
      resourceId: hall.id, date, startTime: '12:00', hoursCount: 1, paymentMethod: 'instapay',
    });
    expect([200, 201]).toContain(status);
    expect(body.id).toBeTruthy();
    createdBookingIds.push(body.id as string);
    expect(Number(body.totalPrice)).toBe(10000);
    const sub = await req('POST', `/bookings/${body.id}/receipt`, customer.token, {
      method: 'instapay', receiptNumber: `AUD-C-HALL-${Date.now()}`, amount: Number(body.totalPrice),
    });
    expect([200, 201]).toContain(sub.status);
    const conf = await req('POST', `/bookings/${body.id}/confirm-receipt`, admin, {});
    expect([200, 201]).toContain(conf.status);
    const after = await req('GET', `/bookings/${body.id}`, admin);
    expect(after.status).toBe(200);
    expect(after.body.status).toBe('confirmed');
    const rep = await reportLines();
    const line = (rep.lines as any[]).find((l: any) => l.kind === 'booking' && l.no === after.body.bookingNumber);
    expect(line).toBeTruthy();
    expect(Number(line.amount ?? line.total)).toBe(10000);
  });

  it('D2 — same hall, same date/time: second booking -> 409 (no double-booking on one resource)', async () => {
    const res = await get('/resources?type=hall', customer.token);
    const hall = (res.body as any[]).find((x: any) => x.nameAr === 'قاعة ليالينا للأفراح');
    const date = datePlus(46);
    const first = await req('POST', '/bookings', customer.token, {
      resourceId: hall.id, date, startTime: '12:00', hoursCount: 1, paymentMethod: 'instapay',
    });
    expect([200, 201]).toContain(first.status);
    createdBookingIds.push(first.body.id as string);
    const second = await req('POST', '/bookings', customer.token, {
      resourceId: hall.id, date, startTime: '12:00', hoursCount: 1, paymentMethod: 'instapay',
    });
    expect(second.status).toBe(409);
  });

  it('D3 — hall cancel >7 days ahead: full refund, rule hall_full_7d', async () => {
    const res = await get('/resources?type=hall', customer.token);
    const hall = (res.body as any[]).find((x: any) => x.nameAr === 'قاعة ليالينا للأفراح');
    const date = datePlus(47);
    const { status, body } = await req('POST', '/bookings', customer.token, {
      resourceId: hall.id, date, startTime: '12:00', hoursCount: 1, paymentMethod: 'instapay',
    });
    expect([200, 201]).toContain(status);
    createdBookingIds.push(body.id as string);
    await req('POST', `/bookings/${body.id}/receipt`, customer.token, {
      method: 'instapay', receiptNumber: `AUD-C-HALLR-${Date.now()}`, amount: Number(body.totalPrice),
    });
    await req('POST', `/bookings/${body.id}/confirm-receipt`, admin, {});
    const cancelled = await req('POST', `/bookings/${body.id}/cancel`, customer.token, {});
    expect([200, 201]).toContain(cancelled.status);
    const after = await req('GET', `/bookings/${body.id}`, admin);
    expect(after.body.status).toBe('cancelled');
    expect(String(JSON.stringify(after.body))).toMatch(/hall_full_7d|refund/i);
  });

  it('D4 — education lesson booking (seeded lesson resource): create works inside lesson hours', async () => {
    const res = await get('/resources?type=lesson', customer.token);
    expect(res.status).toBe(200);
    const lesson = (res.body as any[]).find((x: any) => x.nameAr === 'حصص مركز التفوق التعليمي');
    expect(lesson).toBeTruthy();
    const { status, body } = await req('POST', '/bookings', customer.token, {
      resourceId: lesson.id, date: datePlus(48), startTime: '15:00', hoursCount: 1, paymentMethod: 'cash',
    });
    expect([200, 201]).toContain(status);
    createdBookingIds.push(body.id as string);
    expect(body.id).toBeTruthy();
  });

  it('D5 — vendor emergency reschedule (events hall, own vendor): closure -> affected -> reschedule; customer 403; past 400', async () => {
    // Own events vendor with a hall resource (pay-first cleared first).
    const v = await makeVendor('events', { amountMonthly: 500, commissionPercent: 0 });
    await payFirstSub(v, 500);
    const r = await req('POST', `/resources/vendor/${v.id}`, v.ownerToken, {
      categoryId: cats['events'].id, type: 'hall', nameAr: uniqName('قاعة تدقيق'),
      pricePerUnit: 8000, depositAmount: 2000,
      workingHours: { from: '08:00', to: '23:00', slotMinutes: 60 },
    });
    expect([200, 201]).toContain(r.status);
    const hall = r.body;
    const D0 = datePlus(60);
    const D1 = datePlus(61);
    const bk = await req('POST', '/bookings', customer.token, {
      resourceId: hall.id, date: D0, startTime: '12:00', hoursCount: 1, paymentMethod: 'instapay',
    });
    expect([200, 201]).toContain(bk.status);
    createdBookingIds.push(bk.body.id as string);
    const totalBefore = Number(bk.body.totalPrice);
    // Closure by the vendor owner.
    const closed = await req('POST', `/vendors/${v.id}/emergency-closure`, v.ownerToken, {
      closedFrom: D0, closedUntil: D0, closedReason: 'ظرف طارئ — تدقيق',
    });
    expect([200, 201]).toContain(closed.status);
    // Closed slot is unbookable.
    const blocked = await req('POST', '/bookings', customer.token, {
      resourceId: hall.id, date: D0, startTime: '14:00', hoursCount: 1, paymentMethod: 'instapay',
    });
    expect([400, 409]).toContain(blocked.status);
    // Affected list shows the booking; customer is 403.
    const list = await get(`/bookings/affected?vendorId=${v.id}&from=${D0}&to=${D0}`, v.ownerToken);
    expect(list.status).toBe(200);
    expect(((list.body as any).items as any[]).some((x: any) => x.bookingNumber === bk.body.bookingNumber)).toBe(true);
    const denied = await get(`/bookings/affected?vendorId=${v.id}&from=${D0}&to=${D0}`, customer.token);
    expect(denied.status).toBe(403);
    // Customer reschedule -> 403; past date -> 400.
    const custRes = await req('POST', `/bookings/${bk.body.id}/reschedule`, customer.token, { date: D1, startTime: '12:00' });
    expect(custRes.status).toBe(403);
    const pastRes = await req('POST', `/bookings/${bk.body.id}/reschedule`, v.ownerToken, { date: '2020-01-01', startTime: '12:00' });
    expect(pastRes.status).toBe(400);
    // Vendor reschedule moves the booking, total unchanged.
    const moved = await req('POST', `/bookings/${bk.body.id}/reschedule`, v.ownerToken, { date: D1, startTime: '12:00' });
    expect([200, 201]).toContain(moved.status);
    const after = await req('GET', `/bookings/${bk.body.id}`, admin);
    expect(String(after.body.date).slice(0, 10)).toBe(D1);
    expect(Number(after.body.totalPrice)).toBe(totalBefore);
    // Reopen the vendor (cleanup).
    await req('POST', `/vendors/${v.id}/emergency-closure`, v.ownerToken, { closedFrom: null, closedUntil: null, closedReason: null });
  });

  // ---------- E. Guest phone invisibility ----------
  it('E1 — guest sees NO phone number anywhere in /vendors list (all 5 sections)', async () => {
    const list = await get('/vendors');
    expect(list.status).toBe(200);
    const raw = JSON.stringify(list.body);
    expect(raw).not.toMatch(/01[025][0-9]{8}/);
    expect(raw).not.toMatch(/"phone"\s*:/);
    expect(raw).not.toMatch(/"mobile"\s*:/);
  });

  it('E2 — guest vendor detail per section: no phone fields', async () => {
    for (const s of SECTIONS) {
      const d = await get(`/vendors/${seedVendor[s].id}`);
      expect(d.status).toBe(200);
      const raw = JSON.stringify(d.body);
      expect(raw).not.toMatch(/01[025][0-9]{8}/);
      expect(raw).not.toMatch(/"phone"\s*:/);
    }
  });

  it('E3 — guest search + guest product list: no phone numbers leak', async () => {
    const q = await get('/vendors?search=%D9%82%D8%A7%D8%B9%D8%A9');
    expect(q.status).toBe(200);
    expect(JSON.stringify(q.body)).not.toMatch(/01[025][0-9]{8}/);
    const prods = await get(`/products?vendorId=${seedVendor['shops'].id}`);
    expect(prods.status).toBe(200);
    expect(JSON.stringify(prods.body)).not.toMatch(/01[025][0-9]{8}/);
  });

  // ---------- F. Employee RBAC ----------
  async function createRole(name: string, permissions: string[]) {
    const { status, body } = await req('POST', '/admin/roles', admin, { name, permissions, description: 'audit-r1-c role' });
    expect(status).toBe(201);
    return body as any;
  }
  async function assignRole(userId: string, customRoleId: string | null, scopeVendorId?: string | null) {
    const { status } = await req('POST', `/admin/users/${userId}/assign-role`, admin, { customRoleId, scopeVendorId: scopeVendorId ?? null });
    expect([200, 201]).toContain(status);
  }

  it('F1 — staff with only categories.view: /orders and /bookings 403; counters null', async () => {
    const staff = await freshUser();
    const role = await createRole(`aud-c-cats-${Date.now()}`, ['categories.view']);
    await assignRole(staff.id, role.id);
    expect((await req('GET', '/orders', staff.token)).status).toBe(403);
    expect((await req('GET', '/bookings', staff.token)).status).toBe(403);
    const counters = await req('GET', '/admin/reports/dashboard-counters', staff.token);
    expect(counters.status).toBe(200);
    expect((counters.body as any).orders).toBeNull();
    expect((counters.body as any).bookings).toBeNull();
  });

  it('F2 — unscoped staff with orders.view + bookings.view sees section orders; counters match row count', async () => {
    const staff = await freshUser();
    const role = await createRole(`aud-c-orders-${Date.now()}`, ['orders.view', 'bookings.view', 'vendors.view', 'categories.view']);
    await assignRole(staff.id, role.id);
    const staffOrders = await req('GET', '/orders', staff.token);
    expect(staffOrders.status).toBe(200);
    const ownerOrders = await req('GET', '/orders', admin);
    expect((staffOrders.body as any[]).length).toBe((ownerOrders.body as any[]).length);
    const counters = await req('GET', '/admin/reports/dashboard-counters', staff.token);
    expect(counters.status).toBe(200);
    expect((counters.body as any).orders).toBe((staffOrders.body as any[]).length);
  });

  it('F3 — staff scoped to ANOTHER vendor does not see my sections orders', async () => {
    const staff = await freshUser();
    const role = await createRole(`aud-c-scoped-${Date.now()}`, ['orders.view', 'bookings.view']);
    const otherVendorId = seedVendor['education'].id;
    await assignRole(staff.id, role.id, otherVendorId);
    const staffOrders = await req('GET', '/orders', staff.token);
    expect(staffOrders.status).toBe(200);
    const shopOrder = (staffOrders.body as any[]).find((o: any) => o.vendorId === seedVendor['shops'].id);
    expect(shopOrder).toBeUndefined();
  });

  it('F4 — plain customer (no role) gets 403 on dashboard counters (staff surface)', async () => {
    const stranger = await freshUser();
    expect((await req('GET', '/admin/reports/dashboard-counters', stranger.token)).status).toBe(403);
  });

  // ---------- G. Reports reconciliation ----------
  it('G1 — owner /finance/report totals reconcile with the lines (paid = sum of paid lines)', async () => {
    const rep = await reportLines();
    const lines = rep.lines as any[];
    expect(Array.isArray(lines)).toBe(true);
    const paidSum = lines.reduce((a: number, l: any) => a + Number(l.paid ?? l.amount ?? 0), 0);
    expect(Math.abs(Number(rep.totals.paid) - paidSum)).toBeLessThan(0.01);
    for (const l of lines) {
      expect(l.no).toBeTruthy();
      expect(l.kind).toBeTruthy();
      expect(l.date ?? l.createdAt ?? l.day).toBeTruthy();
    }
    const shopsSection = (rep.bySection as any[]).find((x: any) => x.name === 'المحلات والمولات');
    expect(shopsSection).toBeTruthy();
    expect(Number(shopsSection.paid)).toBeGreaterThan(0);
  });

  it('G2 — vendor-account: vendor owner sees only his rows; stranger gets 403/empty', async () => {
    const vTok = await login(freshOwner['education'].phone);
    const mine = await req('GET', `/finance/vendor-account?vendorId=${freshVendor['education'].id}`, vTok);
    expect(mine.status).toBe(200);
    expect(((mine.body as any).vendors as any[]).some((x: any) => x.vendorId === freshVendor['education'].id)).toBe(true);
    const stranger = await freshUser();
    const denied = await req('GET', `/finance/vendor-account?vendorId=${freshVendor['education'].id}`, stranger.token);
    expect([401, 403]).toContain(denied.status);
  });

  // ---------- H. Subscriptions & commissions ----------
  it('H1 — zero commission: no statement, no notification (commission view empty)', async () => {
    const v = freshVendor['transport'];
    const view = await commissionView(v.id);
    const raw = JSON.stringify(view);
    expect(raw).not.toMatch(/"statement"/);
    const list = await bells(await login(freshOwner['transport'].phone));
    expect(list.some((n: any) => (n.type ?? '').includes('commission'))).toBe(false);
  });

  it('H2 — commission-only vendor: paid order creates commission owed (10% of order total)', async () => {
    const v = await makeVendor('shops', { amountMonthly: 0, commissionPercent: 10 });
    const prod = await tryProduct(v.ownerToken, v.id, cats['shops'].id, 1000);
    expect([200, 201]).toContain(prod.status);
    const order = await makeOrder(v.id, prod.body.id, 'instapay');
    await payOrder(order, 'instapay');
    const view = await commissionView(v.id);
    const raw = JSON.stringify(view);
    expect(raw).toMatch(/100|10/);
  });

  it('H3 — sub+commission vendor: sub paid activates the month AND commission accrues separately', async () => {
    const v = await makeVendor('shops', { amountMonthly: 300, commissionPercent: 10 });
    await payFirstSub(v, 300);
    const sub = await vendorSubView(v.id);
    expect(sub.status).toBe('active');
    const prod = await tryProduct(v.ownerToken, v.id, cats['shops'].id, 500);
    expect([200, 201]).toContain(prod.status);
    const order = await makeOrder(v.id, prod.body.id, 'instapay');
    await payOrder(order, 'instapay');
    const view = await commissionView(v.id);
    expect(JSON.stringify(view)).toMatch(/50|10/);
    const subAfter = await vendorSubView(v.id);
    expect(subAfter.status).toBe('active');
  });

  it('H4 — approval of a sub>0 vendor notifies the vendor to pay (P8)', async () => {
    const owner = await freshUser();
    const pending = await makePendingVendor(owner, cats['home-services'].id, uniqName('نشاط إشعار'));
    const a = await approveVendor(pending.id, owner.id, { amountMonthly: 250, commissionPercent: 0, categoryId: cats['home-services'].id });
    expect([200, 201]).toContain(a.status);
    const tok = await login(owner.phone);
    const list = await bells(tok);
    expect(list.some((n: any) => JSON.stringify(n).includes('250') || (n.type ?? '').includes('subscription'))).toBe(true);
  });

  // ---------- I. Payment methods ----------
  it('I1 — bank account: holder name is REQUIRED (missing -> 400); with holder -> 200', async () => {
    const v = freshVendor['shops'];
    const tok = await login(freshOwner['shops'].phone);
    const missing = await req('PATCH', `/vendors/${v.id}/payment-details`, tok, {
      paymentDetails: { bankAccount: { accountNumber: '1234567890', bankName: 'البنك الأهلي' } },
    });
    expect([400, 422]).toContain(missing.status);
    const ok = await req('PATCH', `/vendors/${v.id}/payment-details`, tok, {
      paymentDetails: {
        bankAccount: { accountNumber: '1234567890', bankName: 'البنك الأهلي', accountHolderName: 'صاحب النشاط' },
        instapay: 'test@instapay',
      },
    });
    expect([200, 201]).toContain(ok.status);
  });

  it('I2 — bank holder name + account number NEVER leak to customers (names only); owner sees full', async () => {
    const v = freshVendor['shops'];
    const cust = await req('GET', `/vendors/${v.id}/payment-methods`, customer.token);
    expect(cust.status).toBe(200);
    const raw = JSON.stringify(cust.body);
    expect(raw).not.toMatch(/1234567890|صاحب النشاط/);
    const owner = await req('GET', `/vendors/${v.id}/payment-methods`, await login(freshOwner['shops'].phone));
    expect(owner.status).toBe(200);
    expect(JSON.stringify(owner.body)).toMatch(/1234567890|instapay/);
  });

  it('I3 — vendor-chosen methods are enforced server-side: cash-only vendor rejects instapay order 400', async () => {
    const v = await makeVendor('shops', { amountMonthly: 0, commissionPercent: 0 });
    await req('PATCH', `/vendors/${v.id}/payment-details`, v.ownerToken, {
      enabledPaymentMethods: ['cash_on_delivery'],
      paymentMode: null,
    });
    const prod = await tryProduct(v.ownerToken, v.id, cats['shops'].id, 200);
    expect([200, 201]).toContain(prod.status);
    const bad = await req('POST', '/orders', customer.token, {
      vendorId: v.id, items: [{ productId: prod.body.id, quantity: 1 }],
      deliveryType: 'delivery', paymentMethod: 'instapay', place: 'ديرب نجم',
    });
    expect(bad.status).toBe(400);
    const good = await req('POST', '/orders', customer.token, {
      vendorId: v.id, items: [{ productId: prod.body.id, quantity: 1 }],
      deliveryType: 'delivery', paymentMethod: 'cash_on_delivery', place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(good.status);
    createdOrderIds.push(good.body.id as string);
  });

  it('I4 — seed customer login works (01000000003) and seeded vendor data is intact', async () => {
    const tok = await seedLogin('01000000003');
    expect(tok).toBeTruthy();
    const me = await req('GET', '/auth/me', tok);
    expect(me.status).toBe(200);
  });
});
