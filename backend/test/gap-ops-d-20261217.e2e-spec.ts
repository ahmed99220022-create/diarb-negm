// Gap-ops D (2026-12-17) — deferred delivery/ops gaps from
// docs/gap-ops-20261217.md:
//  1) cancel x OTP-confirm / accept race had no shared lock; a job
//     whose order was cancelled (full admin refund) could still be
//     accepted/assigned, and its OTP could still complete delivery.
//  2) deleting a courier mid-job stranded the job and erased his
//     delivered history (courierId nulled everywhere).
//  3) company billing read the courier's CURRENT affiliation, so
//     switching companies rewrote past commissions (no snapshot).
//  4) apologize/reassign after an «اطلب أي حاجة» purchase inherited
//     the purchase amount to the next courier.
//  5) OTP: voidDeliveryCode was never called (code survived cancel /
//     apologize), unlock had no state check, lock/code inherited on
//     release.
//  6) deleting a pending job of a paid order left no recreation path.
//
// Real HTTP against $API_BASE, seeded DB, same pattern as
// gap-ops-a-20261217.e2e-spec.ts. Every test makes its own actors.
import { lettersOnlyName } from './letters-name';
type ApiRow = {
  [key: string]: unknown;
  approveBody: ApiRow;
  body: string;
  booking: ApiRow;
  code: string;
  commission: number;
  company: ApiRow;
  courier: ApiRow;
  courierId: string;
  courierName: string;
  customer: ApiRow;
  deleted: boolean;
  delivery: ApiRow;
  deliveryCode: string;
  deliveryCodeLocked: boolean;
  deliveryCodeSet: boolean;
  deliveryId: string;
  doctor: ApiRow;
  employee: ApiRow;
  entries: ApiRow[];
  etisalat: string;
  extras: ApiRow[];
  fee: number;
  fullName: string;
  groupOrderIds: string[];
  id: string;
  length: number;
  meal: ApiRow;
  name: string;
  nameAr: string;
  orange: string;
  order: ApiRow;
  orderId: string;
  owed: number;
  owner: ApiRow;
  ownerToken: string;
  patient: ApiRow;
  phone: string;
  product: ApiRow;
  slug: string;
  status: string;
  storageFailedPaths: string[];
  teamMemberships: ApiRow[];
  token: string;
  total: number;
  user: ApiRow;
  vendor: ApiRow;
  vendorTok: string;
  vodafone: string;
  walletNames: ApiRow;
  wallets: ApiRow;
  we: string;
};
function asRows(value: unknown): ApiRow[] {
  return Array.isArray(value) ? (value as ApiRow[]) : [];
}
function asRow(value: unknown): ApiRow {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as ApiRow)
    : ({} as ApiRow);
}
function mustRow<T>(row: T | undefined): T {
  if (!row) throw new Error('expected API row to exist');
  return row;
}

const BASE = process.env.API_BASE || 'http://localhost:3000';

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
const get = (path: string, token?: string) => req('GET', path, token);

async function ownerToken(): Promise<string> {
  const pw = process.env.OWNER_PASSWORD;
  if (!pw) throw new Error('OWNER_PASSWORD env var is required');
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone: '01000000000',
    password: pw,
  });
  expect([200, 201]).toContain(status);
  return body.token;
}
async function seedLogin(phone: string): Promise<string> {
  const pw = process.env.SEED_DEFAULT_PASSWORD;
  if (!pw) throw new Error('SEED_DEFAULT_PASSWORD env var is required');
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password: pw,
  });
  expect([200, 201]).toContain(status);
  return body.token;
}

let seq = 0;
async function freshCustomer(tag: string): Promise<ApiRow> {
  const phone =
    `011${String(Date.now()).slice(-7)}${String(seq++).padStart(2, '0')}`.slice(
      0,
      11,
    );
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: lettersOnlyName(`اختبار فجوات د ${tag} ${seq}`),
  });
  expect(status).toBe(201);
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: body.code,
  });
  expect([200, 201]).toContain(v.status);
  return { id: body.id, token: v.body.token, phone } as ApiRow;
}

