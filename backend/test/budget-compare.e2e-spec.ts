// مقارنة الفترات — شريحة 2 من 8 (منسق ميزانية الشركة، 2026-12-08).
//
// Real HTTP against $API_BASE (default http://localhost:3000).
// The local API must be running with a seeded DB (SEED=true), exactly
// like fix-r2-finance.e2e-spec.ts.
//
// ما يثبته هذا الملف (الخادم — أما إخفاء التبويب في الواجهة عن
// التاجر/العميل فتغيير واجهة يتحقق منه node --check للكتل الـ 39 +
// فحص المتصفح، لا من هنا):
//  1. حساب المقارنة: /finance/compare يعيد totals الفترة الحالية
//     والسابقة مطابقةً لـ /finance/report للمديين نفسهما، والفرق
//     والنسبة لكل بند (إيرادات/مصروفات/صافي) معاد حسابهما هنا، وفرق
//     الصافي = فرق الإيرادات − فرق المصروفات، ومعادلة الربح الثابتة
//     صامدة في الفترتين.
//  2. الفترة السابقة التلقائية: بلا بارامترات ← الحالية الشهر الحالي
//     (من أوله إلى اليوم بتوقيت القاهرة) والسابقة ما يعادلها طولًا؛
//     وبمدى صريح ← السابقة تنتهي قبل بدايته بنفس عدد الأيام.
//  3. تكاليف مضبوطة: تكلفة في كل فترة تحرك totals.costs والصافي
//     بالمبلغ نفسه تمامًا (قبل/بعد).
//  4. bySection: مجموع counts وgross في bySection يساوي totals في
//     الفترتين، وصفوف المقارنة حسب القسم تطابق صفوف bySection.
//  5. تحقق المدخلات: من > إلى وتاريخ فاسد وطرف واحد فقط ← 400.
//  6. النطاق: budget.view وbudget.manage يريان المقارنة بالنطاق
//     الكامل (scope all)؛ التاجر/العميل/موظف بلا صلاحية ← 403 على
//     /finance/compare.
//  7. الصلاحيتان قابلتان للمنح: إنشاء دور بهما 201، وكود وهمي
//     budget.frobnicate يرفض بـ 400 (فجوة GRANTABLE_DOMAINS).
import { lettersOnlyName } from './letters-name';
interface ApiBody {
  amountDueOnline: unknown;
  bySection: ApiBodyBySection;
  code: unknown;
  compare: ApiBodyCompare;
  current: ApiBodyCurrent;
  employee: ApiBodyEmployee;
  id: string;
  permissions: string[];
  previous: ApiBodyCurrent;
  scope: string;
  sections: ApiBodySections;
  tempPassword: string;
  token: string;
  total: unknown;
  totals: ApiBodyTotals;
  [key: string]: unknown;
}
interface ApiBodyItem {
  id: string;
  nameAr: string;
  phone: string;
}
type ApiBodyBySection = ApiBodyBySectionItem[];
interface ApiBodyCompare {
  adRevenue: ApiBodyCompareAdRevenue;
  commission: ApiBodyCompareAdRevenue;
  costs: ApiBodyCompareAdRevenue;
  employeeCommission: ApiBodyCompareAdRevenue;
  expensesTotal: ApiBodyCompareExpensesTotal;
  formula: string;
  matchesServerProfit: boolean;
  net: ApiBodyCompareNet;
  paid: ApiBodyCompareAdRevenue;
  refunded: ApiBodyCompareAdRevenue;
  revenueTotal: ApiBodyCompareRevenueTotal;
  subscription: ApiBodyCompareAdRevenue;
}
interface ApiBodyCurrent {
  bySection: ApiBodyBySection;
  from: string;
  to: string;
  totals: ApiBodyTotals;
}
interface ApiBodyEmployee {
  id: string;
}
type ApiBodySections = ApiBodySectionsItem[];
interface ApiBodyTotals {
  adRevenue: number;
  commission: number;
  costs: number;
  count: number;
  employeeCommission: number;
  gross: number;
  paid: number;
  profit: number;
  profitFormula: string;
  refunded: number;
  subscription: number;
}
interface ApiBodyBySectionItem {
  count: number;
  gross: number;
  id: unknown;
}
interface ApiBodyCompareAdRevenue {
  current: number;
  diff: number;
  pct: number;
  previous: number;
}
interface ApiBodyCompareExpensesTotal {
  current: number;
  diff: unknown;
}
interface ApiBodyCompareNet {
  current: number;
  diff: number;
  previous: number;
}
interface ApiBodyCompareRevenueTotal {
  current: number;
  diff: unknown;
}
interface ApiBodySectionsItem {
  gross: ApiBodySectionsItemGross;
  id: unknown;
}
interface ApiBodySectionsItemGross {
  current: number;
  diff: number;
  previous: number;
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
    fullName: 'BCMP test user عام',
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
  const vendor = asArray(vendors.body).find((v) => v.nameAr.includes('الشيف'))!;
  expect(vendor).toBeTruthy();
  const prods = await get(`/vendors/${vendor.id}/products`);
  expect(prods.status).toBe(200);
  const product = asArray(prods.body).find((p) => p.nameAr.includes('فراخ'))!;
  expect(product).toBeTruthy();
  return { vendor, product };
}

