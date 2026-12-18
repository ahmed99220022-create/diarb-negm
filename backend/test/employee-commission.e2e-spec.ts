// عمولة الموظف على التجار اللي جابهم (Ahmed 2026-12-08 19:01).
//
// Real HTTP against $API_BASE (default http://localhost:3000).
// The local API must be running with a seeded DB (SEED=true), like
// fix-r2-finance.e2e-spec.ts. Every test builds its own fresh
// employees + vendors + orders, so it is safe to run alongside the
// other e2e specs.
//
// يغطي:
// - الجالب يسجَّل عند الاعتماد، والمالك بس يغيّره (تدقيق + 403 لغيره).
// - النسبة لكل موظف: ضبط وقراءة، تتغير براحته، تسري من تاريخ التغيير
//   لقدام مش بأثر رجعي (طلبات قبل التغيير بالنسبة القديمة).
// - التقرير: المنفذ/المعلّق/المسترد والصافي (منفذ − مسترد) والعمولة
//   المستحقة + تفصيلة كل تاجر + فلاتر الموظف/التاجر/الفترة.
// - سكوب الموظف: يشوف بتاعه بس؛ موظف آخر 403؛ تاجر موظف آخر 403.
// - «اتدفعت»: المالك يعلّم فترة، التكرار 409، والموظف 403.
// - القاعدة المالية: الأساس = order.total (فلوس التاجر بس — رسوم
//   التوصيل نقدًا عند الاستلام ومش جواه)؛ الملغي لا يُحسب في أي عمود.
import { lettersOnlyName } from './letters-name';

// Typed view of the JSON this spec reads back from the API: every
// field the assertions below touch, with the type they rely on.
type ApiBody = {
  [key: string]: unknown;
  DateTimeFormat: string;
  action: string;
  amount: number;
  body: ApiBody;
  cashOnDeliveryFee: number;
  code: string;
  commission: number;
  currentRate: number;
  employee: ApiBody;
  employeeId: string;
  employees: ApiBody[];
  executedCount: number;
  executedTotal: number;
  fromDate: string;
  history: ApiBody;
  id: string;
  items: ApiBody[];
  lb: string;
  lb2: string;
  length: number;
  ls: string;
  ls2: string;
  mustChangePassword: boolean;
  net: number;
  order: string;
  paidPeriods: ApiBody[];
  paymentStatus: string;
  pending: string;
  pendingCount: number;
  pendingTotal: number;
  productId: string;
  ps: string;
  ratePercent: number;
  ratesUsed: ApiBody[];
  recruitedByEmployeeId: string;
  refund: ApiBody;
  refundRequestId: string;
  refundedCount: number;
  refundedTotal: number;
  role: string;
  rows: ApiBody[];
  rs: string;
  scope: string;
  slug: string;
  status: string;
  tempPassword: string;
  toDate: string;
  token: string;
  total: number;
  totals: ApiBody;
  userId: string;
  vendorId: string;
  vendors: ApiBody[];
};

