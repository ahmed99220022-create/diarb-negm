// تصدير التقارير — شريحة 3 من 8 (منسق ميزانية الشركة، 2026-12-08).
//
// Real HTTP against $API_BASE (default http://localhost:3000).
// The local API must be running with a seeded DB (SEED=true), exactly
// like fix-r2-finance.e2e-spec.ts.
//
// ما يثبته هذا الملف:
//  1. نقاط CSV الخادم الثلاث (تقرير/دفتر/تكاليف): BOM عربي +
//     أعمدة عربية + أرقام تطابق الردود القانونية JSON نفسها
//     (التقرير: totals كاملة بما فيها الربح؛ الدفتر: كل الصفوف؛
//     التكاليف: مجموع الفترة = totals.costs).
//  2. فلتر الفترة من–إلى يضيّق التصدير، ومن > إلى وتاريخ فاسد
//     وbucket وهمي 400؛ وbucket=sold يصفّي السطور فقط.
//  3. النطاق: المالك/موظف budget.view الكل، والتاجر أنشطته،
//     والعميل طلباته، والموظف بلا الصلاحية نطاقه هو فقط —
//     والتكاليف 403 لغير المالك/الميزانية/المصروفات.
//  4. الصلاحيتان budget.view/expenses.view (وmanage) قابلتان
//     للمنح، والكود الوهمي 400؛ وbudget.manage يسجل تكلفة.
//  5. بلا توكن: الثلاث 401.
import { lettersOnlyName } from './letters-name';
type ApiRow = {
  [key: string]: unknown;
  adRevenue: number;
  amount: number;
  amountDueOnline: number;
  approveBody: ApiRow;
  body: string;
  booking: ApiRow;
  code: string;
  commission: number;
  company: ApiRow;
  contentType: string;
  costs: number;
  count: number;
  courier: ApiRow;
  customer: ApiRow;
  direction: string;
  doctor: ApiRow;
  employee: ApiRow;
  entries: ApiRow[];
  etisalat: string;
  extras: ApiRow[];
  groupOrderIds: string[];
  id: string;
  items: ApiRow[];
  label: string;
  length: number;
  name: string;
  nameAr: string;
  orange: string;
  order: ApiRow;
  orderNumber: string;
  owed: number;
  owner: ApiRow;
  ownerToken: string;
  paid: number;
  patient: ApiRow;
  permissions: string[];
  phone: string;
  product: ApiRow;
  profit: number;
  profitFormula: unknown;
  refunded: number;
  scope: string;
  slug: string;
  status: string;
  storageFailedPaths: string[];
  subscription: number;
  teamMemberships: ApiRow[];
  tempPassword: string;
  text: string;
  token: string;
  total: number;
  totals: ApiRow;
  truncated: boolean;
  type: string;
  user: ApiRow;
  value: number | string;
  vendor: ApiRow;
  vodafone: string;
  walletNames: ApiRow;
  wallets: ApiRow;
  we: string;
};
function asRows(value: unknown): ApiRow[] {
  return Array.isArray(value) ? (value as ApiRow[]) : [];
}
function mustRow<T>(row: T | undefined): T {
  if (!row) throw new Error('expected API row to exist');
  return row;
}

const BASE = process.env.API_BASE || 'http://localhost:3000';

