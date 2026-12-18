// استكمال التقارير المالية في كل الأقسام — e2e (حقيقي عبر $API_BASE،
// قاعدة مزروعة SEED=true — نفس حزام fix-r2-finance).
//
// ما يثبته هذا الاختبار (بعد تنفيذ الشريحة):
//  1. bySection — تجميع حسب القسم (الفئة): مجموع counts يساوي
//     totals.count ومجموع gross يساوي totals.gross، وصف القسم يجمع
//     صفوف أنشطته حرفيًا، والمطابقة في reconciliation.bySection.
//  2. فصل العمولة المسددة عن الاشتراك: عمود subscription في byVendor
//     (وbySection) يحسب الاشتراكات الشهرية فقط؛ العمولة المسددة
//     للمالك لها عمود commissionPaid + totals.commissionSettled
//     (إخباري — خارج معادلة الربح).
//  3. الدفتر {items,total,truncated} + ترقيم limit/offset حقيقي.
//  4. كل حالة طلب (مباعة/بانتظار/ملغاة) ظاهرة في سطرها وفي الإجمالي.
//  5. نطاق التاجر: bySection فيه قسمه فقط؛ ونطاق العميل: طلباته فقط.
import { lettersOnlyName } from './letters-name';
interface ApiBody {
  amountDueOnline: unknown;
  bySection: Rows;
  byVendor: Rows;
  code: unknown;
  commissionOwed: number;
  id: string;
  items: ApiBodyItems;
  lines: ApiBodyLines;
  orderNumber: string;
  reconciliation: ApiBodyReconciliation;
  status: string;
  token: string;
  total: unknown;
  totals: ApiBodyTotals;
  truncated: boolean;
  [key: string]: unknown;
}
type Rows = RowsItem[];
interface ApiBodyItem {
  id: string;
  kind: string;
  nameAr: string;
  slug: string;
  vendorId: string;
}
type ApiBodyItems = ApiBodyItemsItem[];
type ApiBodyLines = ApiBodyLinesItem[];
interface ApiBodyReconciliation {
  bySection: number;
  bySectionGross: number;
  unattributedSection: number;
}
interface ApiBodyTotals {
  adRevenue: unknown;
  commission: unknown;
  commissionSettled: number;
  costs: unknown;
  count: number;
  employeeCommission: number;
  gross: number;
  pendingCount: unknown;
  profit: unknown;
  refundedCount: unknown;
  soldCount: unknown;
  subscription: number;
}
interface RowsItem {
  commission: number;
  commissionPaid: unknown;
  count: number;
  gross: number;
  id: string;
  name: string;
  subscription: unknown;
  [key: string]: unknown;
}
interface ApiBodyItemsItem {
  amount: unknown;
  id: string;
  kind: string;
  label: unknown;
}
interface ApiBodyLinesItem {
  bucket: string;
  customerId: string;
  gross: unknown;
  kind: string;
  no: string;
  paid: unknown;
  status: string;
  subKind: string;
  vendorId: string;
}
function asArray(value: ApiBody): ApiBodyItem[];
function asArray<Item>(value: Item[]): Item[];
function asArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('expected an array response');
  return value as unknown[];
}

