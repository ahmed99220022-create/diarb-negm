// F32 delivery (restored 2026-12-10) — automatic rating prompt e2e.
// Real HTTP, same harness as reviews.e2e-spec.ts; local API must be
// running first (fresh local DB, SEED=true). Covers: prompt eligible
// only after delivery, submit stamps reviewSubmittedAt (once per
// order, second submit 400 ALREADY_REVIEWED_FOR_ORDER), another
// customer gets 404, an undelivered order's prompt submit is 400
// ORDER_NOT_DELIVERED, and a later delivered order prompts again and
// UPDATES the same single Review row.
import { lettersOnlyName } from './letters-name';
jest.setTimeout(120000);
// Typed view of the JSON bodies this suite reads over HTTP: each
// field it touches, in the shape it is used as. The index
// signature keeps untouched fields as plain JSON values.
interface ApiRow {
  [key: string]:
    string | number | boolean | null | ApiRow | ApiRow[] | string[];
  alreadyReviewedForOrder: boolean;
  amountDueOnline: number;
  body: string;
  code: string;
  completed: boolean;
  created: boolean;
  currentStars: number;
  deliveryCode: string;
  deliveryCodeSet: boolean;
  e2e: string;
  eligible: boolean;
  floor: string;
  getDate: string;
  getFullYear: string;
  getMonth: string;
  id: string;
  nameAr: string;
  orderId: string;
  paymentMethod: string;
  paymentStatus: string;
  py: string;
  random: string;
  ratingAvg: number;
  ratingCount: number;
  reviewedOrderId: string;
  setTimeout: string;
  status: string;
  token: string;
  total: number;
  ts: string;
  vendorId: string;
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

async function login(phone: string, pw: string): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password: pw,
  });
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  return body.token;
}

// R35 (D-40) — every non-owner seed account shares SEED_DEFAULT_PASSWORD
// (same env-first pattern as app.e2e-spec.ts; never a hardcoded literal).
// The owner password likewise comes from OWNER_PASSWORD only — the
// R35 seed has no password fallback.
function seedPassword(): string {
  const pw = process.env.SEED_DEFAULT_PASSWORD;
  if (!pw)
    throw new Error('SEED_DEFAULT_PASSWORD env var is required (R35 D-40)');
  return pw;
}

