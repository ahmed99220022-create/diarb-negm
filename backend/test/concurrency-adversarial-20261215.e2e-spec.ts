// Adversarial concurrency audit 2026-12-15 (local synthetic only).
// Gaps not covered by r2fix-concurrency / phasea-last-item-race /
// audit-booking-final / fix-courier-jobcard-lock:
//  1) lesson reschedule for an education vendor WITHOUT a lesson
//     resource: create enforces capacity 1, reschedule used to skip
//     the check entirely (lessonRes null) — double-book by moving.
//  2) free-listings counter under a concurrent burst at used=1.
//  3) coupon code creation race (normalised duplicates) + concurrent
//     orders redeeming one coupon (no usage cap exists by design:
//     every order gets the server-computed discount, never a 500).
//  4) resource capacity=2 under a 6-way concurrent burst.
//  5) refund approve x8 concurrent: exactly one wallet credit.
import { lettersOnlyName } from './letters-name';

/**
 * Shape of the JSON objects this suite reads from the API: every field
 * the suite touches, typed as the suite uses it. List endpoints return
 * ApiBody[] (cast at the call site); nested objects reuse this shape.
 */
interface ApiBody {
  [key: string]: unknown;
  amount: number;
  amountDueOnline: number;
  balance: number;
  code: string;
  discount: number;
  education: ApiBody;
  error: string;
  id: string;
  length: number;
  nameAr: string;
  perVendor: ApiBody[];
  phone: string;
  refund: ApiBody;
  refundRequestId: string;
  slug: string;
  startTime: string;
  status: string;
  token: string;
  total: number;
  vendor: ApiBody;
  vendorId: string;
}
const BASE = process.env.API_BASE || 'http://localhost:3000';
jest.setTimeout(180000);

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
let seq = 0;
const freshPhone = () => `010${String(Date.now()).slice(-8, -1)}${seq++ % 10}`;
const uniq = (b: string) => `${b} ${Date.now()}-${seq++}`;
const datePlus = (d: number) =>
  new Date(Date.now() + d * 86400000).toISOString().slice(0, 10);

async function freshUser(name: string) {
  const phone = freshPhone();
  const r = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: lettersOnlyName(name),
  });
  expect(r.status).toBe(201);
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: r.body.code,
  });
  expect([200, 201]).toContain(v.status);
  return { id: r.body.id, phone, token: v.body.token };
}
async function login(phone: string, password: string) {
  const r = await req('POST', '/auth/login', undefined, { phone, password });
  expect([200, 201]).toContain(r.status);
  return r.body.token;
}

