// Courier-affiliation billing e2e (HTTP, real API over $API_BASE — same
// pattern as test/hosting.e2e-spec.ts). The API must be running on a
// FRESH seeded DB (SEED=true); OWNER_PASSWORD + SEED_DEFAULT_PASSWORD
// are required.
//
// Pins the courier-affiliation + delivery-company billing contract
// (Ahmed 2026-12-08: «تبع شركة ولا حر» at courier registration +
// company billing like vendors):
//  1. Public company list: owner creates a company (name + contact +
//     billing model subscription/commission/both, amounts set by the
//     owner); the public list shows id+name only, never billing terms.
//     A duplicate name is a 409; a non-owner create is a 403.
//  2. Courier registration: join-request AND setup register accept a
//     companyId from the registered list (courier is linked, company
//     name visible in profile / team list / assignment); null = free-
//     lance («حر»); an unknown companyId is a 400.
//  3. A company with a model but zero amounts is NOT billable, and a
//     payment for it is a 400 (a company with no real terms is never
//     charged).
//  4. Billing ties dues to the company's couriers' ACTUAL delivered
//     orders: subscription line for the current month + one commission
//     line per delivered delivery (rate at deliveredAt). The vendor's
//     order commission / delivery fee are untouched.
//  5. Forward-only terms: a delivery before a terms change keeps the
//     old commission rate; a delivery after it uses the new rate.
//  6. Payment recording: subscription payment needs its month; paying
//     the same month twice is a 409; paid amounts lower the balance.
//  7. Company payments surface in the owner finance report as their
//     own DCP- lines (subscription-kind into the subscriptions total).
//  8. Deleting a company frees its couriers (they become «حر») —
//     both the new entity delete and the legacy delete-by-name.
import { lettersOnlyName } from './letters-name';

// Typed view of the JSON this spec reads back from the API: every
// field the assertions below touch, with the type they rely on.
type ApiBody = {
  [key: string]: unknown;
  amount: number;
  balance: number;
  billable: boolean;
  body: ApiBody;
  code: string;
  commission: ApiBody;
  commissionPercent: number;
  company: string;
  companyId: string;
  companyName: string;
  courierId: string;
  deliveryCode: string;
  deliveryCodeSet: boolean;
  deliveryId: string;
  due: number;
  fee: number;
  handoverPending: boolean;
  id: string;
  item: string;
  length: number;
  lines: ApiBody[];
  month: string;
  months: ApiBody[];
  name: string;
  nameAr: string;
  no: string;
  orderId: string;
  orders: ApiBody[];
  paid: number;
  product: string;
  rate: number;
  revenueModel: string;
  status: string;
  subscription: ApiBody;
  subscriptionAmountMonthly: number;
  task: ApiBody;
  token: string;
  totals: ApiBody;
  vendor: string;
};

// find() can miss: fail loudly here instead of dereferencing undefined
// later (the specs assert these rows exist right after looking them up).
const must = <T>(value: T | undefined, label = 'expected row'): T => {
  if (value === undefined) throw new Error(`missing ${label}`);
  return value;
};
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
  const body = (await res.json().catch(() => ({}))) as ApiBody;
  return { status: res.status, body };
}

function ownerPassword(): string {
  const pw = process.env.OWNER_PASSWORD;
  if (!pw) throw new Error('OWNER_PASSWORD env var is required (R35 D-40)');
  return pw;
}
function seedPassword(): string {
  const pw = process.env.SEED_DEFAULT_PASSWORD;
  if (!pw)
    throw new Error('SEED_DEFAULT_PASSWORD env var is required (R35 D-40)');
  return pw;
}

let seq = 0;
function freshPhone(): string {
  return `010${String(Date.now()).slice(-8, -1)}${seq++ % 10}`;
}
async function ownerToken(): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone: '01000000000',
    password: ownerPassword(),
  });
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  return body.token;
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
async function freshCustomer(tag: string) {
  const phone = freshPhone();
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: lettersOnlyName(`مندوب اختبار انتماء ${tag}`),
  });
  expect(status).toBe(201);
  expect(body.code).toBeTruthy();
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: body.code,
  });
  expect([200, 201]).toContain(v.status);
  expect(v.body.token).toBeTruthy();
  return { id: body.id, phone, token: v.body.token };
}