let phoneSeq = 0;
async function freshCustomer(tag: string) {
  const phone = `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
  // R35 D-01/D-69: register returns an activation code, NO token, and the
  // name must be 4 parts — verify the phone, then use the verify token
  // (same flow as app.e2e-spec.ts freshCustomer).
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: lettersOnlyName(`R35 test user ${tag}`),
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

describe('F32 delivery rating prompt', () => {
  let admin: string;
  let vendorTok: string;
  let courierTok: string;
  let restId: string;
  let prodId: string;

  beforeAll(async () => {
    const ownerPassword = process.env.OWNER_PASSWORD;
    if (!ownerPassword) throw new Error('OWNER_PASSWORD env var is required');
    admin = await login('01000000000', ownerPassword);
    vendorTok = await login('01000000001', seedPassword());
    courierTok = await login('01000000004', seedPassword());
    const { status: vs, body: vendors } = await req('GET', '/vendors', admin);
    expect(vs).toBe(200);
    const rest = (vendors as unknown as ApiRow[]).find((v) =>
      String(v.nameAr).includes('الشيف'),
    ) as ApiRow;
    expect(rest).toBeTruthy();
    restId = rest.id;
    const { status: ps, body: prods } = await req(
      'GET',
      `/vendors/${restId}/products`,
      admin,
    );
    expect(ps).toBe(200);
    const p1 = (prods as unknown as ApiRow[]).find((p) =>
      String(p.nameAr).includes('فراخ'),
    ) as ApiRow;
    expect(p1).toBeTruthy();
    prodId = p1.id;
  }, 120000);

  /** Full order cycle for one customer: order -> receipt -> vendor
   *  confirm -> courier pool -> accept -> picked_up -> on_way ->
   *  delivered. (Same flow as test-e2e.py; the delivery leg itself is
   *  covered there — here it only builds the completed transaction.) */
  async function deliverOrder(customerTok: string) {
    // بطاقة مهمة المندوب (§3+§5): تجهيز فوري للنشاط قبل إنشاء
    // الطلب (الاستلام ممنوع قبل الجاهزية)؛ يُعاد للافتراضي 30 بعدها.
    const prep0 = await req('PATCH', `/vendors/${restId}/prep`, vendorTok, {
      prepMinutes: 0,
    });
    expect([200, 201]).toContain(prep0.status);
    const { status: as, body: addr } = await req(
      'POST',
      '/addresses',
      customerTok,
      {
        label: 'البيت',
        city: 'ديرب نجم',
        area: 'ديرب نجم',
        street: 'شارع الجمهورية 12',
        phone: '01000000003',
        isDefault: true,
      },
    );
    expect([200, 201]).toContain(as);
    const { status: os, body: order } = await req(
      'POST',
      '/orders',
      customerTok,
      {
        vendorId: restId,
        items: [{ productId: prodId, quantity: 2 }],
        addressId: addr.id,
        deliveryType: 'delivery',
        paymentMethod: 'vodafone_cash',
        place: 'ديرب نجم',
      },
    );
    expect([200, 201]).toContain(os);
    const amount = Number(order.amountDueOnline ?? order.total);
    const rn = `RCPT-R35-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    const { status: rcs } = await req(
      'POST',
      `/orders/${order.id}/receipt`,
      customerTok,
      {
        method: order.paymentMethod,
        receiptNumber: rn,
        amount,
      },
    );
    expect([200, 201]).toContain(rcs);
    const { status: cs, body: confirmed } = await req(
      'POST',
      `/orders/${order.id}/confirm-payment`,
      vendorTok,
    );
    expect([200, 201]).toContain(cs);
    expect(confirmed.paymentStatus).toBe('paid');
    const { status: pls, body: pool } = await req(
      'GET',
      '/deliveries/pool',
      courierTok,
    );
    expect(pls).toBe(200);
    const delivery = (pool as unknown as ApiRow[]).find(
      (d) => d.orderId === order.id,
    ) as ApiRow;
    expect(delivery).toBeTruthy();
    const { status: acs } = await req(
      'POST',
      `/deliveries/${delivery.id}/accept`,
      courierTok,
    );
    expect([200, 201]).toContain(acs);
    for (const st of ['picked_up', 'on_way', 'delivered']) {
      const { status } = await req(
        'PATCH',
        `/deliveries/${delivery.id}/status`,
        courierTok,
        { status: st },
      );
      expect(status).toBe(200);
    }
    // بطاقة مهمة المندوب (§5): ضغطة «تم التسليم» تطلب كود العميل
    // فقط — التسليم يتأكد بكود العميل من /deliveries/my-orders.
    const { status: ms, body: mine } = await req(
      'GET',
      '/deliveries/my-orders',
      customerTok,
    );
    expect(ms).toBe(200);
    const myD = (mine as unknown as ApiRow[]).find(
      (d) => d.id === delivery.id,
    ) as ApiRow;
    expect(myD?.deliveryCodeSet).toBe(true);
    const { status: ccs } = await req(
      'POST',
      `/deliveries/${delivery.id}/confirm-code`,
      customerTok,
      { code: String(myD.deliveryCode) },
    );
    expect([200, 201]).toContain(ccs);
    const { status: gs, body: done } = await req(
      'GET',
      `/orders/${order.id}`,
      customerTok,
    );
    expect(gs).toBe(200);
    expect(done.status).toBe('delivered');
    const back = await req('PATCH', `/vendors/${restId}/prep`, vendorTok, {
      prepMinutes: 30,
      pickupWindowMinutes: 30,
    });
    expect([200, 201]).toContain(back.status);
    return order.id;
  }

  test('prompt once per order; later order prompts again and updates the same review', async () => {
    const a = await freshCustomer('P1');
    const orderId = await deliverOrder(a.token);

    const { status: ps, body: prompt } = await req(
      'GET',
      `/reviews/prompt?orderId=${orderId}`,
      a.token,
    );
    expect(ps).toBe(200);
    expect(prompt.eligible).toBe(true);
    expect(prompt.vendorId).toBe(restId);
    expect(prompt.alreadyReviewedForOrder).toBe(false);

    // Another customer cannot read or use this order's prompt.
    const b = await freshCustomer('P2');
    const { status: other } = await req(
      'GET',
      `/reviews/prompt?orderId=${orderId}`,
      b.token,
    );
    expect(other).toBe(404);
    const { status: noTok } = await req(
      'GET',
      `/reviews/prompt?orderId=${orderId}`,
    );
    expect(noTok).toBe(401);

    const { status: s1, body: r1 } = await req('POST', '/reviews', a.token, {
      vendorId: restId,
      promptOrderId: orderId,
      stars: 4,
      comment: 'كويس',
    });
    expect(s1).toBe(200);
    expect(r1.created).toBe(true);
    expect(r1.reviewedOrderId).toBe(orderId);
    expect(r1.ratingCount).toBe(1);

    // Same order again: prompt closed, submit refused.
    const { body: prompt2 } = await req(
      'GET',
      `/reviews/prompt?orderId=${orderId}`,
      a.token,
    );
    expect(prompt2.eligible).toBe(false);
    expect(prompt2.alreadyReviewedForOrder).toBe(true);
    expect(prompt2.currentStars).toBe(4);
    const { status: s2, body: r2 } = await req('POST', '/reviews', a.token, {
      vendorId: restId,
      promptOrderId: orderId,
      stars: 5,
    });
    expect(s2).toBe(400);
    expect(r2.code).toBe('ALREADY_REVIEWED_FOR_ORDER');

    // A later delivered order prompts again; submit updates the row.
    const order2 = await deliverOrder(a.token);
    const { body: prompt3 } = await req(
      'GET',
      `/reviews/prompt?orderId=${order2}`,
      a.token,
    );
    expect(prompt3.eligible).toBe(true);
    const { status: s3, body: r3 } = await req('POST', '/reviews', a.token, {
      vendorId: restId,
      promptOrderId: order2,
      stars: 5,
      comment: 'أحسن المرة دي',
    });
    expect(s3).toBe(200);
    expect(r3.created).toBe(false);
    expect(r3.ratingCount).toBe(1);
    expect(r3.ratingAvg).toBe(5);
  });

  test('undelivered order: prompt not eligible, submit 400 ORDER_NOT_DELIVERED', async () => {
    const c = await freshCustomer('P3');
    const { status: as, body: addr } = await req(
      'POST',
      '/addresses',
      c.token,
      {
        label: 'البيت',
        city: 'ديرب نجم',
        area: 'ديرب نجم',
        street: 'شارع الجمهورية 12',
        phone: '01000000003',
        isDefault: true,
      },
    );
    expect([200, 201]).toContain(as);
    const { status: os, body: order } = await req('POST', '/orders', c.token, {
      vendorId: restId,
      items: [{ productId: prodId, quantity: 1 }],
      addressId: addr.id,
      deliveryType: 'delivery',
      paymentMethod: 'vodafone_cash',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(os);
    const { body: prompt } = await req(
      'GET',
      `/reviews/prompt?orderId=${order.id}`,
      c.token,
    );
    expect(prompt.eligible).toBe(false);
    expect(prompt.completed).toBe(false);
    const { status: s, body: r } = await req('POST', '/reviews', c.token, {
      vendorId: restId,
      promptOrderId: order.id,
      stars: 5,
    });
    expect(s).toBe(400);
    expect(r.code).toBe('ORDER_NOT_DELIVERED');
  });
});