// find() can miss: fail loudly here instead of dereferencing undefined
// later (the specs assert these rows exist right after looking them up).
const must = <T>(value: T | undefined, label = 'expected row'): T => {
  if (value === undefined) throw new Error(`missing ${label}`);
  return value;
};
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
function freshPhone(): string {
  return `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
}

async function freshCustomer() {
  const phone = freshPhone();
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: 'عمولة اختبار عام أحمد',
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

async function freshEmployee(tag: string) {
  const owner = await ownerToken();
  const phone = freshPhone();
  const { status, body } = await req(
    'POST',
    '/admin/employees/with-user',
    owner,
    {
      phone,
      fullName: lettersOnlyName(`موظف عمولة ${tag}`),
      jobTitle: 'موظف مبيعات',
    },
  );
  expect(status).toBe(201);
  expect(body.tempPassword).toBeTruthy();
  expect(body.employee?.id).toBeTruthy();
  const { status: ls, body: lb } = await req('POST', '/auth/login', undefined, {
    phone,
    password: body.tempPassword,
  });
  expect([200, 201]).toContain(ls);
  expect(lb.mustChangePassword).toBe(true);
  expect(lb.token).toBeTruthy();
  // جلسة كلمة المرور المؤقتة تُرفض على مسارات الإدارة (403 «غيّر كلمة
  // المرور المؤقتة أولًا») — نفس نمط security-finish: تغييرها ثم دخول
  // جديد بكلمة المرور الدائمة.
  const changed = await req('POST', '/auth/change-password', lb.token, {
    currentPassword: body.tempPassword,
    newPassword: 'EmpPass2026!',
  });
  expect([200, 201]).toContain(changed.status);
  const { status: ls2, body: lb2 } = await req(
    'POST',
    '/auth/login',
    undefined,
    {
      phone,
      password: 'EmpPass2026!',
    },
  );
  expect([200, 201]).toContain(ls2);
  expect(lb2.token).toBeTruthy();
  return {
    employeeId: body.employee.id,
    userId: body.employee.userId ?? body.userId,
    phone,
    tempPassword: body.tempPassword,
    token: lb2.token,
  };
}

const R63_DETAILS = {
  bankAccount: 'EG001234567890123456789',
  bankName: 'البنك الأهلي المصري',
  bankAccountName: 'محمد أحمد علي حسن',
  wallets: { vodafone: '01001234567', etisalat: '01111234567' },
  walletNames: { vodafone: 'محمد أحمد علي حسن', etisalat: 'محمد أحمد علي حسن' },
  instapay: 'chef@instapay',
  instapayName: 'محمد أحمد علي حسن',
};

async function makeVendor(
  owner: { id: string; token: string },
  recruiterId: string | null,
  tag: string,
) {
  const cats = await get('/categories');
  expect(cats.status).toBe(200);
  const rest = must(
    (cats.body as unknown as ApiBody[]).find(
      (c: ApiBody) => c.slug === 'restaurants',
    ),
    'rest',
  );
  expect(rest).toBeTruthy();
  const name = `نشاط عمولة ${tag} ` + Date.now();
  const { status, body } = await req('POST', '/vendors', owner.token, {
    nameAr: name,
    categoryId: rest.id,
    city: 'ديرب نجم',
    area: 'وسط البلد',
    lat: 30.751545,
    lng: 31.457491,
  });
  expect([200, 201]).toContain(status);
  const vendorId = body.id;
  const admin = await ownerToken();
  const ap = await req('POST', `/vendors/${vendorId}/approve`, admin, {
    amountMonthly: 100,
    commissionPercent: 5,
    recruitedByEmployeeId: recruiterId,
  });
  expect([200, 201]).toContain(ap.status);
  const pd = await req(
    'PATCH',
    `/vendors/${vendorId}/payment-details`,
    owner.token,
    {
      paymentDetails: R63_DETAILS,
    },
  );
  expect(pd.status).toBe(200);
  // Audit R1-D: بوابة «ادفع الاشتراك الأول» (2026-12-09) — الموافقة
  // وحدها لا تدفع؛ لازم إيصال أول اشتراك + «تم الاستلام» من المالك
  // قبل أول نشر. السويت اتكتب 2026-12-08 قبل البوابة، فكان المنتج
  // بيتنشئ بعد الموافقة مباشرة (400 «ادفع الاشتراك الأول»).
  const sub = await req(
    'POST',
    `/subscriptions/vendor/${vendorId}/submit-receipt`,
    owner.token,
    {
      method: 'instapay',
      receiptNumber: `EMPCOMM${vendorId.replace(/-/g, '').slice(0, 8)}${Date.now()}`,
      amount: 100,
    },
  );
  expect([200, 201]).toContain(sub.status);
  const conf = await req(
    'POST',
    `/subscriptions/receipts/${sub.body.id}/confirm`,
    admin,
    { reason: 'تحقق' },
  );
  expect([200, 201]).toContain(conf.status);
  const prod = await req('POST', `/vendors/${vendorId}/products`, owner.token, {
    description: 'وصف منتج اختبار',
    nameAr: `منتج عمولة ${tag}`,
    categoryId: rest.id,
    price: 100,
    stock: 100000,
  });
  expect([200, 201]).toContain(prod.status);
  return { vendorId, productId: prod.body.id, name };
}

async function paidOrder(
  customerToken: string,
  vendorTok: string,
  vendorId: string,
  productId: string,
  qty: number,
) {
  const { status, body: order } = await req('POST', '/orders', customerToken, {
    vendorId,
    items: [{ productId, quantity: qty }],
    deliveryType: 'delivery',
    paymentMethod: 'vodafone_cash',
    place: 'ديرب نجم',
  });
  expect([200, 201]).toContain(status);
  expect(order.id).toBeTruthy();
  const total = Number(order.total);
  expect(total).toBeGreaterThan(0);
  const rc = await req('POST', `/orders/${order.id}/receipt`, customerToken, {
    method: 'vodafone_cash',
    receiptNumber: `RCPT-EMPCOMM-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
    amount: total,
  });
  expect([200, 201]).toContain(rc.status);
  const conf = await req(
    'POST',
    `/orders/${order.id}/confirm-payment`,
    vendorTok,
  );
  expect([200, 201]).toContain(conf.status);
  expect(conf.body.paymentStatus).toBe('paid');
  return {
    id: order.id,
    total,
    cashOnDeliveryFee: Number(order.cashOnDeliveryFee ?? 0),
  };
}

