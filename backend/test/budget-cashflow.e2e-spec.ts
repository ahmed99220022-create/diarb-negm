// التدفق النقدي — شريحة 4 من 8 (منسق ميزانية الشركة، 2026-12-08).
//
// Real HTTP against $API_BASE (default http://localhost:3000).
// The local API must be running with a seeded DB (SEED=true), exactly
// like fix-r2-finance.e2e-spec.ts.
//
// ما يثبته هذا الملف (الخادم — أما إخفاء التبويب في الواجهة عن
// التاجر/العميل فتغيير واجهة يتحقق منه فحص Node
// budget-cashflow-frontend-check.js، لا من هنا):
//  1. السلسلة اليومية: صف لكل يوم في الشهر الحالي (افتراضيًا)، داخل/
//     خارج من الدفتر، والصافي = داخل − خارج؛ الإجماليات = مجموع
//     السلسلة (لا حساب جديد).
//  2. السلسلة الأسبوعية: مجموعها يطابق الإجماليات، وweekStart اثنين.
//  3. النطاق: يوم واحد يعطي صفًا واحدًا؛ من > إلى وتاريخ فاسد 400.
//  4. المتوقع: اشتراكات مستحقة/قرب استحقاقها (endsAt + سعر الباقة)،
//     والمصروفات المتوقعة 0 مع فجوات موثقة (بواقي التقسيط
//     والمصروفات المتكررة) — لا رقم مخترع.
//  5. budget.view: موظف يقرأ التدفق النقدي والتكاليف، لكن
//     POST /finance/costs يرفضه بـ 403 (قراءة فقط).
//  6. budget.manage: موظف يسجل تكلفة (201).
//  7. التاجر/العميل/موظف بلا صلاحية: GET /finance/cashflow يرفضهم
//     بـ 403 — القسم مخفي عنهم في الواجهة والخادم معًا.
//  8. الصلاحيتان قابلتان للمنح: إنشاء دور بهما 201، وكود وهمي
//     budget.frobnicate يرفض بـ 400 (فجوة GRANTABLE_DOMAINS).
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
  amountMonthly: number;
  code: string;
  date: string;
  dueDate: string;
  employee: ApiBody;
  endsAt: string;
  forecast: ApiBody;
  gaps: string[];
  horizonDays: number;
  id: string;
  in: number | ApiBody[];
  inTotal: number;
  length: number;
  nameAr: string;
  net: number;
  out: number | ApiBody[];
  outTotal: number;
  permissions: string[];
  phone: string;
  product: ApiBody;
  series: ApiBody[];
  status: string;
  tempPassword: string;
  to: string;
  token: string;
  total: number;
  totals: ApiBody;
  type: string;
  value: string;
  vendor: ApiBody;
  vendorId: string;
  weekStart: string;
  weekly: ApiBody[];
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
    fullName: 'BCF test user عام',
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
    description: 'budget-cashflow e2e role',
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
      fullName: lettersOnlyName(`موظف تدفق نقدي ${tag}`),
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
  const login = await req('POST', '/auth/login', undefined, {
    phone,
    password: temp,
  });
  expect([200, 201]).toContain(login.status);
  const ch = await req('POST', '/auth/change-password', login.body.token, {
    currentPassword: temp,
    newPassword: 'BudgetCf123',
  });
  expect([200, 201]).toContain(ch.status);
  const relogin = await req('POST', '/auth/login', undefined, {
    phone,
    password: 'BudgetCf123',
  });
  expect([200, 201]).toContain(relogin.status);
  expect(relogin.body.token).toBeTruthy();
  return relogin.body.token;
}

const r2 = (n: number) => Math.round(Number(n || 0) * 100) / 100;
/** اليوم بتوقيت القاهرة. */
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
const addDays = (d: string, n: number) => {
  const dt = new Date(d + 'T00:00:00Z');
  dt.setUTCDate(dt.getUTCDate() + n);
  return dt.toISOString().slice(0, 10);
};
const sum = (rows: ApiBody[], k: string) =>
  r2((rows || []).reduce((s, r) => s + Number(r[k] || 0), 0));

