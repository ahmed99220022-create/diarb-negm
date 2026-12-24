// تعديل الطلب بعد الإرسال (فكرة 7) — e2e عبر HTTP الحقيقي.
// يختبر POST /orders/:id/edit على API شغال (API_BASE أو localhost:3000):
// تعديل قبل التأكيد ينجح ويعيد الحساب، بعد التأكيد 409، طلب مدفوع
// بإيصال 409، عميل تاني 403، مخزون غير كافٍ 400، إشعار التاجر +
// سجل التدقيق. منتجات اختبار بمخزون ضخم تُنشأ كل تشغيل فالاختبار
// قابل لإعادة التشغيل على نفس قاعدة البيانات.

/**
 * Shape of the JSON objects this suite reads from the API: every field
 * the suite touches, typed as the suite uses it. List endpoints return
 * ApiBody[] (cast at the call site); nested objects reuse this shape.
 */
interface ApiBody {
  [key: string]: unknown;
  action: string;
  amountDueOnline: number;
  canEdit: boolean;
  cashOnDeliveryFee: number;
  categoryId: string;
  code: string;
  data: ApiBody;
  history: ApiBody[];
  id: string;
  items: ApiBody[];
  message: string;
  nameAr: string;
  note: string;
  orderId: string;
  paymentStatus: string;
  resourceId: string;
  status: string;
  stock: number;
  subtotal: number;
  titleAr: string;
  token: string;
  total: number;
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
async function get(path: string, token?: string) {
  return req('GET', path, token);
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
async function login(phone: string, password: string): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password,
  });
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  return body.token;
}

