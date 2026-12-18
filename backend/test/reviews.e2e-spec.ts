// R35 (D-23) — reviews/ratings e2e spec (real HTTP, same pattern as
// app.e2e-spec.ts). The local API must be running first (fresh local
// DB, SEED=true). Covers the server-side gates the old localStorage
// implementation could never enforce:
//   1. submit after a completed order (delivered) succeeds and is
//      visible to another user (GET /reviews, public, no token);
//   2. submit without any completed transaction is rejected 403
//      NO_COMPLETED_TRANSACTION;
//   3. a second submit by the same customer UPDATES instead of
//      duplicating (ratingCount stays 1, average recomputed);
//   4. the owner's canReview toggle blocks posting server-side
//      (403 REVIEWS_DISABLED) and unblocks again;
//   5. the booking gate: a paid + confirmed field booking also
//      unlocks reviewing that vendor;
//   6. validation: 401 without token, 400 for stars outside 1..5,
//      404 for an unknown vendor, 400 for GET without vendorId.
import { lettersOnlyName } from './letters-name';
interface ApiBody {
  amountDueOnline: unknown;
  canReview: boolean;
  code: string;
  created: boolean;
  id: string;
  paymentMethod: unknown;
  paymentStatus: string;
  ratingAvg: number;
  ratingCount: number;
  reviews: ApiBodyReviews;
  status: string;
  token: string;
  total: unknown;
  totalPrice: unknown;
  vendorId: string;
  [key: string]: unknown;
}
interface ApiBodyItem {
  deliveryCode: unknown;
  deliveryCodeSet: boolean;
  id: string;
  nameAr: unknown;
  orderId: string;
  vendorId: string;
}
type ApiBodyReviews = ApiBodyReviewsItem[];
interface ApiBodyReviewsItem {
  comment: string;
  customerName: string;
  id: unknown;
  stars: number;
}
function asArray(value: ApiBody): ApiBodyItem[];
function asArray<Item>(value: Item[]): Item[];
function asArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('expected an array response');
  return value as unknown[];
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
  const body = (await res.json().catch(() => ({}))) as ApiBody;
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

// Cairo date (the server pins TZ=Africa/Cairo); a random far-future day
// so the field slot never collides with another run's booking.
function futureDate(days: number): string {
  const now = new Date(Date.now() + (3 * 60 + 120) * 60 * 1000); // approx Cairo wall clock
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + days);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