async function seedFixtures() {
  const vendors = await get('/vendors');
  expect(vendors.status).toBe(200);
  const restaurant = mustRow(
    asRows(asRows(vendors.body)).find(
      (v) => v.nameAr === 'مطعم الشيف — ديرب نجم',
    ),
  );
  expect(restaurant).toBeTruthy();
  const meal = mustRow(
    asRows(asRows((await get(`/vendors/${restaurant.id}/products`)).body)).find(
      (p) => p.nameAr === 'وجبة فراخ مشوية',
    ),
  );
  expect(meal).toBeTruthy();
  return { restaurant, meal };
}

async function freshCourier(tag: string, companyId?: string | null) {
  const customer = await freshCustomer(tag);
  const admin = await ownerToken();
  const { status, body } = await req(
    'POST',
    '/couriers/register',
    customer.token,
    {
      vehicleType: 'motorcycle',
      coverageAreas: ['ديرب نجم'],
      gpsAcknowledged: true,
      ...(companyId !== undefined ? { companyId } : {}),
    },
  );
  expect([200, 201]).toContain(status);
  const ap = await req('PATCH', `/couriers/${body.id}/approve`, admin, {});
  expect([200, 201]).toContain(ap.status);
  const av = await req('PATCH', '/couriers/me/availability', customer.token, {
    availability: 'available',
  });
  expect([200, 201]).toContain(av.status);
  const me = await get('/couriers/me', customer.token);
  return {
    ...customer,
    courierId: body.id,
    courierName: me.body.fullName ?? null,
  };
}

async function makeCompany(tag: string, commissionPercent: number) {
  const admin = await ownerToken();
  const phone = `010${String(Date.now()).slice(-7)}${seq++ % 10}`;
  const { status, body } = await req(
    'POST',
    '/admin/delivery-companies',
    admin,
    {
      name: `شركة فجوات د ${tag} ${Date.now()}-${seq}`,
      phone,
      email: `gapd-${tag}-${Date.now()}-${seq}@example.com`,
      revenueModel: 'commission',
      subscriptionAmountMonthly: 0,
      commissionPercent,
    },
  );
  expect([200, 201]).toContain(status);
  return body;
}

/** COD order, vendor-confirmed prep 0; returns order + pool job. */
async function confirmedCod(customerToken: string) {
  const { restaurant, meal } = await seedFixtures();
  const vendorTok = await seedLogin('01000000001');
  const made = await req('POST', '/orders', customerToken, {
    vendorId: restaurant.id,
    items: [{ productId: meal.id, quantity: 1 }],
    deliveryType: 'delivery',
    paymentMethod: 'cash_on_delivery',
    place: 'ديرب نجم',
  });
  expect([200, 201]).toContain(made.status);
  const order = made.body;
  const acc = await req('PATCH', `/orders/${order.id}/status`, vendorTok, {
    status: 'confirmed',
    prepMinutes: 0,
  });
  expect([200, 201]).toContain(acc.status);
  const admin = await ownerToken();
  const pool = await req('GET', '/deliveries/pool', admin);
  const delivery = mustRow(
    asRows(asRows(pool.body)).find((d) => d.orderId === order.id),
  );
  expect(delivery).toBeTruthy();
  return { order, delivery, vendorTok, restaurant };
}

/** Paid (vodafone_cash receipt confirmed) order + pool job. Vendor
 *  prep is set to 0 in beforeAll so pickup is immediate. */
async function paidOrder(customerToken: string) {
  const { restaurant, meal } = await seedFixtures();
  const vendorTok = await seedLogin('01000000001');
  const made = await req('POST', '/orders', customerToken, {
    vendorId: restaurant.id,
    items: [{ productId: meal.id, quantity: 1 }],
    deliveryType: 'delivery',
    paymentMethod: 'vodafone_cash',
    place: 'ديرب نجم',
  });
  expect(made.status).toBe(201);
  const order = made.body;
  const rc = await req('POST', `/orders/${order.id}/receipt`, customerToken, {
    method: 'vodafone_cash',
    receiptNumber: `GAPD-${Date.now()}-${seq++}`,
    amount: order.total,
  });
  expect([200, 201]).toContain(rc.status);
  const cf = await req(
    'POST',
    `/orders/${order.id}/confirm-receipt`,
    vendorTok,
    {},
  );
  expect([200, 201]).toContain(cf.status);
  const admin = await ownerToken();
  const pool = await req('GET', '/deliveries/pool', admin);
  const delivery = mustRow(
    asRows(asRows(pool.body)).find((d) => d.orderId === order.id),
  );
  expect(delivery).toBeTruthy();
  return { order, delivery, vendorTok, restaurant };
}

