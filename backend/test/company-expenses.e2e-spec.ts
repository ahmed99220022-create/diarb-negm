// مصروفات الشركة (Ahmed 2026-12-08 20:34).
//
// Real HTTP against $API_BASE (default http://localhost:3000).
// The local API must be running with a seeded DB (SEED=true), like
// fix-r2-finance.e2e-spec.ts. Every test builds its own fresh
// employees + categories + expenses, so it is safe to run alongside
// the other e2e specs.
//
// يغطي:
// - الفئات الخمس الجاهزة + إضافة فئة جديدة (تكرار الاسم 400).
// - الصلاحيات: بلا صلاحية 403 على القراءة والإضافة؛ قراءة فقط تقرأ
//   بس (403 على إضافة/تعديل/مسح وفئات)؛ إدارة تضيف وتعدّل وتمسح.
// - التقرير: شهري افتراضي (الشهر الحالي) وفترة من–إلى بإجماليات
//   صح، وفلتر فئة، وتفصيلة كل مصروف (اللي أضافه + الإيصال).
// - فئة مستخدمة لا تُمسح (400)؛ الفارغة تُمسح.
// - تقرير المالك المالي: التكاليف بالفئة (costsByCategory) والربح
//   يطرح التكاليف (المعادلة كما هي).
// - التدقيق: expense.created/updated/deleted/category_created.
import { lettersOnlyName } from './letters-name';
const BASE = process.env.API_BASE || 'http://localhost:3000';