describe('budget-cashflow — التدفق النقدي (داخل مقابل خارج + المتوقع)', () => {
  let owner = '';
  let vTok = '';
  let customer: { id: string; token: string; phone: string };
  let restaurant: { vendor: ApiBody; product: ApiBody };
  let viewerTok = '';
  let managerTok = '';
  let plainTok = '';

  beforeAll(async () => {
    owner = await ownerToken();
    vTok = await vendorToken();
    customer = await freshCustomer();
    restaurant = await seededRestaurant();

    // طلب مدفوع (2 × فراخ مشوية 120) ليكون للداخل رقم حقيقي اليوم.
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
    const rc = await req(
      'POST',
      `/orders/${order.id}/receipt`,
      customer.token,
      {
        method: 'vodafone_cash',
        receiptNumber: `RCPT-BCF-${Date.now()}`,
        amount: Number(order.amountDueOnline ?? order.total),
      },
    );
    expect([200, 201]).toContain(rc.status);
    const conf = await req('POST', `/orders/${order.id}/confirm-payment`, vTok);
    expect([200, 201]).toContain(conf.status);

    // تكلفة 7 جنيه اليوم ليكون للخارج رقم حقيقي اليوم.
    const cost = await req('POST', '/finance/costs', owner, {
      date: today(),
      label: 'اختبار التدفق النقدي — تكلفة',
      amount: 7,
    });
    expect([200, 201]).toContain(cost.status);

    const stamp = Date.now();
    viewerTok = await mkEmployeeWithRole(
      owner,
      'قارئ',
      `budget-cf-viewer-${stamp}`,
      ['budget.view'],
    );
    managerTok = await mkEmployeeWithRole(
      owner,
      'مدير',
      `budget-cf-manager-${stamp}`,
      ['budget.manage'],
    );
    plainTok = await mkEmployeeWithRole(
      owner,
      'بلا صلاحية',
      `budget-cf-plain-${stamp}`,
      ['orders.view'],
    );
  }, 180000);

  test('السلسلة اليومية: الشهر الحالي افتراضيًا، والإجماليات = مجموع السلسلة', async () => {
    const { status, body: d } = await get('/finance/cashflow', owner);
    expect(status).toBe(200);
    const t = today();
    expect(d.from).toBe(t.slice(0, 8) + '01');
    expect(d.to).toBe(t);
    const series = d.series;
    // صف لكل يوم من أول الشهر إلى اليوم.
    const days = Number(t.slice(8, 10));
    expect(series.length).toBe(days);
    expect(series[0].date).toBe(t.slice(0, 8) + '01');
    expect(series[series.length - 1].date).toBe(t);
    // الصافي = داخل − خارج في كل صف، والإجماليات = مجموع السلسلة.
    for (const row of series) {
      expect(r2(Number(row.in) - Number(row.out))).toBe(r2(Number(row.net)));
    }
    const totals = d.totals;
    expect(r2(Number(totals.in))).toBe(sum(series, 'in'));
    expect(r2(Number(totals.out))).toBe(sum(series, 'out'));
    expect(r2(Number(totals.net))).toBe(
      r2(Number(totals.in) - Number(totals.out)),
    );
    // اليوم: داخل ≥ 240 (الطلب المدفوع) وخارج ≥ 7 (التكلفة).
    const todayRow = series.find((r) => r.date === t)!;
    expect(todayRow).toBeTruthy();
    expect(Number(todayRow.in)).toBeGreaterThanOrEqual(240);
    expect(Number(todayRow.out)).toBeGreaterThanOrEqual(7);
  });

  test('السلسلة الأسبوعية: مجموعها يطابق الإجماليات، وweekStart اثنين', async () => {
    const { status, body: d } = await get('/finance/cashflow', owner);
    expect(status).toBe(200);
    const weekly = d.weekly;
    expect(weekly.length).toBeGreaterThan(0);
    expect(sum(weekly, 'in')).toBe(r2(Number(d.totals.in)));
    expect(sum(weekly, 'out')).toBe(r2(Number(d.totals.out)));
    for (const w of weekly) {
      expect(new Date(w.weekStart + 'T00:00:00Z').getUTCDay()).toBe(1);
      expect(r2(Number(w.in) - Number(w.out))).toBe(r2(Number(w.net)));
    }
  });

  test('النطاق: يوم واحد يعطي صفًا واحدًا؛ من > إلى وتاريخ فاسد 400', async () => {
    const t = today();
    const day = await get(`/finance/cashflow?from=${t}&to=${t}`, owner);
    expect(day.status).toBe(200);
    expect(day.body.series.length).toBe(1);
    expect(day.body.series[0].date).toBe(t);
    expect(Number(day.body.series[0].in)).toBeGreaterThanOrEqual(240);
    const badRange = await get(
      '/finance/cashflow?from=2026-12-08&to=2026-12-01',
      owner,
    );
    expect(badRange.status).toBe(400);
    const badDate = await get('/finance/cashflow?from=08-12-2026', owner);
    expect(badDate.status).toBe(400);
  });

  test('المتوقع: اشتراكات مستحقة خلال 30 يومًا + فجوات موثقة، بلا مصروفات مخترعة', async () => {
    const { status, body: d } = await get('/finance/cashflow', owner);
    expect(status).toBe(200);
    const f = d.forecast;
    expect(f.horizonDays).toBe(30);
    expect(r2(Number(f.inTotal))).toBe(sum(f.in as ApiBody[], 'amount'));
    expect(Number(f.outTotal)).toBe(0);
    expect((f.out as ApiBody[]).length).toBe(0);
    expect(r2(Number(f.net))).toBe(r2(Number(f.inTotal)));
    const t = today();
    const horizonEnd = addDays(t, 30);
    for (const row of f.in as ApiBody[]) {
      expect(Number(row.amount)).toBeGreaterThan(0);
      // الاستحقاق داخل الأفق (اليوم + 30 يومًا)؛ المستحق قبل اليوم
      // overdue، وإلا dueSoon — بلا تاريخ خارج الأفق.
      expect(row.dueDate <= horizonEnd).toBe(true);
      expect(['overdue', 'dueSoon']).toContain(row.status);
      if (row.dueDate < t) expect(row.status).toBe('overdue');
      else expect(row.status).toBe('dueSoon');
    }
    // اشتراك المطعم المزروع: endsAt نهاية الشهر الحالي، فيظهر في المتوقع.
    const sub = await get(
      `/subscriptions/vendor/${restaurant.vendor.id}`,
      owner,
    );
    expect(sub.status).toBe(200);
    const endsAt = sub.body.endsAt;
    expect(endsAt).toBeTruthy();
    const row = (f.in as ApiBody[]).find(
      (r: ApiBody) => r.vendorId === restaurant.vendor.id,
    )!;
    expect(row).toBeTruthy();
    expect(row.dueDate).toBe(endsAt);
    expect(Number(row.amount)).toBe(Number(sub.body.amountMonthly));
    // الفجوات موثقة نصًا: بواقي التقسيط + المصروفات المتكررة.
    const gaps = f.gaps.join(' ');
    expect(gaps).toMatch(/بواقي الدفعات المقسطة/);
    expect(gaps).toMatch(/المصروفات المتكررة/);
  });

  test('budget.view: يقرأ التدفق النقدي والتكاليف — بلا تسجيل', async () => {
    const cf = await get('/finance/cashflow', viewerTok);
    expect(cf.status).toBe(200);
    expect(cf.body.series.length).toBeGreaterThan(0);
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

  test('budget.manage: يسجل تكلفة (201)', async () => {
    const created = await req('POST', '/finance/costs', managerTok, {
      date: today(),
      label: 'اختبار التدفق النقدي — مدير',
      amount: 3,
    });
    expect([200, 201]).toContain(created.status);
    expect(created.body.id).toBeTruthy();
    const cf = await get('/finance/cashflow', managerTok);
    expect(cf.status).toBe(200);
  }, 60000);

  test('التاجر/العميل/موظف بلا صلاحية: cashflow يرفضهم بـ 403', async () => {
    expect((await get('/finance/cashflow', vTok)).status).toBe(403);
    expect((await get('/finance/cashflow', customer.token)).status).toBe(403);
    expect((await get('/finance/cashflow', plainTok)).status).toBe(403);
    expect((await get('/finance/costs', vTok)).status).toBe(403);
  }, 60000);

  test('الصلاحيتان قابلتان للمنح، والكود الوهمي يرفض', async () => {
    const stamp = Date.now();
    const ok = await createRole(owner, `budget-cf-both-${stamp}`, [
      'budget.view',
      'budget.manage',
    ]);
    expect(ok.status).toBe(201);
    expect(ok.body.permissions.sort()).toEqual([
      'budget.manage',
      'budget.view',
    ]);
    const bad = await createRole(owner, `budget-cf-bad-${stamp}`, [
      'budget.frobnicate',
    ]);
    expect(bad.status).toBe(400);
  }, 60000);
});