async function stage(deliveryId: string, courierToken: string, status: string) {
  const r = await req(
    'PATCH',
    `/deliveries/${deliveryId}/status`,
    courierToken,
    { status },
  );
  expect([200, 201]).toContain(r.status);
  return r.body;
}
async function myDelivery(customerToken: string, deliveryId: string) {
  const mine = await get('/deliveries/my-orders', customerToken);
  expect(mine.status).toBe(200);
  return asRows(asRows(mine.body)).find((d) => d.id === deliveryId);
}
async function orderOf(orderId: string, token: string) {
  const r = await get(`/orders/${orderId}`, token);
  expect(r.status).toBe(200);
  return r.body;
}
/** Drive a job to on_way + handover; returns the customer's code. */
async function toHandover(
  customerToken: string,
  courierToken: string,
  deliveryId: string,
) {
  const acc = await req(
    'POST',
    `/deliveries/${deliveryId}/accept`,
    courierToken,
  );
  expect([200, 201]).toContain(acc.status);
  await stage(deliveryId, courierToken, 'picked_up');
  await stage(deliveryId, courierToken, 'on_way');
  await stage(deliveryId, courierToken, 'delivered'); // handover request
  const code = String(
    (await myDelivery(customerToken, deliveryId))?.deliveryCode,
  );
  expect(code).toMatch(/^[0-9]{6}$/);
  return code;
}
async function deliverFully(
  customerToken: string,
  courierToken: string,
  deliveryId: string,
) {
  const code = await toHandover(customerToken, courierToken, deliveryId);
  const ok = await req(
    'POST',
    `/deliveries/${deliveryId}/confirm-code`,
    customerToken,
    { code },
  );
  expect([200, 201]).toContain(ok.status);
  expect(ok.body.status).toBe('delivered');
  return ok.body;
}