describe('employee-commission (Ahmed 2026-12-08 19:01)', () => {
  let owner = '';
  let empA: {
    employeeId: string;
    userId: string;
    phone: string;
    tempPassword: string;
    token: string;
  };
  let empB: {
    employeeId: string;
    userId: string;
    phone: string;
    tempPassword: string;
    token: string;
  };
  let vendorA: { vendorId: string; productId: string; name: string };
  let vendorB: { vendorId: string; productId: string; name: string };
  let vendorOwner: { id: string; token: string; phone: string };
  let buyer: { id: string; token: string; phone: string };
  let order1Total = 0;
  let order1Fee = 0;
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo',
  }).format(new Date()); // server day is Cairo, not UTC

  beforeAll(async () => {
    owner = await ownerToken();
    empA = await freshEmployee('أ');
    empB = await freshEmployee('ب');
    // دور يعطي الموظفين صلاحية قراءة تقرير العمولات بس.
    const roleName = `empcomm-view-${Date.now()}`;
    const { status: rs, body: role } = await req(
      'POST',
      '/admin/roles',
      owner,
      {
        name: roleName,
        permissions: ['employee_commissions.view'],
      },
    );
    expect([200, 201]).toContain(rs);
    for (const emp of [empA, empB]) {
      const as = await req(
        'POST',
        `/admin/users/${emp.userId}/assign-role`,
        owner,
        { customRoleId: role.id },
      );
      expect([200, 201]).toContain(as.status);
    }
    // (الصلاحيات تُقرأ من قاعدة البيانات عند كل طلب، فلا حاجة لدخول
    // جديد بعد إسناد الدور.)
    vendorOwner = await freshCustomer();
    buyer = await freshCustomer();
    vendorA = await makeVendor(vendorOwner, empA.employeeId, 'أ');
    vendorB = await makeVendor(vendorOwner, empB.employeeId, 'ب');
    // النسبة: 2% لموظف «أ».
    const rate = await req(
      'PATCH',
      `/admin/employees/${empA.employeeId}/commission-rate`,
      owner,
      { ratePercent: 2 },
    );
    expect([200, 201]).toContain(rate.status);
    expect(Number(rate.body.ratePercent)).toBe(2);
    // طلب منفذ: 2 × 100 = 200 (يبقى منفذًا — لا يُلغى).
    const o1 = await paidOrder(
      buyer.token,
      vendorOwner.token,
      vendorA.vendorId,
      vendorA.productId,
      2,
    );
    order1Total = o1.total;
    order1Fee = o1.cashOnDeliveryFee;
    expect(order1Total).toBe(200);
    // طلب معلّق: 1 × 100 بلا إيصال (بانتظار تأكيد الدفع).
    const { status: ps, body: pending } = await req(
      'POST',
      '/orders',
      buyer.token,
      {
        vendorId: vendorA.vendorId,
        items: [{ productId: vendorA.productId, quantity: 1 }],
        deliveryType: 'delivery',
        paymentMethod: 'vodafone_cash',
        place: 'ديرب نجم',
      },
    );
    expect([200, 201]).toContain(ps);
    expect(Number(pending.total)).toBe(100);
    // طلب مسترد: 1 × 100 مدفوع ومؤكد ثم ملغي → استرداد معتمد بكامل المبلغ.
    const o3 = await paidOrder(
      buyer.token,
      vendorOwner.token,
      vendorA.vendorId,
      vendorA.productId,
      1,
    );
    expect(o3.total).toBe(100);
    const cancelled = await req(
      'POST',
      `/orders/${o3.id}/cancel`,
      buyer.token,
      { reason: 'اختبار عمولة' },
    );
    expect(cancelled.body.status).toBe('cancelled');
    const refundId = cancelled.body.refund?.refundRequestId;
    expect(refundId).toBeTruthy();
    expect(Number(cancelled.body.refund.amount)).toBe(100);
    const approved = await req('POST', `/refunds/${refundId}/approve`, owner);
    expect(approved.status).toBe(201);
    expect(approved.body.status).toBe('approved');
  }, 120000);

  it('الجالب يسجَّل عند الاعتماد، والمالك بس يغيّره (وتدقيق + 403 لغيره)', async () => {
    // التقرير يثبت الجالب: «أ» شايف التاجر «أ»، و«ب» مش شايفه.
    const repA = await get(
      `/admin/employee-commissions?employeeId=${empA.employeeId}`,
      owner,
    );
    expect(repA.status).toBe(200);
    expect(
      (repA.body.employees?.[0]?.vendors ?? []).map((v: ApiBody) => v.vendorId),
    ).toContain(vendorA.vendorId);
    // تغيير الجالب من «أ» إلى «ب» — مالك بس.
    const ch = await req(
      'PATCH',
      `/admin/vendors/${vendorA.vendorId}/recruiter`,
      owner,
      { employeeId: empB.employeeId },
    );
    expect([200, 201]).toContain(ch.status);
    expect(ch.body.recruitedByEmployeeId).toBe(empB.employeeId);
    const repB = await get(
      `/admin/employee-commissions?employeeId=${empB.employeeId}`,
      owner,
    );
    expect(
      (repB.body.employees?.[0]?.vendors ?? []).map((v: ApiBody) => v.vendorId),
    ).toContain(vendorA.vendorId);
    // الموظف نفسه ممنوع يغيّر الجالب (403 — مالك بس).
    const empTry = await req(
      'PATCH',
      `/admin/vendors/${vendorA.vendorId}/recruiter`,
      empA.token,
      { employeeId: empA.employeeId },
    );
    expect(empTry.status).toBe(403);
    // موظف غير موجود → 404؛ ورجوع الجالب لـ«أ» لباقي الاختبارات.
    const bad = await req(
      'PATCH',
      `/admin/vendors/${vendorA.vendorId}/recruiter`,
      owner,
      { employeeId: '00000000-0000-0000-0000-000000000000' },
    );
    expect(bad.status).toBe(404);
    const back = await req(
      'PATCH',
      `/admin/vendors/${vendorA.vendorId}/recruiter`,
      owner,
      { employeeId: empA.employeeId },
    );
    expect([200, 201]).toContain(back.status);
    expect(back.body.recruitedByEmployeeId).toBe(empA.employeeId);
    // «مباشر / مفيش موظف» مقبول: تاجر بلا جالب يختفي من تقرير الموظفين.
    const direct = await req(
      'PATCH',
      `/admin/vendors/${vendorB.vendorId}/recruiter`,
      owner,
      { employeeId: null },
    );
    expect([200, 201]).toContain(direct.status);
    expect(direct.body.recruitedByEmployeeId).toBeNull();
    const repB2 = await get(
      `/admin/employee-commissions?employeeId=${empB.employeeId}`,
      owner,
    );
    expect(repB2.body.totals.executedCount).toBe(0);
    const backB = await req(
      'PATCH',
      `/admin/vendors/${vendorB.vendorId}/recruiter`,
      owner,
      { employeeId: empB.employeeId },
    );
    expect([200, 201]).toContain(backB.status);
  });

  it('النسبة لكل موظف: قراءة وضبط، ونسبة غير صالحة 400، والموظف يقرأ بتاعه بس', async () => {
    const got = await get(
      `/admin/employees/${empA.employeeId}/commission-rate`,
      owner,
    );
    expect(got.status).toBe(200);
    expect(Number(got.body.currentRate)).toBe(2);
    expect(got.body.history.length).toBe(1);
    // الموظف يقرأ نسبته هو.
    const own = await get(
      `/admin/employees/${empA.employeeId}/commission-rate`,
      empA.token,
    );
    expect(own.status).toBe(200);
    expect(Number(own.body.currentRate)).toBe(2);
    // الموظف ما يقرأش نسبة موظف تاني (403).
    const other = await get(
      `/admin/employees/${empB.employeeId}/commission-rate`,
      empA.token,
    );
    expect(other.status).toBe(403);
    // نسبة خارج 0–100 تترفض.
    const bad = await req(
      'PATCH',
      `/admin/employees/${empA.employeeId}/commission-rate`,
      owner,
      { ratePercent: 150 },
    );
    expect(bad.status).toBe(400);
    const bad2 = await req(
      'PATCH',
      `/admin/employees/${empA.employeeId}/commission-rate`,
      owner,
      { ratePercent: -1 },
    );
    expect(bad2.status).toBe(400);
    // الموظف ما يضبطش نسبة (403 — مالك بس).
    const empSet = await req(
      'PATCH',
      `/admin/employees/${empA.employeeId}/commission-rate`,
      empA.token,
      { ratePercent: 5 },
    );
    expect(empSet.status).toBe(403);
  });

  it('التقرير: المنفذ/المعلّق/المسترد والصافي والعمولة + تفصيلة التاجر + فلاتر', async () => {
    // الأساس: منفذ 200 @2% = 4، مسترد 100 @2% = 2 → عمولة 2، صافي 100.
    const rep = await get(
      `/admin/employee-commissions?employeeId=${empA.employeeId}`,
      owner,
    );
    expect(rep.status).toBe(200);
    const t = rep.body.totals;
    expect(t.executedCount).toBe(1);
    expect(Number(t.executedTotal)).toBe(200);
    expect(t.pendingCount).toBe(1);
    expect(Number(t.pendingTotal)).toBe(100);
    expect(t.refundedCount).toBe(1);
    expect(Number(t.refundedTotal)).toBe(100);
    expect(Number(t.net)).toBe(100);
    expect(Number(t.commission)).toBe(2);
    // رسوم التوصيل برّه الأساس: التقرير يساوي order.total مش total + الرسوم.
    expect(order1Fee).toBeGreaterThan(0);
    expect(Number(t.executedTotal)).toBe(order1Total);
    // تفصيلة التاجر.
    const emp = rep.body.employees[0];
    expect(emp.employeeId).toBe(empA.employeeId);
    expect(Number(emp.currentRate)).toBe(2);
    expect(emp.vendors.length).toBe(1);
    expect(emp.vendors[0].vendorId).toBe(vendorA.vendorId);
    expect(Number(emp.vendors[0].commission)).toBe(2);
    expect(emp.vendors[0].ratesUsed).toEqual([2]);
    // فلتر الفترة: النهارده نفس الأرقام؛ بكره صفر.
    const todayRep = await get(
      `/admin/employee-commissions?employeeId=${empA.employeeId}&from=${today}&to=${today}`,
      owner,
    );
    expect(Number(todayRep.body.totals.commission)).toBe(2);
    const tomorrow = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Cairo',
    }).format(new Date(Date.now() + 86400000));
    const empty = await get(
      `/admin/employee-commissions?employeeId=${empA.employeeId}&from=${tomorrow}&to=${tomorrow}`,
      owner,
    );
    expect(empty.body.totals.executedCount).toBe(0);
    expect(Number(empty.body.totals.commission)).toBe(0);
    // فلتر التاجر.
    const byVendor = await get(
      `/admin/employee-commissions?vendorId=${vendorA.vendorId}`,
      owner,
    );
    expect(byVendor.body.employees.length).toBe(1);
    expect(byVendor.body.employees[0].employeeId).toBe(empA.employeeId);
    // فترة معكوسة 400.
    const badRange = await get(
      `/admin/employee-commissions?from=${tomorrow}&to=${today}`,
      owner,
    );
    expect(badRange.status).toBe(400);
    // تاجر بلا أوامر: تقرير «ب» كله صفر.
    const repB = await get(
      `/admin/employee-commissions?employeeId=${empB.employeeId}`,
      owner,
    );
    expect(repB.body.totals.executedCount).toBe(0);
    expect(Number(repB.body.totals.commission)).toBe(0);
    expect(repB.body.employees[0].vendors[0].vendorId).toBe(vendorB.vendorId);
  });

  it('سكوب الموظف: يشوف بتاعه بس — موظف آخر 403، وتاجر موظف آخر 403', async () => {
    // «أ» يشوف تقريره هو (نفس أرقام المالك).
    const mine = await get('/admin/employee-commissions', empA.token);
    expect(mine.status).toBe(200);
    expect(mine.body.scope).toBe('employee');
    expect(Number(mine.body.totals.commission)).toBe(2);
    expect(mine.body.employees.length).toBe(1);
    expect(mine.body.employees[0].employeeId).toBe(empA.employeeId);
    // «أ» يطلب تقرير «ب» بالاسم → 403.
    const other = await get(
      `/admin/employee-commissions?employeeId=${empB.employeeId}`,
      empA.token,
    );
    expect(other.status).toBe(403);
    // «أ» يطلب تاجر «ب» → 403.
    const otherVendor = await get(
      `/admin/employee-commissions?vendorId=${vendorB.vendorId}`,
      empA.token,
    );
    expect(otherVendor.status).toBe(403);
    // «ب» يشوف بتاعه بس (صفر — تاجره بلا أوامر).
    const bMine = await get('/admin/employee-commissions', empB.token);
    expect(bMine.status).toBe(200);
    expect(Number(bMine.body.totals.commission)).toBe(0);
    expect(bMine.body.employees[0].employeeId).toBe(empB.employeeId);
    // عميل عادي بلا سجل موظف → 403.
    const cust = await get('/admin/employee-commissions', buyer.token);
    expect(cust.status).toBe(403);
  });

  it('النسبة تسري من تاريخ التغيير لقدام مش بأثر رجعي', async () => {
    // غيّر النسبة 2% → 1%، ثم طلب منفذ جديد 1 × 100.
    const set = await req(
      'PATCH',
      `/admin/employees/${empA.employeeId}/commission-rate`,
      owner,
      { ratePercent: 1 },
    );
    expect([200, 201]).toContain(set.status);
    const got = await get(
      `/admin/employees/${empA.employeeId}/commission-rate`,
      owner,
    );
    expect(Number(got.body.currentRate)).toBe(1);
    expect(got.body.history.length).toBe(2);
    // مشترٍ جديد تمامًا: محفظة المشتري القديم فيها 100 (استرداد الطلب
    // الملغي المعتمد)، فيدفع رصيد المحفظة الطلب الجديد تلقائيًا ويُرفض
    // الإيصال بـ«Order is already paid» — ليس عطلًا في المنتج.
    const buyer2 = await freshCustomer();
    const o4 = await paidOrder(
      buyer2.token,
      vendorOwner.token,
      vendorA.vendorId,
      vendorA.productId,
      1,
    );
    expect(o4.total).toBe(100);
    // منفذ: 200 @2% + 100 @1% = 5؛ مسترد: 100 @2% = 2 → عمولة 3، صافي 200.
    const rep = await get(
      `/admin/employee-commissions?employeeId=${empA.employeeId}`,
      owner,
    );
    const t = rep.body.totals;
    expect(t.executedCount).toBe(2);
    expect(Number(t.executedTotal)).toBe(300);
    expect(Number(t.net)).toBe(200);
    expect(Number(t.commission)).toBe(3);
    expect(rep.body.employees[0].ratesUsed).toEqual([1, 2]);
  });

  it('«اتدفعت»: المالك يعلّم فترة، التكرار 409، والموظف 403، وتظهر في التقرير', async () => {
    const mark = await req(
      'POST',
      `/admin/employee-commissions/${empA.employeeId}/mark-paid`,
      owner,
      { from: today, to: today },
    );
    expect([200, 201]).toContain(mark.status);
    expect(mark.body.fromDate).toBe(today);
    expect(mark.body.toDate).toBe(today);
    // نفس الفترة تاني → 409.
    const dup = await req(
      'POST',
      `/admin/employee-commissions/${empA.employeeId}/mark-paid`,
      owner,
      { from: today, to: today },
    );
    expect(dup.status).toBe(409);
    // الموظف ما يعلّمش «اتدفعت» (403).
    const empMark = await req(
      'POST',
      `/admin/employee-commissions/${empA.employeeId}/mark-paid`,
      empA.token,
      { from: '2026-01-01', to: '2026-01-31' },
    );
    expect(empMark.status).toBe(403);
    // فترة معكوسة 400.
    const bad = await req(
      'POST',
      `/admin/employee-commissions/${empA.employeeId}/mark-paid`,
      owner,
      { from: today, to: '2026-01-01' },
    );
    expect(bad.status).toBe(400);
    // الفترة المعلمة تظهر في التقرير.
    const rep = await get(
      `/admin/employee-commissions?employeeId=${empA.employeeId}`,
      owner,
    );
    const periods = rep.body.employees[0].paidPeriods;
    expect(
      periods.some((p) => p.fromDate === today && p.toDate === today),
    ).toBe(true);
  });

  it('إدخالات التدقيق تتسجل (تغيير الجالب + ضبط النسبة + تعليم الدفع)', async () => {
    const { status, body } = await get('/admin/audit-log', owner);
    expect(status).toBe(200);
    const rows = Array.isArray(body)
      ? (body as unknown as ApiBody[])
      : (body.rows ?? body.items ?? []);
    const actions = rows.map((r: ApiBody) => r.action);
    expect(actions).toContain('vendor.recruiter_changed');
    expect(actions).toContain('employee.commission_rate_set');
    expect(actions).toContain('employee.commission_marked_paid');
  });
});
