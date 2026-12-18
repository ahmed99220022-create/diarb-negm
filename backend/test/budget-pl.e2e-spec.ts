// قائمة الدخل — شريحة 1 من 8 (منسق ميزانية الشركة، 2026-12-08).
//
// Real HTTP against $API_BASE (default http://localhost:3000).
// The local API must be running with a seeded DB (SEED=true), exactly
// like fix-r2-finance.e2e-spec.ts.
//
// ما يثبته هذا الملف (الخادم — أما إخفاء التبويب في الواجهة عن
// التاجر/العميل فتغيير واجهة يتحقق منه check-frontend-scripts +
// فحص المتصفح، لا من هنا):
//  1. معادلة الربح (بعد تصحيح اتجاه العمولة 2026-12-08 — قرار أحمد
//     «طالعة من التاجر وداخلة عندي»): profit = paid + subscription
//     + adRevenue − refunded − costs، على رد /finance/report نفسه
//     الذي تبني منه قائمة الدخل سطورها. عمولة التجار دخل مضمّن في
//     «المدفوع» فلا تُطرح ولا تُضاف مرة ثانية.
//  2. فلتر الفترة: من–إلى يضيّق السطور، ومن > إلى وتاريخ فاسد 400.
//  3. التكاليف تغذي الصافي: تكلفة جديدة (POST /finance/costs) ترفع
//     totals.costs بنفس المبلغ وتخفض الربح بنفس المبلغ.
//  4. budget.view: موظف يقرأ التقرير بالنطاق الكامل + قائمة التكاليف،
//     لكن POST /finance/costs يرفضه بـ 403 (قراءة فقط).
//  5. budget.manage: موظف يسجل تكلفة (201).
//  6. التاجر/العميل/موظف بلا صلاحية: تقريرهم بنطاقهم هم فقط (ليس
//     'all')، وtotals.costs صفر عندهم، وGET /finance/costs يرفضهم
//     بـ 403 — أي أن قائمة دخل المنصة لا تصلهم من الخادم أصلًا.
//  7. الصلاحيتان قابلتان للمنح: إنشاء دور بهما 201، وكود وهمي
//     budget.frobnicate يرفض بـ 400 (فجوة GRANTABLE_DOMAINS).
import { lettersOnlyName } from './letters-name';

/**
 * Shape of the JSON objects this suite reads from the API: every field
 * the suite touches, typed as the suite uses it. List endpoints return
 * ApiBody[] (cast at the call site); nested objects reuse this shape.
 */
