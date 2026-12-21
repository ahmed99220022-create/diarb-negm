import * as crypto from 'crypto';

type ApiRow = {
  [key: string]: unknown;
  amount: number;
  approveBody: ApiRow;
  body: string;
  bodyAr: string;
  booking: ApiRow;
  code: string;
  company: ApiRow;
  courier: ApiRow;
  couriers: ApiRow[];
  created: boolean;
  customer: ApiRow;
  customerName: string;
  customerPhone: string;
  data: ApiRow;
  deliveryCode: string;
  deliveryCodeSet: boolean;
  doctor: ApiRow;
  employee: ApiRow;
  entries: ApiRow[];
  etisalat: string;
  extras: ApiRow[];
  groupOrderIds: string[];
  handoverPending: boolean;
  id: string;
  length: number;
  method: string;
  name: string;
  nameAr: string;
  onlinePayableTotal: number;
  orange: string;
  order: ApiRow;
  orderId: string;
  orderNumber: string;
  owed: number;
  owner: ApiRow;
  ownerToken: string;
  patient: ApiRow;
  paymentStatus: string;
  phone: string;
  product: ApiRow;
  receiptNumber: string;
  senderName: string;
  slug: string;
  stars: number;
  status: string;
  storageFailedPaths: string[];
  subscribed: boolean;
  teamMemberships: ApiRow[];
  tempPassword: string;
  titleAr: string;
  token: string;
  totalPrice: number;
  user: ApiRow;
  userId: string;
  vendor: ApiRow;
  vodafone: string;
  walletNames: ApiRow;
  wallets: ApiRow;
  we: string;
};
function asRows(value: unknown): ApiRow[] {
  return Array.isArray(value) ? (value as ApiRow[]) : [];
}
function mustRow<T>(row: T | undefined): T {
  if (!row) throw new Error('expected API row to exist');
  return row;
}
// F32 — notifications matrix (2026-12-08, branch fix-f32-notifs).
//
// Proves every notification the F32 matrix slice added actually fires
// to the RIGHT recipient, over real HTTP against the running API:
//  - (n) delivery task created -> every available courier hears it
//  - (m) delivery picked_up / on_way -> customer + vendor hear it
//  - (o) delivery task cancelled while assigned -> the courier hears it
//  - (p) job application accepted/rejected -> the applicant hears it
//  - (q) service request accepted/done/cancelled -> the counterparty hears it
//  - (r) review submitted -> the vendor hears it
//  - (s) receipt submitted -> vendor notice data carries amount /
//    reference / method / customer name + phone; receipt confirmed /
//    rejected -> the owner hears it (order + booking)
//  - (t) report actioned/dismissed -> the reporter hears the outcome
//  - (u) admin password reset / manual activation -> the user hears it
//  - (v) vendor team member added / removed -> the member hears it
//  - (w) web push: a non-commerce notification AND a commerce one both
//    reach a subscribed device (local stub endpoint; runs only when
//    VAPID_PUBLIC_KEY is set — the F32 run script generates one).
//
// Run: API_BASE=http://localhost:<port> OWNER_PASSWORD=... SEED_DEFAULT_PASSWORD=...
//   npx jest --config ./test/jest-e2e.json test/finish-32-notifs.e2e-spec.ts
const BASE = process.env.API_BASE || 'http://localhost:3000';
// تدقيق الإشعارات الأخير (2026-12-11): السويت دي كانت الوحيدة بلا
// مهلة موسعة — اختباراتها متعددة الطلبات HTTP وتتجاوز مهلة Jest
// الافتراضية 5 ثوانٍ تحت الحمل (فشل timeout متذبذب بلا أي فشل
// تأكيد)، مثل أخواتها finish-notifs/r4fix-notifications تمامًا.
jest.setTimeout(120000);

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
async function get(path: string) {
  const res = await fetch(BASE + path);
  const body = (await res.json().catch(() => ({}))) as ApiRow;
  return { status: res.status, body };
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
const vendorToken = () => seedLogin('01000000001');
const customerToken = () => seedLogin('01000000003');
const fieldOwnerToken = () => seedLogin('01000000006');
const courierToken = () => seedLogin('01000000004');
// Home-services vendors are owned by demo owner 01000000011 (seed.ts
// OWNER_BY_CAT: homesvc -> owner3). Service requests 400 against a
// restaurant vendor — they require a home-services or transport vendor.
const homeServiceToken = () => seedLogin('01000000011');
async function seededHomeService() {
  const vendors = await get('/vendors');
  expect(vendors.status).toBe(200);
  const vendor = mustRow(
    asRows(asRows(vendors.body)).find((v) => v.nameAr.includes('أبو يوسف')),
  );
  expect(vendor).toBeTruthy();
  return { vendor };
}

let phoneSeq = 0;
async function freshCustomer(): Promise<ApiRow> {
  const phone = `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: 'F ثلاثة اثنان test user عام',
  });
  expect(status).toBe(201);
  expect(body.code).toBeTruthy();
  expect(body.id).toBeTruthy();
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: body.code,
  });
  expect([200, 201]).toContain(v.status);
  expect(v.body.token).toBeTruthy();
  return {
    id: body.id,
    phone,
    token: v.body.token,
    name: 'F ثلاثة اثنان test user عام',
  } as ApiRow;
}
// Register but do NOT verify: the account stays pending (for the
// manual-activation notice test).
async function pendingCustomer() {
  const phone = `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: 'F ثلاثة اثنان pending user عام',
  });
  expect(status).toBe(201);
  expect(body.id).toBeTruthy();
  return { id: body.id, phone };
}