async function get(path: string, token?: string) {
  const res = await fetch(BASE + path, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  const body = (await res.json().catch(() => ({}))) as ApiRow;
  return { status: res.status, body };
}

async function getText(path: string, token?: string) {
  const res = await fetch(BASE + path, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  // البايتات الخام أولًا: response.text() يفك UTF-8 ويشيل BOM
  // التوقيع تلقائيًا، ففحص BOM يجب أن يكون على البايتات لا النص.
  const buf = await res.arrayBuffer();
  const bytes = new Uint8Array(buf);
  const text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(buf);
  return {
    status: res.status,
    text,
    bytes,
    contentType: res.headers.get('content-type') || '',
    disposition: res.headers.get('content-disposition') || '',
  };
}

/** البايتات الثلاث الأولى BOM UTF-8 (EF BB BF). */
function hasBom(r: { bytes: Uint8Array }): boolean {
  return r.bytes[0] === 0xef && r.bytes[1] === 0xbb && r.bytes[2] === 0xbf;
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

async function freshCustomer(): Promise<ApiRow> {
  const phone = freshPhone();
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: 'BEXP test user عام',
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
  return { id: body.id, token: v.body.token, phone } as ApiRow;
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

const vendorToken = () => seedLogin('01000000001', String(seedPassword()));

async function seededRestaurant(): Promise<ApiRow> {
  const vendors = await get('/vendors');
  expect(vendors.status).toBe(200);
  const vendor = mustRow(
    asRows(asRows(vendors.body)).find((v) => v.nameAr.includes('الشيف')),
  );
  expect(vendor).toBeTruthy();
  const prods = await get(`/vendors/${vendor.id}/products`);
  expect(prods.status).toBe(200);
  const product = asRows(asRows(prods.body)).find((p) =>
    p.nameAr.includes('فراخ'),
  );
  expect(product).toBeTruthy();
  return { vendor, product } as ApiRow;
}

async function createRole(admin: string, name: string, permissions: string[]) {
  const { status, body } = await req('POST', '/admin/roles', admin, {
    name,
    permissions,
    description: 'budget-export e2e role',
  });
  return { status, body };
}

async function userIdByPhone(admin: string, phone: string): Promise<string> {
  const users = await req('GET', '/admin/users', admin);
  expect(users.status).toBe(200);
  const row = mustRow(
    (asRows(users.body) ?? []).find((u) => u.phone === phone),
  );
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
      fullName: lettersOnlyName(`موظف تصدير ${tag}`),
      phone,
      jobTitle: 'محاسب',
    },
  );
  expect([200, 201]).toContain(status);
  const temp = body.tempPassword;
  expect(temp).toMatch(/^Diarb-Temp-/);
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
    newPassword: 'BudgetExp123',
  });
  expect([200, 201]).toContain(ch.status);
  const relogin = await req('POST', '/auth/login', undefined, {
    phone,
    password: 'BudgetExp123',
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

/** محلل CSV صغير (BOM + CRLF + اقتباس RFC 4180) — لا اعتماديات. */
function parseCsv(text: string): string[][] {
  const s = text.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let cur: string[] = [],
    field = '',
    inQ = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inQ) {
      if (c === '"') {
        if (s[i + 1] === '"') {
          field += '"';
          i++;
        } else inQ = false;
      } else field += c;
    } else if (c === '"') inQ = true;
    else if (c === ',') {
      cur.push(field);
      field = '';
    } else if (c === '\n') {
      cur.push(field);
      field = '';
      rows.push(cur);
      cur = [];
    } else if (c === '\r') {
      /* CRLF: يُتجاهل، و\n ينهي الصف */
    } else field += c;
  }
  if (field !== '' || cur.length) {
    cur.push(field);
    rows.push(cur);
  }
  return rows;
}
/** صفوف قسم يبدأ بسطر عنوان وحيد حتى أول سطر فارغ بعده. */
function sectionRows(rows: string[][], title: string): string[][] {
  const i = rows.findIndex((r) => r.length === 1 && r[0] === title);
  if (i < 0) return [];
  const out: string[][] = [];
  for (let j = i + 1; j < rows.length; j++) {
    if (rows[j].length === 1 && rows[j][0] === '') break;
    out.push(rows[j]);
  }
  return out;
}
/** خريطة «البند → القيمة» من قسم الإجماليات (يبدأ بصف الترويسة). */
function totalsMap(rows: string[][]): Map<string, string> {
  const i = rows.findIndex((r) => r[0] === 'البند' && r[1] === 'القيمة (ج.م)');
  const out = new Map<string, string>();
  if (i < 0) return out;
  for (let j = i + 1; j < rows.length; j++) {
    if (rows[j].length === 1 && rows[j][0] === '') break;
    if (rows[j].length >= 2) out.set(rows[j][0], rows[j][1]);
  }
  return out;
}

describe('budget-export — تصدير التقارير CSV/PDF', () => {
  let owner = '';
  let vTok = '';
  let customer: ApiRow;
  let restaurant: { vendor: ApiRow; product: ApiRow };
  let orderNo = '';
  let pendingNo = '';
  let viewerTok = '';
  let expensesTok = '';
  let managerTok = '';
  let contentTok = '';
  const stamp = Date.now();

  beforeAll(async () => {
    owner = await ownerToken();
    vTok = await vendorToken();
    customer = await freshCustomer();
    restaurant = await seededRestaurant();

    // --- طلب مدفوع: 2 × فراخ مشوية (120) + رسم توصيل 15 = 255.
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
    const receiptNo = `RCPT-BEXP-${Date.now()}`;
    const rc = await req(
      'POST',
      `/orders/${order.id}/receipt`,
      customer.token,
      {
        method: 'vodafone_cash',
        receiptNumber: receiptNo,
        amount: Number(order.amountDueOnline ?? order.total),
      },
    );
    expect([200, 201]).toContain(rc.status);
    const conf = await req('POST', `/orders/${order.id}/confirm-payment`, vTok);
    expect([200, 201]).toContain(conf.status);

    // --- طلب معلّق (بلا إيصال): يبقى بانتظار تأكيد الدفع — لفلتر المسار.
    const p = await req('POST', '/orders', customer.token, {
      vendorId: restaurant.vendor.id,
      items: [{ productId: restaurant.product.id, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'vodafone_cash',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(p.status);
    pendingNo = p.body.orderNumber;
    expect(pendingNo).toBeTruthy();

    // --- تكاليف: اثنتان اليوم + واحدة قديمة خارج فترة اليوم.
    for (const c of [
      { date: today(), label: 'راتب موظف اختبار تصدير', amount: 100 },
      { date: today(), label: 'إيجار اختبار تصدير', amount: 40 },
      { date: '2026-01-05', label: 'تكلفة قديمة تصدير', amount: 7 },
    ]) {
      const r = await req('POST', '/finance/costs', owner, c);
      expect([200, 201]).toContain(r.status);
    }

    viewerTok = await mkEmployeeWithRole(
      owner,
      'قارئ',
      `bexp-viewer-${stamp}`,
      ['budget.view'],
    );
    expensesTok = await mkEmployeeWithRole(
      owner,
      'مصروفات',
      `bexp-expenses-${stamp}`,
      ['expenses.view'],
    );
    managerTok = await mkEmployeeWithRole(
      owner,
      'مدير',
      `bexp-manager-${stamp}`,
      ['budget.manage'],
    );
    contentTok = await mkEmployeeWithRole(
      owner,
      'محتوى',
      `bexp-content-${stamp}`,
      ['orders.view', 'bookings.view'],
    );
  }, 180000);

  test('تقرير المالك CSV: BOM + أعمدة عربية + إجماليات تطابق JSON', async () => {
    const csv = await getText('/finance/export/report.csv', owner);
    expect(csv.status).toBe(200);
    expect(csv.contentType).toMatch(/text\/csv/);
    expect(String(csv.disposition)).toMatch(/attachment/);
    expect(hasBom(csv)).toBe(true);
    const rows = parseCsv(csv.text);
    // ترويسة السطور العربية.
    const head = rows.find(
      (r) => r[0] === 'التاريخ' && r.includes('رقم الطلب/الحجز'),
    );
    expect(head).toBeTruthy();
    expect(head).toContain('البضاعة (ج.م)');
    expect(head).toContain('عمولة (ج.م)');
    // الإجماليات من JSON نفسه.
    const rep = await get('/finance/report', owner);
    expect(rep.status).toBe(200);
    const t = rep.body.totals;
    const tm = totalsMap(rows);
    expect(Number(tm.get('مدفوع'))).toBe(r2(t.paid));
    expect(Number(tm.get('اشتراكات'))).toBe(r2(t.subscription));
    expect(Number(tm.get('إعلانات'))).toBe(r2(t.adRevenue));
    expect(Number(tm.get('عمولة مستحقة'))).toBe(r2(t.commission));
    expect(Number(tm.get('مسترد'))).toBe(r2(t.refunded));
    expect(Number(tm.get('تكاليف المنصة'))).toBe(r2(t.costs));
    expect(Number(tm.get('صافي الربح'))).toBe(r2(t.profit));
    expect(Number(tm.get('عدد السطور'))).toBe(t.count);
    expect(tm.get('معادلة الربح')).toBe(t.profitFormula);
    // سطر الطلب المدفوع بأرقامه.
    const line = rows.find((r) => r.includes(orderNo));
    expect(line).toBeTruthy();
    expect(line).toContain('255.00');
    expect(line).toContain('240.00');
    // قسم حسب النشاط يحمل نشاط الاختبار.
    const byVendor = sectionRows(rows, 'الإيرادات حسب النشاط');
    expect(byVendor.some((r) => r[0] === restaurant.vendor.nameAr)).toBe(true);
    // قسم الاعتمادات موجود.
    expect(
      rows.some(
        (r) => r.length === 1 && r[0] === 'اعتمادات الموظفين — مَن وافق ومتى',
      ),
    ).toBe(true);
  });

  test('فلتر الفترة والمسار + تحقق المدخلات 400', async () => {
    const d = today();
    const csv = await getText(
      `/finance/export/report.csv?from=${d}&to=${d}`,
      owner,
    );
    expect(csv.status).toBe(200);
    const rep = await get(`/finance/report?from=${d}&to=${d}`, owner);
    expect(rep.status).toBe(200);
    const tm = totalsMap(parseCsv(csv.text));
    expect(Number(tm.get('عدد السطور'))).toBe(rep.body.totals.count);
    expect(Number(tm.get('صافي الربح'))).toBe(r2(rep.body.totals.profit));
    expect(csv.text).not.toContain('تكلفة قديمة تصدير');

    const badRange = await getText(
      '/finance/export/report.csv?from=2026-12-08&to=2026-12-01',
      owner,
    );
    expect(badRange.status).toBe(400);
    const badDate = await getText(
      '/finance/export/report.csv?from=08-12-2026',
      owner,
    );
    expect(badDate.status).toBe(400);
    const badBucket = await getText(
      '/finance/export/report.csv?bucket=bogus',
      owner,
    );
    expect(badBucket.status).toBe(400);

    // bucket=sold يصفّي السطور فقط: المعلّق يختفي، والمدفوع يبقى،
    // والإجماليات تبقى إجماليات الفترة الكاملة.
    const sold = await getText('/finance/export/report.csv?bucket=sold', owner);
    expect(sold.status).toBe(200);
    expect(sold.text).toContain(orderNo);
    expect(sold.text).not.toContain(pendingNo);
    const all = await getText('/finance/export/report.csv', owner);
    expect(all.text).toContain(pendingNo);
    const soldTm = totalsMap(parseCsv(sold.text));
    const allTm = totalsMap(parseCsv(all.text));
    expect(soldTm.get('صافي الربح')).toBe(allTm.get('صافي الربح'));
  });

  test('نطاق التاجر: أنشطته فقط — أرقام تطابق تقريره JSON', async () => {
    const csv = await getText('/finance/export/report.csv', vTok);
    expect(csv.status).toBe(200);
    const rep = await get('/finance/report', vTok);
    expect(rep.status).toBe(200);
    const tm = totalsMap(parseCsv(csv.text));
    const t = rep.body.totals;
    expect(rep.body.scope).toBe('vendor');
    expect(Number(tm.get('عدد السطور'))).toBe(t.count);
    expect(Number(tm.get('صافي الربح'))).toBe(r2(t.profit));
    expect(Number(tm.get('تكاليف المنصة'))).toBe(0);
    expect(csv.text).toContain(orderNo);
  });

  test('نطاق العميل: طلباته فقط — أرقام تطابق تقريره JSON', async () => {
    const csv = await getText('/finance/export/report.csv', customer.token);
    expect(csv.status).toBe(200);
    const rep = await get('/finance/report', customer.token);
    expect(rep.status).toBe(200);
    const tm = totalsMap(parseCsv(csv.text));
    const t = rep.body.totals;
    expect(rep.body.scope).toBe('customer');
    expect(Number(tm.get('عدد السطور'))).toBe(t.count);
    expect(Number(tm.get('تكاليف المنصة'))).toBe(0);
    expect(csv.text).toContain(orderNo);
  });

  test('حامل budget.view: النطاق الكامل + قراءة التكاليف + تصديرها', async () => {
    const csv = await getText('/finance/export/report.csv', viewerTok);
    expect(csv.status).toBe(200);
    const rep = await get('/finance/report', owner);
    const tm = totalsMap(parseCsv(csv.text));
    expect(Number(tm.get('عدد السطور'))).toBe(rep.body.totals.count);
    expect(Number(tm.get('صافي الربح'))).toBe(r2(rep.body.totals.profit));
    const costs = await get('/finance/costs', viewerTok);
    expect(costs.status).toBe(200);
    const cc = await getText('/finance/export/costs.csv', viewerTok);
    expect(cc.status).toBe(200);
    expect(cc.text).toContain('راتب موظف اختبار تصدير');
    expect(cc.text).toContain('غير مصنّف');
  });

  test('حامل expenses.view: يصدّر التكاليف، وتقريره بنطاقه هو فقط', async () => {
    const cc = await getText('/finance/export/costs.csv', expensesTok);
    expect(cc.status).toBe(200);
    expect(cc.text).toContain('إيجار اختبار تصدير');
    const csv = await getText('/finance/export/report.csv', expensesTok);
    expect(csv.status).toBe(200);
    const rep = await get('/finance/report', expensesTok);
    const tm = totalsMap(parseCsv(csv.text));
    expect(Number(tm.get('عدد السطور'))).toBe(rep.body.totals.count);
    expect(Number(tm.get('تكاليف المنصة'))).toBe(0);
  });

  test('موظف بلا budget/expenses: تقريره بنطاقه فقط والتكاليف 403', async () => {
    const csv = await getText('/finance/export/report.csv', contentTok);
    expect(csv.status).toBe(200);
    const rep = await get('/finance/report', contentTok);
    const tm = totalsMap(parseCsv(csv.text));
    expect(Number(tm.get('عدد السطور'))).toBe(rep.body.totals.count);
    expect(Number(tm.get('تكاليف المنصة'))).toBe(0);
    const cc = await getText('/finance/export/costs.csv', contentTok);
    expect(cc.status).toBe(403);
    const lc = await get('/finance/costs', contentTok);
    expect(lc.status).toBe(403);
    const vc = await getText('/finance/export/costs.csv', vTok);
    expect(vc.status).toBe(403);
  });

  test('الدفتر CSV: كل الصفوف + إجمالي الداخل/الخارج يطابقان JSON', async () => {
    const csv = await getText('/finance/export/ledger.csv', owner);
    expect(csv.status).toBe(200);
    expect(csv.contentType).toMatch(/text\/csv/);
    expect(hasBom(csv)).toBe(true);
    const rows = parseCsv(csv.text);
    const head = rows.find((r) => r[0] === 'التاريخ' && r.includes('البيان'));
    expect(head).toBeTruthy();
    const led = await get('/finance/ledger', owner);
    expect(led.status).toBe(200);
    // الدفتر مصفّح: الرد {items,total,truncated} لا مصفوفة (سقف
    // الصفحة 500) — لكن التصدير كامل بلا سقف (F32: كان مقطوعًا
    // صامتًا عند 500)، فصفوف CSV = total كله لا صفحة واحدة.
    const items = led.body.items;
    expect(Array.isArray(items)).toBe(true);
    expect(led.body.total).toBeGreaterThanOrEqual(items.length);
    expect(items.length).toBe(Math.min(led.body.total, 500));
    expect(led.body.truncated).toBe(led.body.total > items.length);
    // كل صفوف JSON عبر الصفحات — مرجع المقارنة الكامل للملف.
    const allItems = [...items];
    while (allItems.length < led.body.total) {
      const page = await get(
        `/finance/ledger?limit=500&offset=${allItems.length}`,
        owner,
      );
      expect(page.status).toBe(200);
      const pageItems = page.body.items;
      expect(pageItems.length).toBeGreaterThan(0);
      allItems.push(...pageItems);
    }
    expect(allItems.length).toBe(led.body.total);
    const dataRows = rows.filter(
      (r) =>
        r.length >= 8 &&
        r[0] !== 'التاريخ' &&
        !r[0].startsWith('إجمالي') &&
        !r[0].startsWith('الصافي'),
    );
    expect(dataRows.length).toBe(allItems.length);
    if (allItems.length) {
      expect(csv.text).toContain(String(allItems[0].label));
      expect(csv.text).toContain(Number(allItems[0].amount).toFixed(2));
      // أقدم حركة (آخر صف) موجودة في الملف حتى فوق 500 حركة.
      expect(csv.text).toContain(String(allItems[allItems.length - 1].label));
    }
    const inSum = r2(
      Number(
        allItems
          .filter((x) => x.direction === 'in')
          .reduce((s, x) => s + Number(x.amount), 0),
      ),
    );
    const outSum = r2(
      Number(
        allItems
          .filter((x) => x.direction === 'out')
          .reduce((s, x) => s + Number(x.amount), 0),
      ),
    );
    const tot = (label: string) => {
      const row = mustRow(rows.find((r) => r[0] === label));
      return row ? Number(row[1]) : NaN;
    };
    expect(tot('إجمالي الداخل (ج.م)')).toBe(inSum);
    expect(tot('إجمالي الخارج (ج.م)')).toBe(outSum);
    expect(tot('الصافي — داخل ناقص خارج (ج.م)')).toBe(r2(inSum - outSum));
    // فلتر الفترة + تحقق 400.
    const d = today();
    const ranged = await getText(
      `/finance/export/ledger.csv?from=${d}&to=${d}`,
      owner,
    );
    expect(ranged.status).toBe(200);
    const bad = await getText(
      '/finance/export/ledger.csv?from=2026-12-08&to=2026-12-01',
      owner,
    );
    expect(bad.status).toBe(400);
  });

  test('التكاليف CSV: الصفوف + ملخص الفئة + فلتر الفترة', async () => {
    const csv = await getText('/finance/export/costs.csv', owner);
    expect(csv.status).toBe(200);
    expect(csv.text).toContain('راتب موظف اختبار تصدير');
    expect(csv.text).toContain('تكلفة قديمة تصدير');
    const rows = parseCsv(csv.text);
    // ملخص الفئة: «غير مصنّف» بعدد كل التكاليف وإجماليها.
    const summary = sectionRows(rows, 'ملخص المصروفات بالفئة');
    const catRow = summary.find((r) => r[0] === 'غير مصنّف');
    expect(catRow).toBeTruthy();
    // الإجمالي العام = مجموع الصفوف الظاهرة نفسها.
    const dataRows = rows.filter(
      (r) =>
        r.length === 5 &&
        r[2] === 'غير مصنّف' &&
        /^\d{4}-\d{2}-\d{2}$/.test(r[0]),
    );
    const sum = r2(Number(dataRows.reduce((s, r) => s + Number(r[3]), 0)));
    const totalRow = mustRow(rows.find((r) => r[0] === 'الإجمالي العام'));
    expect(totalRow).toBeTruthy();
    expect(Number(totalRow[1])).toBe(dataRows.length);
    expect(Number(totalRow[2])).toBe(sum);
    // الإجمالي العام يطابق totals.costs في تقرير المالك لنفس الفترة.
    const rep = await get('/finance/report', owner);
    expect(sum).toBe(r2(rep.body.totals.costs));
    // فترة اليوم تستبعد التكلفة القديمة.
    const d = today();
    const ranged = await getText(
      `/finance/export/costs.csv?from=${d}&to=${d}`,
      owner,
    );
    expect(ranged.status).toBe(200);
    expect(ranged.text).toContain('راتب موظف اختبار تصدير');
    expect(ranged.text).not.toContain('تكلفة قديمة تصدير');
    const bad = await getText(
      '/finance/export/costs.csv?from=2026-12-08&to=2026-12-01',
      owner,
    );
    expect(bad.status).toBe(400);
  });

  test('الصلاحيات قابلة للمنح والكود الوهمي 400', async () => {
    const ok = await createRole(owner, `bexp-both-${stamp}`, [
      'budget.view',
      'expenses.view',
    ]);
    expect(ok.status).toBe(201);
    expect(ok.body.permissions.sort()).toEqual([
      'budget.view',
      'expenses.view',
    ]);
    const bad1 = await createRole(owner, `bexp-bad1-${stamp}`, [
      'budget.frobnicate',
    ]);
    expect(bad1.status).toBe(400);
    const bad2 = await createRole(owner, `bexp-bad2-${stamp}`, [
      'expenses.frobnicate',
    ]);
    expect(bad2.status).toBe(400);
  });

  test('بلا توكن: نقاط التصدير الثلاث 401', async () => {
    for (const p of [
      '/finance/export/report.csv',
      '/finance/export/ledger.csv',
      '/finance/export/costs.csv',
    ]) {
      const r = await getText(String(p));
      expect(r.status).toBe(401);
    }
  });

  test('budget.manage: يسجل تكلفة (201) وحامل budget.view قراءة فقط 403', async () => {
    const r = await req('POST', '/finance/costs', managerTok, {
      date: today(),
      label: 'تكلفة مدير اختبار تصدير',
      amount: 5,
    });
    expect([200, 201]).toContain(r.status);
    const denied = await req('POST', '/finance/costs', viewerTok, {
      date: today(),
      label: 'محاولة قارئ',
      amount: 5,
    });
    expect(denied.status).toBe(403);
    const list = await get('/finance/costs', managerTok);
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.body)).toContain('تكلفة مدير اختبار تصدير');
  });
});
