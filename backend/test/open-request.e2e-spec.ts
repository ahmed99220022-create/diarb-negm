// «اطلب أي حاجة» — طلب مفتوح من أي محل مش مسجل (مقترح المميزات
// (ب) فكرة 1) — e2e حقيقي عبر HTTP، نفس نمط reviews.e2e-spec.ts.
// الـ API المحلي لازم يكون شغال أولًا (قاعدة جديدة + SEED=true).
//
// التغطية:
//   1. إنشاء طلب مفتوح: كاش بس، أجرة ثابتة حسب المنطقة، بلا تاجر،
//      بلا خصم محفظة، ومهمة توصيل في المجمّع فورًا.
//   2. تحقق الإدخال: نص/محل/عنوان ناقص → 400.
//   3. أجرة منطقة تانية (صفط زريق) = صف رسوم التوصيل نفسه.
//   4. قبول المندوب: الأول يحجز الطلب، والتاني ياخد 409 (منع سرقة
//      الطلب المقبول)؛ والطلب يقلب 'with_courier'.
//   5. الاستلام قبل تسجيل مبلغ الشراء → 400؛ تسجيل المبلغ يظهر
//      للعميل فورًا (ثمن الحاجة + الأجرة = الكاش المستحق).
//   6. تسجيل مبلغ من مندوب مش مسند إليه → 403.
//   7. الإلغاء قبل الشراء ينجح (والطلب والمهمة يتقفلوا)؛ وبعد
//      الشراء → 400.
//   8. الدورة الكاملة حتى التسليم + تقييم المندوب بعد التسليم عبر
//      orderId (وتقييم قبل التسليم → 403)؛ والتقييم التاني يحدّث.
//   9. كاش بس حتى بعد التسليم: paymentStatus يفضل pending_cod،
//      بلا إيصال (400) وبلا استرداد (400).
import { lettersOnlyName } from './letters-name';
interface ApiBody {
  amountDueOnline: unknown;
  cashOnDeliveryFee: unknown;
  cashTotalDue: unknown;
  code: string;
  courierId: string;
  created: boolean;
  deliveryFee: unknown;
  handoverPending: boolean;
  id: string;
  isOpenRequest: boolean;
  onlinePayableTotal: unknown;
  openRequestText: string;
  orderNumber: unknown;
  paymentMethod: string;
  paymentStatus: string;
  purchaseAmount: unknown;
  review: ApiBodyReview;
  reviews: ApiBodyReviews;
  shopName: string;
  status: string;
  token: string;
  vendorId: unknown;
  walletCreditApplied: unknown;
  [key: string]: unknown;
}
interface ApiBodyItem {
  courierId: unknown;
  deliveryCode: unknown;
  deliveryCodeSet: boolean;
  fee: unknown;
  id: string | number;
  isActive: unknown;
  isOpenRequest: boolean;
  openRequestText: string;
  orderId: string;
  placeName: string;
  shopName: string;
  status: string;
}
interface ApiBodyReview {
  stars: number;
}
type ApiBodyReviews = ApiBodyReviewsItem[];
interface ApiBodyReviewsItem {
  stars: number;
}
function asArray(value: ApiBody): ApiBodyItem[];
function asArray<Item>(value: Item[]): Item[];
function asArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('expected an array response');
  return value as unknown[];
}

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

async function get(path: string, token?: string) {
  const res = await fetch(BASE + path, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  const body = (await res.json().catch(() => ({}))) as ApiBody;
  return { status: res.status, body };
}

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

async function ownerToken(): Promise<string> {
  const ownerPassword = process.env.OWNER_PASSWORD;
  if (!ownerPassword)
    throw new Error('OWNER_PASSWORD env var is required (R35 D-40)');
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone: '01000000000',
    password: ownerPassword,
  });
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  return body.token;
}

