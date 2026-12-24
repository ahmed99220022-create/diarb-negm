// Typed view of the JSON this spec reads back from the API: every
// field the assertions below touch, with the type they rely on.
type ApiBody = {
  [key: string]: unknown;
  body: ApiBody;
  bodyAr: string;
  code: string;
  couriers: ApiBody[];
  data: ApiBody;
  deliveryCode: string;
  deliveryCodeSet: boolean;
  handoverPending: boolean;
  id: string;
  length: number;
  name: string;
  nameAr: string;
  onlinePayableTotal: number;
  orderId: string;
  paymentDetails: ApiBody;
  paymentStatus: string;
  phone: string;
  product: string;
  refund: ApiBody;
  refundRequestId: string;
  requestNumber: string;
  roles: ApiBody[];
  senderName: string;
  status: string;
  sub: string;
  ticketNumber: string;
  titleAr: string;
  token: string;
  total: number;
  vendor: string;
};

// find() can miss: fail loudly here instead of dereferencing undefined
// later (the specs assert these rows exist right after looking them up).
const must = <T>(value: T | undefined, label = 'expected row'): T => {
  if (value === undefined) throw new Error(`missing ${label}`);
  return value;
};
// FINISH-LINE — notifications audit (2026-12-07).
//
// Proves every notification the audit slice added actually fires to
// the RIGHT recipient, over real HTTP against the running API:
jest.setTimeout(300000);
//  - order delivered (vendor PATCH + courier setDeliveryStatus) ->
//    customer + vendor + owner
//  - order cancelled (customer POST /cancel) -> vendor + owner
//    (customer notice already existed since F24)
//  - booking cancelled (vendor POST /cancel) -> customer + owner
//  - courier task accepted -> customer (was vendor + owner only)
//  - refund rejected / cash-settled / direct admin refund -> vendor
//  - support ticket replied / closed / assigned -> creator / assignee
//  - internal task assigned / re-assigned -> assignee
//  - role granted / revoked -> the user
//  - vendor payment-details changed -> owner
//  - sender labels (fill-test): a notice TO the customer is FROM the
//    merchant (data.senderName), never the customer's own name.
//
// NOT covered here (S4-owned, by design): the vendor notification on
// payment-confirmation submission (S4b) and its 1-hour escalation —
// the matrix reports them as S4 overlap instead of implementing them.
// The stale-booking expiry vendor/owner notices are code-only: the
// 24h hold cannot be aged through the HTTP API.
//
// Run: API_BASE=http://localhost:<port> OWNER_PASSWORD=... SEED_DEFAULT_PASSWORD=...
//   npx jest --config ./test/jest-e2e.json test/finish-notifs.e2e-spec.ts
const BASE = process.env.API_BASE || 'http://localhost:3000';
// Uploads-extra P2-1: receipt/proof photos must be app-issued
// private refs for the submitter (fake storage = SUPABASE_URL).
const receiptRef = (
  token: string,
  file = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jpg',
): string => {
  const sub = (
    JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()) as {
      sub: string;
    }
  ).sub;
  const base =
    process.env.E2E_STORAGE_BASE ||
    `http://127.0.0.1:${process.env.FAKE_STORAGE_PORT || 3865}`;
  return `${base}/storage/v1/object/photos-private/receipt/${sub}/${file}`;
};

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
async function get(path: string) {
  const res = await fetch(BASE + path);
  const body = (await res.json().catch(() => ({}))) as ApiBody;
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

let phoneSeq = 0;
async function freshCustomer() {
  const phone = `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: 'Notif test user عام',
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
  return { id: body.id, token: v.body.token };
}

async function seededRestaurant() {
  const vendors = await get('/vendors');
  expect(vendors.status).toBe(200);
  const vendor = must(
    (vendors.body as unknown as ApiBody[]).find((v) =>
      v.nameAr.includes('الشيف'),
    ),
    'vendor',
  );
  expect(vendor).toBeTruthy();
  const prods = await get(`/vendors/${vendor.id}/products`);
  expect(prods.status).toBe(200);
  const product = must(
    (prods.body as unknown as ApiBody[]).find((p) => p.nameAr.includes('فراخ')),
    'product',
  );
  expect(product).toBeTruthy();
  return { vendor, product };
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
async function makePaidOrder(
  customer: string,
  vTok: string,
  vendorId: string,
  productId: string,
) {
  const order = await makeOrder(customer, vendorId, productId, 'instapay');
  const rn = `NF-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const sub = await req('POST', `/orders/${order.id}/receipt`, customer, {
    method: 'instapay',
    receiptNumber: rn,
    amount: Number(order.onlinePayableTotal),
  });
  expect([200, 201]).toContain(sub.status);
  const conf = await req('POST', `/orders/${order.id}/confirm-receipt`, vTok);
  expect([200, 201]).toContain(conf.status);
  expect(conf.body.paymentStatus).toBe('paid');
  return conf.body;
}
async function makeFieldBooking(customer: string) {
  const resources = await get('/resources?type=field');
  expect(resources.status).toBe(200);
  // Demo field resources come first and offer InstaPay only; the
  // seeded ملعب النجوم vendor accepts vodafone_cash.
  const field = (resources.body as unknown as ApiBody[]).find(
    (r) => r.nameAr === 'ملعب النجوم الخماسي',
  )!;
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
  return r.body as unknown as ApiBody[];
}
function findNote(rows: ApiBody[], key: string, id: string, titleAr: string) {
  // Absence is asserted by callers (no bell for the actor): return it.
  return rows.find((n) => n.data?.[key] === id && n.titleAr === titleAr);
}

describe('Finish-line — notifications audit', () => {
  it('(a) sender labels: order + booking notices TO the customer are FROM the merchant, never the customer himself', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await customerToken();
    const vTok = await vendorToken();
    const order = await makeOrder(
      customer,
      vendor.id,
      product.id,
      'cash_on_delivery',
    );
    const cbell = await bell(customer);
    const created = findNote(cbell, 'orderId', order.id, 'تم استلام طلبك');
    expect(created).toBeTruthy();
    expect(created?.data.senderName).toBe(vendor.nameAr);
    // The vendor's own new-order notice is FROM the customer.
    const vbell = await bell(vTok);
    const vnote = findNote(vbell, 'orderId', order.id, 'طلب جديد');
    expect(vnote).toBeTruthy();
    expect(vnote?.data.senderName).toBeTruthy();
    expect(vnote?.data.senderName).not.toBe(vendor.nameAr);
    // Booking created: same rule — customer notice is FROM the merchant.
    const booking = await makeFieldBooking(customer);
    const cbell2 = await bell(customer);
    const bnote = findNote(cbell2, 'bookingId', booking.id, 'تم استلام حجزك');
    expect(bnote).toBeTruthy();
    expect(bnote?.data.senderName).toBeTruthy();
    expect(bnote?.data.senderName).not.toContain('01000000003');
  });

  it('(b) order delivered via vendor PATCH: customer + owner hear it, vendor-actor hears nothing twice', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await customerToken();
    const vTok = await vendorToken();
    const admin = await ownerToken();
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
    expect(del.body.status).toBe('delivered');
    const cnote = findNote(
      await bell(customer),
      'orderId',
      order.id,
      'تم توصيل طلبك',
    );
    expect(cnote).toBeTruthy();
    expect(cnote?.data.senderName).toBe(vendor.nameAr);
    const anote = findNote(
      await bell(admin),
      'orderId',
      order.id,
      'تم توصيل طلب',
    );
    expect(anote).toBeTruthy();
    // The vendor marked it himself — no second bell for the same event.
    const vnote = findNote(
      await bell(vTok),
      'orderId',
      order.id,
      'تم توصيل الطلب',
    );
    expect(vnote).toBeUndefined();
  });

  it('(c) order delivered via courier setDeliveryStatus: customer + vendor + owner all hear it; accept notifies the customer', async () => {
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
    // Courier card (Ahmed 2026-12-08 §5): picked_up is refused before
    // the ready time (seed prep 30 min) — same prep-0 treatment as the
    // jest w1-audit 1.25 flow; restored at the end of this test.
    const prep0 = await req('PATCH', `/vendors/${vendor.id}/prep`, vTok, {
      prepMinutes: 0,
    });
    expect([200, 201]).toContain(prep0.status);
    const acc = await req('PATCH', `/orders/${order.id}/status`, vTok, {
      status: 'confirmed',
    });
    expect([200, 201]).toContain(acc.status);
    const pool = await req('GET', '/deliveries/pool', admin);
    expect(pool.status).toBe(200);
    const task = must(
      (pool.body as unknown as ApiBody[]).find((d) => d.orderId === order.id),
      'task',
    );
    expect(task).toBeTruthy();
    // Assign to the seed courier (01000000004).
    const couriers = await req('GET', '/couriers', admin);
    expect(couriers.status).toBe(200);
    const rows = (couriers.body as unknown as ApiBody[]).length
      ? (couriers.body as unknown as ApiBody[])
      : (couriers.body.couriers ?? []);
    const cRow = must(
      rows.find(
        (c: ApiBody) => c.phone === '01000000004' && c.status === 'approved',
      ),
      'cRow',
    );
    expect(cRow).toBeTruthy();
    const courierId = cRow.id;
    const asg = await req('POST', `/deliveries/${task.id}/assign`, vTok, {
      courierId,
    });
    expect([200, 201]).toContain(asg.status);
    const ok = await req('POST', `/deliveries/${task.id}/accept`, courier);
    expect([200, 201]).toContain(ok.status);
    // Accept: the customer hears «الطلب في طريقه إليك» FROM the courier.
    const cAccept = findNote(
      await bell(customer),
      'orderId',
      order.id,
      'قَبِل مسؤول التوصيل مهمة التوصيل',
    );
    expect(cAccept).toBeTruthy();
    expect(cAccept?.data.senderName).toBeTruthy();
    expect(cAccept?.bodyAr).toContain('في طريقه إليك');
    // Courier stages picked_up -> on_way in order (§5, no skipping),
    // then «تم التسليم» only requests handover — the customer confirms
    // with the delivery code before anyone hears «تم التوصيل».
    for (const st of ['picked_up', 'on_way']) {
      const r = await req('PATCH', `/deliveries/${task.id}/status`, courier, {
        status: st,
      });
      expect(r.status).toBe(200);
    }
    const del = await req('PATCH', `/deliveries/${task.id}/status`, courier, {
      status: 'delivered',
    });
    expect([200, 201]).toContain(del.status);
    expect(del.body.handoverPending).toBe(true);
    const track = await req('GET', '/deliveries/my-orders', customer);
    const t0 = must(
      (track.body as unknown as ApiBody[]).find((x) => x.orderId === order.id),
      't0',
    );
    expect(t0?.deliveryCodeSet).toBe(true);
    const conf = await req(
      'POST',
      `/deliveries/${task.id}/confirm-code`,
      customer,
      { code: String(t0.deliveryCode) },
    );
    expect([200, 201]).toContain(conf.status);
    expect(conf.body.status).toBe('delivered');
    // Delivered: customer + vendor + owner all hear it.
    expect(
      findNote(await bell(customer), 'orderId', order.id, 'تم توصيل طلبك'),
    ).toBeTruthy();
    expect(
      findNote(await bell(vTok), 'orderId', order.id, 'تم توصيل الطلب'),
    ).toBeTruthy();
    expect(
      findNote(await bell(admin), 'orderId', order.id, 'تم توصيل طلب'),
    ).toBeTruthy();
    const back = await req('PATCH', `/vendors/${vendor.id}/prep`, vTok, {
      prepMinutes: 30,
      pickupWindowMinutes: 30,
    });
    expect([200, 201]).toContain(back.status);
  });

  it('(d) order cancelled by the customer: vendor + owner hear the cancel itself, not just the refund bell', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await customerToken();
    const vTok = await vendorToken();
    const admin = await ownerToken();
    const order = await makeOrder(
      customer,
      vendor.id,
      product.id,
      'cash_on_delivery',
    );
    const cx = await req('POST', `/orders/${order.id}/cancel`, customer, {
      reason: 'غيّرت رأيي',
    });
    expect([200, 201]).toContain(cx.status);
    expect(cx.body.status).toBe('cancelled');
    expect(
      findNote(await bell(customer), 'orderId', order.id, 'تم إلغاء الطلب'),
    ).toBeTruthy();
    const vnote = findNote(
      await bell(vTok),
      'orderId',
      order.id,
      'تم إلغاء طلب',
    );
    expect(vnote).toBeTruthy();
    expect(vnote?.data.senderName).toBeTruthy();
    expect(
      findNote(await bell(admin), 'orderId', order.id, 'تم إلغاء طلب'),
    ).toBeTruthy();
  });

  it('(e) booking cancelled by the vendor: the customer finally learns his booking is gone (+ owner)', async () => {
    const customer = await customerToken();
    const vTok = await fieldOwnerToken();
    const admin = await ownerToken();
    const booking = await makeFieldBooking(customer);
    const cx = await req('POST', `/bookings/${booking.id}/cancel`, vTok);
    expect([200, 201]).toContain(cx.status);
    expect(cx.body.status).toBe('cancelled');
    const cnote = findNote(
      await bell(customer),
      'bookingId',
      booking.id,
      'تم إلغاء الحجز',
    );
    expect(cnote).toBeTruthy();
    expect(cnote?.data.senderName).toBeTruthy();
    expect(
      findNote(await bell(admin), 'bookingId', booking.id, 'تم إلغاء حجز'),
    ).toBeTruthy();
  });

  it('(f) refund rejected by the owner: the vendor hears the outcome of his own money', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await customerToken();
    const vTok = await vendorToken();
    const admin = await ownerToken();
    const order = await makePaidOrder(customer, vTok, vendor.id, product.id);
    const cx = await req('POST', `/orders/${order.id}/cancel`, customer, {
      reason: 'استرداد اختبار',
    });
    expect([200, 201]).toContain(cx.status);
    expect(cx.body.refund?.requestNumber).toBeTruthy();
    const list = await req('GET', '/refunds?status=pending', admin);
    expect(list.status).toBe(200);
    const row = must(
      (list.body as unknown as ApiBody[]).find((r) => r.orderId === order.id),
      'row',
    );
    expect(row).toBeTruthy();
    const rej = await req('POST', `/refunds/${row.id}/reject`, admin, {
      reason: 'لا ينطبق',
    });
    expect([200, 201]).toContain(rej.status);
    expect(rej.body.status).toBe('rejected');
    const vnote = findNote(
      await bell(vTok),
      'refundRequestId',
      row.id,
      'رُفض طلب استرداد من نشاطك',
    );
    expect(vnote).toBeTruthy();
    expect(
      findNote(
        await bell(customer),
        'refundRequestId',
        row.id,
        'رُفض طلب الاسترداد',
      ),
    ).toBeTruthy();
  });

  it('(g) refund settled in cash: the vendor hears the approval of the proof he submitted', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await customerToken();
    const vTok = await vendorToken();
    const admin = await ownerToken();
    const order = await makePaidOrder(customer, vTok, vendor.id, product.id);
    const cx = await req('POST', `/orders/${order.id}/cancel`, customer, {
      reason: 'استرداد نقدي اختبار',
    });
    expect([200, 201]).toContain(cx.status);
    const reqId = cx.body.refund?.refundRequestId;
    expect(reqId).toBeTruthy();
    const ap = await req('POST', `/refunds/${reqId}/approve`, admin);
    expect([200, 201]).toContain(ap.status);
    expect(ap.body.status).toBe('approved');
    const hold = await req('POST', `/refunds/${reqId}/cash-hold`, vTok);
    expect([200, 201]).toContain(hold.status);
    const proof = await req('POST', `/refunds/${reqId}/cash-proof`, vTok, {
      proofImageUrl: receiptRef(vTok),
    });
    expect([200, 201]).toContain(proof.status);
    const settle = await req('POST', `/refunds/${reqId}/approve-cash`, admin);
    expect([200, 201]).toContain(settle.status);
    expect(settle.body.status).toBe('settled_cash');
    expect(
      findNote(
        await bell(vTok),
        'refundRequestId',
        reqId,
        'تم الاسترداد النقدي',
      ),
    ).toBeTruthy();
    expect(
      findNote(
        await bell(customer),
        'refundRequestId',
        reqId,
        'تم الاسترداد نقدًا',
      ),
    ).toBeTruthy();
  });

  it('(h) direct admin refund of a paid order: the vendor hears it (his money, his cancelled order)', async () => {
    const { vendor, product } = await seededRestaurant();
    // Fresh customer (not the seed 01000000003): the approved refund
    // credits HIS refunds-only wallet, and a later suite reusing the
    // seed customer would otherwise auto-confirm its next instapay
    // order from that credit (combined-run pollution, not a product
    // bug — proven by the fresh-DB app.e2e re-run: 106/106).
    const fresh = await freshCustomer();
    const customer = fresh.token;
    const vTok = await vendorToken();
    const admin = await ownerToken();
    const order = await makePaidOrder(customer, vTok, vendor.id, product.id);
    const amount = Number(order.total);
    const rf = await req('POST', `/orders/${order.id}/refund`, admin, {
      amount,
      reason: 'استرداد مباشر اختبار',
    });
    expect([200, 201]).toContain(rf.status);
    const vnote = findNote(
      await bell(vTok),
      'orderId',
      order.id,
      'استرداد مباشر من نشاطك',
    );
    expect(vnote).toBeTruthy();
    expect(
      findNote(
        await bell(customer),
        'orderId',
        order.id,
        'تم اعتماد الاسترداد',
      ),
    ).toBeTruthy();
  });

  it('(i) support ticket: assign -> assignee, staff reply -> creator, close -> creator', async () => {
    const fresh = await freshCustomer();
    const admin = await ownerToken();
    // The ticket creator is a fresh customer; the assignee is a
    // platform admin (reviews-extra P1-3: support staff only).
    const users = await req('GET', '/admin/users', admin);
    expect(users.status).toBe(200);
    const vendorUser = must(
      (users.body as unknown as ApiBody[]).find(
        (u: ApiBody) => u.role === 'admin',
      ),
      'adminUser',
    );
    expect(vendorUser).toBeTruthy();
    const tk = await req('POST', '/tickets', fresh.token, {
      type: 'complaint',
      subject: 'اختبار إشعارات التذاكر',
      description: 'تذكرة اختبار للإشعارات فقط',
    });
    expect([200, 201]).toContain(tk.status);
    expect(tk.body.id).toBeTruthy();
    expect(tk.body.ticketNumber).toBeTruthy();
    const ticketId = tk.body.id;
    const asg = await req('POST', `/tickets/${ticketId}/assign`, admin, {
      assigneeId: vendorUser.id,
    });
    expect([200, 201]).toContain(asg.status);
    expect(
      findNote(await bell(admin), 'ticketId', ticketId, 'أُسندت إليك تذكرة دعم'),
    ).toBeTruthy();
    const rep = await req('POST', `/tickets/${ticketId}/replies`, admin, {
      body: 'تمت المراجعة، سنحل المشكلة',
    });
    expect([200, 201]).toContain(rep.status);
    const cReply = findNote(
      await bell(fresh.token),
      'ticketId',
      ticketId,
      'رد جديد على تذكرتك',
    );
    expect(cReply).toBeTruthy();
    expect(cReply?.data.senderName).toBe('فريق الدعم');
    const close = await req('PATCH', `/tickets/${ticketId}/status`, admin, {
      status: 'closed',
    });
    expect([200, 201]).toContain(close.status);
    expect(
      findNote(
        await bell(fresh.token),
        'ticketId',
        ticketId,
        'تم إغلاق تذكرتك',
      ),
    ).toBeTruthy();
  });

  it('(j) internal task assigned + re-assigned: the assignee hears it both times', async () => {
    const admin = await ownerToken();
    // Internal tasks go to platform-team members only (assertTask-
    // Assignee) — seed vendor/courier accounts are refused by design,
    // so the assignees are real platform employees.
    const mkStaff = async (tag: string) => {
      const phone = `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
      const created = await req('POST', '/admin/employees/with-user', admin, {
        phone,
        fullName: `موظف مهام اختبار ${tag}`,
        jobTitle: 'موظف اختبار',
      });
      expect(created.status).toBe(201);
      const userId = String(
        created.body.employee?.userId ?? created.body.userId,
      );
      const login = await req('POST', '/auth/login', undefined, {
        phone,
        password: created.body.tempPassword,
      });
      expect([200, 201]).toContain(login.status);
      const changed = await req(
        'POST',
        '/auth/change-password',
        login.body.token,
        {
          currentPassword: created.body.tempPassword,
          newPassword: 'EmpPass2026!',
        },
      );
      expect([200, 201]).toContain(changed.status);
      const relogin = await req('POST', '/auth/login', undefined, {
        phone,
        password: 'EmpPass2026!',
      });
      expect([200, 201]).toContain(relogin.status);
      return { id: userId, token: relogin.body.token };
    };
    const staffA = await mkStaff('أول');
    const staffB = await mkStaff('ثان');
    const t = await req('POST', '/tasks', admin, {
      sourceType: 'ops_issue',
      titleAr: 'مهمة اختبار إشعارات',
      assigneeId: staffA.id,
    });
    expect([200, 201]).toContain(t.status);
    expect(t.body.id).toBeTruthy();
    expect(
      findNote(
        await bell(staffA.token),
        'taskId',
        t.body.id,
        'مهمة جديدة مسندة إليك',
      ),
    ).toBeTruthy();
    const re = await req('PATCH', `/tasks/${t.body.id}`, admin, {
      assigneeId: staffB.id,
    });
    expect([200, 201]).toContain(re.status);
    expect(
      findNote(
        await bell(staffB.token),
        'taskId',
        t.body.id,
        'مهمة مسندة إليك',
      ),
    ).toBeTruthy();
  });

  it('(k) role granted then revoked: the user hears both', async () => {
    const fresh = await freshCustomer();
    const admin = await ownerToken();
    const roles = await req('GET', '/admin/roles', admin);
    expect(roles.status).toBe(200);
    const roleList = (roles.body as unknown as ApiBody[]).length
      ? (roles.body as unknown as ApiBody[])
      : (roles.body.roles ?? []);
    expect(roleList.length).toBeGreaterThan(0);
    const roleId = (
      roleList.find(
        (r: ApiBody) =>
          !['customer', 'vendor', 'courier', 'admin'].includes(r.name),
      ) ?? roleList[0]
    ).id; // base roles are refused by assignRole (Team L)
    const grant = await req(
      'POST',
      `/admin/users/${fresh.id}/assign-role`,
      admin,
      { customRoleId: roleId },
    );
    expect([200, 201]).toContain(grant.status);
    expect(
      findNote(
        await bell(fresh.token),
        'customRoleId',
        roleId,
        'تم منحك دورًا وظيفيًا',
      ),
    ).toBeTruthy();
    const revoke = await req(
      'POST',
      `/admin/users/${fresh.id}/assign-role`,
      admin,
      { customRoleId: null },
    );
    expect([200, 201]).toContain(revoke.status);
    const rnote = must(
      (await bell(fresh.token)).find(
        (n) => n.titleAr === 'تم سحب دورك الوظيفي',
      ),
      'rnote',
    );
    expect(rnote).toBeTruthy();
    expect(rnote.data.senderName).toBe('مالك المنصة');
  });

  it('(l) vendor changes his own payment details: the owner hears it', async () => {
    const { vendor } = await seededRestaurant();
    const vTok = await vendorToken();
    const admin = await ownerToken();
    // Read-then-write-back the SAME values: the notice must fire
    // without changing the seed vendor's registered details.
    const cur = await req('GET', `/vendors/${vendor.id}/payment-methods`, vTok);
    expect(cur.status).toBe(200);
    const details = cur.body.paymentDetails ?? {};
    const pd = await req(
      'PATCH',
      `/vendors/${vendor.id}/payment-details`,
      vTok,
      { paymentDetails: details },
    );
    expect(pd.status).toBe(200);
    const anote = findNote(
      await bell(admin),
      'vendorId',
      vendor.id,
      'تحديث بيانات الدفع لنشاط',
    );
    expect(anote).toBeTruthy();
  });
});