describe('reviews (R35 D-23)', () => {
  let admin: string;
  let vendorTok: string;
  let fieldOwnerTok: string;
  let courierTok: string;
  let restId: string;
  let fieldVendorId: string;
  let fieldResId: string;
  let prodId: string;

  beforeAll(async () => {
    const ownerPassword = process.env.OWNER_PASSWORD;
    if (!ownerPassword)
      throw new Error('OWNER_PASSWORD env var is required (R35 D-40)');
    admin = await login('01000000000', ownerPassword);
    vendorTok = await login('01000000001', seedPassword());
    fieldOwnerTok = await login('01000000006', seedPassword());
    courierTok = await login('01000000004', seedPassword());
    const { status: vs, body: vendors } = await req('GET', '/vendors', admin);
    expect(vs).toBe(200);
    const rest = asArray(vendors).find((v) =>
      String(v.nameAr).includes('الشيف'),
    )!;
    const field = asArray(vendors).find((v) =>
      String(v.nameAr).includes('ملعب النجوم'),
    )!;
    expect(rest).toBeTruthy();
    expect(field).toBeTruthy();
    restId = rest.id;
    fieldVendorId = field.id;
    const { status: ps, body: prods } = await req(
      'GET',
      `/vendors/${restId}/products`,
      admin,
    );
    expect(ps).toBe(200);
    const p1 = asArray(prods).find((p) => String(p.nameAr).includes('فراخ'))!;
    expect(p1).toBeTruthy();
    prodId = p1.id;
    const { status: rs, body: resources } = await req(
      'GET',
      '/resources?type=field',
      admin,
    );
    expect(rs).toBe(200);
    const fieldRes =
      asArray(resources).find((r) => r.vendorId === fieldVendorId) ||
      asArray(resources)[0];
    expect(fieldRes).toBeTruthy();
    fieldResId = fieldRes.id;
  }, 60000);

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
    const delivery = asArray(pool).find((d) => d.orderId === order.id)!;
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
    const myD = asArray(mine).find((d) => d.id === delivery.id)!;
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

  test('completed order unlocks a review; visible to everyone; update, not duplicate', async () => {
    const a = await freshCustomer('A');
    // No transaction yet: public list is empty, submit is rejected.
    const { status: gs0, body: empty } = await req(
      'GET',
      `/reviews?vendorId=${restId}`,
    );
    expect(gs0).toBe(200);
    expect(empty.ratingCount).toBe(0);
    expect(empty.reviews).toEqual([]);
    const { status: noTx, body: noTxBody } = await req(
      'POST',
      '/reviews',
      a.token,
      {
        vendorId: restId,
        stars: 5,
        comment: 'ممتاز',
      },
    );
    expect(noTx).toBe(403);
    expect(noTxBody.code).toBe('NO_COMPLETED_TRANSACTION');

    await deliverOrder(a.token);

    // First submit succeeds; the review is public (no token needed).
    const { status: s1, body: r1 } = await req('POST', '/reviews', a.token, {
      vendorId: restId,
      stars: 5,
      comment: 'أكل ممتاز وتوصيل سريع',
    });
    expect(s1).toBe(200);
    expect(r1.created).toBe(true);
    expect(r1.ratingAvg).toBe(5);
    expect(r1.ratingCount).toBe(1);
    const { status: gs1, body: list1 } = await req(
      'GET',
      `/reviews?vendorId=${restId}`,
    );
    expect(gs1).toBe(200);
    expect(list1.ratingCount).toBe(1);
    expect(list1.ratingAvg).toBe(5);
    expect(list1.reviews).toHaveLength(1);
    expect(list1.reviews[0].stars).toBe(5);
    expect(list1.reviews[0].comment).toBe('أكل ممتاز وتوصيل سريع');
    expect(list1.reviews[0].customerName).toBe('R ثلاثة خمسة test user A');

    // Second submit by the same customer UPDATES the same row.
    const { status: s2, body: r2 } = await req('POST', '/reviews', a.token, {
      vendorId: restId,
      stars: 4,
      comment: 'جيد جدًا',
    });
    expect(s2).toBe(200);
    expect(r2.created).toBe(false);
    expect(r2.ratingAvg).toBe(4);
    expect(r2.ratingCount).toBe(1);
    const { status: gs2, body: list2 } = await req(
      'GET',
      `/reviews?vendorId=${restId}`,
    );
    expect(gs2).toBe(200);
    expect(list2.reviews).toHaveLength(1);
    expect(list2.reviews[0].stars).toBe(4);
    expect(list2.reviews[0].comment).toBe('جيد جدًا');
    expect(list2.reviews[0].id).toBe(list1.reviews[0].id);

    // A different customer with no transaction is still rejected.
    const b = await freshCustomer('B');
    const { status: noTxB, body: noTxBBody } = await req(
      'POST',
      '/reviews',
      b.token,
      {
        vendorId: restId,
        stars: 5,
        comment: 'لم أجرب',
      },
    );
    expect(noTxB).toBe(403);
    expect(noTxBBody.code).toBe('NO_COMPLETED_TRANSACTION');

    // Owner canReview toggle blocks posting server-side, then unblocks.
    const { status: tgl, body: tglBody } = await req(
      'PATCH',
      `/admin/users/${a.id}/can-review`,
      admin,
      { canReview: false },
    );
    expect(tgl).toBe(200);
    expect(tglBody.canReview).toBe(false);
    const { status: blocked, body: blockedBody } = await req(
      'POST',
      '/reviews',
      a.token,
      {
        vendorId: restId,
        stars: 5,
        comment: 'محاولة بعد المنع',
      },
    );
    expect(blocked).toBe(403);
    expect(blockedBody.code).toBe('REVIEWS_DISABLED');
    // The block did not change the stored review.
    const { status: gs3, body: list3 } = await req(
      'GET',
      `/reviews?vendorId=${restId}`,
    );
    expect(gs3).toBe(200);
    expect(list3.reviews).toHaveLength(1);
    expect(list3.reviews[0].stars).toBe(4);
    const { status: untgl } = await req(
      'PATCH',
      `/admin/users/${a.id}/can-review`,
      admin,
      { canReview: true },
    );
    expect(untgl).toBe(200);
    const { status: s3 } = await req('POST', '/reviews', a.token, {
      vendorId: restId,
      stars: 5,
      comment: 'بعد إعادة السماح',
    });
    expect(s3).toBe(200);
  }, 120000);

  test('paid + confirmed booking unlocks a review for that vendor', async () => {
    const c = await freshCustomer('C');
    const date = futureDate(40 + Math.floor(Math.random() * 30));
    const { status: bs, body: bk } = await req('POST', '/bookings', c.token, {
      resourceId: fieldResId,
      date,
      startTime: '18:00',
      hoursCount: 1,
      paymentMethod: 'vodafone_cash',
    });
    expect([200, 201]).toContain(bs);
    // Not paid yet: still locked.
    const { status: locked } = await req('POST', '/reviews', c.token, {
      vendorId: fieldVendorId,
      stars: 5,
      comment: 'قبل الدفع',
    });
    expect(locked).toBe(403);
    const rn = `RCPT-R35-BK-${Date.now()}`;
    const { status: rcs } = await req(
      'POST',
      `/bookings/${bk.id}/receipt`,
      c.token,
      {
        method: bk.paymentMethod,
        receiptNumber: rn,
        amount: Number(bk.totalPrice),
      },
    );
    expect([200, 201]).toContain(rcs);
    const { status: cs, body: confirmed } = await req(
      'POST',
      `/bookings/${bk.id}/confirm-payment`,
      fieldOwnerTok,
    );
    expect([200, 201]).toContain(cs);
    expect(confirmed.paymentStatus).toBe('paid');
    expect(confirmed.status).toBe('confirmed');
    const { status: s, body: r } = await req('POST', '/reviews', c.token, {
      vendorId: fieldVendorId,
      stars: 5,
      comment: 'ملعب نظيف ومنظم',
    });
    expect(s).toBe(200);
    expect(r.created).toBe(true);
    expect(r.ratingCount).toBe(1);
    const { status: gs, body: list } = await req(
      'GET',
      `/reviews?vendorId=${fieldVendorId}`,
    );
    expect(gs).toBe(200);
    expect(list.reviews).toHaveLength(1);
    expect(list.reviews[0].customerName).toBe('R ثلاثة خمسة test user C');
  }, 120000);

  test('validation + auth: 401, 400 stars, 404 vendor, 400 missing vendorId', async () => {
    const d = await freshCustomer('D');
    const { status: unauth } = await req('POST', '/reviews', undefined, {
      vendorId: restId,
      stars: 5,
      comment: 'x',
    });
    expect(unauth).toBe(401);
    const { status: badStars } = await req('POST', '/reviews', d.token, {
      vendorId: restId,
      stars: 6,
      comment: 'x',
    });
    expect(badStars).toBe(400);
    const { status: badStars0 } = await req('POST', '/reviews', d.token, {
      vendorId: restId,
      stars: 0,
      comment: 'x',
    });
    expect(badStars0).toBe(400);
    const { status: noVendor } = await req('POST', '/reviews', d.token, {
      vendorId: '00000000-0000-0000-0000-000000000000',
      stars: 5,
      comment: 'x',
    });
    expect(noVendor).toBe(404);
    const { status: noQuery } = await req('GET', '/reviews');
    expect(noQuery).toBe(400);
    const { status: unknownList } = await req(
      'GET',
      '/reviews?vendorId=00000000-0000-0000-0000-000000000000',
    );
    expect(unknownList).toBe(404);
  }, 60000);

  test('owner recompute endpoint returns the table truth and is owner-only (W5 §10 item 3)', async () => {
    // Ground truth from the public read (whatever earlier tests left).
    const { status: gs0, body: before } = await req(
      'GET',
      `/reviews?vendorId=${restId}`,
    );
    expect(gs0).toBe(200);
    // A non-owner customer is refused.
    const e = await freshCustomer('E');
    const { status: denied } = await req(
      'POST',
      `/reviews/${restId}/recompute`,
      e.token,
      {},
    );
    expect(denied).toBe(403);
    // Unknown vendor / non-UUID are 404, never 500.
    const { status: noVendor } = await req(
      'POST',
      '/reviews/00000000-0000-0000-0000-000000000000/recompute',
      admin,
      {},
    );
    expect(noVendor).toBe(404);
    const { status: badId } = await req(
      'POST',
      '/reviews/not-a-uuid/recompute',
      admin,
      {},
    );
    expect(badId).toBe(404);
    // Owner recompute returns exactly the table truth.
    const { status: ok, body: rec } = await req(
      'POST',
      `/reviews/${restId}/recompute`,
      admin,
      {},
    );
    expect(ok).toBe(200);
    expect(rec.vendorId).toBe(restId);
    expect(rec.ratingCount).toBe(before.ratingCount);
    expect(rec.ratingAvg).toBe(before.ratingAvg);
    const { status: gs1, body: after } = await req(
      'GET',
      `/reviews?vendorId=${restId}`,
    );
    expect(gs1).toBe(200);
    expect(after.ratingCount).toBe(before.ratingCount);
    expect(after.ratingAvg).toBe(before.ratingAvg);
  }, 60000);
});