async function createRole(admin: string, name: string, permissions: string[]) {
  const { status, body } = await req('POST', '/admin/roles', admin, {
    name,
    permissions,
    description: 'budget-compare e2e role',
  });
  return { status, body };
}

async function userIdByPhone(admin: string, phone: string): Promise<string> {
  const users = await req('GET', '/admin/users', admin);
  expect(users.status).toBe(200);
  const row = (asArray(users.body) ?? []).find((u) => u.phone === phone);
  expect(row?.id).toBeTruthy();
  return row!.id;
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
      fullName: lettersOnlyName(`موظف مقارنة فترات ${tag}`),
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
    newPassword: 'BudgetCmp123',
  });
  expect([200, 201]).toContain(ch.status);
  const relogin = await req('POST', '/auth/login', undefined, {
    phone,
    password: 'BudgetCmp123',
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
/** الفترة السابقة المساوية في الطول — مرآة previousRange في
 *  backend/src/finance/budget-compare.ts (للمطابقة في الاختبار). */
function prevRange(from: string, to: string): { from: string; to: string } {
  const pd = (s: string) => {
    const p = s.split('-');
    return Date.UTC(+p[0], +p[1] - 1, +p[2]);
  };
  const fd = (ms: number) => {
    const d = new Date(ms);
    const z = (n: number) => String(n).padStart(2, '0');
    return `${d.getUTCFullYear()}-${z(d.getUTCMonth() + 1)}-${z(d.getUTCDate())}`;
  };
  const len = Math.round((pd(to) - pd(from)) / 86400000) + 1;
  const prevTo = pd(from) - 86400000;
  return { from: fd(prevTo - (len - 1) * 86400000), to: fd(prevTo) };
}
const pct = (cur: number, prev: number): number | null =>
  prev === 0 ? null : r2(((cur - prev) / Math.abs(prev)) * 100);

describe('budget-compare — مقارنة الفترات (حالية مقابل سابقة مساوية في الطول)', () => {
  let owner = '';
  let vTok = '';
  let customer: { id: string; token: string; phone: string };
  let viewerTok = '';
  let managerTok = '';

  // مدى ثابت بعيد عن الشهر الحالي: الحالية نوفمبر 2026 (30 يومًا)
  // والسابقة التلقائية 2026-10-02..2026-10-31.
  const CUR = { from: '2026-11-01', to: '2026-11-30' };
  const PREV = prevRange(CUR.from, CUR.to);

  beforeAll(async () => {
    owner = await ownerToken();
    vTok = await vendorToken();
    customer = await freshCustomer();
    const restaurant = await seededRestaurant();

    // طلب مدفوع (2 × فراخ مشوية 120 + توصيل 15 = 255) في الشهر
    // الحالي ليكون للإيرادات رقم حقيقي لا صفر في فحص الافتراضي.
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
        receiptNumber: `RCPT-BCMP-${Date.now()}`,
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
      `budget-compare-viewer-${stamp}`,
      ['budget.view'],
    );
    managerTok = await mkEmployeeWithRole(
      owner,
      'مدير',
      `budget-compare-manager-${stamp}`,
      ['budget.manage'],
    );
  }, 180000);

  test('حساب المقارنة يطابق تقريري الفترتين بندًا بندًا + معادلة الربح', async () => {
    const curRep = await get(
      `/finance/report?from=${CUR.from}&to=${CUR.to}`,
      owner,
    );
    expect(curRep.status).toBe(200);
    const prevRep = await get(
      `/finance/report?from=${PREV.from}&to=${PREV.to}`,
      owner,
    );
    expect(prevRep.status).toBe(200);
    const { status, body: d } = await get(
      `/finance/compare?from=${CUR.from}&to=${CUR.to}`,
      owner,
    );
    expect(status).toBe(200);
    expect(d.current).toEqual({
      from: CUR.from,
      to: CUR.to,
      totals: curRep.body.totals,
      bySection: curRep.body.bySection,
    });
    expect(d.previous).toEqual({
      from: PREV.from,
      to: PREV.to,
      totals: prevRep.body.totals,
      bySection: prevRep.body.bySection,
    });
    expect(d.scope).toBe('all');

    const ct = curRep.body.totals;
    const pt = prevRep.body.totals;
    // معادلة الربح الثابتة صامدة في الفترتين على رد التقرير نفسه:
    // عمولة التجار شريحة معلوماتية من المدفوع (لا تُطرح)، والمصروف
    // الوحيد من العمولات هو عمولة الموظفين (قرار 2026-12-08).
    for (const t of [ct, pt]) {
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
    }
    const c = d.compare;
    // كل بند: الحالي والسابق والفرق والنسبة معاد حسابها هنا.
    for (const key of [
      'paid',
      'subscription',
      'adRevenue',
      'commission',
      'employeeCommission',
      'refunded',
      'costs',
    ] as const) {
      expect(c[key].current).toBe(r2(ct[key]));
      expect(c[key].previous).toBe(r2(pt[key]));
      expect(c[key].diff).toBe(r2(ct[key] - pt[key]));
      expect(c[key].pct).toBe(pct(ct[key], pt[key]));
    }
    expect(c.revenueTotal.current).toBe(
      r2(ct.commission + ct.subscription + ct.adRevenue),
    );
    expect(c.expensesTotal.current).toBe(r2(ct.employeeCommission + ct.costs));
    expect(c.net.current).toBe(r2(ct.profit));
    expect(c.net.previous).toBe(r2(pt.profit));
    expect(c.net.diff).toBe(r2(ct.profit - pt.profit));
    expect(c.net.diff).toBe(
      Number(c.revenueTotal.diff) - Number(c.expensesTotal.diff),
    );
    expect(c.matchesServerProfit).toBe(true);
    expect(c.formula).toBe(
      'commission + subscription + adRevenue - costs - employeeCommission',
    );
  });

  test('الافتراضي بلا بارامترات: الحالية الشهر الحالي والسابقة ما يعادلها', async () => {
    const t = today();
    const cur = { from: `${t.slice(0, 8)}01`, to: t };
    const prev = prevRange(cur.from, cur.to);
    const { status, body: d } = await get('/finance/compare', owner);
    expect(status).toBe(200);
    expect(d.current.from).toBe(cur.from);
    expect(d.current.to).toBe(cur.to);
    expect(d.previous.from).toBe(prev.from);
    expect(d.previous.to).toBe(prev.to);
    // الطلب المدفوع في beforeAll داخل الشهر الحالي: إيراد حقيقي.
    expect(Number(d.compare.paid.current)).toBeGreaterThanOrEqual(240);
  });

  test('تكاليف مضبوطة: +100 في الحالية و+40 في السابقة تحركان الصافي تمامًا', async () => {
    const q = `?from=${CUR.from}&to=${CUR.to}`;
    const before = await get('/finance/compare' + q, owner);
    expect(before.status).toBe(200);
    const cb = before.body.compare;
    const stamp = Date.now();
    const c1 = await req('POST', '/finance/costs', owner, {
      date: '2026-11-15',
      label: `اختبار مقارنة فترات — حالية ${stamp}`,
      amount: 100,
    });
    expect([200, 201]).toContain(c1.status);
    const c2 = await req('POST', '/finance/costs', owner, {
      date: '2026-10-15',
      label: `اختبار مقارنة فترات — سابقة ${stamp}`,
      amount: 40,
    });
    expect([200, 201]).toContain(c2.status);
    const after = await get('/finance/compare' + q, owner);
    expect(after.status).toBe(200);
    const ca = after.body.compare;
    expect(r2(ca.costs.current - cb.costs.current)).toBe(100);
    expect(r2(ca.costs.previous - cb.costs.previous)).toBe(40);
    expect(r2(ca.costs.diff - cb.costs.diff)).toBe(60);
    expect(r2(ca.net.current - cb.net.current)).toBe(-100);
    expect(r2(ca.net.previous - cb.net.previous)).toBe(-40);
    expect(r2(ca.net.diff - cb.net.diff)).toBe(-60);
  });

  test('bySection: مجموع الأقسام يساوي الإجماليات، وصفوف المقارنة تطابقها', async () => {
    const { status, body: d } = await get(
      `/finance/compare?from=${CUR.from}&to=${CUR.to}`,
      owner,
    );
    expect(status).toBe(200);
    for (const side of ['current', 'previous'] as const) {
      const rep = d[side];
      expect(Array.isArray(rep.bySection)).toBe(true);
      const countSum = rep.bySection.reduce((s: number, r) => s + r.count, 0);
      const grossSum = r2(
        rep.bySection.reduce((s: number, r) => s + r.gross, 0),
      );
      expect(countSum).toBe(rep.totals.count);
      expect(grossSum).toBe(r2(rep.totals.gross));
      // كل قسم في المقارنة يطابق صفه في bySection (أو صفر إن غاب).
      for (const row of d.sections) {
        const match = rep.bySection.find(
          (r) => (r.id ?? null) === (row.id ?? null),
        )!;
        const gross = match ? match.gross : 0;
        if (side === 'current') expect(row.gross.current).toBe(r2(gross));
        else expect(row.gross.previous).toBe(r2(gross));
      }
    }
    // Σ فروق gross الأقسام = فرق gross الكلي.
    const secDiff = r2(
      d.sections.reduce((s: number, r) => s + r.gross.diff, 0),
    );
    expect(secDiff).toBe(r2(d.current.totals.gross - d.previous.totals.gross));
  });

  test('تحقق المدخلات: من > إلى وتاريخ فاسد وطرف واحد فقط ← 400', async () => {
    expect(
      (await get('/finance/compare?from=2026-12-08&to=2026-12-01', owner))
        .status,
    ).toBe(400);
    expect((await get('/finance/compare?from=08-12-2026', owner)).status).toBe(
      400,
    );
    expect((await get('/finance/compare?from=2026-12-01', owner)).status).toBe(
      400,
    );
    expect((await get('/finance/compare?to=2026-12-01', owner)).status).toBe(
      400,
    );
  });

  test('budget.view وbudget.manage: يريان المقارنة بالنطاق الكامل', async () => {
    for (const tok of [viewerTok, managerTok]) {
      const { status, body: d } = await get(
        `/finance/compare?from=${CUR.from}&to=${CUR.to}`,
        tok,
      );
      expect(status).toBe(200);
      expect(d.scope).toBe('all');
      expect(d.compare).toBeTruthy();
      expect(Array.isArray(d.sections)).toBe(true);
    }
  }, 60000);

  test('التاجر/العميل/موظف بلا صلاحية: 403 على /finance/compare', async () => {
    expect(
      (await get(`/finance/compare?from=${CUR.from}&to=${CUR.to}`, vTok))
        .status,
    ).toBe(403);
    expect(
      (
        await get(
          `/finance/compare?from=${CUR.from}&to=${CUR.to}`,
          customer.token,
        )
      ).status,
    ).toBe(403);
    expect((await get('/finance/compare', vTok)).status).toBe(403);
    expect((await get('/finance/compare', customer.token)).status).toBe(403);
    const mona = await monaToken();
    expect(
      (await get(`/finance/compare?from=${CUR.from}&to=${CUR.to}`, mona))
        .status,
    ).toBe(403);
  }, 60000);

  test('الصلاحيتان قابلتان للمنح، والكود الوهمي مرفوض', async () => {
    const ok = await createRole(owner, `budget-compare-both-${Date.now()}`, [
      'budget.view',
      'budget.manage',
    ]);
    expect(ok.status).toBe(201);
    expect(ok.body.permissions.sort()).toEqual([
      'budget.manage',
      'budget.view',
    ]);
    const bad = await createRole(owner, `budget-compare-bad-${Date.now()}`, [
      'budget.frobnicate',
    ]);
    expect(bad.status).toBe(400);
  }, 60000);
});