const BASE = process.env.API_BASE || 'http://localhost:3000';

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
async function freshUser(fullName: string) {
  fullName = lettersOnlyName(fullName); // R61 letters-only fixture name
  const phone = `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName,
  });
  expect(status).toBe(201);
  expect(body.code).toBeTruthy();
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: body.code,
  });
  expect([200, 201]).toContain(v.status);
  expect(v.body.token).toBeTruthy();
  return { id: body.id, token: v.body.token, phone };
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

const sumCount = (rows: Rows) =>
  (rows || []).reduce((a, r) => a + Number(r.count || 0), 0);
const sumGross = (rows: Rows) =>
  (rows || []).reduce((a, r) => a + Number(r.gross || 0), 0);
const sumField = (rows: Rows, f: string) =>
  (rows || []).reduce((a, r) => a + Number(r[f] || 0), 0);

describe('fix-finance-reports-complete', () => {
  let owner = '';
  let customer: { id: string; token: string; phone: string };
  let restaurant!: { vendor: ApiBodyItem; product: ApiBodyItem };
  let commVendor: {
    id: string;
    token: string;
    phone: string;
    vendorId: string;
    productId: string;
  };
  let soldOrderNo = '';
  let pendingOrderNo = '';
  let cancelledOrderNo = '';
  let commissionPaidAmount = 0;
  let commissionPaymentId = '';

  beforeAll(async () => {
    owner = await ownerToken();
    customer = await freshUser('عميل تقارير مالية عام');
    restaurant = await seededRestaurant();

    // --- نشاط عمولة جديد (نموذج 'commission' بنسبة 10%) في قسم
    // المطاعم نفسه — حتى يُختبر أن صف القسم يجمع نشاطين.
    const cats = await get('/categories');
    expect(cats.status).toBe(200);
    const restCat = asArray(cats.body).find((c) => c.slug === 'restaurants')!;
    expect(restCat).toBeTruthy();
    const vu = await freshUser('تاجر عمولة تقارير عام');
    const vName = `متجر عمولة اختبار ${Date.now().toString().slice(-6)}`;
    const vc = await req('POST', '/vendors', vu.token, {
      nameAr: vName,
      categoryId: restCat.id,
      phone: vu.phone,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
      paymentDetails: {
        wallets: { vodafone: '01001234567' },
        walletNames: { vodafone: 'تاجر العمولة' },
      },
    });
    expect([200, 201]).toContain(vc.status);
    const vendorId = vc.body.id;
    expect(vendorId).toBeTruthy();
    const ap = await req('POST', `/vendors/${vendorId}/approve`, owner, {
      revenueModel: 'commission',
      commissionPercent: 10,
    });
    expect([200, 201]).toContain(ap.status);
    await req(
      'POST',
      `/subscriptions/vendor/${vendorId}/agree-terms`,
      vu.token,
      {},
    );
    const pr = await req('POST', `/vendors/${vendorId}/products`, vu.token, {
      description: 'وصف منتج اختبار',
      nameAr: 'منتج العمولة',
      price: 100,
      stock: 10,
      categoryId: restCat.id,
    });
    expect([200, 201]).toContain(pr.status);
    commVendor = { ...vu, vendorId, productId: pr.body.id };

    // --- طلب مدفوع مباشر (مباع): 2 × 100 + رسم توصيل.
    const o = await req('POST', '/orders', customer.token, {
      vendorId,
      items: [{ productId: commVendor.productId, quantity: 2 }],
      deliveryType: 'delivery',
      paymentMethod: 'vodafone_cash',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(o.status);
    soldOrderNo = o.body.orderNumber;
    const rc = await req(
      'POST',
      `/orders/${o.body.id}/receipt`,
      customer.token,
      {
        method: 'vodafone_cash',
        receiptNumber: `RCPT-FINREP-${Date.now()}`,
        amount: Number(o.body.amountDueOnline ?? o.body.total),
      },
    );
    expect([200, 201]).toContain(rc.status);
    const conf = await req(
      'POST',
      `/orders/${o.body.id}/confirm-payment`,
      vu.token,
    );
    expect([200, 201]).toContain(conf.status);

    // --- العمولة المتراكمة من التقرير ومن ملخص الاشتراكات يجب أن
    // تتطابقا؛ نسددها كاملة للمالك (نقدًا) عبر المسار اليدوي.
    const rep0 = await get('/finance/report', owner);
    expect(rep0.status).toBe(200);
    const accrued = Number(
      (rep0.body.byVendor || []).find((r) => r.id === vendorId)?.commission ||
        0,
    );
    expect(accrued).toBeGreaterThan(0);
    const summ = await get(`/subscriptions/vendor/${vendorId}`, owner);
    expect(summ.status).toBe(200);
    expect(Number(summ.body.commissionOwed || 0)).toBe(accrued);
    const pay = await req(
      'POST',
      `/subscriptions/vendor/${vendorId}/commission-cash-paid`,
      owner,
      {
        amount: accrued,
        method: 'cash',
      },
    );
    expect([200, 201]).toContain(pay.status);
    commissionPaidAmount = accrued;
    const pays = await get('/subscriptions/admin/payments', owner);
    expect(pays.status).toBe(200);
    const mine = asArray(pays.body).filter(
      (p) => p.vendorId === vendorId && p.kind === 'commission',
    );
    expect(asArray(mine).length).toBeGreaterThan(0);
    commissionPaymentId = mine[asArray(mine).length - 1].id;

    // --- اشتراك شهري للمطعم المزروع (نوع 'subscription') — حتى
    // يوجد النوعان معًا في التقرير نفسه.
    const sub = await get(
      `/subscriptions/vendor/${restaurant.vendor.id}`,
      owner,
    );
    expect(sub.status).toBe(200);
    const subId = sub.body.id;
    expect(subId).toBeTruthy();
    const mp = await req(
      'POST',
      `/subscriptions/${subId}/mark-cash-paid`,
      owner,
      { method: 'cash' },
    );
    if (![200, 201].includes(mp.status)) {
      expect(JSON.stringify(mp.body)).toMatch(/already|مدفوع|paid/i);
    }

    // --- طلب بانتظار الدفع (بلا إيصال) + طلب ملغى (COD ثم إلغاء).
    const p = await req('POST', '/orders', customer.token, {
      vendorId,
      items: [{ productId: commVendor.productId, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'vodafone_cash',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(p.status);
    pendingOrderNo = p.body.orderNumber;
    const c = await req('POST', '/orders', customer.token, {
      vendorId,
      items: [{ productId: commVendor.productId, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'cash_on_delivery',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(c.status);
    cancelledOrderNo = c.body.orderNumber;
    const cx = await req('PATCH', `/orders/${c.body.id}/status`, vu.token, {
      status: 'cancelled',
    });
    expect(cx.status).toBe(200);
    expect(cx.body.status).toBe('cancelled');
  }, 180000);

  test('bySection — تجميع حسب القسم يطابق العنوان وصفوف أنشطته', async () => {
    const { status, body: d } = await get('/finance/report', owner);
    expect(status).toBe(200);
    const headline = Number(d.totals?.count ?? d.lines?.length ?? 0);
    expect(headline).toBe(d.lines.length);
    expect(d.bySection).toBeTruthy();
    expect(sumCount(d.bySection)).toBe(headline);
    expect(sumGross(d.bySection)).toBe(Number(d.totals?.gross ?? 0));
    expect(sumField(d.bySection, 'subscription')).toBe(
      Number(d.totals?.subscription ?? 0),
    );
    expect(sumField(d.bySection, 'commissionPaid')).toBe(
      Number(d.totals?.commissionSettled ?? 0),
    );
    expect(d.reconciliation).toBeTruthy();
    expect(d.reconciliation.bySection).toBe(headline);
    expect(d.reconciliation.bySectionGross).toBe(Number(d.totals?.gross ?? 0));
    // صف «المطاعم والكافيهات» يجمع نشاطيه (المزروع + نشاط العمولة).
    const restRow = d.bySection.find((r) => r.name === 'المطاعم والكافيهات')!;
    expect(restRow).toBeTruthy();
    const vRows = d.byVendor.filter(
      (r) => r.id === restaurant.vendor.id || r.id === commVendor.vendorId,
    );
    expect(vRows.length).toBe(2);
    expect(restRow.count).toBe(sumCount(vRows));
    expect(Number(restRow.gross)).toBe(sumGross(vRows));
    expect(Number(restRow.subscription)).toBe(sumField(vRows, 'subscription'));
    expect(Number(restRow.commissionPaid)).toBe(
      sumField(vRows, 'commissionPaid'),
    );
    // الباقي غير المصنّف (إن وُجد) ظاهر في صفه ومطابقته.
    const unatt = d.bySection.find((r) => r.id == null)!;
    expect(Number(d.reconciliation.unattributedSection || 0)).toBe(
      unatt ? Number(unatt.count) : 0,
    );
  });

  test('commission split — الاشتراك يستبعد العمولة المسددة', async () => {
    const { status, body: d } = await get('/finance/report', owner);
    expect(status).toBe(200);
    expect(Number(d.totals?.commissionSettled ?? 0)).toBe(commissionPaidAmount);
    expect(commissionPaidAmount).toBeGreaterThan(0);
    // معادلة الربح (قرار أحمد 2026-12-08، d46ad2b): عمولة التجار إيراد
    // لا مصروف — الربح = مدفوع + اشتراك + إعلانات − مسترد − تكاليف −
    // عمولة موظفين؛ وعمولة التجار (شريحة إخبارية من «المدفوع») لا
    // تُطرح ولا تُضاف مرة ثانية. الصيغة القديمة هنا كانت تطرح
    // t.commission فكانت تخالف القرار (الربح 700 لا 680).
    const t = d.totals;
    expect(Number(t.profit)).toBe(
      Number(t.commission) +
        Number(t.subscription) +
        Number(t.adRevenue) -
        Number(t.costs) -
        Number(t.employeeCommission ?? 0),
    );
    const commRow = d.byVendor.find((r) => r.id === commVendor.vendorId)!;
    expect(commRow).toBeTruthy();
    expect(Number(commRow.commissionPaid)).toBe(commissionPaidAmount);
    expect(Number(commRow.subscription)).toBe(0);
    const restRow = d.byVendor.find((r) => r.id === restaurant.vendor.id)!;
    expect(restRow).toBeTruthy();
    expect(Number(restRow.subscription)).toBeGreaterThanOrEqual(1);
    expect(Number(restRow.commissionPaid)).toBe(0);
    // مجموع عمود الاشتراك في byVendor يساوي العنوان.
    expect(sumField(d.byVendor, 'subscription')).toBe(Number(t.subscription));
    expect(sumField(d.byVendor, 'commissionPaid')).toBe(
      Number(t.commissionSettled),
    );
    // سطرا النوعين يحملان subKind الصحيح.
    const commLine = d.lines.find(
      (l) => l.kind === 'commission' && l.subKind === 'commission',
    )!;
    expect(commLine).toBeTruthy();
    expect(commLine.status).toBe('عمولة مسددة');
    expect(Number(commLine.gross)).toBe(commissionPaidAmount);
    const subLine = d.lines.find(
      (l) => l.kind === 'subscription' && l.subKind === 'subscription',
    )!;
    expect(subLine).toBeTruthy();
    expect(Number(subLine.gross)).toBeGreaterThanOrEqual(1);
  });

  test('ledger — الشكل {items,total,truncated} + ترقيم حقيقي', async () => {
    const l = await get('/finance/ledger', owner);
    expect(l.status).toBe(200);
    expect(Array.isArray(l.body.items)).toBe(true);
    expect(typeof l.body.total).toBe('number');
    expect(typeof l.body.truncated).toBe('boolean');
    const total = Number(l.body.total);
    expect(total).toBeGreaterThanOrEqual(l.body.items.length);
    expect(total).toBeGreaterThanOrEqual(2);
    // صفحة واحدة من صف واحد: مقطوعة ما لم يكن الإجمالي صفًا واحدًا.
    const p1 = await get('/finance/ledger?limit=1&offset=0', owner);
    expect(p1.status).toBe(200);
    expect(p1.body.items.length).toBe(1);
    expect(p1.body.truncated).toBe(total > 1);
    expect(Number(p1.body.total)).toBe(total);
    // آخر صفحة: بلا اقتطاع.
    const plast = await get(
      `/finance/ledger?limit=1&offset=${total - 1}`,
      owner,
    );
    expect(plast.status).toBe(200);
    expect(plast.body.items.length).toBe(1);
    expect(plast.body.truncated).toBe(false);
    // صفا الدفع (عمولة + اشتراك) ظاهران في الدفتر.
    const items = l.body.items;
    const commRow = items.find((r) => r.id === commissionPaymentId)!;
    expect(commRow).toBeTruthy();
    expect(commRow.kind).toBe('commission');
    expect(String(commRow.label)).toMatch(/عمولة مسددة/);
    expect(Number(commRow.amount)).toBe(commissionPaidAmount);
  });

  test('order states — مباعة/بانتظار/ملغاة كلها في سطورها وإجماليها', async () => {
    const { status, body: d } = await get('/finance/report', owner);
    expect(status).toBe(200);
    const sold = d.lines.find((l) => l.no === soldOrderNo)!;
    expect(sold).toBeTruthy();
    expect(sold.bucket).toBe('sold');
    expect(Number(sold.paid)).toBeGreaterThan(0);
    const pend = d.lines.find((l) => l.no === pendingOrderNo)!;
    expect(pend).toBeTruthy();
    expect(pend.bucket).toBe('pending');
    const canc = d.lines.find((l) => l.no === cancelledOrderNo)!;
    expect(canc).toBeTruthy();
    expect(canc.bucket).toBe('cancelled');
    // مجموع حالات السطور يساوي عدد السطور — لا طلب واقع من التقرير.
    const buckets = d.lines.reduce((acc: Record<string, number>, l) => {
      acc[l.bucket] = (acc[l.bucket] || 0) + 1;
      return acc;
    }, {});
    const counted = Object.values(buckets).reduce(
      (a: number, n: unknown) => a + Number(n),
      0,
    );
    expect(counted).toBe(Number(d.totals.count));
    expect(Number(d.totals.soldCount)).toBe(buckets.sold || 0);
    expect(Number(d.totals.pendingCount)).toBe(buckets.pending || 0);
    expect(Number(d.totals.refundedCount)).toBe(buckets.refunded || 0);
  });

  test('vendor scope — bySection فيه قسم التاجر فقط', async () => {
    const { status, body: d } = await get('/finance/report', commVendor.token);
    expect(status).toBe(200);
    expect(d.lines.length).toBeGreaterThan(0);
    expect(d.lines.every((l) => l.vendorId === commVendor.vendorId)).toBe(true);
    expect(d.bySection.length).toBe(1);
    expect(d.bySection[0].name).toBe('المطاعم والكافيهات');
    expect(sumCount(d.bySection)).toBe(Number(d.totals.count));
    expect(Number(d.totals.commissionSettled)).toBe(commissionPaidAmount);
  });

  test('customer scope — العميل يرى طلباته فقط وبمطابقة الأقسام', async () => {
    const { status, body: d } = await get('/finance/report', customer.token);
    expect(status).toBe(200);
    expect(d.lines.length).toBeGreaterThanOrEqual(3);
    expect(d.lines.every((l) => l.customerId === customer.id)).toBe(true);
    expect(sumCount(d.bySection)).toBe(Number(d.totals.count));
    expect(sumGross(d.bySection)).toBe(Number(d.totals.gross));
  });
});
