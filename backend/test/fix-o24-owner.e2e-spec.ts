// OWNER-24 — owner categories: server-side duplicate-name/slug guard.
//
// The panel's add-category form already refuses a duplicate Arabic name
// client-side, but the API accepted the same name with a different slug
// (and a duplicate slug reached the DB unique index as a 500). The
// server is the authority now: duplicate name (trimmed,
// case-insensitive) or duplicate slug -> 409, on create AND on rename.
//
// Tests the REAL built API over HTTP ($API_BASE) — the same surface the
// published app talks to. The local API must be running first.
// OWNER_PASSWORD comes from env vars (R35 D-40 — never a hardcoded
// literal).
import { lettersOnlyName } from './letters-name';
// Typed view of the JSON bodies this suite reads over HTTP: each
// field it touches, in the shape it is used as. The index
// signature keeps untouched fields as plain JSON values.
interface ApiRow {
  [key: string]:
    string | number | boolean | null | ApiRow | ApiRow[] | string[];
  accessToken: string;
  action: string;
  actorName: string;
  body: string;
  code: string;
  details: ApiRow;
  e2e: string;
  id: string;
  message: string;
  module: ApiRow;
  nameAr: string;
  orderNumber: string;
  phone: string;
  receipt_confirmed: string;
  resourceName: string;
  role_assigned: string;
  setTimeout: string;
  slug: string;
  status: string;
  time: string;
  token: string;
  total: number;
  ts: string;
  vendorId: string;
  view: string;
}
const BASE = process.env.API_BASE || 'http://localhost:3000';

// The VM runs many sibling workers; a cold login can exceed Jest's
// 5 s default hook timeout under load (app.e2e-spec uses 120 s).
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
  const body = (await res.json().catch(() => ({}))) as ApiRow;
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

const stamp = String(Date.now()).slice(-8);

describe('OWNER-24 category duplicates (fix-f32-owner)', () => {
  let token: string;
  let firstId: string;
  let secondId: string;
  const nameA = 'قسم مالك أربعة وعشرون ' + stamp;
  const nameB = 'قسم مالك أربعة وعشرون آخر ' + stamp;

  beforeAll(async () => {
    token = await ownerToken();
  });

  afterAll(async () => {
    // Best-effort cleanup of the probe categories (unused, so the
    // server's in-use guard does not block the delete).
    for (const id of [secondId, firstId]) {
      if (id) await req('DELETE', '/categories/' + id, token);
    }
  });

  it('O24-1: owner creates a category, then the same Arabic name (different slug) -> 409', async () => {
    const c1 = await req('POST', '/categories', token, {
      nameAr: nameA,
      slug: 'o24-cat-a-' + stamp,
    });
    expect([200, 201]).toContain(c1.status);
    firstId = c1.body.id;
    expect(firstId).toBeTruthy();
    const dup = await req('POST', '/categories', token, {
      nameAr: nameA,
      slug: 'o24-cat-a2-' + stamp,
    });
    expect(dup.status).toBe(409);
    expect(String(dup.body.message || '')).toContain('بهذا الاسم');
    // The duplicate never landed: the list holds the name exactly once.
    const list = await req('GET', '/categories', token);
    expect(list.status).toBe(200);
    const hits = ((list.body as unknown as ApiRow[]) || []).filter(
      (c) => c.nameAr === nameA,
    );
    expect(hits.length).toBe(1);
  });

  it('O24-2: duplicate name with extra spaces / different case still -> 409', async () => {
    const dup = await req('POST', '/categories', token, {
      nameAr: '  ' + nameA + '  ',
      slug: 'o24-cat-a3-' + stamp,
    });
    expect(dup.status).toBe(409);
  });

  it('O24-3: duplicate slug (different name) -> 409, not a 500', async () => {
    const dup = await req('POST', '/categories', token, {
      nameAr: nameB,
      slug: 'o24-cat-a-' + stamp,
    });
    expect(dup.status).toBe(409);
  });

  it('O24-4: a genuinely different name still creates fine', async () => {
    const c2 = await req('POST', '/categories', token, {
      nameAr: nameB,
      slug: 'o24-cat-b-' + stamp,
    });
    expect([200, 201]).toContain(c2.status);
    secondId = c2.body.id;
    expect(secondId).toBeTruthy();
  });

  it('O24-5: renaming the second category onto the first name -> 409, and the old name survives', async () => {
    const ren = await req('PATCH', '/categories/' + secondId, token, {
      nameAr: nameA,
    });
    expect(ren.status).toBe(409);
    const list = await req('GET', '/categories', token);
    const row = ((list.body as unknown as ApiRow[]) || []).find(
      (c) => c.id === secondId,
    ) as ApiRow;
    expect(row?.nameAr).toBe(nameB);
  });

  it('O24-6: renaming a category to its OWN name still works (no false positive)', async () => {
    const ren = await req('PATCH', '/categories/' + secondId, token, {
      nameAr: nameB,
    });
    expect(ren.status).toBe(200);
  });
});