describe('gap-ops D 2026-12-17', () => {
  jest.setTimeout(90000);
  let restaurantId = '';

  beforeAll(async () => {
    const { restaurant } = await seedFixtures();
    restaurantId = restaurant.id;
    const vendorTok = await seedLogin('01000000001');
    await req('PATCH', `/vendors/${restaurantId}/prep`, vendorTok, {
      prepMinutes: 0,
      pickupWindowMinutes: 30,
    });
  });
  afterAll(async () => {
    const vendorTok = await seedLogin('01000000001');
    await req('PATCH', `/vendors/${restaurantId}/prep`, vendorTok, {
      prepMinutes: 30,
      pickupWindowMinutes: 30,
    });
  });

  it('1a) accept and assign of a job whose order was cancelled (full refund) are refused', async () => {
    const admin = await ownerToken();
    // accept variant
    const c1 = await freshCustomer('قبول-ملغي');
    const courier1 = await freshCourier('قبول-ملغي');
    const a = await paidOrder(c1.token);
    const rf = await req('POST', `/orders/${a.order.id}/refund`, admin, {
      reason: 'استرداد كامل اختبار فجوات د',
    });
    expect([200, 201]).toContain(rf.status);
    expect((await orderOf(a.order.id, c1.token)).status).toBe('cancelled');
    const acc = await req(
      'POST',
      `/deliveries/${a.delivery.id}/accept`,
      courier1.token,
    );
    expect([400, 409]).toContain(acc.status);
    expect((await myDelivery(c1.token, a.delivery.id))?.status).not.toBe(
      'accepted',
    );

    // assign variant
    const c2 = await freshCustomer('إسناد-ملغي');
    const courier2 = await freshCourier('إسناد-ملغي');
    const b = await paidOrder(c2.token);
    const rf2 = await req('POST', `/orders/${b.order.id}/refund`, admin, {
      reason: 'استرداد كامل اختبار فجوات د',
    });
    expect([200, 201]).toContain(rf2.status);
    const asg = await req(
      'POST',
      `/deliveries/${b.delivery.id}/assign`,
      b.vendorTok,
      { courierId: courier2.courierId },
    );
    expect([400, 409]).toContain(asg.status);
    expect(
      (await myDelivery(c2.token, b.delivery.id))?.courierId ?? null,
    ).toBeNull();
  });

  it('1b) OTP confirm after the order was cancelled (full refund) does not deliver', async () => {
    const admin = await ownerToken();
    const customer = await freshCustomer('كود-ملغي');
    const courier = await freshCourier('كود-ملغي');
    const { order, delivery } = await paidOrder(customer.token);
    const code = await toHandover(customer.token, courier.token, delivery.id);
    const rf = await req('POST', `/orders/${order.id}/refund`, admin, {
      reason: 'استرداد كامل أثناء التوصيل اختبار',
    });
    expect([200, 201]).toContain(rf.status);
    expect((await orderOf(order.id, customer.token)).status).toBe('cancelled');
    const conf = await req(
      'POST',
      `/deliveries/${delivery.id}/confirm-code`,
      customer.token,
      { code },
    );
    expect([400, 403, 409]).toContain(conf.status);
    expect((await myDelivery(customer.token, delivery.id))?.status).not.toBe(
      'delivered',
    );
    expect((await orderOf(order.id, customer.token)).status).toBe('cancelled');
  });

  it('1c) concurrent cancel x OTP-confirm: exactly one wins, final state consistent', async () => {
    for (let round = 0; round < 3; round++) {
      const customer = await freshCustomer(`سباق-كود-${round}`);
      const courier = await freshCourier(`سباق-كود-${round}`);
      const { order, delivery } = await confirmedCod(customer.token);
      const code = await toHandover(customer.token, courier.token, delivery.id);
      // Cancel is stage-blocked at on_way, so race vendor PATCH-cancel
      // (also blocked) is not the point: race confirm against itself
      // is covered elsewhere. Here: customer cancel must lose and the
      // confirm must win, in either arrival order, with no torn state.
      const [cancel, conf] = await Promise.all([
        req('POST', `/orders/${order.id}/cancel`, customer.token, {
          reason: 'سباق',
        }),
        req('POST', `/deliveries/${delivery.id}/confirm-code`, customer.token, {
          code,
        }),
      ]);
      expect(cancel.status).toBe(400);
      expect([200, 201]).toContain(conf.status);
      expect((await orderOf(order.id, customer.token)).status).toBe(
        'delivered',
      );
      expect((await myDelivery(customer.token, delivery.id))?.status).toBe(
        'delivered',
      );
    }
  });

  it('1d) concurrent cancel x accept: final state consistent (cancelled job or live accepted job)', async () => {
    for (let round = 0; round < 3; round++) {
      const customer = await freshCustomer(`سباق-قبول-${round}`);
      const courier = await freshCourier(`سباق-قبول-${round}`);
      const { order, delivery } = await confirmedCod(customer.token);
      const [cancel, acc] = await Promise.all([
        req('POST', `/orders/${order.id}/cancel`, customer.token, {
          reason: 'سباق',
        }),
        req('POST', `/deliveries/${delivery.id}/accept`, courier.token),
      ]);
      const o = await orderOf(order.id, customer.token);
      const d = mustRow(await myDelivery(customer.token, delivery.id));
      if ([200, 201].includes(cancel.status)) {
        // Cancel won (possibly after accept): order cancelled and the
        // job must NOT be live-accepted for a cancelled order.
        expect(o.status).toBe('cancelled');
        expect(d?.status).toBe('cancelled');
      } else {
        expect([200, 201]).toContain(acc.status);
        expect(o.status).not.toBe('cancelled');
        expect(d?.status).toBe('accepted');
      }
    }
  });

  it('2) deleting a courier mid-job is 409; after release, delivered history keeps his name', async () => {
    const admin = await ownerToken();
    const courier = await freshCourier('حذف-مندوب');
    // One delivered job = history.
    const c1 = await freshCustomer('حذف-تاريخ');
    const first = await confirmedCod(c1.token);
    await deliverFully(c1.token, courier.token, first.delivery.id);
    const histBefore = mustRow(await myDelivery(c1.token, first.delivery.id));
    expect(histBefore.courierName).toBeTruthy();
    // Second job accepted = mid-job.
    const c2 = await freshCustomer('حذف-جاري');
    const second = await confirmedCod(c2.token);
    const acc = await req(
      'POST',
      `/deliveries/${second.delivery.id}/accept`,
      courier.token,
    );
    expect([200, 201]).toContain(acc.status);
    const delMid = await req('DELETE', `/couriers/${courier.courierId}`, admin);
    expect(delMid.status).toBe(409);
    // Job is still his and still accepted (not stranded).
    const live = mustRow(await myDelivery(c2.token, second.delivery.id));
    expect(live.status).toBe('accepted');
    expect(live.courierId).toBe(courier.courierId);
    // Release, then delete succeeds; history keeps the name snapshot.
    const ap = await req(
      'POST',
      `/deliveries/${second.delivery.id}/apologize`,
      courier.token,
      { reason: 'ظرف' },
    );
    expect([200, 201]).toContain(ap.status);
    const del = await req('DELETE', `/couriers/${courier.courierId}`, admin);
    expect([200, 201]).toContain(del.status);
    const histAfter = mustRow(await myDelivery(c1.token, first.delivery.id));
    expect(histAfter.status).toBe('delivered');
    expect(histAfter.courierName).toBe(histBefore.courierName);
  });

  it('3) company billing uses the accept-time snapshot, not current affiliation', async () => {
    const admin = await ownerToken();
    const compA = await makeCompany('أ', 10);
    const compB = await makeCompany('ب', 20);
    const courier = await freshCourier('لقطة-شركة', compA.id);
    const customer = await freshCustomer('لقطة-شركة');
    const { delivery } = await confirmedCod(customer.token);
    const fee = Number(delivery.fee);
    expect(fee).toBeGreaterThan(0);
    const acc = await req(
      'POST',
      `/deliveries/${delivery.id}/accept`,
      courier.token,
    );
    expect([200, 201]).toContain(acc.status);
    // Switch affiliation mid-job, then deliver.
    const sw = await req('PATCH', '/couriers/me', courier.token, {
      companyId: compB.id,
    });
    expect([200, 201]).toContain(sw.status);
    await stage(delivery.id, courier.token, 'picked_up');
    await stage(delivery.id, courier.token, 'on_way');
    await stage(delivery.id, courier.token, 'delivered');
    const code = String(
      (await myDelivery(customer.token, delivery.id))?.deliveryCode,
    );
    const conf = await req(
      'POST',
      `/deliveries/${delivery.id}/confirm-code`,
      customer.token,
      { code },
    );
    expect([200, 201]).toContain(conf.status);
    const billA = await req(
      'GET',
      `/admin/delivery-companies/${compA.id}/billing`,
      admin,
    );
    const billB = await req(
      'GET',
      `/admin/delivery-companies/${compB.id}/billing`,
      admin,
    );
    const lineA = mustRow(
      asRows(asRows(asRow(billA.body.commission).orders)).find(
        (l) => l.deliveryId === delivery.id,
      ),
    );
    const lineB = asRows(asRows(asRow(billB.body.commission).orders)).find(
      (l) => l.deliveryId === delivery.id,
    );
    expect(lineA).toBeTruthy();
    expect(Number(lineA.commission)).toBeCloseTo(fee * 0.1, 2);
    expect(lineB).toBeFalsy();
    // Going freelance afterwards must not erase A's line either.
    const free = await req('PATCH', '/couriers/me', courier.token, {
      companyId: null,
    });
    expect([200, 201]).toContain(free.status);
    const billA2 = await req(
      'GET',
      `/admin/delivery-companies/${compA.id}/billing`,
      admin,
    );
    const lineA2 = mustRow(
      asRows(asRows(asRow(billA2.body.commission).orders)).find(
        (l) => l.deliveryId === delivery.id,
      ),
    );
    expect(lineA2).toBeTruthy();
    expect(Number(lineA2.commission)).toBeCloseTo(fee * 0.1, 2);
  });

  it('4a) apologize after open-request purchase clears the amount; next courier records his own', async () => {
    const customer = await freshCustomer('شراء-اعتذار');
    const courierA = await freshCourier('شراء-اعتذار-أ');
    const courierB = await freshCourier('شراء-اعتذار-ب');
    const made = await req('POST', '/orders/open-request', customer.token, {
      requestText: 'عيش بلدي وجبنة',
      shopName: 'سوبر ماركت الخير',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(made.status);
    const order = made.body;
    const admin = await ownerToken();
    const pool = await req('GET', '/deliveries/pool', admin);
    const delivery = mustRow(
      asRows(asRows(pool.body)).find((d) => d.orderId === order.id),
    );
    expect(delivery).toBeTruthy();
    const fee = Number(delivery.fee);
    await req('POST', `/deliveries/${delivery.id}/accept`, courierA.token);
    const buy = await req(
      'POST',
      `/deliveries/${delivery.id}/record-purchase`,
      courierA.token,
      { amount: 120 },
    );
    expect([200, 201]).toContain(buy.status);
    expect(
      Number((await orderOf(order.id, customer.token)).purchaseAmount),
    ).toBe(120);
    const ap = await req(
      'POST',
      `/deliveries/${delivery.id}/apologize`,
      courierA.token,
      { reason: 'ظرف' },
    );
    expect([200, 201]).toContain(ap.status);
    const after = await orderOf(order.id, customer.token);
    expect(after.purchaseAmount).toBeNull();
    expect(Number(after.cashTotalDue)).toBe(fee);
    // Next courier does not inherit: pickup before his own purchase 400.
    await req('POST', `/deliveries/${delivery.id}/accept`, courierB.token);
    const earlyPick = await req(
      'PATCH',
      `/deliveries/${delivery.id}/status`,
      courierB.token,
      { status: 'picked_up' },
    );
    expect(earlyPick.status).toBe(400);
    const buyB = await req(
      'POST',
      `/deliveries/${delivery.id}/record-purchase`,
      courierB.token,
      { amount: 90 },
    );
    expect([200, 201]).toContain(buyB.status);
    expect(
      Number((await orderOf(order.id, customer.token)).purchaseAmount),
    ).toBe(90);
    await stage(delivery.id, courierB.token, 'picked_up');
  });

  it('4b) reassign after open-request purchase clears the amount', async () => {
    const admin = await ownerToken();
    const customer = await freshCustomer('شراء-إعادة');
    const courierA = await freshCourier('شراء-إعادة-أ');
    const courierB = await freshCourier('شراء-إعادة-ب');
    const made = await req('POST', '/orders/open-request', customer.token, {
      requestText: 'سكر وشاي',
      shopName: 'سوبر ماركت النور',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(made.status);
    const order = made.body;
    const pool = await req('GET', '/deliveries/pool', admin);
    const delivery = mustRow(
      asRows(asRows(pool.body)).find((d) => d.orderId === order.id),
    );
    expect(delivery).toBeTruthy();
    await req('POST', `/deliveries/${delivery.id}/accept`, courierA.token);
    await req(
      'POST',
      `/deliveries/${delivery.id}/record-purchase`,
      courierA.token,
      { amount: 75 },
    );
    expect(
      Number((await orderOf(order.id, customer.token)).purchaseAmount),
    ).toBe(75);
    const re = await req('POST', `/deliveries/${delivery.id}/reassign`, admin, {
      courierId: courierB.courierId,
      reason: 'تبديل',
    });
    expect([200, 201]).toContain(re.status);
    expect((await orderOf(order.id, customer.token)).purchaseAmount).toBeNull();
  });

  it('5a) apologize voids the delivery code; next accept issues a fresh one', async () => {
    const customer = await freshCustomer('كود-اعتذار');
    const courierA = await freshCourier('كود-اعتذار-أ');
    const courierB = await freshCourier('كود-اعتذار-ب');
    const { delivery } = await confirmedCod(customer.token);
    await req('POST', `/deliveries/${delivery.id}/accept`, courierA.token);
    const before = mustRow(await myDelivery(customer.token, delivery.id));
    expect(before.deliveryCodeSet).toBe(true);
    expect(String(before.deliveryCode)).toMatch(/^[0-9]{6}$/);
    await req(
      'POST',
      `/deliveries/${delivery.id}/apologize`,
      courierA.token,
      {},
    );
    const released = mustRow(await myDelivery(customer.token, delivery.id));
    expect(released.status).toBe('pending');
    expect(released.deliveryCodeSet).toBe(false);
    expect(released.deliveryCode ?? null).toBeNull();
    expect(released.deliveryCodeLocked).toBe(false);
    await req('POST', `/deliveries/${delivery.id}/accept`, courierB.token);
    const reissued = mustRow(await myDelivery(customer.token, delivery.id));
    expect(reissued.deliveryCodeSet).toBe(true);
    expect(String(reissued.deliveryCode)).toMatch(/^[0-9]{6}$/);
  });

  it('5b) cancelling the order voids the delivery code on the cancelled job', async () => {
    const customer = await freshCustomer('كود-إلغاء');
    const courier = await freshCourier('كود-إلغاء');
    const { order, delivery } = await confirmedCod(customer.token);
    await req('POST', `/deliveries/${delivery.id}/accept`, courier.token);
    expect(
      mustRow(await myDelivery(customer.token, delivery.id)).deliveryCodeSet,
    ).toBe(true);
    const cancel = await req(
      'POST',
      `/orders/${order.id}/cancel`,
      customer.token,
      { reason: 'غيرت رأيي' },
    );
    expect([200, 201]).toContain(cancel.status);
    const after = mustRow(await myDelivery(customer.token, delivery.id));
    expect(after.status).toBe('cancelled');
    expect(after.deliveryCodeSet).toBe(false);
    expect(after.deliveryCode ?? null).toBeNull();
  });

  it('5c) unlock-code on a cancelled order job is refused (state check)', async () => {
    const admin = await ownerToken();
    const customer = await freshCustomer('فك-قفل-ملغي');
    const courier = await freshCourier('فك-قفل-ملغي');
    const { order, delivery } = await paidOrder(customer.token);
    const code = await toHandover(customer.token, courier.token, delivery.id);
    const wrong = code === '000000' ? '000001' : '000000';
    for (let i = 0; i < 5; i++) {
      await req(
        'POST',
        `/deliveries/${delivery.id}/confirm-code`,
        customer.token,
        { code: wrong },
      );
    }
    expect(
      mustRow(await myDelivery(customer.token, delivery.id)).deliveryCodeLocked,
    ).toBe(true);
    const rf = await req('POST', `/orders/${order.id}/refund`, admin, {
      reason: 'استرداد كامل بعد قفل الكود',
    });
    expect([200, 201]).toContain(rf.status);
    expect((await orderOf(order.id, customer.token)).status).toBe('cancelled');
    const unlock = await req(
      'POST',
      `/deliveries/${delivery.id}/unlock-code`,
      admin,
      {},
    );
    expect([400, 409]).toContain(unlock.status);
    const after = mustRow(await myDelivery(customer.token, delivery.id));
    expect(after.deliveryCodeSet).toBe(false);
  });

  it('6a) deleting a pending job of a paid order: vendor preparing recreates it', async () => {
    const admin = await ownerToken();
    const customer = await freshCustomer('حذف-مهمة-مدفوع');
    const courier = await freshCourier('حذف-مهمة-مدفوع');
    const { order, delivery, vendorTok } = await paidOrder(customer.token);
    const del = await req('DELETE', `/deliveries/${delivery.id}`, admin);
    expect([200, 201]).toContain(del.status);
    expect(del.body.deleted).toBe(true);
    const pool1 = await req('GET', '/deliveries/pool', admin);
    expect(asRows(asRows(pool1.body)).some((d) => d.orderId === order.id)).toBe(
      false,
    );
    // Recreation path: vendor moves the paid order to preparing.
    const prep = await req(
      'PATCH',
      `/orders/${order.id}/status`,
      String(vendorTok),
      {
        status: 'preparing',
      },
    );
    expect([200, 201]).toContain(prep.status);
    const pool2 = await req('GET', '/deliveries/pool', admin);
    const recreated = mustRow(
      asRows(asRows(pool2.body)).find((d) => d.orderId === order.id),
    );
    expect(recreated).toBeTruthy();
    expect(recreated.id).not.toBe(delivery.id);
    expect(recreated.status).toBe('pending');
    const acc = await req(
      'POST',
      `/deliveries/${recreated.id}/accept`,
      courier.token,
    );
    expect([200, 201]).toContain(acc.status);
  });

  it('6b) deleting a pending open-request job is 409 (no vendor to recreate it)', async () => {
    const admin = await ownerToken();
    const customer = await freshCustomer('حذف-مهمة-مفتوح');
    const made = await req('POST', '/orders/open-request', customer.token, {
      requestText: 'لبن وبيض',
      shopName: 'سوبر ماركت الخير',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(made.status);
    const pool = await req('GET', '/deliveries/pool', admin);
    const delivery = mustRow(
      asRows(asRows(pool.body)).find((d) => d.orderId === made.body.id),
    );
    expect(delivery).toBeTruthy();
    const del = await req('DELETE', `/deliveries/${delivery.id}`, admin);
    expect(del.status).toBe(409);
    const pool2 = await req('GET', '/deliveries/pool', admin);
    expect(asRows(asRows(pool2.body)).some((d) => d.id === delivery.id)).toBe(
      true,
    );
    // Cleanup so the pool is not polluted for later suites.
    await req('POST', `/orders/${made.body.id}/cancel`, customer.token, {});
  });
});