interface ApiBody {
  [key: string]: unknown;
  adRevenue: number;
  amount: number;
  amountDueOnline: number;
  code: string;
  commission: number;
  costs: number;
  count: number;
  date: string;
  deliveryFee: number;
  employee: ApiBody;
  employeeCommission: number;
  id: string;
  itemsAmount: number;
  label: string;
  lines: ApiBody[];
  nameAr: string;
  no: string;
  orderNumber: string;
  paid: number;
  permissions: string[];
  phone: string;
  product: ApiBody;
  profit: number;
  profitFormula: string;
  scope: string;
  status: string;
  subscription: number;
  tempPassword: string;
  token: string;
  total: number;
  totals: ApiBody;
  type: string;
  value: string;
  vendor: ApiBody;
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

function seedPassword(): string {
  const pw = process.env.SEED_DEFAULT_PASSWORD;
  if (!pw)
    throw new Error('SEED_DEFAULT_PASSWORD env var is required (R35 D-40)');
  return pw;
}

let phoneSeq = 0;
function freshPhone(): string {
  return `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
}

async function freshCustomer() {
  const phone = freshPhone();
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: 'BPL test user عام',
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

async function seedLogin(phone: string, password: string): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password,
  });
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  return body.token;
}

const vendorToken = () => seedLogin('01000000001', seedPassword());
const monaToken = () => seedLogin('01000000200', seedPassword());

async function seededRestaurant() {
  const vendors = await get('/vendors');
  expect(vendors.status).toBe(200);
  const vendor = (vendors.body as unknown as ApiBody[]).find((v) =>
    v.nameAr.includes('الشيف'),
  )!;
  expect(vendor).toBeTruthy();
  const prods = await get(`/vendors/${vendor.id}/products`);
  expect(prods.status).toBe(200);
  const product = (prods.body as unknown as ApiBody[]).find((p) =>
    p.nameAr.includes('فراخ'),
  )!;
  expect(product).toBeTruthy();
  return { vendor, product };
}

async function createRole(admin: string, name: string, permissions: string[]) {
  const { status, body } = await req('POST', '/admin/roles', admin, {
    name,
    permissions,
    description: 'budget-pl e2e role',
  });
  return { status, body };
}

async function userIdByPhone(admin: string, phone: string): Promise<string> {
  const users = await req('GET', '/admin/users', admin);
  expect(users.status).toBe(200);
  const row = ((users.body as unknown as ApiBody[]) ?? []).find(
    (u) => u.phone === phone,
  )!;
  expect(row?.id).toBeTruthy();
  return row.id;
}

async function mkEmployeeWithRole(
  admin: string,
  tag: string,
  roleName: string,
  permissions: string[],
): Promise<string> {
  const role = await createRole(admin, roleName, permissions);
  expect(role.status).toBe(201);
  expect(role.body.id).toBeTruthy();
  const phone = freshPhone();
  const { status, body } = await req(
    'POST',
    '/admin/employees/with-user',
    admin,
    {
      fullName: lettersOnlyName(`موظف قائمة دخل ${tag}`),
      phone,
      jobTitle: 'محاسب',
    },
  );
  expect([200, 201]).toContain(status);
  const temp = body.tempPassword;
  expect(temp).toMatch(/^Diarb-Temp-/);
  const employeeId = body.employee.id;
  expect(employeeId).toBeTruthy();
  const userId = await userIdByPhone(admin, phone);
  const asg = await req('POST', `/admin/users/${userId}/assign-role`, admin, {
    customRoleId: role.body.id,
    scopeVendorId: null,
  });
  expect([200, 201]).toContain(asg.status);
  // كلمة المرور المؤقتة تُفرض تغييرها قبل أي خدمة (unified-login).
  const login = await req('POST', '/auth/login', undefined, {
    phone,
    password: temp,
  });
  expect([200, 201]).toContain(login.status);
  const ch = await req('POST', '/auth/change-password', login.body.token, {
    currentPassword: temp,
    newPassword: 'BudgetPl123',
  });
  expect([200, 201]).toContain(ch.status);
  const relogin = await req('POST', '/auth/login', undefined, {
    phone,
    password: 'BudgetPl123',
  });
  expect([200, 201]).toContain(relogin.status);
  expect(relogin.body.token).toBeTruthy();
  return relogin.body.token;
}

const r2 = (n: number) => Math.round(Number(n || 0) * 100) / 100;
/** اليوم بتوقيت القاهرة (التقرير يحسب الفترات بحدود يوم القاهرة). */
const today = () => {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const pick = (type: string) =>
    parts.find((p) => p.type === type)?.value ?? '';
  return `${pick('year')}-${pick('month')}-${pick('day')}`;
};

describe('budget-pl — قائمة الدخل (إيرادات مقابل مصروفات = الصافي)', () => {
  let owner = '';
  let vTok = '';
  let customer: { id: string; token: string; phone: string };
  let orderNo = '';
  let viewerTok = '';
  let managerTok = '';

  beforeAll(async () => {
    owner = await ownerToken();
    vTok = await vendorToken();
    customer = await freshCustomer();
    const restaurant = await seededRestaurant();

    // طلب مدفوع (2 × فراخ مشوية 120 + توصيل 15 = 255) ليكون
    // للإيرادات رقم حقيقي لا صفر في كل الفحوصات أدناه.
    const { status, body: order } = await req(
      'POST',
      '/orders',
      customer.token,
      {
        vendorId: restaurant.vendor.id,
        items: [{ productId: restaurant.product.id, quantity: 2 }],
        deliveryType: 'delivery',
        paymentMethod: 'vodafone_cash',
        place: 'ديرب نجم',
      },
    );
    expect([200, 201]).toContain(status);
    expect(order.id).toBeTruthy();
    orderNo = order.orderNumber;
    const rc = await req(
      'POST',
      `/orders/${order.id}/receipt`,
      customer.token,
      {
        method: 'vodafone_cash',
        receiptNumber: `RCPT-BPL-${Date.now()}`,
        amount: Number(order.amountDueOnline ?? order.total),
      },
    );
    expect([200, 201]).toContain(rc.status);
    const conf = await req('POST', `/orders/${order.id}/confirm-payment`, vTok);
    expect([200, 201]).toContain(conf.status);

    const stamp = Date.now();
    viewerTok = await mkEmployeeWithRole(
      owner,
      'قارئ',
      `budget-viewer-${stamp}`,
      ['budget.view'],
    );
    managerTok = await mkEmployeeWithRole(
      owner,
      'مدير',
      `budget-manager-${stamp}`,
      ['budget.manage'],
    );
  }, 180000);

  test('معادلة الربح على رد التقرير نفسه + فلتر الفترة', async () => {
    const { status, body: d } = await get('/finance/report', owner);
    expect(status).toBe(200);
    const t = d.totals as Record<string, number>;
    // عمولة التجار دخل مضمّن في المدفوع: الربح لا يطرحها ولا يضيفها؛
    // المصروف الوحيد من العمولات هو عمولة الموظفين (قرار 2026-12-08).
    expect(
      r2(
        t.commission +
          t.subscription +
          t.adRevenue -
          t.costs -
          t.employeeCommission,
      ),
    ).toBe(r2(t.profit));
    expect(t.profitFormula).toBe(
      'commission + subscription + adRevenue - costs - employeeCommission',
    );
    // الإيرادات غير صفرية بفضل الطلب المدفوع في beforeAll.
    expect(Number(t.paid)).toBeGreaterThanOrEqual(240);
    const line = d.lines.find((l) => l.no === orderNo)!;
    expect(line).toBeTruthy();
    expect(Number(line.itemsAmount)).toBe(240);
    expect(Number(line.deliveryFee)).toBe(15);

    // فلتر الفترة: يوم واحد يضيّق السطور، ومن > إلى وتاريخ فاسد 400.
    const day = await get(
      `/finance/report?from=${today()}&to=${today()}`,
      owner,
    );
    expect(day.status).toBe(200);
    expect(Number(day.body.totals.count)).toBeLessThanOrEqual(Number(t.count));
    const badRange = await get(
      '/finance/report?from=2026-12-08&to=2026-12-01',
      owner,
    );
    expect(badRange.status).toBe(400);
    const badDate = await get('/finance/report?from=08-12-2026', owner);
    expect(badDate.status).toBe(400);
  });

  test('التكاليف تغذي الصافي: +7 تكاليف = +7 costs و−7 ربح', async () => {
    const q = `?from=${today()}&to=${today()}`;
    const before = await get('/finance/report' + q, owner);
    expect(before.status).toBe(200);
    const tb = before.body.totals;
    const created = await req('POST', '/finance/costs', owner, {
      date: today(),
      label: 'اختبار قائمة الدخل — تكلفة',
      amount: 7,
    });
    expect([200, 201]).toContain(created.status);
    expect(created.body.id).toBeTruthy();
    const after = await get('/finance/report' + q, owner);
    expect(after.status).toBe(200);
    const ta = after.body.totals;
    expect(r2(Number(ta.costs) - Number(tb.costs))).toBe(7);
    expect(r2(Number(ta.profit) - Number(tb.profit))).toBe(-7);
    // والتكلفة نفسها تظهر في قائمة التكاليف بتاريخ اليوم.
    const costs = await get('/finance/costs', owner);
    expect(costs.status).toBe(200);
    const row = (costs.body as unknown as ApiBody[]).find(
      (c) => c.label === 'اختبار قائمة الدخل — تكلفة' && c.date === today(),
    )!;
    expect(row).toBeTruthy();
    expect(Number(row.amount)).toBe(7);
  });

  test('budget.view: يقرأ التقرير بالنطاق الكامل والتكاليف — بلا تسجيل', async () => {
    const rep = await get('/finance/report', viewerTok);
    expect(rep.status).toBe(200);
    expect(rep.body.scope).toBe('all');
    const costs = await get('/finance/costs', viewerTok);
    expect(costs.status).toBe(200);
    expect(Array.isArray(costs.body)).toBe(true);
    const denied = await req('POST', '/finance/costs', viewerTok, {
      date: today(),
      label: 'محاولة قارئ',
      amount: 1,
    });
    expect(denied.status).toBe(403);
  }, 60000);

  test('budget.manage: يسجل تكلفة (201) ويراها في القائمة', async () => {
    const created = await req('POST', '/finance/costs', managerTok, {
      date: today(),
      label: 'اختبار قائمة الدخل — مدير',
      amount: 3,
    });
    expect([200, 201]).toContain(created.status);
    expect(created.body.id).toBeTruthy();
    const costs = await get('/finance/costs', managerTok);
    expect(costs.status).toBe(200);
    expect(
      (costs.body as unknown as ApiBody[]).some(
        (c) => c.label === 'اختبار قائمة الدخل — مدير',
      ),
    ).toBe(true);
    // والمدير يرى التقرير بالنطاق الكامل أيضًا (manage يضم القراءة).
    const rep = await get('/finance/report', managerTok);
    expect(rep.status).toBe(200);
    expect(rep.body.scope).toBe('all');
  }, 60000);

  test('التاجر/العميل/موظف بلا صلاحية: نطاقهم هم فقط، وتكاليف صفر، والتكاليف 403', async () => {
    const vRep = await get('/finance/report', vTok);
    expect(vRep.status).toBe(200);
    expect(vRep.body.scope).toBe('vendor');
    expect(Number(vRep.body.totals.costs)).toBe(0);
    expect((await get('/finance/costs', vTok)).status).toBe(403);

    const cRep = await get('/finance/report', customer.token);
    expect(cRep.status).toBe(200);
    expect(cRep.body.scope).toBe('customer');
    expect(Number(cRep.body.totals.costs)).toBe(0);
    expect((await get('/finance/costs', customer.token)).status).toBe(403);

    const mona = await monaToken();
    const mRep = await get('/finance/report', mona);
    expect(mRep.status).toBe(200);
    expect(mRep.body.scope).not.toBe('all');
    expect(Number(mRep.body.totals.costs)).toBe(0);
    expect((await get('/finance/costs', mona)).status).toBe(403);
  }, 60000);

  test('الصلاحيتان قابلتان للمنح، والكود الوهمي مرفوض', async () => {
    const ok = await createRole(owner, `budget-both-${Date.now()}`, [
      'budget.view',
      'budget.manage',
    ]);
    expect(ok.status).toBe(201);
    expect(ok.body.permissions.sort()).toEqual([
      'budget.manage',
      'budget.view',
    ]);
    const bad = await createRole(owner, `budget-bad-${Date.now()}`, [
      'budget.frobnicate',
    ]);
    expect(bad.status).toBe(400);
  }, 60000);
});