async function get(path: string, token?: string) {
  const res = await fetch(BASE + path, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  const body = await res.json().catch(() => ({}));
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
  const body = await res.json().catch(() => ({}));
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
  return body.token as string;
}

let phoneSeq = 0;
function freshPhone(): string {
  return `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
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
      fullName: lettersOnlyName(`موظف مصروفات ${tag}`),
      jobTitle: 'موظف مبيعات',
    },
  );
  expect(status).toBe(201);
  expect(body.tempPassword).toBeTruthy();
  expect(body.employee?.id).toBeTruthy();
  const { status: ls, body: lb } = await req('POST', '/auth/login', undefined, {
    phone,
    password: body.tempPassword as string,
  });
  expect([200, 201]).toContain(ls);
  expect(lb.mustChangePassword).toBe(true);
  expect(lb.token).toBeTruthy();
  // جلسة كلمة المرور المؤقتة تُرفض على مسارات الإدارة (403) — نفس
  // نمط security-finish: تغييرها ثم دخول جديد بكلمة المرور الدائمة.
  const changed = await req('POST', '/auth/change-password', lb.token, {
    currentPassword: body.tempPassword as string,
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
    employeeId: body.employee.id as string,
    userId: (body.employee.userId ?? body.userId) as string,
    phone,
    tempPassword: body.tempPassword as string,
    token: lb2.token as string,
  };
}

// الشهر السابق لتاريخ YYYY-MM-DD (اليوم 15 منه — داخل الشهر يقينًا).
function prevMonthMid(dateStr: string): string {
  const [y, m] = dateStr.split('-').map(Number);
  const total = y * 12 + (m - 1) - 1;
  const yy = Math.floor(total / 12);
  const mm = total - yy * 12 + 1;
  return `${yy}-${String(mm).padStart(2, '0')}-15`;
}

describe('company-expenses (Ahmed 2026-12-08 20:34)', () => {
  let owner = '';
  let empView: {
    employeeId: string;
    userId: string;
    phone: string;
    token: string;
  };
  let empManage: {
    employeeId: string;
    userId: string;
    phone: string;
    token: string;
  };
  let empNone: {
    employeeId: string;
    userId: string;
    phone: string;
    token: string;
  };
  let cats: { id: string; name: string }[] = [];
  let salariesId = '';
  let rentId = '';
  let hostingId = '';
  let monthFrom = '';
  let monthTo = '';
  let prevMonthDate = '';
  let createdIds: string[] = [];
  // عزل كل تشغيل عن غيره (الفئات والتسميات مشتركة على المنصة):
  // فئة وتسميات فريدة لكل تشغيل، والإجماليات المطلقة تُقاس عليها
  // وحدها؛ وإلا تراكمت مصروفات التشغيلات السابقة وكسرت الفحص.
  const TAG = Date.now();
  let testCatId = '';
  let testCatName = '';

  beforeAll(async () => {
    owner = await ownerToken();
    empView = await freshEmployee('قراءة');
    empManage = await freshEmployee('إدارة');
    empNone = await freshEmployee('بلا-صلاحية');
    // دور قراءة فقط + دور إدارة — إنشاؤهما نفسه يثبت أن الصلاحيتين
    // قابلتان للمنح (GRANTABLE_DOMAINS) وإلا 400 هنا.
    const viewRole = await req('POST', '/admin/roles', owner, {
      name: `exp-view-${Date.now()}`,
      permissions: ['expenses.view'],
    });
    expect([200, 201]).toContain(viewRole.status);
    const manageRole = await req('POST', '/admin/roles', owner, {
      name: `exp-manage-${Date.now()}`,
      permissions: ['expenses.manage'],
    });
    expect([200, 201]).toContain(manageRole.status);
    for (const [emp, role] of [
      [empView, viewRole.body],
      [empManage, manageRole.body],
    ] as const) {
      const as = await req(
        'POST',
        `/admin/users/${emp.userId}/assign-role`,
        owner,
        { customRoleId: role.id },
      );
      expect([200, 201]).toContain(as.status);
    }
    // النطاق الافتراضي (الشهر الحالي) من الخادم نفسه — لا تواريخ
    // محسوبة محليًا حتى لا يختلف تقويم القاهرة عن UTC.
    const rep = await get('/finance/expenses', owner);
    expect(rep.status).toBe(200);
    monthFrom = rep.body.from as string;
    monthTo = rep.body.to as string;
    expect(monthFrom).toMatch(/^\d{4}-\d{2}-01$/);
    prevMonthDate = prevMonthMid(monthFrom);
    // فئة فريدة لهذا التشغيل — كل إجمالي مطلق يُقاس عليها وحدها.
    testCatName = `مصروفات اختبار ${TAG}`;
    const tc = await req('POST', '/finance/expense-categories', owner, {
      name: testCatName,
    });
    expect([200, 201]).toContain(tc.status);
    testCatId = tc.body.id as string;
  }, 120000);

  it('الفئات الخمس الجاهزة موجودة، والمالك يضيف فئة جديدة (تكرار الاسم 400)', async () => {
    const { status, body } = await get('/finance/expense-categories', owner);
    expect(status).toBe(200);
    const names = (body as any[]).map((c) => c.name);
    for (const d of [
      'رواتب الموظفين',
      'عمولات',
      'إيجارات',
      'لوازم للشركة',
      'استضافات',
    ]) {
      expect(names).toContain(d);
    }
    expect(names).toContain(testCatName);
    cats = body as any[];
    salariesId = cats.find((c) => c.name === 'رواتب الموظفين')!.id;
    rentId = cats.find((c) => c.name === 'إيجارات')!.id;
    hostingId = cats.find((c) => c.name === 'استضافات')!.id;
    const dup = await req('POST', '/finance/expense-categories', owner, {
      name: testCatName,
    });
    expect(dup.status).toBe(400);
  });

  it('بلا صلاحية: 403 على القراءة والإضافة؛ قراءة فقط: تقرأ بس (403 على إضافة/تعديل/مسح وفئات)', async () => {
    const noRead = await get('/finance/expenses', empNone.token);
    expect(noRead.status).toBe(403);
    const noCats = await get('/finance/expense-categories', empNone.token);
    expect(noCats.status).toBe(403);
    const noAdd = await req('POST', '/finance/expenses', empNone.token, {
      date: monthFrom,
      label: 'محاولة بلا صلاحية',
      amount: 10,
      categoryId: salariesId,
    });
    expect(noAdd.status).toBe(403);
    // القراءة فقط تقرأ التقرير والفئات…
    const view = await get('/finance/expenses', empView.token);
    expect(view.status).toBe(200);
    const viewCats = await get('/finance/expense-categories', empView.token);
    expect(viewCats.status).toBe(200);
    // …لكن أي كتابة 403.
    const add = await req('POST', '/finance/expenses', empView.token, {
      date: monthFrom,
      label: 'محاولة قراءة فقط',
      amount: 10,
      categoryId: salariesId,
    });
    expect(add.status).toBe(403);
    const addCat = await req(
      'POST',
      '/finance/expense-categories',
      empView.token,
      { name: 'محاولة' },
    );
    expect(addCat.status).toBe(403);
    const fakeId = '00000000-0000-0000-0000-000000000000';
    expect(
      (
        await req('PATCH', `/finance/expenses/${fakeId}`, empView.token, {
          amount: 5,
        })
      ).status,
    ).toBe(403);
    expect(
      (await req('DELETE', `/finance/expenses/${fakeId}`, empView.token))
        .status,
    ).toBe(403);
    expect(
      (
        await req(
          'PATCH',
          `/finance/expense-categories/${fakeId}`,
          empView.token,
          { name: 'س' },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await req(
          'DELETE',
          `/finance/expense-categories/${fakeId}`,
          empView.token,
        )
      ).status,
    ).toBe(403);
  });

  it('الإدارة تضيف مصروفات؛ التقرير الشهري وفترة من–إلى بإجماليات صح + فلتر فئة', async () => {
    const before = await get('/finance/expenses', owner);
    const baseTotal = Number(before.body.totals?.total ?? 0);
    // خط أساس النطاق الواسع (يشمل الشهر الماضي — تشغيلات سابقة
    // قد تكون تركت فيه مصروفات، فالفرق وحده هو المقياس).
    const wideBefore = await get(
      `/finance/expenses?from=${prevMonthDate.slice(0, 7)}-01&to=${monthTo}`,
      owner,
    );
    const wideBaseTotal = Number(wideBefore.body.totals?.total ?? 0);
    const mk = async (
      date: string,
      label: string,
      amount: number,
      categoryId: string,
      receiptUrl?: string,
    ) => {
      const r = await req('POST', '/finance/expenses', empManage.token, {
        date,
        label,
        amount,
        categoryId,
        ...(receiptUrl ? { receiptUrl } : {}),
      });
      expect([200, 201]).toContain(r.status);
      expect(r.body.categoryName).toBeTruthy();
      expect(r.body.createdByName).toBeTruthy();
      createdIds.push(r.body.id as string);
      return r.body;
    };
    await mk(monthFrom, `راتب موظف أ ${TAG}`, 5000, testCatId);
    await mk(
      monthFrom,
      `راتب موظف ب ${TAG}`,
      3000,
      testCatId,
      'https://example.com/receipt.jpg',
    );
    await mk(monthFrom, `إيجار مقر ${TAG}`, 2000, rentId);
    await mk(prevMonthDate, `استضافة الشهر الماضي ${TAG}`, 150, hostingId);
    // التقرير الشهري الافتراضي: الشهر الحالي فقط (10000 — بلا استضافة الشهر الماضي).
    const rep = await get('/finance/expenses', owner);
    expect(rep.status).toBe(200);
    expect(rep.body.from).toBe(monthFrom);
    expect(rep.body.to).toBe(monthTo);
    expect(Number(rep.body.totals.total) - baseTotal).toBe(10000);
    expect(Number(rep.body.totals.count)).toBeGreaterThanOrEqual(3);
    const byCat = new Map(
      (rep.body.totals.byCategory as any[]).map((c: any) => [
        c.categoryName,
        Number(c.total),
      ]),
    );
    expect(byCat.get(testCatName)).toBe(8000);
    expect(byCat.has('استضافات')).toBe(false);
    // فترة من–إلى تشمل الشهر الماضي: الإجمالي 10150.
    const wide = await get(
      `/finance/expenses?from=${prevMonthDate.slice(0, 7)}-01&to=${monthTo}`,
      owner,
    );
    expect(Number(wide.body.totals.total) - wideBaseTotal).toBe(10150);
    expect(
      new Map(
        (wide.body.totals.byCategory as any[]).map((c: any) => [
          c.categoryName,
          Number(c.total),
        ]),
      ).get('استضافات'),
    ).toBeGreaterThanOrEqual(150);
    // فلتر الفئة: فئة الاختبار بس.
    const filt = await get(`/finance/expenses?categoryId=${testCatId}`, owner);
    expect(Number(filt.body.totals.total)).toBe(8000);
    expect(
      (filt.body.items as any[]).every(
        (i: any) => i.categoryName === testCatName,
      ),
    ).toBe(true);
    // التفصيلة: الإيصال يظهر، واللي أضافه يظهر.
    const withReceipt = (rep.body.items as any[]).find(
      (i: any) => i.label === `راتب موظف ب ${TAG}`,
    );
    expect(withReceipt).toBeTruthy();
    expect(withReceipt.receiptUrl).toBe('https://example.com/receipt.jpg');
    expect(withReceipt.createdByName).toBeTruthy();
  });

  it('تعديل ومسح مصروف: الإجمالي يتحدث، والممسوح يختفي', async () => {
    const id = createdIds[0];
    const upd = await req('PATCH', `/finance/expenses/${id}`, empManage.token, {
      amount: 5500,
    });
    expect([200, 201]).toContain(upd.status);
    expect(Number(upd.body.amount)).toBe(5500);
    const rep = await get('/finance/expenses', owner);
    const byCat = new Map(
      (rep.body.totals.byCategory as any[]).map((c: any) => [
        c.categoryName,
        Number(c.total),
      ]),
    );
    expect(byCat.get(testCatName)).toBe(8500);
    // مسح مصروف الإيجار (الثالث المضاف — بتسمية هذا التشغيل).
    const rentItem = (rep.body.items as any[]).find(
      (i: any) => i.label === `إيجار مقر ${TAG}`,
    );
    expect(rentItem).toBeTruthy();
    const del = await req(
      'DELETE',
      `/finance/expenses/${rentItem.id}`,
      empManage.token,
    );
    expect([200, 201]).toContain(del.status);
    const after = await get('/finance/expenses', owner);
    expect(
      (after.body.items as any[]).some((i: any) => i.id === rentItem.id),
    ).toBe(false);
    // تعديل/مسح غير الموجود 404 (لا 500).
    const fakeId = '00000000-0000-0000-0000-000000000000';
    expect(
      (
        await req('PATCH', `/finance/expenses/${fakeId}`, empManage.token, {
          amount: 5,
        })
      ).status,
    ).toBe(404);
    expect(
      (await req('DELETE', `/finance/expenses/${fakeId}`, empManage.token))
        .status,
    ).toBe(404);
    // مبلغ غير صالح 400.
    const bad = await req('POST', '/finance/expenses', empManage.token, {
      date: monthFrom,
      label: 'مبلغ صفر',
      amount: 0,
      categoryId: testCatId,
    });
    expect(bad.status).toBe(400);
  });

  it('فئة مستخدمة لا تُمسح (400)؛ الفارغة تُمسح', async () => {
    const used = await req(
      'DELETE',
      `/finance/expense-categories/${testCatId}`,
      owner,
    );
    expect(used.status).toBe(400);
    const emptyName = `فئة فارغة ${TAG}`;
    const created = await req('POST', '/finance/expense-categories', owner, {
      name: emptyName,
    });
    expect([200, 201]).toContain(created.status);
    const del = await req(
      'DELETE',
      `/finance/expense-categories/${created.body.id}`,
      owner,
    );
    expect([200, 201]).toContain(del.status);
    const after = await get('/finance/expense-categories', owner);
    expect((after.body as any[]).some((c: any) => c.name === emptyName)).toBe(
      false,
    );
  });

  it('تقرير المالك المالي: التكاليف بالفئة والربح يطرحها (المعادلة كما هي)', async () => {
    const before = await get(
      `/finance/report?from=${monthFrom}&to=${monthTo}`,
      owner,
    );
    expect(before.status).toBe(200);
    const baseCosts = Number(before.body.totals.costs);
    const byCatBefore = new Map(
      (before.body.costsByCategory as any[]).map((c: any) => [
        c.categoryName,
        Number(c.total),
      ]),
    );
    const baseCat = Number(byCatBefore.get(testCatName) ?? 0);
    // مصروف جديد في فئة الاختبار — الفرق لازم يظهر في التكاليف والتفصيلة.
    const add = await req('POST', '/finance/expenses', empManage.token, {
      date: monthFrom,
      label: `مصروف تقرير ${TAG}`,
      amount: 700,
      categoryId: testCatId,
    });
    expect([200, 201]).toContain(add.status);
    const rep = await get(
      `/finance/report?from=${monthFrom}&to=${monthTo}`,
      owner,
    );
    expect(rep.status).toBe(200);
    const t = rep.body.totals;
    expect(Number(t.costs) - baseCosts).toBe(700);
    const byCat = new Map(
      (rep.body.costsByCategory as any[]).map((c: any) => [
        c.categoryName,
        Number(c.total),
      ]),
    );
    expect(Number(byCat.get(testCatName)) - baseCat).toBe(700);
    // المعادلة: paid + subscription + adRevenue − commission − refunded − costs = profit.
    const expected =
      Number(t.paid) +
      Number(t.subscription) +
      Number(t.adRevenue) -
      Number(t.commission) -
      Number(t.refunded) -
      Number(t.costs);
    expect(Number(t.profit)).toBeCloseTo(expected, 2);
  });

  it('إدخالات التدقيق تتسجل (إضافة/تعديل/مسح مصروف + إضافة فئة)', async () => {
    const { status, body } = await get('/admin/audit-log', owner);
    expect(status).toBe(200);
    const rows = Array.isArray(body) ? body : (body.rows ?? body.items ?? []);
    const actions = rows.map((r: any) => r.action);
    expect(actions).toContain('expense.created');
    expect(actions).toContain('expense.updated');
    expect(actions).toContain('expense.deleted');
    expect(actions).toContain('expense.category_created');
  });
});