// OWNER-24 — approvals list is vendor-scoped (finance.module.ts).
//
// GET /finance/approvals is JwtAuthGuard-only, so ANY authenticated user
// can call it. Before this fix its vendor filter only looked at
// details.vendorId — but order/booking receipt + payment-confirmation
// rows and refund rows carry NO vendorId in their audit details, and
// user.* rows (role grants) carry none either. Any vendor therefore saw
// every other vendor's order numbers, amounts and approver names, plus
// role grants about strangers. The fix resolves the vendor from the
// audited resource itself (order/booking/subscription/receipt/ad/refund)
// and hides rows with no known vendor from vendors entirely.
describe('OWNER-24 approvals vendor scope (fix-f32-owner)', () => {
  let token: string;
  let catId: string;
  let vendorA: { id: string; token: string };
  let vendorB: { id: string; token: string };
  let customer: { id: string; token: string; phone: string };
  let orderNo: string;

  async function register(phone: string, fullName: string) {
    fullName = lettersOnlyName(fullName); // R61 letters-only fixture name
    const reg = await req('POST', '/auth/register', undefined, {
      phone,
      password: 'TestPass2026!',
      fullName,
    });
    expect(reg.status).toBe(201);
    const code = reg.body.code;
    expect(code).toBeTruthy();
    const v = await req('POST', '/auth/verify-phone', undefined, {
      phone,
      code,
    });
    expect([200, 201]).toContain(v.status);
    const tok = v.body.token || v.body.accessToken;
    expect(tok).toBeTruthy();
    return { id: reg.body.id, token: tok };
  }

  const phoneFor = (n: number) => '010' + stamp.slice(0, 6) + String(10 + n);

  beforeAll(async () => {
    token = await ownerToken();
    const cats = await req('GET', '/categories', token);
    expect(cats.status).toBe(200);
    // Round 4 (أقسام بلا دفع، أحمد 2026-12-09): cats[0] هو «الملاعب والرياضة»
    // وهو قسم حجوزات بلا دفع داخل التطبيق — طلب الدفع أونلاين هنا يحتاج
    // قسمًا بيعيًا (مطاعم)، فالفئة مطعم صراحةً مش أول قسم في القائمة.
    catId = (
      (cats.body as unknown as ApiRow[]).find(
        (c: ApiRow) => c.slug === 'restaurants',
      ) ||
      (cats.body as unknown as ApiRow[])[0] ||
      {}
    ).id;
    expect(catId).toBeTruthy();
    vendorA = await register(phoneFor(1), 'تاجر اختبار مالك أ ' + stamp);
    vendorB = await register(phoneFor(2), 'تاجر اختبار مالك ب ' + stamp);
    customer = {
      ...(await register(phoneFor(3), 'عميل اختبار مالك ' + stamp)),
      phone: phoneFor(3),
    };
    const mkVendor = async (ownerId: string, nameAr: string, phone: string) => {
      const v = await req('POST', '/vendors/owner', token, {
        nameAr,
        categoryId: catId,
        ownerId,
        phone,
        amountMonthly: 300,
        revenueModel: 'subscription',
        city: 'ديرب نجم',
        area: 'وسط البلد',
        lat: 30.751545,
        lng: 31.457491,
      });
      expect([200, 201]).toContain(v.status);
      return v.body.id;
    };
    const vendorAId = await mkVendor(
      vendorA.id,
      'نشاط اختبار مالك أ ' + stamp,
      phoneFor(4),
    );
    await mkVendor(vendorB.id, 'نشاط اختبار مالك ب ' + stamp, phoneFor(5));
    // «ادفع الاشتراك الأول قبل النشر» (أحمد 2026-12-09): التاجر الجديد لا ينشر
    // منتجًا قبل تأكيد دفع أول اشتراك — المالك يسمح بالنشر الأول هنا عشان
    // الاختبار يختبر سكوب المالك مش البوابة.
    const allow = await req(
      'POST',
      `/subscriptions/vendor/${vendorAId}/grant-trial`,
      token,
      { days: 365 },
    );
    expect([200, 201]).toContain(allow.status);
    // Vendor A accepts Vodafone Cash so the customer can pay online and
    // the vendor can confirm the receipt (the approval row under test).
    const pd = await req(
      'PATCH',
      '/vendors/' + vendorAId + '/payment-details',
      token,
      {
        paymentDetails: {
          wallets: { vodafone: '01000000997' },
          walletNames: { vodafone: 'تاجر اختبار مالك أ' },
        },
        enabledPaymentMethods: ['vodafone_cash', 'cash_on_delivery'],
      },
    );
    expect(pd.status).toBe(200);
    const pr = await req(
      'POST',
      '/vendors/' + vendorAId + '/products',
      vendorA.token,
      {
        description: 'وصف منتج اختبار',
        nameAr: 'سكر اختبار مالك ' + stamp,
        categoryId: catId,
        price: 35,
        stock: 10,
      },
    );
    expect([200, 201]).toContain(pr.status);
    const prodId = pr.body.id;
    const addr = await req('POST', '/addresses', customer.token, {
      label: 'البيت',
      city: 'ديرب نجم',
      area: 'داخل مدينة ديرب نجم',
      street: 'شارع اختبار مالك',
      phone: customer.phone,
      isDefault: true,
      placeName: 'داخل مدينة ديرب نجم',
      zoneId: 'z-city',
    });
    expect([200, 201]).toContain(addr.status);
    const o = await req('POST', '/orders', customer.token, {
      vendorId: vendorAId,
      items: [{ productId: prodId, quantity: 2 }],
      paymentMethod: 'vodafone_cash',
      addressId: addr.body.id,
    });
    expect([200, 201]).toContain(o.status);
    const orderId = o.body.id;
    orderNo = o.body.orderNumber;
    expect(orderNo).toBeTruthy();
    const total = Number(o.body.total);
    const rc = await req(
      'POST',
      '/orders/' + orderId + '/receipt',
      customer.token,
      {
        method: 'vodafone_cash',
        receiptNumber: 'O24RC' + stamp,
        amount: total,
      },
    );
    expect([200, 201]).toContain(rc.status);
    const conf = await req(
      'POST',
      '/orders/' + orderId + '/confirm-receipt',
      vendorA.token,
      {},
    );
    expect([200, 201]).toContain(conf.status);
  });

  const approvals = async (tok: string) => {
    const r = await req('GET', '/finance/approvals', tok);
    expect(r.status).toBe(200);
    return (Array.isArray(r.body) ? r.body : []) as unknown as ApiRow[];
  };
  const orderRows = (rows: ApiRow[]) =>
    rows.filter(
      (x) =>
        x.resourceName === orderNo ||
        (x.details && x.details.orderNumber === orderNo),
    );

  it('O24-7: vendor A (own activity) sees his order receipt confirmation, with actor + time', async () => {
    const rows = orderRows(await approvals(vendorA.token));
    expect(rows.length).toBeGreaterThanOrEqual(1);
    const row = rows.find(
      (x) => x.action === 'order.receipt_confirmed',
    ) as ApiRow;
    expect(row).toBeTruthy();
    expect(row.actorName).toBeTruthy();
    expect(row.time).toBeTruthy();
  });

  it('O24-8: vendor B (another activity) sees NONE of vendor A order rows', async () => {
    const rows = orderRows(await approvals(vendorB.token));
    expect(rows).toEqual([]);
  });

  it('O24-9: vendor B sees no user.* rows (role grants about strangers)', async () => {
    const role = await req('POST', '/admin/roles', token, {
      name: 'دور اختبار مالك ' + stamp,
      permissions: ['categories.view'],
    });
    expect([200, 201]).toContain(role.status);
    const asg = await req(
      'POST',
      '/admin/users/' + customer.id + '/assign-role',
      token,
      { customRoleId: role.body.id },
    );
    expect([200, 201]).toContain(asg.status);
    const rows = await approvals(vendorB.token);
    expect(
      rows.filter((x) => String(x.action || '').startsWith('user.')),
    ).toEqual([]);
    await req('DELETE', '/admin/roles/' + role.body.id, token);
  });

  it('O24-10: the owner still sees the order row and the role grant', async () => {
    const rows = await approvals(token);
    expect(orderRows(rows).length).toBeGreaterThanOrEqual(1);
    expect(rows.some((x) => x.action === 'user.role_assigned')).toBe(true);
  });
});
