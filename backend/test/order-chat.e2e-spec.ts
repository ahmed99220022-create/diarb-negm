// شات الطلب — e2e over real HTTP against the running API (فكرة 2 —
// القسم (ب) في better-features-PROPOSAL.md).
//
// Covers: send/receive both ways between the order's customer and
// its assigned courier (order + mine flags), 403 scope for another
// customer / another courier / the vendor, owner reads but cannot
// send, bell notification to the other party on every message (no
// phone number in any field or notification), 409 read-only after
// delivery, 409 before a courier is assigned, 400 validation
// (empty / >500 chars / message carrying a phone number), 401
// unauthenticated, 404 unknown order.
//
// Run: API_BASE=http://localhost:<port> OWNER_PASSWORD=<...> SEED_DEFAULT_PASSWORD=<...>
//   npx jest --config ./test/jest-e2e.json test/order-chat.e2e-spec.ts

interface ApiBody {
  body: string;
  canSend: boolean;
  code: string;
  handoverPending: boolean;
  hasCourier: boolean;
  id: string;
  messages: ApiBodyMessages;
  readOnly: boolean;
  senderRole: string;
  status: string;
  token: string;
  [key: string]: unknown;
}
interface ApiBodyItem {
  bodyAr: unknown;
  data: ApiBodyItemData;
  deliveryCode: unknown;
  deliveryCodeSet: boolean;
  id: string;
  nameAr: string;
  orderId: string;
  titleAr: string;
  type: string;
}
type ApiBodyMessages = ApiBodyMessagesItem[];
interface ApiBodyItemData {
  orderId: string;
  senderName: unknown;
}
interface ApiBodyMessagesItem {
  body: string;
  mine: boolean;
  senderName: unknown;
  senderRole: string;
}
function asArray(value: ApiBody): ApiBodyItem[];
function asArray<Item>(value: Item[]): Item[];
function asArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('expected an array response');
  return value as unknown[];
}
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
async function get(path: string, token?: string) {
  return req('GET', path, token);
}

function ownerPassword(): string {
  const pw = process.env.OWNER_PASSWORD;
  if (!pw) throw new Error('OWNER_PASSWORD env var is required');
  return pw;
}
function seedPassword(): string {
  const pw = process.env.SEED_DEFAULT_PASSWORD;
  if (!pw) throw new Error('SEED_DEFAULT_PASSWORD env var is required');
  return pw;
}
async function ownerToken(): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone: '01000000000',
    password: ownerPassword(),
  });
  expect([200, 201]).toContain(status);
  return body.token;
}
async function seedLogin(phone: string): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password: seedPassword(),
  });
  expect([200, 201]).toContain(status);
  return body.token;
}
const vendorToken = () => seedLogin('01000000001');
const customerToken = () => seedLogin('01000000003');