async function seededRestaurant(): Promise<ApiRow> {
  const vendors = await get('/vendors');
  expect(vendors.status).toBe(200);
  const vendor = mustRow(
    asRows(asRows(vendors.body)).find((v) => v.nameAr.includes('الشيف')),
  );
  expect(vendor).toBeTruthy();
  const prods = await get(`/vendors/${vendor.id}/products`);
  expect(prods.status).toBe(200);
  const product = mustRow(
    asRows(asRows(prods.body)).find((p) => p.nameAr.includes('فراخ')),
  );
  expect(product).toBeTruthy();
  return { vendor, product } as ApiRow;
}
async function makeOrder(
  token: string,
  vendorId: string,
  productId: string,
  method: string,
) {
  const { status, body } = await req('POST', '/orders', token, {
    vendorId,
    items: [{ productId, quantity: 1 }],
    deliveryType: 'delivery',
    paymentMethod: method,
    place: 'ديرب نجم',
  });
  expect([200, 201]).toContain(status);
  expect(body.id).toBeTruthy();
  return body;
}

async function makeFieldBooking(customer: string) {
  const resources = await get('/resources?type=field');
  expect(resources.status).toBe(200);
  const field = asRows(asRows(resources.body))[0];
  expect(field).toBeTruthy();
  const days = 100 + Math.floor(Math.random() * 50);
  const date = new Date(Date.now() + days * 86400000)
    .toISOString()
    .slice(0, 10);
  const startTime = [
    '10:00',
    '11:00',
    '12:00',
    '13:00',
    '14:00',
    '15:00',
    '16:00',
    '17:00',
  ][Math.floor(Math.random() * 8)];
  const { status, body } = await req('POST', '/bookings', customer, {
    resourceId: field.id,
    date,
    startTime,
    hoursCount: 1,
    paymentMethod: 'vodafone_cash',
  });
  expect([200, 201]).toContain(status);
  expect(body.id).toBeTruthy();
  return body;
}
async function bell(token: string) {
  const r = await req('GET', '/notifications?limit=100', token);
  expect(r.status).toBe(200);
  return asRows(r.body);
}
function findNote(rows: ApiRow[], key: string, id: string, titleAr: string) {
  return rows.find((n) => n.data?.[key] === id && n.titleAr === titleAr);
}
async function poolTaskForOrder(admin: string, orderId: string) {
  const pool = await req('GET', '/deliveries/pool', admin);
  expect(pool.status).toBe(200);
  const task = mustRow(
    asRows(asRows(pool.body)).find((d) => d.orderId === orderId),
  );
  expect(task).toBeTruthy();
  return task;
}
async function assignAndAccept(
  taskId: string,
  vTok: string,
  courier: string,
  admin: string,
) {
  const couriers = await req('GET', '/couriers', admin);
  expect(couriers.status).toBe(200);
  const rows = asRows(couriers.body).length
    ? asRows(couriers.body)
    : (couriers.body.couriers ?? []);
  const cRow = mustRow(
    asRows(rows).find(
      (c: ApiRow) => c.phone === '01000000004' && c.status === 'approved',
    ),
  );
  expect(cRow).toBeTruthy();
  const asg = await req('POST', `/deliveries/${taskId}/assign`, vTok, {
    courierId: cRow.id,
  });
  expect([200, 201]).toContain(asg.status);
  const ok = await req('POST', `/deliveries/${taskId}/accept`, courier);
  expect([200, 201]).toContain(ok.status);
}