let phoneSeq = 0;
async function freshCustomer() {
  const phone = `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: 'R واحد واحد test user عام',
  });
  expect(status).toBe(201);
  expect(body.code).toBeTruthy();
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: body.code,
  });
  expect([200, 201]).toContain(v.status);
  expect(v.body.token).toBeTruthy();
  return { id: body.id, token: v.body.token };
}

let receiptSeq = 0;
function receiptNumber(): string {
  receiptSeq += 1;
  return `RCPT-EO-${Date.now()}-${receiptSeq}`;
}

describe('edit-order e2e — تعديل الطلب قبل تأكيد التاجر', () => {
  let customer: string;
  let vendorToken: string;
  let adminToken: string;
  let otherCustomer: string;
  let vendorId: string;
  let categoryId: string;
  let prodA: ApiBody;
  let prodB: ApiBody;
  let otherVendorProd: ApiBody;
  let addressId: string;
  let codOrder: ApiBody;
  let directOrder: ApiBody;

  beforeAll(async () => {
    adminToken = await login('01000000000', ownerPassword());
    vendorToken = await login('01000000001', seedPassword());
    customer = await login('01000000003', seedPassword());
    otherCustomer = (await freshCustomer()).token;

    const { status, body: vendors } = await get('/vendors');
    expect(status).toBe(200);
    const rest = (vendors as unknown as ApiBody[]).find((v) =>
      v.nameAr.includes('الشيف'),
    )!;
    expect(rest).toBeTruthy();
    vendorId = rest.id;
    categoryId = rest.categoryId;
    // «ادفع الاشتراك الأول قبل النشر» (أحمد 2026-12-09): التاجر البذري لم يدفع
    // اشتراكًا بعد — المالك يسمح له بالنشر الأول عشان الاختبار يختبر تعديل
    // الطلبات مش البوابة (نفس النمط في fix-f32-api-contract).
    const allow = await req(
      'POST',
      `/subscriptions/vendor/${vendorId}/grant-trial`,
      adminToken,
      { days: 365 },
    );
    expect([200, 201]).toContain(allow.status);
    // Other-vendor product: the seed «النور» vendor exposes no public
    // products anymore, so build a dedicated approved other vendor
    // with its own product (same subject: editing in another
    // vendor's item must 404).
    const otherOwner = await freshCustomer();
    const join = await req('POST', '/vendors', otherOwner.token, {
      nameAr: `نشاط آخر اختبار تعديل ${Date.now()}`,
      categoryId,
      phone: '01044444444',
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
      paymentDetails: {
        wallets: { vodafone: '01044444444' },
        walletNames: { vodafone: 'نشاط آخر اختبار تعديل' },
        instapay: 'editorder@instapay',
        instapayName: 'نشاط آخر اختبار تعديل',
      },
    });
    expect([200, 201]).toContain(join.status);
    const ap = await req(
      'POST',
      `/vendors/${join.body.id}/approve`,
      adminToken,
      {
        categoryId,
        revenueModel: 'subscription',
        amountMonthly: 0,
        commissionPercent: 0,
      },
    );
    expect([200, 201]).toContain(ap.status);
    const trial = await req(
      'POST',
      `/subscriptions/vendor/${join.body.id}/grant-trial`,
      adminToken,
      { days: 365 },
    );
    expect([200, 201]).toContain(trial.status);
    const op = await req(
      'POST',
      `/vendors/${join.body.id}/products`,
      otherOwner.token,
      {
        description: 'وصف منتج تاجر آخر',
        nameAr: `صنف تاجر آخر ${Date.now()}`,
        categoryId,
        price: 70,
        stock: 100,
        unit: 'piece',
      },
    );
    expect([200, 201]).toContain(op.status);
    otherVendorProd = op.body;
    expect(otherVendorProd).toBeTruthy();

    // منتجا اختبار بمخزون ضخم وأسماء فريدة لكل تشغيل.
    const stamp = Date.now().toString().slice(-8);
    const mk = async (nameAr: string, price: number) => {
      const r = await req(
        'POST',
        `/vendors/${vendorId}/products`,
        vendorToken,
        {
          description: 'وصف منتج اختبار',
          nameAr,
          categoryId,
          price,
          stock: 10000,
          unit: 'piece',
        },
      );
      expect([200, 201]).toContain(r.status);
      return r.body;
    };
    prodA = await mk(`صنف تعديل أ ${stamp}`, 100);
    prodB = await mk(`صنف تعديل ب ${stamp}`, 50);

    const { status: aStatus, body: addr } = await req(
      'POST',
      '/addresses',
      customer,
      {
        label: 'البيت',
        city: 'ديرب نجم',
        area: 'ديرب نجم',
        street: 'شارع الجمهورية 12',
        phone: '01000000003',
        isDefault: true,
      },
    );
    expect([200, 201]).toContain(aStatus);
    addressId = addr.id;
  }, 120000);

  async function productStock(productId: string): Promise<number> {
    const { status, body: prods } = await get(
      `/vendors/${vendorId}/products`,
      vendorToken,
    );
    expect(status).toBe(200);
    const p = (prods as unknown as ApiBody[]).find((x) => x.id === productId)!;
    expect(p).toBeTruthy();
    return Number(p.stockAvailable ?? p.stock);
  }

  test('إنشاء طلب COD للاختبار — canEdit true', async () => {
    const { status, body } = await req('POST', '/orders', customer, {
      vendorId,
      items: [{ productId: prodA.id, quantity: 2 }],
      addressId,
      deliveryType: 'delivery',
      paymentMethod: 'cash_on_delivery',
      place: 'ديرب نجم',
      useWalletCredit: false,
    });
    expect([200, 201]).toContain(status);
    expect(body.status).toBe('new');
    expect(Number(body.total)).toBe(200);
    expect(Number(body.cashOnDeliveryFee)).toBe(15);
    expect(body.canEdit).toBe(true);
    codOrder = body;
    expect(await productStock(prodA.id)).toBe(9998);
  });

  test('تعديل قبل التأكيد: زيادة كمية + إضافة صنف — يعيد الحساب والمخزون', async () => {
    const { status, body } = await req(
      'POST',
      `/orders/${codOrder.id}/edit`,
      customer,
      {
        items: [
          { productId: prodA.id, quantity: 3 },
          { productId: prodB.id, quantity: 1 },
        ],
      },
    );
    expect([200, 201]).toContain(status);
    expect(Number(body.subtotal)).toBe(350);
    expect(Number(body.total)).toBe(350);
    expect(Number(body.cashOnDeliveryFee)).toBe(15);
    expect(body.items).toHaveLength(2);
    expect(body.canEdit).toBe(true);
    // سجل الحالة يسجّل التعديل.
    const hist = body.history || [];
    expect(hist.some((h) => String(h.note || '').includes('عدّل الطلب'))).toBe(
      true,
    );
    expect(await productStock(prodA.id)).toBe(9997);
    expect(await productStock(prodB.id)).toBe(9999);
    codOrder = body;
  });

  test('تعديل بحذف صنف: يرجّع مخزونه ويعيد الحساب', async () => {
    const { status, body } = await req(
      'POST',
      `/orders/${codOrder.id}/edit`,
      customer,
      {
        items: [{ productId: prodA.id, quantity: 3 }],
      },
    );
    expect([200, 201]).toContain(status);
    expect(Number(body.total)).toBe(300);
    expect(body.items).toHaveLength(1);
    expect(await productStock(prodB.id)).toBe(10000);
    codOrder = body;
  });

  test('كمية فوق المخزون → 400 ولا يتغير الطلب', async () => {
    const { status } = await req(
      'POST',
      `/orders/${codOrder.id}/edit`,
      customer,
      {
        items: [{ productId: prodA.id, quantity: 20000 }],
      },
    );
    expect(status).toBe(400);
    const { body } = await get(`/orders/${codOrder.id}`, customer);
    expect(Number(body.total)).toBe(300);
    expect(await productStock(prodA.id)).toBe(9997);
  });

  test('صنف من تاجر آخر → 404', async () => {
    const { status } = await req(
      'POST',
      `/orders/${codOrder.id}/edit`,
      customer,
      {
        items: [
          { productId: prodA.id, quantity: 3 },
          { productId: otherVendorProd.id, quantity: 1 },
        ],
      },
    );
    expect(status).toBe(404);
  });

  test('قائمة بنود فارغة → 400، وبند مكرر → 400', async () => {
    const empty = await req('POST', `/orders/${codOrder.id}/edit`, customer, {
      items: [],
    });
    expect(empty.status).toBe(400);
    const dup = await req('POST', `/orders/${codOrder.id}/edit`, customer, {
      items: [
        { productId: prodA.id, quantity: 1 },
        { productId: prodA.id, quantity: 1 },
      ],
    });
    expect(dup.status).toBe(400);
  });

  test('عميل آخر يعدّل → 403', async () => {
    const { status } = await req(
      'POST',
      `/orders/${codOrder.id}/edit`,
      otherCustomer,
      {
        items: [{ productId: prodA.id, quantity: 1 }],
      },
    );
    expect(status).toBe(403);
  });

  test('إشعار التاجر + سجل التدقيق يسجّلان التعديل', async () => {
    const { status, body: notifs } = await get(
      '/notifications?limit=100',
      vendorToken,
    );
    expect(status).toBe(200);
    expect(
      (notifs as unknown as ApiBody[]).some(
        (n) =>
          n.titleAr === 'تم تعديل الطلب' && n.data?.orderId === codOrder.id,
      ),
    ).toBe(true);
    const audit = await get('/admin/audit-log', adminToken);
    expect(audit.status).toBe(200);
    expect(
      (audit.body as unknown as ApiBody[]).some(
        (r) => r.action === 'order.edited' && r.resourceId === codOrder.id,
      ),
    ).toBe(true);
  });

  test('بعد تأكيد التاجر → 409 و canEdit false', async () => {
    const conf = await req(
      'PATCH',
      `/orders/${codOrder.id}/status`,
      vendorToken,
      { status: 'confirmed' },
    );
    expect(conf.status).toBe(200);
    expect(conf.body.status).toBe('confirmed');
    expect(conf.body.canEdit).toBe(false);
    const { status, body } = await req(
      'POST',
      `/orders/${codOrder.id}/edit`,
      customer,
      {
        items: [{ productId: prodA.id, quantity: 1 }],
      },
    );
    expect(status).toBe(409);
    expect(String(body.message || '')).toContain('تأكيد');
  });

  test('طلب دفع مباشر: إيصال مرسَل → 409، وبعد التأكيد والدفع → 409', async () => {
    const { status, body } = await req('POST', '/orders', customer, {
      vendorId,
      items: [{ productId: prodA.id, quantity: 1 }],
      addressId,
      deliveryType: 'delivery',
      paymentMethod: 'vodafone_cash',
      place: 'ديرب نجم',
      useWalletCredit: false,
    });
    expect([200, 201]).toContain(status);
    expect(body.status).toBe('awaiting_payment_confirmation');
    expect(body.canEdit).toBe(true);
    directOrder = body;
    // إيصال مرسَل بانتظار التأكيد: التعديل ممنوع (قاعدة S4).
    const rc = await req(
      'POST',
      `/orders/${directOrder.id}/receipt`,
      customer,
      {
        method: 'vodafone_cash',
        receiptNumber: receiptNumber(),
        amount: Number(directOrder.amountDueOnline),
      },
    );
    expect([200, 201]).toContain(rc.status);
    const blocked1 = await req(
      'POST',
      `/orders/${directOrder.id}/edit`,
      customer,
      {
        items: [{ productId: prodA.id, quantity: 2 }],
      },
    );
    expect(blocked1.status).toBe(409);
    expect(String(blocked1.body.message || '')).toContain('إيصال');
    // التاجر يؤكد الدفع → الطلب مؤكد ومدفوع: التعديل ممنوع أيضًا.
    const conf = await req(
      'POST',
      `/orders/${directOrder.id}/confirm-payment`,
      vendorToken,
      {},
    );
    expect([200, 201]).toContain(conf.status);
    expect(conf.body.paymentStatus).toBe('paid');
    const blocked2 = await req(
      'POST',
      `/orders/${directOrder.id}/edit`,
      customer,
      {
        items: [{ productId: prodA.id, quantity: 2 }],
      },
    );
    expect(blocked2.status).toBe(409);
  });

  test('طلب غير موجود → 404، ومعرّف غير UUID → 404', async () => {
    const missing = await req(
      'POST',
      '/orders/00000000-0000-4000-8000-000000000000/edit',
      customer,
      {
        items: [{ productId: prodA.id, quantity: 1 }],
      },
    );
    expect(missing.status).toBe(404);
    const badId = await req('POST', '/orders/not-a-uuid/edit', customer, {
      items: [{ productId: prodA.id, quantity: 1 }],
    });
    expect(badId.status).toBe(404);
  });
});