describe('concurrency adversarial 2026-12-15', () => {
  let admin = '';
  const cats: Record<string, string> = {};

  async function makeVendor(slug: string, name: string) {
    const owner = await freshUser(`صاحب ${name}`);
    const join = await req('POST', '/vendors', owner.token, {
      nameAr: uniq(name),
      categoryId: cats[slug],
      phone: owner.phone,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
    });
    expect([200, 201]).toContain(join.status);
    const ap = await req('POST', `/vendors/${join.body.id}/approve`, admin, {
      categoryId: cats[slug],
      revenueModel: 'subscription',
      amountMonthly: 0,
      commissionPercent: 0,
    });
    expect([200, 201]).toContain(ap.status);
    const ownerToken = await login(owner.phone, 'TestPass2026!');
    const pay = await req(
      'PATCH',
      `/vendors/${join.body.id}/payment-details`,
      ownerToken,
      {
        paymentDetails: {
          instapay: 'conc@instapay',
          instapayName: 'اختبار التزامن',
        },
      },
    );
    expect([200, 201]).toContain(pay.status);
    return { owner, ownerToken, vendor: join.body };
  }
  async function makeProduct(
    v: Awaited<ReturnType<typeof makeVendor>>,
    slug: string,
    price: number,
    stock = 100,
  ) {
    const p = await req(
      'POST',
      `/vendors/${v.vendor.id}/products`,
      v.ownerToken,
      {
        description: 'وصف اختبار التزامن',
        nameAr: uniq('منتج التزامن'),
        categoryId: cats[slug],
        price,
        stock,
        kind: 'product',
      },
    );
    expect([200, 201]).toContain(p.status);
    return p.body;
  }

  beforeAll(async () => {
    admin = await login('01000000000', process.env.OWNER_PASSWORD!);
    const c = await req('GET', '/categories', admin);
    for (const row of c.body as unknown as ApiBody[]) cats[row.slug] = row.id;
    expect(cats['education']).toBeTruthy();
    expect(cats['restaurants']).toBeTruthy();
    expect(cats['real-estate']).toBeTruthy();
  });

  it('lesson reschedule without a lesson resource cannot double-book (capacity 1 like create)', async () => {
    const edu = await makeVendor('education', 'مركز دروس التزامن');
    const product = await makeProduct(edu, 'education', 80);
    const cust = await freshUser('عميل دروس التزامن الأول');
    const date = datePlus(40);
    const book = (timeSlot: string) =>
      req('POST', '/bookings/service', cust.token, {
        vendorId: edu.vendor.id,
        productId: product.id,
        date,
        timeSlot,
        paymentMethod: 'instapay',
      });
    const a = await book('10:00');
    expect([200, 201]).toContain(a.status);
    const b = await book('11:00');
    expect([200, 201]).toContain(b.status);
    // Moving b onto a's slot must clash exactly like a fresh create.
    const moved = await req(
      'POST',
      `/bookings/${b.body.id}/reschedule`,
      admin,
      { date, startTime: '10:00' },
    );
    expect(moved.status).toBe(409);
    const readB = await req('GET', `/bookings/${b.body.id}`, admin);
    expect(readB.body.startTime).toBe('11:00');
    // Concurrent creates on one fresh slot: exactly one wins.
    const date2 = datePlus(41);
    const burst = await Promise.all(
      Array.from({ length: 6 }, () =>
        req('POST', '/bookings/service', cust.token, {
          vendorId: edu.vendor.id,
          productId: product.id,
          date: date2,
          timeSlot: '12:00',
          paymentMethod: 'instapay',
        }),
      ),
    );
    expect(burst.filter((r) => [200, 201].includes(r.status))).toHaveLength(1);
    expect(burst.filter((r) => r.status === 409)).toHaveLength(5);
    expect(burst.some((r) => r.status >= 500)).toBe(false);
  });

  it('free listings: burst at used=1 lets exactly one more through', async () => {
    const cust = await freshUser('عميل إعلانات التزامن الأول');
    const post = (title: string) =>
      req('POST', '/ads', cust.token, {
        package: 'weekly',
        titleAr: title,
        price: 0,
        kind: 'listing',
        itemPrice: 300000,
        targetSectionId: cats['real-estate'],
        adType: 'شقة للبيع',
        description: 'شقة اختبار تزامن الإعلانات المجانية',
        contactPhone: '01012345678',
      });
    const first = await post(uniq('شقة التزامن الأولى'));
    expect(first.status).toBe(201);
    const burst = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        post(uniq(`شقة التزامن المتزامنة ${i}`)),
      ),
    );
    expect(burst.filter((r) => r.status === 201)).toHaveLength(1);
    const blocked = burst.filter((r) => r.status === 403);
    expect(blocked).toHaveLength(5);
    for (const r of blocked) expect(r.body.error).toBe('FREE_LISTINGS_LIMIT');
    expect(burst.some((r) => r.status >= 500)).toBe(false);
  });

  it('coupon: concurrent duplicate-code creates — one wins, no 500; concurrent redemptions all discount', async () => {
    const code = `CONC${Date.now().toString().slice(-6)}`;
    const creates = await Promise.all([
      req('POST', '/coupons', admin, { code, type: 'pct', value: 10 }),
      req('POST', '/coupons', admin, {
        code: ` ${code.toLowerCase()} `,
        type: 'pct',
        value: 10,
      }),
      req('POST', '/coupons', admin, { code, type: 'pct', value: 10 }),
      req('POST', '/coupons', admin, {
        code: code.toLowerCase(),
        type: 'pct',
        value: 10,
      }),
    ]);
    expect(creates.filter((r) => [200, 201].includes(r.status))).toHaveLength(
      1,
    );
    expect(creates.some((r) => r.status >= 500)).toBe(false);

    const shop = await makeVendor('restaurants', 'مطعم كوبون التزامن');
    const product = await makeProduct(shop, 'restaurants', 100);
    const customers = await Promise.all([
      freshUser('عميل كوبون التزامن الأول'),
      freshUser('عميل كوبون التزامن الثاني'),
      freshUser('عميل كوبون التزامن الثالث'),
      freshUser('عميل كوبون التزامن الرابع'),
    ]);
    const orders = await Promise.all(
      customers.map((c) =>
        req('POST', '/orders', c.token, {
          vendorId: shop.vendor.id,
          items: [{ productId: product.id, quantity: 1 }],
          deliveryType: 'pickup',
          paymentMethod: 'cash_on_delivery',
          couponCode: code.toLowerCase(),
        }),
      ),
    );
    for (const o of orders) {
      expect([200, 201]).toContain(o.status);
      expect(Number(o.body.discount)).toBe(10);
      expect(Number(o.body.total)).toBe(90);
    }
  });

  it('resource capacity 2: 6 concurrent bookings — exactly 2 win', async () => {
    const custToken = await login(
      '01000000003',
      process.env.SEED_DEFAULT_PASSWORD!,
    );
    const doctorOwner = await login(
      '01000000005',
      process.env.SEED_DEFAULT_PASSWORD!,
    );
    const list = await req('GET', '/resources?type=doctor', custToken);
    const doctor = (list.body as unknown as ApiBody[]).find(
      (x) => x.nameAr === 'عيادة د. أحمد سامي — طب الأطفال',
    )!;
    expect(doctor).toBeTruthy();
    const set = await req('PATCH', `/resources/${doctor.id}`, doctorOwner, {
      maxBookingsPerHalfHour: 2,
      maxBookingsPerHour: 2,
    });
    expect([200, 201]).toContain(set.status);
    try {
      const burst = await Promise.all(
        Array.from({ length: 6 }, () =>
          req('POST', '/bookings', custToken, {
            resourceId: doctor.id,
            paymentMethod: 'instapay',
            date: datePlus(50),
            startTime: '18:00',
            hoursCount: 1,
            patientName: 'أحمد محمد علي حسن',
            visitReason: 'new',
          }),
        ),
      );
      expect(burst.filter((r) => [200, 201].includes(r.status))).toHaveLength(
        2,
      );
      expect(burst.filter((r) => r.status === 409)).toHaveLength(4);
      expect(burst.some((r) => r.status >= 500)).toBe(false);
    } finally {
      await req('PATCH', `/resources/${doctor.id}`, doctorOwner, {
        maxBookingsPerHalfHour: null,
        maxBookingsPerHour: null,
      });
    }
  });

  it('refund approve x8 concurrent: exactly one wallet credit', async () => {
    const shop = await makeVendor('restaurants', 'مطعم استرداد التزامن');
    const product = await makeProduct(shop, 'restaurants', 100);
    const cust = await freshUser('عميل استرداد التزامن الأول');
    const order = await req('POST', '/orders', cust.token, {
      vendorId: shop.vendor.id,
      items: [{ productId: product.id, quantity: 1 }],
      deliveryType: 'pickup',
      paymentMethod: 'instapay',
    });
    expect([200, 201]).toContain(order.status);
    const amount = Number(order.body.amountDueOnline ?? order.body.total);
    const receipt = await req(
      'POST',
      `/orders/${order.body.id}/receipt`,
      cust.token,
      {
        method: 'instapay',
        receiptNumber: `CONC-RF-${Date.now()}`,
        amount,
      },
    );
    expect([200, 201]).toContain(receipt.status);
    const conf = await req(
      'POST',
      `/orders/${order.body.id}/confirm-payment`,
      shop.ownerToken,
      {},
    );
    expect([200, 201]).toContain(conf.status);
    const cancel = await req(
      'POST',
      `/orders/${order.body.id}/cancel`,
      cust.token,
      { reason: 'اختبار تزامن الاسترداد' },
    );
    expect([200, 201]).toContain(cancel.status);
    const refundId =
      cancel.body.refund?.refundRequestId ?? cancel.body.refund?.id;
    expect(refundId).toBeTruthy();
    const refundAmount = Number(cancel.body.refund?.amount ?? amount);
    expect(refundAmount).toBeGreaterThan(0);

    const approvals = await Promise.all(
      Array.from({ length: 8 }, () =>
        req('POST', `/refunds/${refundId}/approve`, admin, {}),
      ),
    );
    expect(approvals.some((r) => r.status >= 500)).toBe(false);
    expect(
      approvals.filter((r) => [200, 201].includes(r.status)).length,
    ).toBeGreaterThanOrEqual(1);

    const wallet = await req('GET', '/wallet/mine', cust.token);
    expect(wallet.status).toBe(200);
    const pv = (wallet.body.perVendor || []).find(
      (p: ApiBody) => p.vendorId === shop.vendor.id,
    )!;
    expect(pv).toBeTruthy();
    expect(Number(pv.balance)).toBe(refundAmount);
  });
});