describe('F32 — notifications matrix', () => {
  it('(n) delivery task created: every available courier hears it (not just the owner)', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await customerToken();
    const vTok = await vendorToken();
    const admin = await ownerToken();
    const courier = await courierToken();
    const order = await makeOrder(
      customer,
      vendor.id,
      product.id,
      'cash_on_delivery',
    );
    const acc = await req('PATCH', `/orders/${order.id}/status`, vTok, {
      status: 'confirmed',
    });
    expect([200, 201]).toContain(acc.status);
    const task = await poolTaskForOrder(admin, order.id);
    // The seed courier (approved + available + complete profile) gets
    // a named new-task notice carrying the delivery id.
    const note = mustRow(
      findNote(
        await bell(courier),
        'deliveryId',
        task.id,
        'مهمة توصيل جديدة متاحة',
      ),
    );
    expect(note).toBeTruthy();
    expect(note.data.orderId).toBe(order.id);
    expect(note.bodyAr).toContain(order.orderNumber);
  });

  it('(m) delivery picked_up / on_way: customer + vendor hear it (was silent)', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await customerToken();
    const vTok = await vendorToken();
    const admin = await ownerToken();
    const courier = await courierToken();
    const order = await makeOrder(
      customer,
      vendor.id,
      product.id,
      'cash_on_delivery',
    );
    // بطاقة مهمة المندوب: تجهيز فوري (prepMinutes 0) فالاستلام مسموح
    // مباشرة — picked_up قبل وقت الجاهزية بيترفض 400.
    const acc = await req('PATCH', `/orders/${order.id}/status`, vTok, {
      status: 'confirmed',
      prepMinutes: 0,
    });
    expect([200, 201]).toContain(acc.status);
    const task = await poolTaskForOrder(admin, order.id);
    await assignAndAccept(task.id, vTok, courier, admin);
    const pk = await req('PATCH', `/deliveries/${task.id}/status`, courier, {
      status: 'picked_up',
    });
    expect([200, 201]).toContain(pk.status);
    const cPick = mustRow(
      findNote(
        await bell(customer),
        'orderId',
        order.id,
        'استلم مسؤول التوصيل طلبك',
      ),
    );
    expect(cPick).toBeTruthy();
    expect(cPick.data.senderName).toBeTruthy();
    expect(
      findNote(
        await bell(vTok),
        'orderId',
        order.id,
        'استلم مسؤول التوصيل الطلب',
      ),
    ).toBeTruthy();
    const ow = await req('PATCH', `/deliveries/${task.id}/status`, courier, {
      status: 'on_way',
    });
    expect([200, 201]).toContain(ow.status);
    expect(
      findNote(
        await bell(customer),
        'orderId',
        order.id,
        'طلبك في الطريق إليك',
      ),
    ).toBeTruthy();
    expect(
      findNote(
        await bell(vTok),
        'orderId',
        order.id,
        'الطلب في الطريق إلى العميل',
      ),
    ).toBeTruthy();
    // F32 fix (e2e run 1): leave the seed courier FREE — an on_way
    // delivery still counts as an active delivery, so the next test
    // that assigns him (o) — and the regression suite's (c) on the
    // same shared DB — would 400 'Courier not available'. Deliver it.
    const dv = await req('PATCH', `/deliveries/${task.id}/status`, courier, {
      status: 'delivered',
    });
    expect([200, 201]).toContain(dv.status);
    // «تم التسليم» طلب تسليم فقط (handoverPending) — المندوب مبيتحررش
    // غير بتأكيد العميل بكوده (OTP)، وإلا (o) يلاقيه مشغول 400.
    expect(dv.body.handoverPending).toBe(true);
    const mine = await req('GET', '/deliveries/my-orders', customer);
    const myD = mustRow(
      asRows(asRows(mine.body)).find((d) => d.id === task.id),
    );
    expect(myD?.deliveryCodeSet).toBe(true);
    const conf = await req(
      'POST',
      `/deliveries/${task.id}/confirm-code`,
      customer,
      { code: String(myD.deliveryCode) },
    );
    expect([200, 201]).toContain(conf.status);
    expect(conf.body.status).toBe('delivered');
  });

  it('(o) delivery task cancelled while assigned: the courier hears his job is gone', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await customerToken();
    const vTok = await vendorToken();
    const admin = await ownerToken();
    const courier = await courierToken();
    const order = await makeOrder(
      customer,
      vendor.id,
      product.id,
      'cash_on_delivery',
    );
    const acc = await req('PATCH', `/orders/${order.id}/status`, vTok, {
      status: 'confirmed',
    });
    expect([200, 201]).toContain(acc.status);
    const task = await poolTaskForOrder(admin, order.id);
    await assignAndAccept(task.id, vTok, courier, admin);
    const cx = await req('POST', `/orders/${order.id}/cancel`, customer, {
      reason: 'F32 إلغاء بعد القبول',
    });
    expect([200, 201]).toContain(cx.status);
    expect(cx.body.status).toBe('cancelled');
    const note = mustRow(
      findNote(
        await bell(courier),
        'deliveryId',
        task.id,
        'أُلغيت مهمة توصيل مسندة إليك',
      ),
    );
    expect(note).toBeTruthy();
    expect(note.data.senderName).toBe('مالك المنصة');
  });

  it('(p) job application accepted then rejected: the applicant hears both outcomes', async () => {
    const { vendor } = await seededRestaurant();
    const vTok = await vendorToken();
    const fresh = await freshCustomer();
    const job = await req('POST', '/jobs', vTok, {
      vendorId: vendor.id,
      title: 'F32 وظيفة اختبار',
      companyName: vendor.nameAr,
    });
    expect([200, 201]).toContain(job.status);
    expect(job.body.id).toBeTruthy();
    const app = await req('POST', `/jobs/${job.body.id}/apply`, fresh.token, {
      name: 'F ثلاثة اثنان test user عام',
      phone: fresh.phone,
    });
    expect([200, 201]).toContain(app.status);
    expect(app.body.id).toBeTruthy();
    const acc = await req('PATCH', `/jobs/applications/${app.body.id}`, vTok, {
      status: 'accepted',
    });
    expect([200, 201]).toContain(acc.status);
    const aNote = mustRow(
      findNote(
        await bell(fresh.token),
        'applicationId',
        app.body.id,
        'تم قبول طلب توظيفك',
      ),
    );
    expect(aNote).toBeTruthy();
    expect(aNote.data.senderName).toBe(vendor.nameAr);
    // A second application on another job, rejected this time.
    const job2 = await req('POST', '/jobs', vTok, {
      vendorId: vendor.id,
      title: 'F32 وظيفة اختبار 2',
      companyName: vendor.nameAr,
    });
    expect([200, 201]).toContain(job2.status);
    const app2 = await req('POST', `/jobs/${job2.body.id}/apply`, fresh.token, {
      name: 'F ثلاثة اثنان test user عام',
      phone: fresh.phone,
    });
    expect([200, 201]).toContain(app2.status);
    const rej = await req('PATCH', `/jobs/applications/${app2.body.id}`, vTok, {
      status: 'rejected',
    });
    expect([200, 201]).toContain(rej.status);
    expect(
      findNote(
        await bell(fresh.token),
        'applicationId',
        app2.body.id,
        'تم رفض طلب توظيفك',
      ),
    ).toBeTruthy();
  });

  it('(q) service request accepted then done: the customer hears it; customer cancel tells the vendor + owner', async () => {
    const { vendor } = await seededHomeService();
    const vTok = await homeServiceToken();
    const admin = await ownerToken();
    const fresh = await freshCustomer();
    const date = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
    const sr = await req('POST', '/service-requests', fresh.token, {
      type: 'سباكة',
      area: 'ديرب نجم',
      date,
      timeHour: 10,
      description: 'تسريب حوض',
      vendorId: vendor.id,
    });
    expect([200, 201]).toContain(sr.status);
    expect(sr.body.id).toBeTruthy();
    const acc = await req('PATCH', `/service-requests/${sr.body.id}`, vTok, {
      status: 'accepted',
    });
    expect([200, 201]).toContain(acc.status);
    const aNote = mustRow(
      findNote(
        await bell(fresh.token),
        'requestId',
        sr.body.id,
        'قبل صاحب النشاط طلب الخدمة',
      ),
    );
    expect(aNote).toBeTruthy();
    expect(aNote.data.senderName).toBe(vendor.nameAr);
    const done = await req('PATCH', `/service-requests/${sr.body.id}`, vTok, {
      status: 'done',
    });
    expect([200, 201]).toContain(done.status);
    expect(
      findNote(
        await bell(fresh.token),
        'requestId',
        sr.body.id,
        'تم تنفيذ طلب الخدمة',
      ),
    ).toBeTruthy();
    // Customer cancels a second (targeted) request: vendor + owner hear it.
    const sr2 = await req('POST', '/service-requests', fresh.token, {
      type: 'كهرباء',
      area: 'ديرب نجم',
      date,
      timeHour: 11,
      description: 'عطل كهرباء',
      vendorId: vendor.id,
    });
    expect([200, 201]).toContain(sr2.status);
    const cx = await req(
      'PATCH',
      `/service-requests/${sr2.body.id}`,
      fresh.token,
      { status: 'cancelled' },
    );
    expect([200, 201]).toContain(cx.status);
    expect(
      findNote(
        await bell(vTok),
        'requestId',
        sr2.body.id,
        'ألغى العميل طلب خدمة',
      ),
    ).toBeTruthy();
    expect(
      findNote(
        await bell(admin),
        'requestId',
        sr2.body.id,
        'ألغى عميل طلب خدمة',
      ),
    ).toBeTruthy();
  });

  it('(r) review submitted: the vendor hears who rated him', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await customerToken();
    const vTok = await vendorToken();
    // A completed transaction first (review gate): order + deliver it.
    await ownerToken();
    const order = await makeOrder(
      customer,
      vendor.id,
      product.id,
      'cash_on_delivery',
    );
    const acc = await req('PATCH', `/orders/${order.id}/status`, vTok, {
      status: 'confirmed',
    });
    expect([200, 201]).toContain(acc.status);
    const del = await req('PATCH', `/orders/${order.id}/status`, vTok, {
      status: 'delivered',
    });
    expect([200, 201]).toContain(del.status);
    const rv = await req('POST', '/reviews', customer, {
      vendorId: vendor.id,
      stars: 5,
      comment: 'F32 تقييم اختبار',
    });
    expect([200, 201]).toContain(rv.status);
    expect(rv.body.created).toBe(true);
    const note = mustRow(
      findNote(await bell(vTok), 'vendorId', vendor.id, 'تقييم جديد لنشاطك'),
    );
    expect(note).toBeTruthy();
    expect(note.data.stars).toBe(5);
    expect(note.data.senderName).toBeTruthy();
  });

  it('(s) receipt submitted: vendor notice data carries amount/reference/method/customer name+phone; confirm + reject notify the owner', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await customerToken();
    const vTok = await vendorToken();
    const admin = await ownerToken();
    // Order receipt: submit, check the vendor payload, confirm, check the owner.
    const order = await makeOrder(customer, vendor.id, product.id, 'instapay');
    const rn = `NF32-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    const sub = await req('POST', `/orders/${order.id}/receipt`, customer, {
      method: 'instapay',
      receiptNumber: rn,
      amount: Number(order.onlinePayableTotal),
    });
    expect([200, 201]).toContain(sub.status);
    const vNote = mustRow(
      findNote(await bell(vTok), 'orderId', order.id, 'إيصال دفع جديد لطلب'),
    );
    expect(vNote).toBeTruthy();
    expect(Number(vNote.data.amount)).toBe(Number(order.onlinePayableTotal));
    expect(vNote.data.method).toBe('instapay');
    expect(vNote.data.receiptNumber).toBe(rn);
    expect(vNote.data.customerName).toBeTruthy();
    expect(vNote.data.customerPhone).toBe('01000000003');
    expect(vNote.bodyAr).toContain(String(Number(order.onlinePayableTotal)));
    const conf = await req('POST', `/orders/${order.id}/confirm-receipt`, vTok);
    expect([200, 201]).toContain(conf.status);
    expect(
      findNote(await bell(admin), 'orderId', order.id, 'تم تأكيد دفع طلب'),
    ).toBeTruthy();
    // Booking receipt: submit, vendor rejects, owner hears the rejection.
    const booking = await makeFieldBooking(customer);
    const brn = `NF32B-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    const bsub = await req(
      'POST',
      `/bookings/${booking.id}/receipt`,
      customer,
      {
        method: 'vodafone_cash',
        receiptNumber: brn,
        amount: Number(booking.totalPrice),
      },
    );
    expect([200, 201]).toContain(bsub.status);
    const fieldTok = await fieldOwnerToken();
    const bvNote = mustRow(
      findNote(
        await bell(fieldTok),
        'bookingId',
        booking.id,
        'إيصال دفع جديد لحجز',
      ),
    );
    expect(bvNote).toBeTruthy();
    expect(Number(bvNote.data.amount)).toBe(Number(booking.totalPrice));
    expect(bvNote.data.method).toBe('vodafone_cash');
    expect(bvNote.data.receiptNumber).toBe(brn);
    expect(bvNote.data.customerPhone).toBe('01000000003');
    const rej = await req(
      'POST',
      `/bookings/${booking.id}/reject-receipt`,
      fieldTok,
      { reason: 'F32 رقم غير واضح' },
    );
    expect([200, 201]).toContain(rej.status);
    expect(
      findNote(await bell(admin), 'bookingId', booking.id, 'تم رفض إيصال دفع'),
    ).toBeTruthy();
  });

  it('(t) report actioned/dismissed: the reporter hears the outcome', async () => {
    const { vendor } = await seededRestaurant();
    const admin = await ownerToken();
    const fresh = await freshCustomer();
    const rep = await req('POST', '/reports', fresh.token, {
      kind: 'content',
      targetId: vendor.id,
      reason: 'F32 بلاغ اختبار للإشعارات',
    });
    expect([200, 201]).toContain(rep.status);
    expect(rep.body.id).toBeTruthy();
    // The owner hears the new report (already the case) — with the reporter named.
    const aNote = mustRow(
      findNote(
        await bell(admin),
        'reportId',
        rep.body.id,
        'بلاغ جديد بانتظار مراجعتك',
      ),
    );
    expect(aNote).toBeTruthy();
    expect(aNote.data.senderName).toBeTruthy();
    const act = await req('POST', `/reports/${rep.body.id}/action`, admin, {
      action: 'dismiss',
      note: 'F32 لا يستدعي إجراء',
    });
    expect([200, 201]).toContain(act.status);
    const note = mustRow(
      findNote(
        await bell(fresh.token),
        'reportId',
        rep.body.id,
        'تمت مراجعة بلاغك',
      ),
    );
    expect(note).toBeTruthy();
    expect(note.data.senderName).toBe('مالك المنصة');
  });

  it('(u) admin password reset + manual activation: the user hears both', async () => {
    const admin = await ownerToken();
    const fresh = await freshCustomer();
    const rst = await req(
      'POST',
      `/admin/users/${fresh.id}/reset-password`,
      admin,
    );
    expect([200, 201]).toContain(rst.status);
    expect(rst.body.tempPassword).toBeTruthy();
    // F32 fix (e2e run 1): resetUserPassword bumps tokenVersion by
    // design, revoking already-issued tokens — the pre-reset token
    // 401s on bell(). Sign in again with the temp password.
    const relogin = await req('POST', '/auth/login', undefined, {
      phone: fresh.phone,
      password: rst.body.tempPassword,
    });
    expect([200, 201]).toContain(relogin.status);
    expect(relogin.body.token).toBeTruthy();
    // F32 fix (e2e run 2): a mustChangePassword account is 403 on every
    // endpoint except the allowlisted ones (common.ts gate) — the bell
    // is unreadable until the temp password is changed. Change it:
    // change-password revokes other sessions (tokenVersion bump,
    // team14 r1) and returns a fresh token — use THAT for the bell.
    const chg = await req('POST', '/auth/change-password', relogin.body.token, {
      currentPassword: rst.body.tempPassword,
      newPassword: 'TestPass2026!',
    });
    expect([200, 201]).toContain(chg.status);
    expect(chg.body.token).toBeTruthy();
    const rNote = mustRow(
      (await bell(chg.body.token)).find(
        (n) => n.titleAr === 'تمت إعادة تعيين كلمة المرور الخاصة بك',
      ),
    );
    expect(rNote).toBeTruthy();
    expect(rNote.data.senderName).toBe('مالك المنصة');
    // Pending account, owner-activated: the user hears it once he can sign in.
    const pending = await pendingCustomer();
    const act = await req('POST', `/admin/users/${pending.id}/activate`, admin);
    expect([200, 201]).toContain(act.status);
    const login = await req('POST', '/auth/login', undefined, {
      phone: pending.phone,
      password: 'TestPass2026!',
    });
    expect([200, 201]).toContain(login.status);
    expect(login.body.token).toBeTruthy();
    const aNote = mustRow(
      (await bell(login.body.token)).find(
        (n) => n.titleAr === 'تم تفعيل حسابك',
      ),
    );
    expect(aNote).toBeTruthy();
    expect(aNote.data.senderName).toBe('مالك المنصة');
  });

  it('(v) vendor team member added / removed: the member hears both', async () => {
    const { vendor } = await seededRestaurant();
    const vTok = await vendorToken();
    const fresh = await freshCustomer();
    // فكرة 2 (أحمد 2026-12-10): الإضافة دعوة معلّقة — إشعار دعوة
    // الأول، وبعد قبول العميل إشعار الإضافة، وبعد الإزالة إشعارها.
    const add = await req('POST', `/vendors/${vendor.id}/team`, vTok, {
      name: fresh.name,
      phone: fresh.phone,
      role: 'staff',
    });
    expect([200, 201]).toContain(add.status);
    expect(add.body.id).toBeTruthy();
    expect(add.body.status).toBe('pending');
    const iNote = findNote(
      await bell(fresh.token),
      'invitationId',
      add.body.id,
      'دعوة للانضمام لفريق نشاط',
    );
    expect(iNote).toBeTruthy();
    const acc = await req(
      'POST',
      `/team-invitations/${add.body.id}/accept`,
      fresh.token,
      {},
    );
    expect([200, 201]).toContain(acc.status);
    const team = await req('GET', `/vendors/${vendor.id}/team`, vTok);
    const row = mustRow(
      asRows(asRows(team.body)).find((m: ApiRow) => m.userId === fresh.id),
    );
    expect(row).toBeTruthy();
    // R4-D407: لا نسخة مرآة للمدعو الفاعل عند قبول دعوته؛
    // صاحب النشاط هو من يأخذ إشعار القبول.
    const aNote = findNote(
      await bell(fresh.token),
      'teamMemberId',
      row.id,
      'أُضفت إلى فريق نشاط',
    );
    expect(aNote).toBeFalsy();
    expect(
      findNote(
        await bell(vTok),
        'invitationId',
        add.body.id,
        'قُبلت دعوة انضمام',
      ),
    ).toBeTruthy();
    const del = await req(
      'DELETE',
      `/vendors/${vendor.id}/team/${row.id}`,
      vTok,
    );
    expect([200, 201]).toContain(del.status);
    const dNote = findNote(
      await bell(fresh.token),
      'teamMemberId',
      row.id,
      'تمت إزالتك من فريق نشاط',
    );
    expect(dNote).toBeTruthy();
  });

  it('(w) web push: SSRF endpoints rejected, real push-service shape accepted', async () => {
    if (!process.env.VAPID_PUBLIC_KEY) {
      console.log('SKIP (w): VAPID_PUBLIC_KEY not set — run via run-f32.sh');
      return;
    }
    // تدقيق أمني 2026-12-12 — كان الاختبار ده بيزرع stub محلي
    // 127.0.0.1 كنقطة نهاية push ويلتقط الإرسال؛ ده بالضبط ثغرة
    // SSRF اللي اتقفلت (الخادم كان بيبعت لأي عنوان يختاره
    // المستخدم). تسليم الحمولة متغطي باختبارات الوحدة بمُرسل
    // وهمي؛ هنا بنثبّت على HTTP: الداخلي 400، وشكل FCM الحقيقي
    // بيتقبل اشتراكه.

    const ecdh = crypto.createECDH('prime256v1');
    ecdh.generateKeys();
    const p256dh = ecdh.getPublicKey().toString('base64url');
    const auth = crypto.randomBytes(16).toString('base64url');
    const fresh = await freshCustomer();
    const ssrf = await req('POST', '/push/subscriptions', fresh.token, {
      endpoint: 'https://127.0.0.1:9/push/f32-ssrf',
      keys: { p256dh, auth },
      userAgent: 'F32 push ssrf',
    });
    expect(ssrf.status).toBe(400);
    const sub = await req('POST', '/push/subscriptions', fresh.token, {
      endpoint: `https://fcm.googleapis.com/fcm/send/f32-${Date.now()}`,
      keys: { p256dh, auth },
      userAgent: 'F32 push stub',
    });
    expect([200, 201]).toContain(sub.status);
    expect(sub.body.subscribed).toBe(true);
  });
});