let phoneSeq = 0;
async function freshCustomer(tag: string) {
  const phone = `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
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
  return { id: body.id, token: v.body.token, phone };
}

async function freshCourier(tag: string) {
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
    },
  );
  expect([200, 201]).toContain(status);
  expect(body.id).toBeTruthy();
  const ap = await req('PATCH', `/couriers/${body.id}/approve`, admin, {});
  expect([200, 201]).toContain(ap.status);
  return { ...customer, courierId: body.id };
}

async function makeAddress(token: string) {
  const { status, body } = await req('POST', '/addresses', token, {
    label: 'البيت',
    city: 'ديرب نجم',
    area: 'ديرب نجم',
    street: 'شارع الجمهورية 12',
    phone: '01000000003',
    isDefault: true,
  });
  expect([200, 201]).toContain(status);
  expect(body.id).toBeTruthy();
  return body;
}

async function makeOpenRequest(
  token: string,
  addressId?: string,
  place?: string,
) {
  const { status, body } = await req('POST', '/orders/open-request', token, {
    requestText: 'عيش بلدي وجبنة قريش وكيلو طماطم',
    shopName: 'سوبر ماركت الخير',
    ...(addressId ? { addressId } : {}),
    ...(place ? { place } : {}),
  });
  expect([200, 201]).toContain(status);
  expect(body.id).toBeTruthy();
  return body;
}

async function poolDelivery(courierTok: string, orderId: string) {
  const { status, body } = await req('GET', '/deliveries/pool', courierTok);
  expect(status).toBe(200);
  const delivery = asArray(body).find((d) => d.orderId === orderId)!;
  expect(delivery).toBeTruthy();
  return delivery;
}

describe('«اطلب أي حاجة» — طلب مفتوح', () => {
  let admin: string;
  let cityFee = 15;

  beforeAll(async () => {
    admin = await ownerToken();
    // الأجرة الثابتة للمدينة من جدول رسوم التوصيل نفسه (مصدر الحقيقة).
    const { status, body } = await get('/delivery-fees');
    expect(status).toBe(200);
    const city = asArray(body).find(
      (r) => r.placeName === 'ديرب نجم' && r.isActive,
    )!;
    expect(city).toBeTruthy();
    cityFee = Number(city.fee);
  }, 60000);

  test('إنشاء طلب مفتوح: كاش بس، أجرة ثابتة، بلا تاجر، وفي المجمّع', async () => {
    const customer = await freshCustomer('OA-1');
    const addr = await makeAddress(customer.token);
    const order = await makeOpenRequest(customer.token, addr.id);
    expect(order.orderNumber).toMatch(/^DN-/);
    expect(order.isOpenRequest).toBe(true);
    expect(order.vendorId).toBeNull();
    expect(order.openRequestText).toBe('عيش بلدي وجبنة قريش وكيلو طماطم');
    expect(order.shopName).toBe('سوبر ماركت الخير');
    expect(order.status).toBe('new');
    expect(order.paymentMethod).toBe('cash_on_delivery');
    expect(order.paymentStatus).toBe('pending_cod');
    expect(Number(order.deliveryFee)).toBe(cityFee);
    expect(Number(order.cashOnDeliveryFee)).toBe(cityFee);
    expect(Number(order.walletCreditApplied)).toBe(0);
    expect(Number(order.onlinePayableTotal)).toBe(0);
    expect(Number(order.amountDueOnline)).toBe(0);
    expect(Number(order.cashTotalDue)).toBe(cityFee);
    expect(order.purchaseAmount).toBeNull();
    // مهمة التوصيل في المجمّع فورًا — بلا مندوب بعد.
    const courier = await freshCourier('OA-1C');
    const delivery = await poolDelivery(courier.token, order.id);
    expect(delivery.status).toBe('pending');
    expect(delivery.courierId).toBeNull();
    expect(delivery.isOpenRequest).toBe(true);
    expect(delivery.openRequestText).toBe('عيش بلدي وجبنة قريش وكيلو طماطم');
    expect(delivery.shopName).toBe('سوبر ماركت الخير');
    expect(Number(delivery.fee)).toBe(cityFee);
    // إلغاء نظيف في الآخر عشان المجمّع ميتوسخش لباقي الاختبارات.
    const { status: cs } = await req(
      'POST',
      `/orders/${order.id}/cancel`,
      customer.token,
      {},
    );
    expect([200, 201]).toContain(cs);
  }, 60000);

  test('تحقق الإدخال: نص/محل/عنوان ناقص → 400', async () => {
    const customer = await freshCustomer('OA-2');
    const addr = await makeAddress(customer.token);
    const noText = await req('POST', '/orders/open-request', customer.token, {
      requestText: '  ',
      shopName: 'سوبر ماركت الخير',
      addressId: addr.id,
    });
    expect(noText.status).toBe(400);
    const noShop = await req('POST', '/orders/open-request', customer.token, {
      requestText: 'عيش بلدي',
      shopName: '',
      addressId: addr.id,
    });
    expect(noShop.status).toBe(400);
    const noAddr = await req('POST', '/orders/open-request', customer.token, {
      requestText: 'عيش بلدي',
      shopName: 'سوبر ماركت الخير',
    });
    expect(noAddr.status).toBe(400);
    const badPhone = await req('POST', '/orders/open-request', customer.token, {
      requestText: 'عيش بلدي',
      shopName: 'سوبر ماركت الخير',
      addressId: addr.id,
      deliveryPhone: '123',
    });
    expect(badPhone.status).toBe(400);
  }, 60000);

  test('أجرة منطقة تانية = صف رسوم التوصيل نفسه (صفط زريق)', async () => {
    const { body: fees } = await get('/delivery-fees');
    const row = asArray(fees).find(
      (r) => r.placeName === 'صفط زريق' && r.isActive,
    )!;
    expect(row).toBeTruthy();
    const customer = await freshCustomer('OA-3');
    const order = await makeOpenRequest(customer.token, undefined, 'صفط زريق');
    expect(Number(order.deliveryFee)).toBe(Number(row.fee));
    expect(Number(order.cashOnDeliveryFee)).toBe(Number(row.fee));
    const { status: cs } = await req(
      'POST',
      `/orders/${order.id}/cancel`,
      customer.token,
      {},
    );
    expect([200, 201]).toContain(cs);
  }, 60000);

  test('الدورة الكاملة: قبول يحجز الطلب، شراء، تسليم، تقييم — وكاش بس', async () => {
    const customer = await freshCustomer('OA-4');
    const addr = await makeAddress(customer.token);
    const order = await makeOpenRequest(customer.token, addr.id);
    const courierA = await freshCourier('OA-4A');
    const courierB = await freshCourier('OA-4B');
    const delivery = await poolDelivery(courierA.token, order.id);

    // تقييم قبل التسليم → 403 (لسه مفيش عملية مكتملة).
    const early = await req('POST', '/reviews', customer.token, {
      orderId: order.id,
      stars: 5,
      comment: 'مبكر',
    });
    expect(early.status).toBe(403);
    expect(early.body.code).toBe('NO_COMPLETED_TRANSACTION');

    // القبول الأول يحجز الطلب؛ والتاني ياخد 409.
    const { status: acs, body: acc } = await req(
      'POST',
      `/deliveries/${delivery.id}/accept`,
      courierA.token,
    );
    expect([200, 201]).toContain(acs);
    expect(acc.courierId).toBe(courierA.courierId);
    const { status: gs, body: taken } = await req(
      'GET',
      `/orders/${order.id}`,
      customer.token,
    );
    expect(gs).toBe(200);
    expect(taken.status).toBe('with_courier');
    const steal = await req(
      'POST',
      `/deliveries/${delivery.id}/accept`,
      courierB.token,
    );
    expect(steal.status).toBe(409);

    // الاستلام قبل تسجيل مبلغ الشراء → 400.
    const earlyPick = await req(
      'PATCH',
      `/deliveries/${delivery.id}/status`,
      courierA.token,
      { status: 'picked_up' },
    );
    expect(earlyPick.status).toBe(400);

    // تسجيل مبلغ من مندوب مش مسند إليه → 403.
    const foreign = await req(
      'POST',
      `/deliveries/${delivery.id}/record-purchase`,
      courierB.token,
      { amount: 120 },
    );
    expect(foreign.status).toBe(403);

    // تسجيل الشراء: المبلغ يظهر للعميل فورًا؛ الكاش = 120 + الأجرة.
    const { status: ps, body: purchased } = await req(
      'POST',
      `/deliveries/${delivery.id}/record-purchase`,
      courierA.token,
      {
        amount: 120,
        receiptPhotoUrl: receiptRef(courierA.token),
      },
    );
    expect([200, 201]).toContain(ps);
    expect(Number(purchased.purchaseAmount)).toBe(120);
    expect(Number(purchased.cashTotalDue)).toBe(120 + cityFee);
    expect(purchased.paymentStatus).toBe('pending_cod');
    expect(Number(purchased.walletCreditApplied)).toBe(0);

    // الإلغاء بعد الشراء → 400 (المندوب دفع من جيبه).
    const cancelAfter = await req(
      'POST',
      `/orders/${order.id}/cancel`,
      customer.token,
      {},
    );
    expect(cancelAfter.status).toBe(400);

    // باقي الدورة: استلام → في الطريق (الطلب يقلب on_way) → «تم
    // التسليم» من المندوب لا تُتم التسليم وحدها (أحمد 2026-12-08 §5):
    // تطلب كود العميل (handoverPending) والطلب يفضل on_way لحد ما
    // العميل يدخل الكود في تطبيقه فيتأكد التسليم.
    for (const st of ['picked_up', 'on_way']) {
      const { status } = await req(
        'PATCH',
        `/deliveries/${delivery.id}/status`,
        courierA.token,
        { status: st },
      );
      expect(status).toBe(200);
    }
    const handover = await req(
      'PATCH',
      `/deliveries/${delivery.id}/status`,
      courierA.token,
      { status: 'delivered' },
    );
    expect(handover.status).toBe(200);
    expect(handover.body.status).toBe('on_way');
    expect(handover.body.handoverPending).toBe(true);
    const beforeConfirm = await req(
      'GET',
      `/orders/${order.id}`,
      customer.token,
    );
    expect(beforeConfirm.body.status).toBe('on_way');
    // كود العميل من /deliveries/my-orders (هو الوحيد اللي يشوفه).
    const mine = await get('/deliveries/my-orders', customer.token);
    expect(mine.status).toBe(200);
    const myD = asArray(mine.body).find((d) => d.id === delivery.id)!;
    expect(myD?.deliveryCodeSet).toBe(true);
    const code = String(myD.deliveryCode);
    expect(code).toMatch(/^[0-9]{6}$/);
    const confirmed = await req(
      'POST',
      `/deliveries/${delivery.id}/confirm-code`,
      customer.token,
      { code },
    );
    expect([200, 201]).toContain(confirmed.status);
    expect(confirmed.body.status).toBe('delivered');
    const { status: ds, body: done } = await req(
      'GET',
      `/orders/${order.id}`,
      customer.token,
    );
    expect(ds).toBe(200);
    expect(done.status).toBe('delivered');
    expect(done.paymentStatus).toBe('pending_cod');
    expect(Number(done.cashTotalDue)).toBe(120 + cityFee);

    // كاش بس حتى بعد التسليم: إيصال → 400، واسترداد → 400.
    const receipt = await req(
      'POST',
      `/orders/${order.id}/receipt`,
      customer.token,
      {
        method: 'vodafone_cash',
        receiptNumber: 'RCPT-OA-1',
        amount: 120,
      },
    );
    expect(receipt.status).toBe(400);
    const refund = await req('POST', '/refunds', customer.token, {
      orderId: order.id,
    });
    expect(refund.status).toBe(400);

    // تقييم المندوب بعد التسليم عبر orderId — لأطراف الطلب بس
    // (stage6 residual note 3): الضيف/الغريب ياخد 404 زي طلب
    // مش موجود، والعميل صاحب الطلب يقرأ تقييمه.
    const { status: s1, body: r1 } = await req(
      'POST',
      '/reviews',
      customer.token,
      {
        orderId: order.id,
        stars: 5,
        comment: 'اشترى بسرعة ووصّل في ميعاده',
      },
    );
    expect(s1).toBe(200);
    expect(r1.created).toBe(true);
    expect(r1.courierId).toBe(courierA.courierId);
    expect(r1.review.stars).toBe(5);
    const { status: guestStatus } = await req(
      'GET',
      `/reviews?orderId=${order.id}`,
    );
    expect(guestStatus).toBe(404);
    const { status: ls, body: list } = await req(
      'GET',
      `/reviews?orderId=${order.id}`,
      customer.token,
    );
    expect(ls).toBe(200);
    expect(list.reviews).toHaveLength(1);
    expect(list.reviews[0].stars).toBe(5);
    // التقييم التاني يحدّث نفس الصف مش يكرره.
    const { status: s2, body: r2 } = await req(
      'POST',
      '/reviews',
      customer.token,
      {
        orderId: order.id,
        stars: 4,
        comment: 'جيد جدًا',
      },
    );
    expect(s2).toBe(200);
    expect(r2.created).toBe(false);
    const { body: list2 } = await req(
      'GET',
      `/reviews?orderId=${order.id}`,
      customer.token,
    );
    expect(list2.reviews).toHaveLength(1);
    expect(list2.reviews[0].stars).toBe(4);
  }, 120000);

  test('الإلغاء قبل الشراء ينجح ويقفل الطلب والمهمة', async () => {
    const customer = await freshCustomer('OA-5');
    const addr = await makeAddress(customer.token);
    const order = await makeOpenRequest(customer.token, addr.id);
    const courier = await freshCourier('OA-5C');
    const delivery = await poolDelivery(courier.token, order.id);
    const { status: acs } = await req(
      'POST',
      `/deliveries/${delivery.id}/accept`,
      courier.token,
    );
    expect([200, 201]).toContain(acs);
    const { status: cs, body: cancelled } = await req(
      'POST',
      `/orders/${order.id}/cancel`,
      customer.token,
      { reason: 'غيرت رأيي' },
    );
    expect([200, 201]).toContain(cs);
    expect(cancelled.status).toBe('cancelled');
    // المهمة اتلغت: اختفت من المجمّع، ولوحة المالك تشوفها 'cancelled'
    // (الإلغاء يفك المندوب منها — سلوك الإلغاء العام لكل الطلبات).
    const { status: ps2, body: pool2 } = await req(
      'GET',
      '/deliveries/pool',
      courier.token,
    );
    expect(ps2).toBe(200);
    expect(asArray(pool2).find((d) => d.id === delivery.id)).toBeUndefined();
    const { status: os, body: ownerList } = await req(
      'GET',
      '/deliveries?status=cancelled',
      admin,
    );
    expect(os).toBe(200);
    const row = asArray(ownerList).find((d) => d.id === delivery.id)!;
    expect(row).toBeTruthy();
    expect(row.status).toBe('cancelled');
  }, 60000);
});
