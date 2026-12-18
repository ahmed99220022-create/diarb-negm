// فريق 12 (فلوس وتقارير) جولة 1/3 على main 03a8caa — عيب مؤكد:
// تقرير المالك بفلتر تاجر واحد (personType=vendor&personId=) كان
// يسرّب سطور استرداد «عبر الفترات» الخاصة بتجار آخرين إلى سطور
// التاجر المختار وإجمالياته (refunded/netSales/count)، لأن
// approvedRefundMap كان يصفّي بقائمة الأنشطة فقط عندما
// scope.kind='vendor' بينما فلتر المالك يبقي kind='all' ويضبط
// scope.vendorIds=[التاجر]. مثال محسوب: تاجر أ استرد 80 وتاجر ب
// استرد 50 — تقرير أ لازم refunded=80 لا 130، وكل سطوره vendorId=أ.
//
// Real HTTP against $API_BASE; seeded DB (SEED=true) like the other
// finance e2e specs. Fresh vendors/orders per run.
import { lettersOnlyName } from './letters-name';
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
  const body = await res.json().catch(() => ({}));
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
  return body.token as string;
}

let seq = Math.floor(Date.now() / 1000) % 90000;
const freshPhone = () => `012${String(10000000 + seq++)}`;

async function freshCustomer(name: string) {
  name = lettersOnlyName(name); // R61 letters-only fixture name
  const phone = freshPhone();
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: name,
  });
  expect(status).toBe(201);
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: body.code,
  });
  expect([200, 201]).toContain(v.status);
  return { id: body.id as string, token: v.body.token as string };
}

/** تاجر عمولة فقط 25% + منتج بسعر معلوم + طلب مدفوع ملغي باسترداد معتمد كامل. */
async function vendorWithRefund(owner: string, tag: string, price: number) {
  const vu = await freshCustomer(`تاجر فلوس ${tag} عام`);
  const buyer = await freshCustomer(`مشتري فلوس ${tag} عام`);
  const cats = await get('/categories');
  const rest = (cats.body as any[]).find((c: any) => c.slug === 'restaurants');
  const v = await req('POST', '/vendors', vu.token, {
    nameAr: `نشاط فلوس ${tag} ${Date.now()}`,
    categoryId: rest.id,
    city: 'ديرب نجم',
    area: 'وسط البلد',
    lat: 30.751545,
    lng: 31.457491,
  });
  expect([200, 201]).toContain(v.status);
  const vendorId = v.body.id as string;
  const ap = await req('POST', `/vendors/${vendorId}/approve`, owner, {
    revenueModel: 'commission',
    commissionPercent: 25,
  });
  expect([200, 201]).toContain(ap.status);
  await req('PATCH', `/vendors/${vendorId}/payment-details`, vu.token, {
    paymentDetails: {
      wallets: { vodafone: '01001234567' },
      walletNames: { vodafone: 'محمد أحمد علي حسن' },
    },
  });
  await req(
    'POST',
    `/subscriptions/vendor/${vendorId}/agree-terms`,
    vu.token,
    {},
  );
  const p = await req('POST', `/vendors/${vendorId}/products`, vu.token, {
    description: 'وصف منتج فلوس',
    nameAr: `منتج فلوس ${tag}`,
    categoryId: rest.id,
    price,
    stock: 10,
  });
  expect([200, 201]).toContain(p.status);
  const o = await req('POST', '/orders', buyer.token, {
    vendorId,
    items: [{ productId: p.body.id, quantity: 1 }],
    deliveryType: 'delivery',
    paymentMethod: 'vodafone_cash',
    place: 'ديرب نجم',
  });
  expect([200, 201]).toContain(o.status);
  expect(Number(o.body.total)).toBe(price);
  const rc = await req('POST', `/orders/${o.body.id}/receipt`, buyer.token, {
    method: 'vodafone_cash',
    receiptNumber: `T12R1${String(tag).replace(/[^A-Za-z0-9]/g, '')}${Date.now()}`,
    amount: price,
  });
  expect([200, 201]).toContain(rc.status);
  const conf = await req(
    'POST',
    `/orders/${o.body.id}/confirm-payment`,
    vu.token,
  );
  expect([200, 201]).toContain(conf.status);
  const cx = await req('POST', `/orders/${o.body.id}/cancel`, buyer.token, {
    reason: 'اختبار فلوس',
  });
  expect(cx.body.status).toBe('cancelled');
  const refundId = cx.body.refund?.refundRequestId as string;
  expect(Number(cx.body.refund.amount)).toBe(price);
  const ra = await req('POST', `/refunds/${refundId}/approve`, owner);
  expect(ra.status).toBe(201);
  return { vendorId };
}

describe('team12-r1 money reports — person-filter refund isolation', () => {
  let owner = '';
  let a: { vendorId: string };
  let b: { vendorId: string };

  beforeAll(async () => {
    owner = await ownerToken();
    a = await vendorWithRefund(owner, 'أول', 80);
    b = await vendorWithRefund(owner, 'ثان', 50);
  }, 180000);

  it('تقرير تاجر أ: refunded=80 فقط ولا سطر لتاجر آخر', async () => {
    const { status, body } = await get(
      `/finance/report?personType=vendor&personId=${a.vendorId}`,
      owner,
    );
    expect(status).toBe(200);
    expect(Number(body.totals.paid)).toBe(80);
    expect(Number(body.totals.refunded)).toBe(80);
    expect(Number(body.totals.netSales)).toBe(0);
    for (const line of body.lines) {
      expect(line.vendorId).toBe(a.vendorId);
    }
  });

  it('تقرير تاجر ب: refunded=50 فقط ولا سطر لتاجر آخر', async () => {
    const { status, body } = await get(
      `/finance/report?personType=vendor&personId=${b.vendorId}`,
      owner,
    );
    expect(status).toBe(200);
    expect(Number(body.totals.paid)).toBe(50);
    expect(Number(body.totals.refunded)).toBe(50);
    expect(Number(body.totals.netSales)).toBe(0);
    for (const line of body.lines) {
      expect(line.vendorId).toBe(b.vendorId);
    }
  });
});
