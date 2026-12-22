// R3 fix F3 «واجهة ومنتج» — API regression over HTTP against
// $API_BASE with a fresh seeded DB; fresh vendors/users so seed
// state never leaks in.
//
// R3-D302: http:// product image rejected Arabic on create/update/
//   Excel; https kept; no image still gets the automatic default.
// R3-D303: Excel file >2MB -> Arabic rejection naming 2MB + 500
//   rows, no row imported (not English 413 «File too large»).
// R3-D304: duplicate Excel header («السعر» twice) -> whole file
//   rejected Arabic naming the column, no row imported.
// R3-D503: same idempotencyKey + same content = original order;
//   same key + changed items/note/address/coupon = Arabic 409 and
//   no new order/stock move; cancelled key same content returns
//   the cancelled original, changed content 409; open request too.
// R3-D305: refund-over-cap (and adjacent refund/receipt money
//   rejections) are Arabic, naming the remaining refundable amount.
// (R3-D501/D502 are frontend-only: src/r3fix-ui-product-frontend.spec.ts)
import { lettersOnlyName } from './letters-name';

// Typed view of the JSON this spec reads back from the API: every
// field the assertions below touch, with the type they rely on.
type ApiBody = {
  [key: string]: unknown;
  amountDueOnline: number;
  body: ApiBody;
  code: string;
  createdCount: number;
  errors: string;
  failedCount: number;
  id: string;
  idempotencyFingerprint: string;
  imageUrl: string;
  length: number;
  message: string;
  phone: string;
  slug: string;
  status: string;
  stock: number;
  token: string;
  total: number;
};
// A locally built actor (fresh user/customer): identity fields are
// always present, the rest of the API shape is not.
type ApiEntity = Partial<ApiBody> & Pick<ApiBody, 'id' | 'token' | 'phone'>;

// find() can miss: fail loudly here instead of dereferencing undefined
// later (the specs assert these rows exist right after looking them up).
const must = <T>(value: T | undefined, label = 'expected row'): T => {
  if (value === undefined) throw new Error(`missing ${label}`);
  return value;
};
const BASE = process.env.API_BASE || 'http://localhost:3000';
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
  const body = (await res.json().catch(() => ({}))) as ApiBody;
  return { status: res.status, body };
}
async function upload(
  path: string,
  token: string,
  filename: string,
  content: string | Buffer,
  fields: Record<string, string> = {},
) {
  const form = new FormData();
  form.append(
    'file',
    new Blob([typeof content === 'string' ? content : new Uint8Array(content)]),
    filename,
  );
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  const res = await fetch(BASE + path, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  });
  const body = (await res.json().catch(() => ({}))) as ApiBody;
  return { status: res.status, body };
}
let seq = 0;
const freshPhone = () => `010${String(Date.now()).slice(-8, -1)}${seq++ % 10}`;
const uniq = (base: string) => `${base} ${Date.now()}-${seq++}`;
const msgOf = (r: { body: ApiBody }) => String(r.body?.message ?? '');
async function ownerToken() {
  const r = await req('POST', '/auth/login', undefined, {
    phone: '01000000000',
    password: process.env.OWNER_PASSWORD,
  });
  expect([200, 201]).toContain(r.status);
  return r.body.token;
}
async function freshUser(name: string) {
  name = lettersOnlyName(name); // R61 letters-only fixture name
  const phone = freshPhone();
  const r = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: name,
  });
  expect(r.status).toBe(201);
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: r.body.code,
  });
  expect([200, 201]).toContain(v.status);
  return {
    id: r.body.id,
    phone,
    token: v.body.token,
    name,
  };
}