async function makeCompany(
  admin: string,
  tag: string,
  model: string,
  sub: number,
  com: number,
) {
  const { status, body } = await req(
    'POST',
    '/admin/delivery-companies',
    admin,
    {
      name: `شركة اختبار ${tag}`,
      phone: freshPhone(),
      email: `co-${tag}-${Date.now()}@example.com`,
      revenueModel: model,
      subscriptionAmountMonthly: sub,
      commissionPercent: com,
    },
  );
  expect([200, 201]).toContain(status);
  expect(body.id).toBeTruthy();
  return body;
}
async function courierRow(admin: string, courierId: string) {
  const list = await req('GET', '/couriers', admin);
  expect(list.status).toBe(200);
  const rows = list.body as unknown as ApiBody[];
  const row = must(
    rows.find((c) => c.id === courierId),
    'row',
  );
  expect(row).toBeTruthy();
  return row;
}
/** Fresh courier registered with an affiliation (join-request path). */
async function freshCourier(
  admin: string,
  companyId: string | null,
  tag: string,
) {
  const u = await freshCustomer(tag);
  const { status, body } = await req(
    'POST',
    '/couriers/join-request',
    u.token,
    {
      detail: 'مندوب اختبار انتماء',
      gpsAcknowledged: true,
      companyId,
    },
  );
  expect([200, 201]).toContain(status);
  expect(body.id).toBeTruthy();
  const ap = await req('PATCH', `/couriers/${body.id}/approve`, admin, {});
  expect([200, 201]).toContain(ap.status);
  // Complete the delivery profile (vehicle + coverage) and go available:
  // delivery assignment 400s for a profile-incomplete or unavailable
  // courier, even an approved one.
  const prof = await req('PATCH', '/couriers/me', u.token, {
    vehicleType: 'motorcycle',
    coverageAreas: ['ديرب نجم'],
  });
  expect([200, 201]).toContain(prof.status);
  const av = await req('PATCH', '/couriers/me/availability', u.token, {
    availability: 'available',
  });
  expect([200, 201]).toContain(av.status);
  return { ...u, courierId: body.id };
}
async function seededRestaurant() {
  const vendors = await req('GET', '/vendors');
  expect(vendors.status).toBe(200);
  const vendor = must(
    (vendors.body as unknown as ApiBody[]).find((v) =>
      v.nameAr.includes('الشيف'),
    ),
    'vendor',
  );
  expect(vendor).toBeTruthy();
  const prods = await req('GET', `/vendors/${vendor.id}/products`);
  expect(prods.status).toBe(200);
  const product = must(
    (prods.body as unknown as ApiBody[]).find((p) => p.nameAr.includes('فراخ')),
    'product',
  );
  expect(product).toBeTruthy();
  return { vendor, product };
}
async function makeOrder(token: string, vendorId: string, productId: string) {
  const { status, body } = await req('POST', '/orders', token, {
    vendorId,
    items: [{ productId, quantity: 1 }],
    deliveryType: 'delivery',
    paymentMethod: 'cash_on_delivery',
    place: 'ديرب نجم',
  });
  expect([200, 201]).toContain(status);
  expect(body.id).toBeTruthy();
  return body;
}
/** Full loop: order → vendor confirms → task → assign → accept →
 *  picked_up → on_way → delivered (handover request) → customer OTP
 *  confirm. بطاقة مهمة المندوب (2026-12-08): المراحل بالترتيب بلا
 *  تخطي، والاستلام ممنوع قبل وقت الجاهزية (prepMinutes 0 هنا)،
 *  و«تم التسليم» لا تُتم التسليم — كود العميل هو التأكيد.
 *  Returns the delivered task (with its fee). */