let phoneSeq = 0;
async function freshCustomer() {
  const phone = `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: 'Order chat test user عام',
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

/** مندوب ثانٍ معتمد (غير المكلَّف بالطلب) — لاختبار سكوب 403. */
async function freshApprovedCourier() {
  const u = await freshCustomer();
  const reg = await req('POST', '/couriers/register', u.token, {
    vehicleType: 'motorcycle',
    coverageAreas: ['ديرب نجم'],
    gpsAcknowledged: true,
  });
  expect([200, 201]).toContain(reg.status);
  const admin = await ownerToken();
  const appr = await req('PATCH', `/couriers/${reg.body.id}/approve`, admin);
  expect(appr.status).toBe(200);
  const login = await req('POST', '/auth/login', undefined, {
    phone: u.phone,
    password: 'TestPass2026!',
  });
  expect([200, 201]).toContain(login.status);
  return {
    ...u,
    token: login.body.token,
    courierId: reg.body.id,
  };
}

async function seededRestaurant() {
  const vendors = await get('/vendors');
  expect(vendors.status).toBe(200);
  const vendor = asArray(vendors.body).find((v) => v.nameAr.includes('الشيف'))!;
  expect(vendor).toBeTruthy();
  const prods = await get(`/vendors/${vendor.id}/products`);
  expect(prods.status).toBe(200);
  const product = asArray(prods.body).find((p) => p.nameAr.includes('فراخ'))!;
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
/** طلب مدفوع نقدًا عند الاستلام، مؤكد من التاجر، مُسند لمندوب جديد
 *  معتمد (مندوب مختلف لكل اختبار — المندوب المشغول بمهمة نشطة لا
 *  يُسند له غيرها) وقَبِله — جاهز للشات. */
async function makeAssignedOrder() {
  const { vendor, product } = await seededRestaurant();
  const customer = await customerToken();
  const vTok = await vendorToken();
  const admin = await ownerToken();
  const courier = await freshApprovedCourier();
  const order = await makeOrder(customer, vendor.id, product.id);
  // prepMinutes: 0 — تجهيز فوري، عشان اختبار «بعد التسليم» يقدر
  // يمشي المراحل بالترتيب (استلام ممنوع قبل وقت الجاهزية).
  const acc = await req('PATCH', `/orders/${order.id}/status`, vTok, {
    status: 'confirmed',
    prepMinutes: 0,
  });
  expect([200, 201]).toContain(acc.status);
  const pool = await req('GET', '/deliveries/pool', admin);
  expect(pool.status).toBe(200);
  const task = asArray(pool.body).find((d) => d.orderId === order.id)!;
  expect(task).toBeTruthy();
  const asg = await req('POST', `/deliveries/${task.id}/assign`, vTok, {
    courierId: courier.courierId,
  });
  expect([200, 201]).toContain(asg.status);
  const ok = await req('POST', `/deliveries/${task.id}/accept`, courier.token);
  expect([200, 201]).toContain(ok.status);
  return {
    order,
    task,
    customer,
    courier: courier.token,
    courierUser: courier,
    vTok,
    admin,
  };
}
async function bell(token: string) {
  const r = await req('GET', '/notifications?limit=100', token);
  expect(r.status).toBe(200);
  return asArray(r.body);
}

describe('order chat', () => {
  it('إرسال واستلام بين الطرفين: العميل يكتب والمندوب يقرأ ويرد', async () => {
    const { order, customer, courier } = await makeAssignedOrder();
    const sent = await req('POST', `/orders/${order.id}/chat`, customer, {
      body: 'أنا عند البوابة الخضرا، الدور التالت',
    });
    expect(sent.status).toBe(201);
    expect(sent.body.senderRole).toBe('customer');
    expect(sent.body.body).toBe('أنا عند البوابة الخضرا، الدور التالت');
    const asCourier = await get(`/orders/${order.id}/chat`, courier);
    expect(asCourier.status).toBe(200);
    expect(asCourier.body.readOnly).toBe(false);
    expect(asCourier.body.hasCourier).toBe(true);
    expect(asCourier.body.canSend).toBe(true);
    expect(asCourier.body.messages).toHaveLength(1);
    expect(asCourier.body.messages[0].senderRole).toBe('customer');
    expect(asCourier.body.messages[0].mine).toBe(false);
    expect(asCourier.body.messages[0].senderName).toBeTruthy();
    const reply = await req('POST', `/orders/${order.id}/chat`, courier, {
      body: 'تمام، خمس دقايق وأكون عندك',
    });
    expect(reply.status).toBe(201);
    expect(reply.body.senderRole).toBe('courier');
    const asCustomer = await get(`/orders/${order.id}/chat`, customer);
    expect(asCustomer.status).toBe(200);
    expect(asCustomer.body.messages).toHaveLength(2);
    expect(asCustomer.body.messages[0].body).toBe(
      'أنا عند البوابة الخضرا، الدور التالت',
    );
    expect(asCustomer.body.messages[1].body).toBe('تمام، خمس دقايق وأكون عندك');
    expect(asCustomer.body.messages[0].mine).toBe(true);
    expect(asCustomer.body.messages[1].mine).toBe(false);
    expect(asCustomer.body.messages[1].senderRole).toBe('courier');
  });

  it('سكوب 403: عميل آخر ومندوب آخر والتاجر ممنوعون قراءةً وإرسالًا', async () => {
    const { order, customer, courier, vTok } = await makeAssignedOrder();
    await req('POST', `/orders/${order.id}/chat`, customer, {
      body: 'أنا عند البوابة',
    });
    const otherCustomer = await freshCustomer();
    expect(
      (await get(`/orders/${order.id}/chat`, otherCustomer.token)).status,
    ).toBe(403);
    expect(
      (
        await req('POST', `/orders/${order.id}/chat`, otherCustomer.token, {
          body: 'أنا عميل تاني',
        })
      ).status,
    ).toBe(403);
    const otherCourier = await freshApprovedCourier();
    expect(
      (await get(`/orders/${order.id}/chat`, otherCourier.token)).status,
    ).toBe(403);
    expect(
      (
        await req('POST', `/orders/${order.id}/chat`, otherCourier.token, {
          body: 'أنا مندوب تاني',
        })
      ).status,
    ).toBe(403);
    expect((await get(`/orders/${order.id}/chat`, vTok)).status).toBe(403);
    expect(
      (
        await req('POST', `/orders/${order.id}/chat`, vTok, {
          body: 'أنا التاجر',
        })
      ).status,
    ).toBe(403);
    // الطرفان الأصليان ما زالا يريان المحادثة بعد محاولات الغير.
    expect((await get(`/orders/${order.id}/chat`, courier)).status).toBe(200);
    expect((await get(`/orders/${order.id}/chat`, customer)).status).toBe(200);
  });

  it('المالك يقرأ للمتابعة ولا يرسل', async () => {
    const { order, customer, admin } = await makeAssignedOrder();
    await req('POST', `/orders/${order.id}/chat`, customer, {
      body: 'أنا عند البوابة',
    });
    const read = await get(`/orders/${order.id}/chat`, admin);
    expect(read.status).toBe(200);
    expect(read.body.messages).toHaveLength(1);
    expect(read.body.canSend).toBe(false);
    expect(
      (
        await req('POST', `/orders/${order.id}/chat`, admin, {
          body: 'أنا المالك',
        })
      ).status,
    ).toBe(403);
  });

  it('إشعار (جرس) للطرف التاني عند كل رسالة — بلا نص الرسالة وبلا أي رقم', async () => {
    const { order, customer, courier } = await makeAssignedOrder();
    await req('POST', `/orders/${order.id}/chat`, customer, {
      body: 'أنا عند البوابة الخضرا',
    });
    const cbell = await bell(courier);
    const note = asArray(cbell).find(
      (n) => n.type === 'order_chat' && n.data?.orderId === order.id,
    )!;
    expect(note).toBeTruthy();
    expect(note.titleAr).toBe('رسالة جديدة من العميل');
    expect(note.bodyAr).not.toContain('010');
    expect(note.bodyAr).not.toContain('البوابة الخضرا');
    expect(note.data.senderName).toBeTruthy();
    // المرسل نفسه لا يُشعَر برسالة نفسه.
    const sbell = await bell(customer);
    expect(
      asArray(sbell).find(
        (n) => n.type === 'order_chat' && n.data?.orderId === order.id,
      ),
    ).toBeUndefined();
    // رد المندوب يشعر العميل.
    await req('POST', `/orders/${order.id}/chat`, courier, {
      body: 'في الطريق إليك',
    });
    const cbell2 = await bell(customer);
    const note2 = asArray(cbell2).find(
      (n) => n.type === 'order_chat' && n.data?.orderId === order.id,
    )!;
    expect(note2).toBeTruthy();
    expect(note2.titleAr).toBe('رسالة جديدة من مسؤول التوصيل');
  });

  it('تحقق النص: فارغ 400، أطول من 500 حرف 400، رقم تليفون 400', async () => {
    const { order, customer } = await makeAssignedOrder();
    expect(
      (await req('POST', `/orders/${order.id}/chat`, customer, { body: '   ' }))
        .status,
    ).toBe(400);
    expect(
      (await req('POST', `/orders/${order.id}/chat`, customer, {})).status,
    ).toBe(400);
    expect(
      (
        await req('POST', `/orders/${order.id}/chat`, customer, {
          body: 'أ'.repeat(501),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await req('POST', `/orders/${order.id}/chat`, customer, {
          body: 'كلمني 01012345678',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await req('POST', `/orders/${order.id}/chat`, customer, {
          body: 'رقمي 0100 123 4567',
        })
      ).status,
    ).toBe(400);
    // الحد نفسه (500 حرف) يمر.
    expect(
      (
        await req('POST', `/orders/${order.id}/chat`, customer, {
          body: 'أ'.repeat(500),
        })
      ).status,
    ).toBe(201);
    // ولا رسالة مرفوضة وصلت المحادثة.
    const read = await get(`/orders/${order.id}/chat`, customer);
    expect(read.body.messages).toHaveLength(1);
  });

  it('قبل إسناد مندوب: القراءة فارغة والإرسال 409', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await customerToken();
    const order = await makeOrder(customer, vendor.id, product.id);
    const read = await get(`/orders/${order.id}/chat`, customer);
    expect(read.status).toBe(200);
    expect(read.body.messages).toEqual([]);
    expect(read.body.hasCourier).toBe(false);
    expect(read.body.canSend).toBe(false);
    expect(
      (
        await req('POST', `/orders/${order.id}/chat`, customer, {
          body: 'ألو؟',
        })
      ).status,
    ).toBe(409);
  });

  it('بعد التسليم: الإرسال 409 والقراءة باقية للطرفين', async () => {
    const { order, task, customer, courier } = await makeAssignedOrder();
    await req('POST', `/orders/${order.id}/chat`, customer, {
      body: 'أنا عند البوابة',
    });
    // المراحل بالترتيب ولا تخطي (أحمد 2026-12-08 §5): قبول →
    // استلام → على الطريق → «تم التسليم» تطلب كود العميل، والتسليم
    // يتأكد لما العميل يدخل الكود — قبلها المحادثة لسه نشطة.
    for (const st of ['picked_up', 'on_way']) {
      const r = await req('PATCH', `/deliveries/${task.id}/status`, courier, {
        status: st,
      });
      expect([200, 201]).toContain(r.status);
    }
    const del = await req('PATCH', `/deliveries/${task.id}/status`, courier, {
      status: 'delivered',
    });
    expect([200, 201]).toContain(del.status);
    expect(del.body.handoverPending).toBe(true);
    const mine = await get('/deliveries/my-orders', customer);
    expect(mine.status).toBe(200);
    const myD = asArray(mine.body).find((d) => d.id === task.id)!;
    expect(myD?.deliveryCodeSet).toBe(true);
    const code = String(myD.deliveryCode);
    expect(code).toMatch(/^[0-9]{6}$/);
    const confirmed = await req(
      'POST',
      `/deliveries/${task.id}/confirm-code`,
      customer,
      { code },
    );
    expect([200, 201]).toContain(confirmed.status);
    expect(confirmed.body.status).toBe('delivered');
    expect(
      (
        await req('POST', `/orders/${order.id}/chat`, customer, {
          body: 'شكرًا',
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await req('POST', `/orders/${order.id}/chat`, courier, {
          body: 'بالهنا',
        })
      ).status,
    ).toBe(409);
    const read = await get(`/orders/${order.id}/chat`, customer);
    expect(read.status).toBe(200);
    expect(read.body.readOnly).toBe(true);
    expect(read.body.canSend).toBe(false);
    expect(read.body.messages).toHaveLength(1);
    expect(read.body.messages[0].body).toBe('أنا عند البوابة');
    const readC = await get(`/orders/${order.id}/chat`, courier);
    expect(readC.status).toBe(200);
    expect(readC.body.messages).toHaveLength(1);
  });

  it('401 بلا توكن، و404 لطلب غير موجود', async () => {
    const { order } = await makeAssignedOrder();
    expect((await get(`/orders/${order.id}/chat`)).status).toBe(401);
    expect(
      (
        await req('POST', `/orders/${order.id}/chat`, undefined, {
          body: 'ألو',
        })
      ).status,
    ).toBe(401);
    const customer = await customerToken();
    const ghost = '00000000-0000-4000-8000-000000000000';
    expect((await get(`/orders/${ghost}/chat`, customer)).status).toBe(404);
    expect(
      (await req('POST', `/orders/${ghost}/chat`, customer, { body: 'ألو' }))
        .status,
    ).toBe(404);
    expect((await get('/orders/not-a-uuid/chat', customer)).status).toBe(404);
  });
});