describe('R3 F3 UI/product — D302/D303/D304/D305/D503 over HTTP', () => {
  let admin = '';
  const cats: Record<string, string> = {};
  let shopOwner: ApiEntity;
  let shop: ApiBody;
  let product: ApiBody;
  let product2: ApiBody;
  let customer: ApiEntity;
  let addr1 = '';
  let addr2 = '';

  async function vendorProducts() {
    const r = await req('GET', `/vendors/${shop.id}/products`, admin);
    expect(r.status).toBe(200);
    return r.body as unknown as ApiBody[];
  }
  async function myOrderCount() {
    const r = await req('GET', '/orders?limit=200', customer.token);
    expect(r.status).toBe(200);
    return (r.body as unknown as ApiBody[]).length;
  }

  beforeAll(async () => {
    admin = await ownerToken();
    const catsRes = await req('GET', '/categories', admin);
    for (const c of catsRes.body as unknown as ApiBody[]) cats[c.slug] = c.id;
    shopOwner = await freshUser('صاحب نشاط إصلاح الواجهة الأول');
    const join = await req('POST', '/vendors', shopOwner.token, {
      nameAr: uniq('مطعم إصلاح الواجهة'),
      categoryId: cats['restaurants'],
      phone: shopOwner.phone,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
    });
    expect([200, 201]).toContain(join.status);
    shop = join.body;
    const ap = await req('POST', `/vendors/${shop.id}/approve`, admin, {
      categoryId: cats['restaurants'],
      revenueModel: 'subscription',
      amountMonthly: 0,
      commissionPercent: 0,
    });
    expect([200, 201]).toContain(ap.status);
    const mk = async (name: string, price: number) => {
      const p = await req(
        'POST',
        `/vendors/${shop.id}/products`,
        shopOwner.token,
        {
          description: 'وصف منتج إصلاح الواجهة',
          nameAr: uniq(name),
          categoryId: cats['restaurants'],
          price,
          stock: 100,
          kind: 'product',
        },
      );
      expect([200, 201]).toContain(p.status);
      return p.body;
    };
    product = await mk('منتج إصلاح الواجهة', 60);
    product2 = await mk('منتج إصلاح تاني', 40);
    customer = await freshUser('عميل إصلاح الواجهة الأول الثاني');
    const mkAddr = async (street: string) => {
      const a = await req('POST', '/addresses', customer.token, {
        label: 'البيت',
        city: 'ديرب نجم',
        area: 'ديرب نجم',
        street,
        phone: customer.phone,
        isDefault: false,
      });
      expect([200, 201]).toContain(a.status);
      return a.body.id;
    };
    addr1 = await mkAddr('شارع الجمهورية 12');
    addr2 = await mkAddr('شارع البحر 3');
  });

  it('D302: http image rejected on create/update/Excel; https and no-image still work', async () => {
    const before = (await vendorProducts()).length;
    const create = await req(
      'POST',
      `/vendors/${shop.id}/products`,
      shopOwner.token,
      {
        description: 'وصف',
        nameAr: uniq('منتج صورة http'),
        categoryId: cats['restaurants'],
        price: 10,
        stock: 5,
        imageUrl: 'http://example.com/x.jpg',
      },
    );
    expect(create.status).toBe(400);
    expect(msgOf(create)).toContain('https://');
    const createUpper = await req(
      'POST',
      `/vendors/${shop.id}/products`,
      shopOwner.token,
      {
        description: 'وصف',
        nameAr: uniq('منتج صورة HTTP'),
        categoryId: cats['restaurants'],
        price: 10,
        stock: 5,
        imageUrl: 'HTTP://example.com/x.jpg',
      },
    );
    expect(createUpper.status).toBe(400);
    const update = await req(
      'PATCH',
      `/products/${product.id}`,
      shopOwner.token,
      {
        imageUrl: 'http://example.com/edit.jpg',
      },
    );
    expect(update.status).toBe(400);
    expect(msgOf(update)).toContain('https://');
    expect((await vendorProducts()).length).toBe(before);

    const httpsOk = await req(
      'POST',
      `/vendors/${shop.id}/products`,
      shopOwner.token,
      {
        description: 'وصف',
        nameAr: uniq('منتج صورة https'),
        categoryId: cats['restaurants'],
        price: 10,
        stock: 5,
        imageUrl: 'https://example.com/x.jpg',
      },
    );
    expect([200, 201]).toContain(httpsOk.status);
    expect(httpsOk.body.imageUrl).toBe('https://example.com/x.jpg');
    // بلا صورة: افتراضية تلقائية (لا منتج بلا صورة).
    expect(String(product.imageUrl)).toContain('data:image/svg+xml');

    const csv =
      'اسم المنتج,السعر,الوصف,رابط الصورة\n' +
      `${uniq('صف http')},10,وصف صف,http://example.com/x.jpg\n` +
      `${uniq('صف https')},10,وصف صف,https://example.com/y.jpg`;
    // Confirm requires preview fingerprint + idempotency key
    // (EX-P1-1/P1-2): preview first, then confirm the valid rows.
    const prev = await upload(
      `/vendors/${shop.id}/products/import/preview`,
      shopOwner.token,
      'p.csv',
      csv,
    );
    expect([200, 201]).toContain(prev.status);
    const imp = await upload(
      `/vendors/${shop.id}/products/import`,
      shopOwner.token,
      'p.csv',
      csv,
      {
        mapping: JSON.stringify(
          Object.fromEntries(
            Object.entries(
              prev.body.mapping as Record<string, { column: number }>,
            ).map(([f, m]) => [f, m.column]),
          ),
        ),
        duplicateStrategy: 'allow',
        onlyRows: JSON.stringify(
          (prev.body.rows as Array<{ row: number; status: string }>)
            .filter((r) => r.status === 'valid')
            .map((r) => r.row),
        ),
        fingerprint: String(prev.body.fingerprint),
        idempotencyKey: `r3fix-import-${Date.now()}`,
      },
    );
    expect([200, 201]).toContain(imp.status);
    expect(imp.body.createdCount).toBe(1);
    expect(imp.body.failedCount).toBe(1);
    expect(JSON.stringify(imp.body.errors)).toContain('https://');
  });

  it('D303: Excel >2MB -> Arabic rejection naming 2MB and 500, no row imported', async () => {
    const before = (await vendorProducts()).length;
    const big = 'اسم المنتج,السعر,الوصف\n' + 'x'.repeat(2 * 1024 * 1024 + 100);
    const r = await upload(
      `/vendors/${shop.id}/products/import`,
      shopOwner.token,
      'big.csv',
      big,
    );
    expect(r.status).toBe(400);
    expect(msgOf(r)).toContain('2 ميجابايت (2MB)');
    expect(msgOf(r)).toContain('500 منتج');
    expect(msgOf(r)).not.toContain('File too large');
    expect((await vendorProducts()).length).toBe(before);
  });

  it('D304: duplicate «السعر» header rejects whole file naming the column', async () => {
    const before = (await vendorProducts()).length;
    const csv =
      'اسم المنتج,السعر,السعر,الوصف\n' +
      `${uniq('منتج عمود مكرر')},10,999,وصف المنتج`;
    const r = await upload(
      `/vendors/${shop.id}/products/import`,
      shopOwner.token,
      'dup.csv',
      csv,
    );
    expect(r.status).toBe(400);
    expect(msgOf(r)).toContain('عمود «السعر» مكرر');
    expect((await vendorProducts()).length).toBe(before);
  });

  const orderBody = (extra: Record<string, unknown> = {}) => ({
    vendorId: shop.id,
    items: [{ productId: product.id, quantity: 1 }],
    deliveryType: 'delivery',
    paymentMethod: 'cash_on_delivery',
    place: 'ديرب نجم',
    addressId: addr1,
    notes: 'ملاحظة أولى',
    ...extra,
  });

  it('D503: same key + same content replays; changed note/item/address/coupon = Arabic 409, nothing created', async () => {
    const key = `idem-r3f3-${Date.now()}-${seq++}`;
    const first = await req(
      'POST',
      '/orders',
      customer.token,
      orderBody({ idempotencyKey: key }),
    );
    expect([200, 201]).toContain(first.status);
    const countAfterFirst = await myOrderCount();
    const stockAfterFirst = Number(
      must((await vendorProducts()).find((p) => p.id === product.id)).stock,
    );

    const replay = await req(
      'POST',
      '/orders',
      customer.token,
      orderBody({ idempotencyKey: key }),
    );
    expect([200, 201]).toContain(replay.status);
    expect(replay.body.id).toBe(first.body.id);
    expect(replay.body.idempotencyFingerprint).toBeUndefined();

    const changed: Array<Record<string, unknown>> = [
      { notes: 'ملاحظة مختلفة تمامًا' },
      { items: [{ productId: product2.id, quantity: 1 }] },
      { items: [{ productId: product.id, quantity: 2 }] },
      { addressId: addr2 },
      { couponCode: 'DIARB10' },
      { paymentMethod: 'instapay' },
      { deliveryPhone: '01110000001' },
    ];
    for (const diff of changed) {
      const r = await req(
        'POST',
        '/orders',
        customer.token,
        orderBody({ idempotencyKey: key, ...diff }),
      );
      expect(r.status).toBe(409);
      expect(msgOf(r)).toContain('محتوى مختلف');
      expect(msgOf(r)).toContain('عملية شراء جديدة');
    }
    expect(await myOrderCount()).toBe(countAfterFirst);
    expect(
      Number(
        must((await vendorProducts()).find((p) => p.id === product.id)).stock,
      ),
    ).toBe(stockAfterFirst);

    // مفتاح جديد بنفس المحتوى المعدّل = طلب مشروع جديد.
    const fresh = await req(
      'POST',
      '/orders',
      customer.token,
      orderBody({
        idempotencyKey: `idem-r3f3-new-${Date.now()}-${seq++}`,
        notes: 'ملاحظة مختلفة تمامًا',
      }),
    );
    expect([200, 201]).toContain(fresh.status);
    expect(fresh.body.id).not.toBe(first.body.id);
  });

  it('D503: cancelled key same content returns cancelled; changed content 409', async () => {
    const key = `idem-r3f3-cancel-${Date.now()}-${seq++}`;
    const first = await req(
      'POST',
      '/orders',
      customer.token,
      orderBody({ idempotencyKey: key }),
    );
    expect([200, 201]).toContain(first.status);
    const cancel = await req(
      'POST',
      `/orders/${first.body.id}/cancel`,
      customer.token,
      { reason: 'r3 f3 probe' },
    );
    expect([200, 201]).toContain(cancel.status);
    const replay = await req(
      'POST',
      '/orders',
      customer.token,
      orderBody({ idempotencyKey: key }),
    );
    expect([200, 201]).toContain(replay.status);
    expect(replay.body.id).toBe(first.body.id);
    expect(replay.body.status).toBe('cancelled');
    const changed = await req(
      'POST',
      '/orders',
      customer.token,
      orderBody({ idempotencyKey: key, notes: 'بعد الإلغاء' }),
    );
    expect(changed.status).toBe(409);
    expect(msgOf(changed)).toContain('محتوى مختلف');
  });

  it('D503: concurrent same key with different content — one wins, other Arabic 409, one order', async () => {
    const key = `idem-r3f3-race-${Date.now()}-${seq++}`;
    const before = await myOrderCount();
    const results = await Promise.all([
      req(
        'POST',
        '/orders',
        customer.token,
        orderBody({ idempotencyKey: key }),
      ),
      req(
        'POST',
        '/orders',
        customer.token,
        orderBody({ idempotencyKey: key, notes: 'محتوى متزامن مختلف' }),
      ),
    ]);
    const wins = results.filter((r) => [200, 201].includes(r.status));
    const losses = results.filter((r) => r.status === 409);
    expect(wins).toHaveLength(1);
    expect(losses).toHaveLength(1);
    expect(msgOf(losses[0])).toContain('محتوى مختلف');
    expect(results.some((r) => r.status >= 500)).toBe(false);
    expect(await myOrderCount()).toBe(before + 1);
  });

  it('D503: open request same key changed text/phone = 409; same content replays', async () => {
    const key = `idem-r3f3-open-${Date.now()}-${seq++}`;
    const body = {
      requestText: 'كيلو جبنة قريش',
      shopName: 'محل أبو أحمد',
      place: 'ديرب نجم',
      idempotencyKey: key,
    };
    const first = await req(
      'POST',
      '/orders/open-request',
      customer.token,
      body,
    );
    expect([200, 201]).toContain(first.status);
    const replay = await req(
      'POST',
      '/orders/open-request',
      customer.token,
      body,
    );
    expect([200, 201]).toContain(replay.status);
    expect(replay.body.id).toBe(first.body.id);
    const changed = await req('POST', '/orders/open-request', customer.token, {
      ...body,
      requestText: 'كيلو لبن جاموسي',
    });
    expect(changed.status).toBe(409);
    expect(msgOf(changed)).toContain('محتوى مختلف');
    const changedPhone = await req(
      'POST',
      '/orders/open-request',
      customer.token,
      { ...body, deliveryPhone: '01110000001' },
    );
    expect(changedPhone.status).toBe(409);
  });

  it('D305: refund over cap + receipt amount mismatch + uncollected refund reject in Arabic', async () => {
    const pd = await req(
      'PATCH',
      `/vendors/${shop.id}/payment-details`,
      shopOwner.token,
      {
        paymentDetails: {
          instapay: 'r3f3@instapay',
          instapayName: 'تاجر إصلاح الواجهة',
        },
        enabledPaymentMethods: ['instapay', 'cash_on_delivery'],
      },
    );
    expect([200, 201]).toContain(pd.status);
    const o = await req('POST', '/orders', customer.token, {
      vendorId: shop.id,
      items: [{ productId: product.id, quantity: 1 }],
      deliveryType: 'pickup',
      paymentMethod: 'instapay',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(o.status);
    const total = Number(o.body.total);
    expect(total).toBeGreaterThan(0);

    // مبلغ إيصال غلط: رفض عربي يسمي المستحق (مش إنجليزي).
    const badReceipt = await req(
      'POST',
      `/orders/${o.body.id}/receipt`,
      customer.token,
      {
        method: 'instapay',
        receiptNumber: `R3F3-BAD-${Date.now()}`,
        amount: total + 5,
      },
    );
    expect(badReceipt.status).toBe(400);
    expect(msgOf(badReceipt)).toContain('مبلغ الإيصال لازم يساوي');
    expect(msgOf(badReceipt)).not.toContain('Receipt amount must');

    const receipt = await req(
      'POST',
      `/orders/${o.body.id}/receipt`,
      customer.token,
      {
        method: 'instapay',
        receiptNumber: `R3F3-${Date.now()}`,
        amount: Number(o.body.amountDueOnline ?? total),
      },
    );
    expect([200, 201]).toContain(receipt.status);
    const confirm = await req(
      'POST',
      `/orders/${o.body.id}/confirm-payment`,
      shopOwner.token,
      {},
    );
    expect([200, 201]).toContain(confirm.status);

    // فوق السقف: رفض عربي يسمي الباقي القابل للاسترداد، بلا حركة مال.
    const over = await req('POST', `/orders/${o.body.id}/refund`, admin, {
      amount: total + 100,
      reason: 'اختبار سقف الاسترداد',
    });
    expect(over.status).toBe(400);
    expect(msgOf(over)).toContain('مبلغ الاسترداد لازم يكون أكبر من صفر');
    expect(msgOf(over)).toContain(`(${total} جنيه)`);
    expect(msgOf(over)).not.toContain('Refund amount must');
    const zero = await req('POST', `/orders/${o.body.id}/refund`, admin, {
      amount: 0,
      reason: 'اختبار مبلغ صفر',
    });
    expect(zero.status).toBe(400);
    expect(msgOf(zero)).toContain('مبلغ الاسترداد لازم يكون أكبر من صفر');
    // بلا سبب: رفض عربي يسمي السبب الإجباري، بلا حركة مال.
    const noReason = await req('POST', `/orders/${o.body.id}/refund`, admin, {
      amount: 10,
    });
    expect(noReason.status).toBe(400);
    expect(msgOf(noReason)).toContain('سبب الاسترداد');

    // استرداد جزئي صحيح ما زال يعمل بعد الرفضين.
    const ok = await req('POST', `/orders/${o.body.id}/refund`, admin, {
      amount: 10,
      reason: 'استرداد جزئي اختبار',
    });
    expect([200, 201]).toContain(ok.status);
    // والسقف الجديد بعد الجزئي يسمي الباقي الأصغر.
    const over2 = await req('POST', `/orders/${o.body.id}/refund`, admin, {
      amount: total,
      reason: 'اختبار سقف بعد جزئي',
    });
    expect(over2.status).toBe(400);
    expect(msgOf(over2)).toContain(`(${total - 10} جنيه)`);

    // طلب COD لسه ما اتحصّلش: رفض الاسترداد عربي برضه.
    const cod = await req('POST', '/orders', customer.token, orderBody());
    expect([200, 201]).toContain(cod.status);
    const codRefund = await req(
      'POST',
      `/orders/${cod.body.id}/refund`,
      admin,
      { amount: 10 },
    );
    expect(codRefund.status).toBe(400);
    expect(msgOf(codRefund)).toContain('مفيهوش مبلغ محصّل يتسترد');
    expect(msgOf(codRefund)).not.toContain('only paid orders');
  });
});