async function deliverOne(
  admin: string,
  courierToken: string,
  courierId: string,
) {
  const { vendor, product } = await seededRestaurant();
  const customer = await freshCustomer('زبون-توصيل');
  const vTok = await seedLogin('01000000001');
  const order = await makeOrder(customer.token, vendor.id, product.id);
  const conf = await req('PATCH', `/orders/${order.id}/status`, vTok, {
    status: 'confirmed',
    prepMinutes: 0,
  });
  expect([200, 201]).toContain(conf.status);
  const pool = await req('GET', '/deliveries/pool', admin);
  expect(pool.status).toBe(200);
  const task = must(
    (pool.body as unknown as ApiBody[]).find((d) => d.orderId === order.id),
    'task',
  );
  expect(task).toBeTruthy();
  const fee = Number(task.fee);
  expect(fee).toBeGreaterThan(0);
  const asg = await req('POST', `/deliveries/${task.id}/assign`, vTok, {
    courierId,
  });
  expect([200, 201]).toContain(asg.status);
  const ok = await req('POST', `/deliveries/${task.id}/accept`, courierToken);
  expect([200, 201]).toContain(ok.status);
  for (const st of ['picked_up', 'on_way']) {
    const step = await req(
      'PATCH',
      `/deliveries/${task.id}/status`,
      courierToken,
      { status: st },
    );
    expect([200, 201]).toContain(step.status);
    expect(step.body.status).toBe(st);
  }
  const del = await req(
    'PATCH',
    `/deliveries/${task.id}/status`,
    courierToken,
    { status: 'delivered' },
  );
  expect([200, 201]).toContain(del.status);
  // «تم التسليم» طلب تسليم فقط — المهمة لسه on_way لحد كود العميل.
  expect(del.body.handoverPending).toBe(true);
  expect(del.body.status).toBe('on_way');
  const mine = await req('GET', '/deliveries/my-orders', customer.token);
  const myD = must(
    (mine.body as unknown as ApiBody[]).find((d) => d.id === task.id),
    'myD',
  );
  expect(myD?.deliveryCodeSet).toBe(true);
  const conf2 = await req(
    'POST',
    `/deliveries/${task.id}/confirm-code`,
    customer.token,
    { code: String(myD.deliveryCode) },
  );
  expect([200, 201]).toContain(conf2.status);
  expect(conf2.body.status).toBe('delivered');
  return { task, fee, order };
}
function monthStart(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`;
}

describe('courier affiliation + delivery-company billing', () => {
  let admin = '';

  beforeAll(async () => {
    admin = await ownerToken();
  });

  it('(1) public company list: empty at first, no billing terms leak, no-token 401', async () => {
    const noAuth = await req('GET', '/delivery-companies');
    expect(noAuth.status).toBe(401);
    const list = await req('GET', '/delivery-companies', admin);
    expect(list.status).toBe(200);
    expect(Array.isArray(list.body)).toBe(true);
    for (const c of list.body as unknown as ApiBody[]) {
      expect(Object.keys(c).sort()).toEqual(['id', 'name', 'nameEn']);
    }
  });

  it('(2) owner creates a company; duplicate name 409; customer create 403', async () => {
    const tag = `a${Date.now()}`;
    const c = await makeCompany(admin, tag, 'both', 300, 10);
    expect(c.revenueModel).toBe('both');
    expect(Number(c.subscriptionAmountMonthly)).toBe(300);
    expect(Number(c.commissionPercent)).toBe(10);
    const dup = await req('POST', '/admin/delivery-companies', admin, {
      name: `شركة اختبار ${tag}`,
      revenueModel: 'subscription',
      subscriptionAmountMonthly: 100,
      commissionPercent: 0,
    });
    expect(dup.status).toBe(409);
    const cust = await freshCustomer('زبون-شركة');
    const denied = await req('POST', '/admin/delivery-companies', cust.token, {
      name: `شركة اختبار زبون ${Date.now()}`,
      revenueModel: 'subscription',
      subscriptionAmountMonthly: 100,
      commissionPercent: 0,
    });
    expect(denied.status).toBe(403);
    // The public list now carries the new company (id+name only).
    const list = await req('GET', '/delivery-companies', admin);
    expect(
      (list.body as unknown as ApiBody[]).some(
        (x) => x.id === c.id && x.name === c.name,
      ),
    ).toBe(true);
    expect(
      (list.body as unknown as ApiBody[]).find((x) => x.id === c.id),
    ).not.toHaveProperty('subscriptionAmountMonthly');
  });

  it('(3) join-request with companyId links the courier; null = freelance; unknown id 400', async () => {
    const tag = `b${Date.now()}`;
    const c = await makeCompany(admin, tag, 'subscription', 200, 0);
    const linked = await freshCourier(admin, c.id, `مرتبط-${tag}`);
    const row = await courierRow(admin, linked.courierId);
    expect(row.companyId).toBe(c.id);
    expect(row.company).toBe(c.name);
    expect(row.companyName).toBe(c.name);
    // Profile endpoint shows the same affiliation.
    const me = await req('GET', '/couriers/me', linked.token);
    expect(me.status).toBe(200);
    expect(me.body.companyId).toBe(c.id);
    expect(me.body.companyName).toBe(c.name);
    // Freelance: null companyId.
    const free = await freshCourier(admin, null, `حر-${tag}`);
    const freeRow = await courierRow(admin, free.courierId);
    expect(freeRow.companyId).toBeNull();
    expect(freeRow.company).toBeNull();
    // Unknown company id is rejected, never stored.
    const u = await freshCustomer(`مجهول-${tag}`);
    const bad = await req('POST', '/couriers/join-request', u.token, {
      detail: 'x',
      gpsAcknowledged: true,
      companyId: '00000000-0000-0000-0000-000000000000',
    });
    expect(bad.status).toBe(400);
  });

  it('(4) setup register with companyId links the courier too', async () => {
    const tag = `c${Date.now()}`;
    const c = await makeCompany(admin, tag, 'commission', 0, 15);
    const u = await freshCustomer(`إعداد-${tag}`);
    const { status, body } = await req('POST', '/couriers/register', u.token, {
      vehicleType: 'motorcycle',
      coverageAreas: ['ديرب نجم'],
      gpsAcknowledged: true,
      companyId: c.id,
    });
    expect([200, 201]).toContain(status);
    expect(body.companyId).toBe(c.id);
    expect(body.company).toBe(c.name);
  });

  it('(5) zero-terms company is not billable; its payment is a 400', async () => {
    const tag = `d${Date.now()}`;
    const c = await makeCompany(admin, tag, 'both', 0, 0);
    const billing = await req(
      'GET',
      `/admin/delivery-companies/${c.id}/billing`,
      admin,
    );
    expect(billing.status).toBe(200);
    expect(billing.body.billable).toBe(false);
    expect(Number(billing.body.totals?.due ?? 0)).toBe(0);
    expect(
      billing.body.subscription.months.every((m) => Number(m.due) === 0),
    ).toBe(true);
    expect(billing.body.commission.orders).toHaveLength(0);
    const pay = await req(
      'POST',
      `/admin/delivery-companies/${c.id}/payments`,
      admin,
      {
        kind: 'subscription',
        amount: 100,
        method: 'cash',
        periodStart: monthStart(),
      },
    );
    expect(pay.status).toBe(400);
  });

  it('(6) billing ties dues to delivered orders; vendor fee untouched; forward-only rates', async () => {
    const tag = `e${Date.now()}`;
    const c = await makeCompany(admin, tag, 'both', 300, 10);
    const courier = await freshCourier(admin, c.id, `محاسبة-${tag}`);
    // First delivery at 10%.
    const first = await deliverOne(admin, courier.token, courier.courierId);
    let billing = await req(
      'GET',
      `/admin/delivery-companies/${c.id}/billing`,
      admin,
    );
    expect(billing.status).toBe(200);
    expect(billing.body.billable).toBe(true);
    const curMonth = monthStart().slice(0, 7);
    const subMonth = must(
      billing.body.subscription.months.find((m) => m.month === curMonth),
      'subMonth',
    );
    expect(subMonth).toBeTruthy();
    expect(Number(subMonth.amount)).toBe(300);
    const comLine1 = must(
      billing.body.commission.orders.find(
        (l) => l.deliveryId === first.task.id,
      ),
      'comLine1',
    );
    expect(comLine1).toBeTruthy();
    expect(Number(comLine1.commission)).toBeCloseTo(first.fee * 0.1, 2);
    expect(Number(comLine1.rate)).toBe(10);
    expect(Number(billing.body.totals?.due ?? 0)).toBeCloseTo(
      300 + first.fee * 0.1,
      2,
    );
    // The delivery fee itself is unchanged (vendor math untouched).
    expect(Number(first.task.fee)).toBeGreaterThan(0);
    // Owner raises the terms: subscription 500, commission 20%.
    const upd = await req('PATCH', `/admin/delivery-companies/${c.id}`, admin, {
      subscriptionAmountMonthly: 500,
      commissionPercent: 20,
    });
    expect(upd.status).toBe(200);
    expect(Number(upd.body.subscriptionAmountMonthly)).toBe(500);
    // Second delivery at the NEW rate; the first keeps the OLD rate.
    const second = await deliverOne(admin, courier.token, courier.courierId);
    billing = await req(
      'GET',
      `/admin/delivery-companies/${c.id}/billing`,
      admin,
    );
    const orders2 = billing.body.commission.orders;
    const comOld = must(
      orders2.find((l) => l.deliveryId === first.task.id),
      'comOld',
    );
    const comNew = must(
      orders2.find((l) => l.deliveryId === second.task.id),
      'comNew',
    );
    expect(Number(comOld.commission)).toBeCloseTo(first.fee * 0.1, 2);
    expect(Number(comOld.rate)).toBe(10);
    expect(Number(comNew.commission)).toBeCloseTo(second.fee * 0.2, 2);
    expect(Number(comNew.rate)).toBe(20);
    // The current month is priced by the latest covering row (D-17 rule).
    const subMonth2 = must(
      billing.body.subscription.months.find((m) => m.month === curMonth),
      'subMonth2',
    );
    expect(Number(subMonth2.amount)).toBe(500);
  });

  it('(7) payments: partial month stays due + top-up + caps (dup 409 when settled), balance drops, finance report shows DCP- lines', async () => {
    const tag = `f${Date.now()}`;
    const c = await makeCompany(admin, tag, 'both', 300, 10);
    const courier = await freshCourier(admin, c.id, `دفع-${tag}`);
    await deliverOne(admin, courier.token, courier.courierId);
    const before = await req(
      'GET',
      `/admin/delivery-companies/${c.id}/billing`,
      admin,
    );
    const dueBefore = Number(before.body.totals?.due ?? 0);
    expect(dueBefore).toBeGreaterThan(0);
    // Partial subscription payment: the month is NOT zeroed —
    // the remainder stays due and can be topped up (money fix
    // 2026-12-11; a partial used to settle the whole month and
    // the dup guard then blocked any completion).
    const pay = await req(
      'POST',
      `/admin/delivery-companies/${c.id}/payments`,
      admin,
      {
        kind: 'subscription',
        amount: 100,
        method: 'cash',
        periodStart: monthStart(),
      },
    );
    expect([200, 201]).toContain(pay.status);
    const midBilling = await req(
      'GET',
      `/admin/delivery-companies/${c.id}/billing`,
      admin,
    );
    const midMonth = must(
      midBilling.body.subscription.months.find(
        (m) => m.month === monthStart().slice(0, 7),
      ),
      'midMonth',
    );
    expect(Number(midMonth.paid)).toBe(100);
    expect(Number(midMonth.due)).toBe(200);
    // Overpaying the month's remainder is capped.
    const over = await req(
      'POST',
      `/admin/delivery-companies/${c.id}/payments`,
      admin,
      {
        kind: 'subscription',
        amount: 250,
        method: 'cash',
        periodStart: monthStart(),
      },
    );
    expect(over.status).toBe(400);
    // Top up the remainder: now the month is settled.
    const topUp = await req(
      'POST',
      `/admin/delivery-companies/${c.id}/payments`,
      admin,
      {
        kind: 'subscription',
        amount: 200,
        method: 'cash',
        periodStart: monthStart(),
      },
    );
    expect([200, 201]).toContain(topUp.status);
    // Same month again (fully paid) is a conflict.
    const dup = await req(
      'POST',
      `/admin/delivery-companies/${c.id}/payments`,
      admin,
      {
        kind: 'subscription',
        amount: 300,
        method: 'cash',
        periodStart: monthStart(),
      },
    );
    expect(dup.status).toBe(409);
    // Commission payment is capped at the commission balance.
    const comBalance = Number(midBilling.body.commission?.balance ?? 0);
    expect(comBalance).toBeGreaterThan(0);
    const comOver = await req(
      'POST',
      `/admin/delivery-companies/${c.id}/payments`,
      admin,
      {
        kind: 'commission',
        amount: comBalance + 50,
        method: 'instapay',
      },
    );
    expect(comOver.status).toBe(400);
    const com = await req(
      'POST',
      `/admin/delivery-companies/${c.id}/payments`,
      admin,
      {
        kind: 'commission',
        amount: comBalance,
        method: 'instapay',
      },
    );
    expect([200, 201]).toContain(com.status);
    const after = await req(
      'GET',
      `/admin/delivery-companies/${c.id}/billing`,
      admin,
    );
    expect(Number(after.body.totals?.paid ?? 0)).toBeCloseTo(
      300 + comBalance,
      2,
    );
    expect(Number(after.body.totals?.balance ?? 0)).toBeCloseTo(
      dueBefore - 300 - comBalance,
      2,
    );
    // Owner finance report carries the company payment lines.
    const rep = await req('GET', '/finance/report', admin);
    expect(rep.status).toBe(200);
    const lines = rep.body.lines ?? [];
    const dcp = lines.filter((l) => String(l.no || '').startsWith('DCP-'));
    expect(dcp.length).toBeGreaterThanOrEqual(2);
    expect(dcp.some((l) => String(l.item || '').includes(c.name))).toBe(true);
    expect(Number(rep.body.totals?.subscription ?? 0)).toBeGreaterThanOrEqual(
      300,
    );
  });

  it('(8) owner moves a courier between companies and to freelance; affiliation follows', async () => {
    const tag = `g${Date.now()}`;
    const c1 = await makeCompany(admin, tag, 'subscription', 100, 0);
    const c2 = await makeCompany(admin, `${tag}2`, 'subscription', 100, 0);
    const courier = await freshCourier(admin, c1.id, `نقل-${tag}`);
    let row = await courierRow(admin, courier.courierId);
    expect(row.companyId).toBe(c1.id);
    const moved = await req('PATCH', `/couriers/${courier.courierId}`, admin, {
      companyId: c2.id,
    });
    expect(moved.status).toBe(200);
    row = await courierRow(admin, courier.courierId);
    expect(row.companyId).toBe(c2.id);
    expect(row.company).toBe(c2.name);
    const freed = await req('PATCH', `/couriers/${courier.courierId}`, admin, {
      companyId: null,
      company: null,
    });
    expect(freed.status).toBe(200);
    row = await courierRow(admin, courier.courierId);
    expect(row.companyId).toBeNull();
    expect(row.company).toBeNull();
  });

  it('(9) deleting a company frees its couriers — entity delete and legacy delete-by-name', async () => {
    const tag = `h${Date.now()}`;
    // P1-5 (2026-12-21): a company with subscription dues outstanding
    // cannot be deleted (409) — settle/deactivate instead.
    const cDue = await makeCompany(admin, `${tag}due`, 'subscription', 100, 0);
    const delDue = await req(
      'DELETE',
      `/admin/delivery-companies/${cDue.id}`,
      admin,
    );
    expect(delDue.status).toBe(409);
    const delDueName = await req(
      'DELETE',
      `/admin/courier-companies/${encodeURIComponent(cDue.name)}`,
      admin,
    );
    expect(delDueName.status).toBe(409);
    const c1 = await makeCompany(admin, tag, 'commission', 0, 0);
    const courier1 = await freshCourier(admin, c1.id, `حذف1-${tag}`);
    const del = await req(
      'DELETE',
      `/admin/delivery-companies/${c1.id}`,
      admin,
    );
    expect(del.status).toBe(200);
    let row = await courierRow(admin, courier1.courierId);
    expect(row.companyId).toBeNull();
    expect(row.company).toBeNull();
    // Legacy path: delete by name also clears the link.
    const c2 = await makeCompany(admin, `${tag}2`, 'commission', 0, 0);
    const courier2 = await freshCourier(admin, c2.id, `حذف2-${tag}`);
    const delName = await req(
      'DELETE',
      `/admin/courier-companies/${encodeURIComponent(c2.name)}`,
      admin,
    );
    expect(delName.status).toBe(200);
    row = await courierRow(admin, courier2.courierId);
    expect(row.companyId).toBeNull();
    expect(row.company).toBeNull();
    // The company is gone from the admin list too.
    const adminList = await req('GET', '/admin/delivery-companies', admin);
    expect(
      (adminList.body as unknown as ApiBody[]).some((x) => x.id === c2.id),
    ).toBe(false);
  });
});
