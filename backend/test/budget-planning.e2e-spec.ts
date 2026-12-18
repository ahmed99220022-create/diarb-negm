// الميزانية التخطيطية (منسق ميزانية الشركة — شريحة 6، Ahmed 2026-12-08).
//
// Real HTTP against $API_BASE (default http://localhost:3000).
// The local API must be running with a seeded DB (SEED=true), like
// company-expenses.e2e-spec.ts. Every test builds its own fresh
// employees + category + budgets, so it is safe to run alongside
// the other e2e specs.
//
// يغطي:
// - تحديد ميزانية شهرية لفئة (تكرار الفئة+الشهر 400، شهر فاسد 400،
//   مبلغ صفر 400، فئة غير موجودة 404، واللي حددها يظهر).
// - الصلاحيات: بلا صلاحية 403 على القراءة والتحديد والنسخ؛ قراءة
//   فقط تقرأ بس (403 على تحديد/تعديل/مسح/نسخ)؛ إدارة تحدد وتعدّل
//   وتمسح وتنسخ.
// - تقرير المقارنة: المخطط والفعلي والمتبقي ونسبة الاستهلاك لكل
//   فئة + الإجمالي العام؛ صف «غير مصنّف» للفعلي بلا فئة.
// - التجاوز: فعلي فوق المخطط → overBudget + نسبة فوق 100 + متبقي
//   سالب (الأحمر نفسه في الواجهة — يثبته اختبار العرض السلوكي).
// - نسخ شهر كامل لشهر جديد (المحددة أصلًا تُترك وتُعدّ skipped).
// - تعديل/مسح ميزانية: المقارنة تتحدث فورًا؛ والتدقيق يسجل
//   budget.created/copied.
import { lettersOnlyName } from './letters-name';
interface ApiBody {
  amount: unknown;
  budgets: ApiBodyBudgets;
  categoryId: string;
  copied: number;
  employee: ApiBodyEmployee;
  from: string;
  fromMonth: string;
  id: string;
  items: ApiBody;
  month: string;
  mustChangePassword: boolean;
  rows: ApiBody;
  setAt: unknown;
  setByName: unknown;
  skipped: number;
  tempPassword: string;
  token: string;
  toMonth: string;
  totals: ApiBodyTotals;
  userId: string;
  [key: string]: unknown;
}
interface ApiBodyItem {
  action: unknown;
  actual: number;
  categoryName: string;
  overBudget: boolean;
  planned: unknown;
  remaining: unknown;
  usedPercent: unknown;
}
type ApiBodyBudgets = ApiBodyBudgetsItem[];
interface ApiBodyEmployee {
  id: string;
  userId: string;
}
interface ApiBodyTotals {
  actual: number;
  categoriesCount: number;
  overBudgetCount: number;
  planned: number;
  remaining: number;
  usedPercent: number;
}
interface ApiBodyBudgetsItem {
  amount: unknown;
  categoryId: string;
  id: string;
  setAt: unknown;
  setByName: unknown;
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
      fullName: lettersOnlyName(`موظف ميزانية ${tag}`),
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
  // جلسة كلمة المرور المؤقتة تُرفض على مسارات الإدارة (403) — نفس
  // نمط security-finish: تغييرها ثم دخول جديد بكلمة المرور الدائمة.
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

describe('budget-planning (Ahmed 2026-12-08)', () => {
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
  let month = '';
  let monthFrom = '';
  // عزل كل تشغيل عن غيره: فئة وتسميات فريدة لكل تشغيل، والصفوف
  // المطلقة تُقاس عليها وحدها؛ والإجماليات بالفروقات عن خط الأساس.
  const TAG = Date.now();
  let testCatId = '';
  let testCatName = '';
  let budgetId = '';
  // شهران متتاليان فريدان لكل تشغيل — لاختبار النسخ بعدّ دقيق
  // (الشهور مشتركة على المنصة، فشهر ثابت كانت ستتراكم فيه
  // ميزانيات التشغيلات السابقة وتكسر العدّ المطلق — نفس علة
  // الإجماليات في مواصفة المصروفات).
  const COPY_YEAR = 2031 + (TAG % 7);
  const COPY_MON = 1 + (TAG % 10); // 1–10 حتى يبقى التالي في نفس السنة
  const COPY_FROM = `${COPY_YEAR}-${String(COPY_MON).padStart(2, '0')}`;
  const COPY_TO = `${COPY_YEAR}-${String(COPY_MON + 1).padStart(2, '0')}`;

  beforeAll(async () => {
    owner = await ownerToken();
    empView = await freshEmployee('قراءة');
    empManage = await freshEmployee('إدارة');
    empNone = await freshEmployee('بلا-صلاحية');
    // دور قراءة فقط + دور إدارة — إنشاؤهما نفسه يثبت أن الصلاحيتين
    // قابلتان للمنح (GRANTABLE_DOMAINS) وإلا 400 هنا.
    const viewRole = await req('POST', '/admin/roles', owner, {
      name: `bud-view-${Date.now()}`,
      permissions: ['budget.view'],
    });
    expect([200, 201]).toContain(viewRole.status);
    const manageRole = await req('POST', '/admin/roles', owner, {
      name: `bud-manage-${Date.now()}`,
      permissions: ['budget.manage'],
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
    // الشهر الافتراضي (الشهر الحالي) من الخادم نفسه — لا تواريخ
    // محسوبة محليًا حتى لا يختلف تقويم القاهرة عن UTC.
    const rep = await get('/finance/budget-comparison', owner);
    expect(rep.status).toBe(200);
    month = rep.body.month;
    monthFrom = rep.body.from;
    expect(month).toMatch(/^\d{4}-(0[1-9]|1[0-2])$/);
    expect(monthFrom).toMatch(/^\d{4}-\d{2}-01$/);
    // فئة فريدة لهذا التشغيل — كل رقم مطلق يُقاس عليها وحدها.
    testCatName = `فئة ميزانية اختبار ${TAG}`;
    const tc = await req('POST', '/finance/expense-categories', owner, {
      name: testCatName,
    });
    expect([200, 201]).toContain(tc.status);
    testCatId = tc.body.id;
  }, 120000);

  it('الإدارة تحدد ميزانية شهرية لفئة (المكرر 400، الشهر الفاسد 400، المبلغ صفر 400، الفئة غير الموجودة 404)', async () => {
    const r = await req('POST', '/finance/budgets', empManage.token, {
      categoryId: testCatId,
      month,
      amount: 10000,
    });
    expect([200, 201]).toContain(r.status);
    expect(r.body.categoryId).toBe(testCatId);
    expect(r.body.month).toBe(month);
    expect(Number(r.body.amount)).toBe(10000);
    expect(r.body.setByName).toBeTruthy();
    expect(r.body.setAt).toBeTruthy();
    budgetId = r.body.id;
    // الفئة + الشهر = صف واحد — تكرارهما 400.
    const dup = await req('POST', '/finance/budgets', empManage.token, {
      categoryId: testCatId,
      month,
      amount: 5000,
    });
    expect(dup.status).toBe(400);
    // شهر فاسد 400 (التحقق في الـ DTO قبل الخدمة).
    expect(
      (
        await req('POST', '/finance/budgets', empManage.token, {
          categoryId: testCatId,
          month: '2026-13',
          amount: 100,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await req('POST', '/finance/budgets', empManage.token, {
          categoryId: testCatId,
          month: '2026-1',
          amount: 100,
        })
      ).status,
    ).toBe(400);
    // مبلغ صفر 400.
    expect(
      (
        await req('POST', '/finance/budgets', empManage.token, {
          categoryId: testCatId,
          month,
          amount: 0,
        })
      ).status,
    ).toBe(400);
    // فئة غير موجودة 404.
    expect(
      (
        await req('POST', '/finance/budgets', empManage.token, {
          categoryId: '00000000-0000-0000-0000-000000000000',
          month,
          amount: 100,
        })
      ).status,
    ).toBe(404);
  });

  it('بلا صلاحية: 403 على القراءة والتحديد والنسخ؛ قراءة فقط: تقرأ بس (403 على كل كتابة)', async () => {
    expect(
      (await get('/finance/budget-comparison', empNone.token)).status,
    ).toBe(403);
    expect(
      (
        await req('POST', '/finance/budgets', empNone.token, {
          categoryId: testCatId,
          month,
          amount: 10,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await req('POST', '/finance/budgets/copy', empNone.token, {
          fromMonth: COPY_FROM,
          toMonth: COPY_TO,
        })
      ).status,
    ).toBe(403);
    // القراءة فقط تقرأ المقارنة…
    const view = await get('/finance/budget-comparison', empView.token);
    expect(view.status).toBe(200);
    expect(view.body.month).toBe(month);
    // …لكن أي كتابة 403 (الحارس قبل الخدمة — فلا 404 يتسرب).
    expect(
      (
        await req('POST', '/finance/budgets', empView.token, {
          categoryId: testCatId,
          month,
          amount: 10,
        })
      ).status,
    ).toBe(403);
    const fakeId = '00000000-0000-0000-0000-000000000000';
    expect(
      (
        await req('PATCH', `/finance/budgets/${fakeId}`, empView.token, {
          amount: 5,
        })
      ).status,
    ).toBe(403);
    expect(
      (await req('DELETE', `/finance/budgets/${fakeId}`, empView.token)).status,
    ).toBe(403);
    expect(
      (
        await req('POST', '/finance/budgets/copy', empView.token, {
          fromMonth: COPY_FROM,
          toMonth: COPY_TO,
        })
      ).status,
    ).toBe(403);
  });

  it('المقارنة: مخطط وفعلي ومتبقي ونسبة لكل فئة + إجمالي عام؛ والفعلي بلا فئة صف «غير مصنّف»', async () => {
    const before = await get('/finance/budget-comparison', owner);
    expect(before.status).toBe(200);
    const baseActual = Number(before.body.totals?.actual ?? 0);
    const baseUncat = Number(
      (asArray(before.body.rows) ?? []).find(
        (r) => r.categoryName === 'غير مصنّف',
      )?.actual ?? 0,
    );
    // مصروفان فعليان في الشهر الحالي: 8000 في فئة الاختبار + 500 بلا فئة.
    const mk = async (
      date: string,
      label: string,
      amount: number,
      categoryId?: string,
    ) => {
      const r = await req('POST', '/finance/expenses', owner, {
        date,
        label,
        amount,
        ...(categoryId ? { categoryId } : {}),
      });
      expect([200, 201]).toContain(r.status);
      return r.body;
    };
    await mk(monthFrom, `مصروف ميزانية أ ${TAG}`, 8000, testCatId);
    await mk(monthFrom, `مصروف بلا فئة ${TAG}`, 500);
    const rep = await get('/finance/budget-comparison', owner);
    expect(rep.status).toBe(200);
    expect(rep.body.month).toBe(month);
    expect(rep.body.from).toBe(monthFrom);
    const rows = new Map(
      asArray(rep.body.rows).map((r) => [r.categoryName, r] as const),
    );
    // فئة الاختبار: مخطط 10000، فعلي 8000، متبقي 2000، 80%، بلا تجاوز.
    const testRow = rows.get(testCatName)!;
    expect(testRow).toBeTruthy();
    expect(Number(testRow.planned)).toBe(10000);
    expect(Number(testRow.actual)).toBe(8000);
    expect(Number(testRow.remaining)).toBe(2000);
    expect(Number(testRow.usedPercent)).toBe(80);
    expect(testRow.overBudget).toBe(false);
    // «غير مصنّف»: مخطط صفر، فعلي زاد 500، متجاوز، بلا نسبة.
    const uncat = rows.get('غير مصنّف')!;
    expect(uncat).toBeTruthy();
    expect(Number(uncat.planned)).toBe(0);
    expect(Number(uncat.actual) - baseUncat).toBe(500);
    expect(uncat.overBudget).toBe(true);
    expect(uncat.usedPercent).toBeNull();
    // الإجمالي العام: الفعلي زاد 8500 عن خط الأساس.
    expect(Number(rep.body.totals.actual) - baseActual).toBe(8500);
    // الميزانيات المحددة تظهر بمن حددها ومتى.
    const b = rep.body.budgets.find((x) => x.categoryId === testCatId)!;
    expect(b).toBeTruthy();
    expect(Number(b.amount)).toBe(10000);
    expect(b.setByName).toBeTruthy();
    expect(b.setAt).toBeTruthy();
  });

  it('التجاوز: فعلي فوق المخطط → overBudget ونسبة فوق 100 ومتبقي سالب', async () => {
    const add = await req('POST', '/finance/expenses', owner, {
      date: monthFrom,
      label: `مصروف تجاوز ${TAG}`,
      amount: 3000,
      categoryId: testCatId,
    });
    expect([200, 201]).toContain(add.status);
    const rep = await get('/finance/budget-comparison', owner);
    const row = (asArray(rep.body.rows) ?? []).find(
      (r) => r.categoryName === testCatName,
    )!;
    expect(row).toBeTruthy();
    expect(Number(row.planned)).toBe(10000);
    expect(Number(row.actual)).toBe(11000);
    expect(Number(row.remaining)).toBe(-1000);
    expect(Number(row.usedPercent)).toBe(110);
    expect(row.overBudget).toBe(true);
    expect(Number(rep.body.totals.overBudgetCount)).toBeGreaterThanOrEqual(1);
  });

  it('نسخ شهر كامل لشهر جديد: المنسوخ يُعدّ، والمحددة أصلًا تُترك (skipped)', async () => {
    const set = await req('POST', '/finance/budgets', empManage.token, {
      categoryId: testCatId,
      month: COPY_FROM,
      amount: 7000,
    });
    expect([200, 201]).toContain(set.status);
    const copy = await req('POST', '/finance/budgets/copy', empManage.token, {
      fromMonth: COPY_FROM,
      toMonth: COPY_TO,
    });
    expect([200, 201]).toContain(copy.status);
    expect(copy.body).toEqual({
      fromMonth: COPY_FROM,
      toMonth: COPY_TO,
      copied: 1,
      skipped: 0,
    });
    const rep = await get(`/finance/budget-comparison?month=${COPY_TO}`, owner);
    expect(rep.status).toBe(200);
    const row = (asArray(rep.body.rows) ?? []).find(
      (r) => r.categoryName === testCatName,
    )!;
    expect(row).toBeTruthy();
    expect(Number(row.planned)).toBe(7000);
    expect(Number(row.actual)).toBe(0);
    expect(Number(row.usedPercent)).toBe(0);
    expect(row.overBudget).toBe(false);
    // نسخ ثانٍ: لا جديد يُنسخ، والموجودة تُحسب skipped.
    const copy2 = await req('POST', '/finance/budgets/copy', empManage.token, {
      fromMonth: COPY_FROM,
      toMonth: COPY_TO,
    });
    expect(copy2.body).toEqual({
      fromMonth: COPY_FROM,
      toMonth: COPY_TO,
      copied: 0,
      skipped: 1,
    });
    // نفس الشهر من–إلى 400.
    expect(
      (
        await req('POST', '/finance/budgets/copy', empManage.token, {
          fromMonth: COPY_FROM,
          toMonth: COPY_FROM,
        })
      ).status,
    ).toBe(400);
  });

  it('تعديل ومسح ميزانية: المقارنة تتحدث فورًا، والممسوحة تختفي', async () => {
    const upd = await req(
      'PATCH',
      `/finance/budgets/${budgetId}`,
      empManage.token,
      { amount: 12000 },
    );
    expect([200, 201]).toContain(upd.status);
    expect(Number(upd.body.amount)).toBe(12000);
    const rep = await get('/finance/budget-comparison', owner);
    const row = (asArray(rep.body.rows) ?? []).find(
      (r) => r.categoryName === testCatName,
    )!;
    expect(Number(row.planned)).toBe(12000);
    expect(Number(row.actual)).toBe(11000);
    expect(Number(row.remaining)).toBe(1000);
    expect(Number(row.usedPercent)).toBeCloseTo(91.67, 2);
    expect(row.overBudget).toBe(false);
    const del = await req(
      'DELETE',
      `/finance/budgets/${budgetId}`,
      empManage.token,
    );
    expect([200, 201]).toContain(del.status);
    const after = await get('/finance/budget-comparison', owner);
    expect((after.body.budgets ?? []).some((b) => b.id === budgetId)).toBe(
      false,
    );
    // الصف بقي فعليًا فقط: مخطط صفر، فعلي 11000، متجاوز.
    const rowAfter = (asArray(after.body.rows) ?? []).find(
      (r) => r.categoryName === testCatName,
    )!;
    expect(Number(rowAfter.planned)).toBe(0);
    expect(Number(rowAfter.actual)).toBe(11000);
    expect(rowAfter.overBudget).toBe(true);
    // تعديل/مسح غير الموجود 404 (لا 500).
    const fakeId = '00000000-0000-0000-0000-000000000000';
    expect(
      (
        await req('PATCH', `/finance/budgets/${fakeId}`, empManage.token, {
          amount: 5,
        })
      ).status,
    ).toBe(404);
    expect(
      (await req('DELETE', `/finance/budgets/${fakeId}`, empManage.token))
        .status,
    ).toBe(404);
  });

  it('النطاق: شهر بلا ميزانيات ولا مصروفات صفر؛ وشهر فاسد 400', async () => {
    const empty = await get('/finance/budget-comparison?month=2030-01', owner);
    expect(empty.status).toBe(200);
    expect(empty.body.month).toBe('2030-01');
    expect(empty.body.rows).toEqual([]);
    expect(empty.body.totals).toEqual({
      planned: 0,
      actual: 0,
      remaining: 0,
      usedPercent: 0,
      overBudgetCount: 0,
      categoriesCount: 0,
    });
    expect(
      (await get('/finance/budget-comparison?month=2026-13', owner)).status,
    ).toBe(400);
    expect(
      (await get('/finance/budget-comparison?month=2026-1', owner)).status,
    ).toBe(400);
  });

  it('إدخالات التدقيق تتسجل (تحديد ميزانية + نسخ شهر)', async () => {
    const { status, body } = await get('/admin/audit-log', owner);
    expect(status).toBe(200);
    const rows = Array.isArray(body) ? body : (body.rows ?? body.items ?? []);
    const actions = asArray(rows).map((r) => r.action);
    expect(actions).toContain('budget.created');
    expect(actions).toContain('budget.copied');
  });
});
