// مصروفات متكررة وتذكيرات (شريحة الميزانية 7/8، Ahmed 2026-12-08).
//
// Real HTTP against $API_BASE (default http://localhost:3000).
// The local API must be running with a seeded DB (SEED=true), like
// company-expenses.e2e-spec.ts. Every test builds its own fresh
// employees + rules, so it is safe to run alongside the other e2e specs.
//
// يغطي:
// - القواعد: إنشاء/تعديل/إيقاف/مسح + تحقق (يوم 1–31، مبلغ > 0، فئة موجودة).
// - الصلاحيات: بلا صلاحية 403 على كل شيء؛ قراءة فقط تقرأ بس (403 على
//   كل كتابة وتوليد)؛ إدارة تدير وتولّد؛ إنشاء الدورين نفسه يثبت أن
//   budget.view/manage قابلتان للمنح (GRANTABLE_DOMAINS).
// - التوليد: يولّد الحالّ يومه فقط في الشهر الحالي، ويولّد الكل في
//   شهر ماضٍ، ولا يكرر في توليد تانٍ (نفس الشهر 0 مولَّد)، وشهر
//   مستقبلي/فاسد 400؛ المصروف المولَّد يظهر في تقرير المصروفات
//   والتقرير المالي (المعادلة كما هي).
// - التذكيرات: متأخر (فات موعده ولم يُولَّد) + قرب موعد (خلال 7 أيام)
//   + البعيد خارج النافذة لا يظهر؛ المولَّد هذا الشهر لا يظهر متأخرًا
//   (ويظهر قرب موعد حين يقرب استحقاق الشهر التالي). التوقعات مشتقة
//   من «اليوم» الذي يرجعه الخادم فتصح في كل يوم من الشهر.
// - مسح قاعدة لا يمسح مصروفاتها المولَّدة؛ التدقيق يسجل الإنشاء والتوليد.
import { lettersOnlyName } from './letters-name';

// Typed view of the JSON this spec reads back from the API: every
// field the assertions below touch, with the type they rely on.
type ApiBody = {
  [key: string]: unknown;
  action: string;
  adRevenue: string;
  amount: number;
  body: ApiBody;
  categoryName: string;
  commission: number;
  costId: string;
  costs: string;
  counts: ApiBody;
  date: string;
  daysLeft: number;
  dueDate: number;
  employee: ApiBody;
  from: string;
  generated: ApiBody[];
  generatedThisMonth: boolean;
  id: string;
  isActive: boolean;
  items: ApiBody[];
  label: string;
  lb: string;
  lb2: string;
  ls: string;
  ls2: string;
  month: string;
  mustChangePassword: boolean;
  name: string;
  paid: number;
  profit: number;
  reason: string;
  refunded: string;
  rows: ApiBody[];
  ruleId: string;
  skipped: ApiBody[];
  status: string;
  subscription: string;
  tempPassword: string;
  to: string;
  today: string;
  token: string;
  total: number;
  totals: ApiBody;
  userId: string;
  windowDays: number;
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

async function freshEmployee(tag: string) {
  const owner = await ownerToken();
  const phone = freshPhone();
  const { status, body } = await req(
    'POST',
    '/admin/employees/with-user',
    owner,
    {
      phone,
      fullName: lettersOnlyName(`موظف متكررات ${tag}`),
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

// إزاحة شهر YYYY-MM بعدد شهور (سالب للرجوع).
function shiftMonth(month: string, n: number): string {
  const [y, m] = month.split('-').map(Number);
  const total = y * 12 + (m - 1) + n;
  const yy = Math.floor(total / 12);
  const mm = total - yy * 12 + 1;
  return `${yy}-${String(mm).padStart(2, '0')}`;
}

// آخر يوم في شهر YYYY-MM.
function lastDayOf(month: string): number {
  return new Date(
    Number(month.slice(0, 4)),
    Number(month.slice(5, 7)),
    0,
  ).getDate();
}

// تاريخ استحقاق يوم من الشهر، مقصوصًا لآخر يوم في الشهر.
function dueDateOf(month: string, dayOfMonth: number): string {
  const day = Math.min(dayOfMonth, lastDayOf(month));
  return `${month}-${String(day).padStart(2, '0')}`;
}

// الفرق بالأيام بين يومين YYYY-MM-DD (b − a).
function dayDiffStr(a: string, b: string): number {
  const pa = a.split('-').map(Number);
  const pb = b.split('-').map(Number);
  return Math.round(
    (Date.UTC(pb[0], pb[1] - 1, pb[2]) - Date.UTC(pa[0], pa[1] - 1, pa[2])) /
      86400000,
  );
}

// التذكير المتوقع بالضبط لقاعدة يومها dayOfMonth في يوم today،
// إن وُلّدت في شهر generatedMonth (null = لم تُولَّد). مرآة دقيقة
// لعقد classifyReminder الموثّق في recurring-expenses.ts:
// فات موعد هذا الشهر ولم تُولَّد → overdue؛ وإلا أقرب استحقاق
// (هذا الشهر أو التالي إن فات/تولّد) خلال 7 أيام → due-soon؛
// وغير ذلك لا تذكير. التوقعات تُشتق من «اليوم» الذي يرجعه الخادم
// في رد التذكيرات نفسه، فلا تنكسر عند يوم 1 ولا آخر الشهر ولا
// عبور منتصف الليل أثناء الـ suite (سبب فشل CI في 2026-12-21/22:
// قصّ «البعيد» عند 28 جعله داخل نافذة 7 أيام من يوم 21).
function expectedReminder(
  dayOfMonth: number,
  today: string,
  generatedMonth: string | null,
): { status: string; dueDate: string; daysLeft: number } | null {
  const month = today.slice(0, 7);
  const dueThisMonth = dueDateOf(month, dayOfMonth);
  if (generatedMonth !== month && dueThisMonth < today) {
    return {
      status: 'overdue',
      dueDate: dueThisMonth,
      daysLeft: dayDiffStr(today, dueThisMonth),
    };
  }
  const nextDue =
    dueThisMonth >= today
      ? dueThisMonth
      : dueDateOf(shiftMonth(month, 1), dayOfMonth);
  const left = dayDiffStr(today, nextDue);
  if (left < 0 || left > 7) return null;
  return { status: 'due-soon', dueDate: nextDue, daysLeft: left };
}

describe('budget-recurring (Ahmed 2026-12-08)', () => {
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
  let rentCatId = '';
  let salariesCatId = '';
  let month = '';
  let monthFrom = '';
  let monthTo = '';
  let prevMonth = '';
  let todayDay = 1;
  let notDueDay = 13;
  const TAG = Date.now();
  let rentRuleId = '';
  let salariesRuleId = '';
  let rentLabel = '';
  let salariesLabel = '';
  let overdueRuleId = '';
  let soonRuleId = '';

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
    // «اليوم» من الخادم نفسه (تقويم القاهرة) — لا تواريخ محسوبة محليًا.
    const rem = await get('/finance/recurring-reminders', owner);
    expect(rem.status).toBe(200);
    month = rem.body.month;
    expect(month).toMatch(/^\d{4}-\d{2}$/);
    todayDay = Number(rem.body.today.slice(8, 10));
    expect(rem.body.windowDays).toBe(7);
    // يوم لم يحلّ بعد في الشهر الحالي (لاختبار not_due_yet) —
    // مقصوص لآخر يوم فعلي في الشهر لا 28 (القصّ عند 28 كان
    // يجعل اليوم يحلّ فعلًا من يوم 28 لآخر الشهر فينكسر التوليد).
    // في آخر يوم من الشهر لا يوجد يوم مستقبلي أصلًا؛ اختبار
    // التوليد يتعامل مع تلك الحالة بتوقعات دقيقة منفصلة.
    notDueDay = Math.min(todayDay + 5, lastDayOf(month));
    const rep = await get('/finance/expenses', owner);
    expect(rep.status).toBe(200);
    monthFrom = rep.body.from;
    monthTo = rep.body.to;
    prevMonth = shiftMonth(month, -1);
    const cats = await get('/finance/expense-categories', owner);
    expect(cats.status).toBe(200);
    rentCatId = (cats.body as unknown as ApiBody[]).find(
      (c) => c.name === 'إيجارات',
    )!.id;
    salariesCatId = (cats.body as unknown as ApiBody[]).find(
      (c) => c.name === 'رواتب الموظفين',
    )!.id;
  }, 120000);

  it('القواعد: إنشاء + تحقق 400/404 + تعديل/إيقاف', async () => {
    rentLabel = `إيجار متكرر ${TAG}`;
    salariesLabel = `رواتب متكررة ${TAG}`;
    const rent = await req('POST', '/finance/recurring-rules', owner, {
      categoryId: rentCatId,
      label: rentLabel,
      amount: 2000,
      dayOfMonth: 1,
    });
    expect([200, 201]).toContain(rent.status);
    expect(rent.body.categoryName).toBe('إيجارات');
    expect(rent.body.isActive).toBe(true);
    expect(rent.body.generatedThisMonth).toBe(false);
    rentRuleId = rent.body.id;
    const sal = await req('POST', '/finance/recurring-rules', owner, {
      categoryId: salariesCatId,
      label: salariesLabel,
      amount: 5000,
      dayOfMonth: notDueDay,
    });
    expect([200, 201]).toContain(sal.status);
    salariesRuleId = sal.body.id;
    // تحقق: يوم خارج 1–31 ومبلغ صفر وفئة غير موجودة.
    expect(
      (
        await req('POST', '/finance/recurring-rules', owner, {
          categoryId: rentCatId,
          label: 'يوم صفر',
          amount: 10,
          dayOfMonth: 0,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await req('POST', '/finance/recurring-rules', owner, {
          categoryId: rentCatId,
          label: 'يوم 32',
          amount: 10,
          dayOfMonth: 32,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await req('POST', '/finance/recurring-rules', owner, {
          categoryId: rentCatId,
          label: 'مبلغ صفر',
          amount: 0,
          dayOfMonth: 1,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await req('POST', '/finance/recurring-rules', owner, {
          categoryId: '00000000-0000-0000-0000-000000000000',
          label: 'فئة وهمية',
          amount: 10,
          dayOfMonth: 1,
        })
      ).status,
    ).toBe(404);
    // تعديل المبلغ والبيان + إيقاف ثم تفعيل قاعدة مؤقتة.
    const upd = await req(
      'PATCH',
      `/finance/recurring-rules/${rentRuleId}`,
      owner,
      { amount: 2100 },
    );
    expect([200, 201]).toContain(upd.status);
    expect(Number(upd.body.amount)).toBe(2100);
    const tmp = await req('POST', '/finance/recurring-rules', owner, {
      categoryId: rentCatId,
      label: `قاعدة مؤقتة ${TAG}`,
      amount: 50,
      dayOfMonth: 15,
    });
    expect([200, 201]).toContain(tmp.status);
    const off = await req(
      'PATCH',
      `/finance/recurring-rules/${tmp.body.id}`,
      owner,
      { isActive: false },
    );
    expect(off.body.isActive).toBe(false);
    const on = await req(
      'PATCH',
      `/finance/recurring-rules/${tmp.body.id}`,
      owner,
      { isActive: true },
    );
    expect(on.body.isActive).toBe(true);
    const del = await req(
      'DELETE',
      `/finance/recurring-rules/${tmp.body.id}`,
      owner,
    );
    expect([200, 201]).toContain(del.status);
    // غير الموجود 404 (لا 500).
    const fakeId = '00000000-0000-0000-0000-000000000000';
    expect(
      (
        await req('PATCH', `/finance/recurring-rules/${fakeId}`, owner, {
          amount: 5,
        })
      ).status,
    ).toBe(404);
    expect(
      (await req('DELETE', `/finance/recurring-rules/${fakeId}`, owner)).status,
    ).toBe(404);
    // القائمة تحوي القاعدتين بالفئة والبيان.
    const list = await get('/finance/recurring-rules', owner);
    expect(list.status).toBe(200);
    const byId = new Map(
      (list.body as unknown as ApiBody[]).map((r: ApiBody) => [r.id, r]),
    );
    expect((byId.get(rentRuleId) as ApiBody)?.label).toBe(rentLabel);
    expect((byId.get(salariesRuleId) as ApiBody)?.categoryName).toBe(
      'رواتب الموظفين',
    );
  });

  it('الصلاحيات: بلا صلاحية 403 على كل شيء؛ قراءة فقط تقرأ بس؛ إدارة تدير', async () => {
    for (const p of [
      '/finance/recurring-rules',
      '/finance/recurring-reminders',
    ]) {
      expect((await get(p, empNone.token)).status).toBe(403);
    }
    expect(
      (
        await req('POST', '/finance/recurring-rules', empNone.token, {
          categoryId: rentCatId,
          label: 'محاولة',
          amount: 10,
          dayOfMonth: 1,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await req(
          'POST',
          '/finance/recurring-expenses/generate',
          empNone.token,
          {},
        )
      ).status,
    ).toBe(403);
    // القراءة فقط تقرأ القواعد والتذكيرات…
    expect((await get('/finance/recurring-rules', empView.token)).status).toBe(
      200,
    );
    expect(
      (await get('/finance/recurring-reminders', empView.token)).status,
    ).toBe(200);
    // …لكن أي كتابة أو توليد 403.
    const fakeId = '00000000-0000-0000-0000-000000000000';
    expect(
      (
        await req('POST', '/finance/recurring-rules', empView.token, {
          categoryId: rentCatId,
          label: 'محاولة',
          amount: 10,
          dayOfMonth: 1,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await req(
          'PATCH',
          `/finance/recurring-rules/${fakeId}`,
          empView.token,
          { amount: 5 },
        )
      ).status,
    ).toBe(403);
    expect(
      (await req('DELETE', `/finance/recurring-rules/${fakeId}`, empView.token))
        .status,
    ).toBe(403);
    expect(
      (
        await req(
          'POST',
          '/finance/recurring-expenses/generate',
          empView.token,
          {},
        )
      ).status,
    ).toBe(403);
    // الإدارة تنشئ قاعدة (ثم تمسحها — نظافة).
    const mk = await req('POST', '/finance/recurring-rules', empManage.token, {
      categoryId: rentCatId,
      label: `قاعدة إدارة ${TAG}`,
      amount: 100,
      dayOfMonth: 20,
    });
    expect([200, 201]).toContain(mk.status);
    expect(
      (
        await req(
          'DELETE',
          `/finance/recurring-rules/${mk.body.id}`,
          empManage.token,
        )
      ).status,
    ).toBe(200);
  });

  it('التوليد: الحالّ يومه فقط في الشهر الحالي، والكل في شهر ماضٍ، ولا تكرار', async () => {
    // «اليوم» طازج من الخادم: عبور منتصف الليل (أو الشهر) منذ
    // beforeAll لا يجب أن يكسّر التوقعات.
    const fresh = await get('/finance/recurring-reminders', owner);
    expect(fresh.status).toBe(200);
    todayDay = Number(fresh.body.today.slice(8, 10));
    if (fresh.body.month !== month) {
      month = fresh.body.month;
      prevMonth = shiftMonth(month, -1);
      const rep0 = await get('/finance/expenses', owner);
      expect(rep0.status).toBe(200);
      monthFrom = rep0.body.from;
      monthTo = rep0.body.to;
    }
    // الرواتب يومها notDueDay: لم يحلّ إلا إن كنا في آخر يوم من
    // الشهر (لا يوم مستقبلي أصلًا) أو عبر منتصف الليل إلى يومها.
    const salariesDue = Math.min(notDueDay, lastDayOf(month)) <= todayDay;
    const firstDelta = 2100 + (salariesDue ? 5000 : 0);
    const before = await get('/finance/expenses', owner);
    const baseTotal = Number(before.body.totals?.total ?? 0);
    const repBefore = await get(
      `/finance/report?from=${monthFrom}&to=${monthTo}`,
      owner,
    );
    const baseCosts = Number(repBefore.body.totals.costs);
    // التوليد الأول (إدارة): الإيجار يوم 1 حلّ → يُولَّد؛ الرواتب لم يحلّ يومها.
    const gen = await req(
      'POST',
      '/finance/recurring-expenses/generate',
      empManage.token,
      {},
    );
    expect([200, 201]).toContain(gen.status);
    expect(gen.body.month).toBe(month);
    expect(gen.body.counts.generated).toBe(salariesDue ? 2 : 1);
    const genRent = gen.body.generated.find(
      (g: ApiBody) => g.ruleId === rentRuleId,
    ) as ApiBody;
    expect(genRent).toBeTruthy();
    expect(genRent.date).toBe(monthFrom);
    expect(Number(genRent.amount)).toBe(2100);
    expect(genRent.label).toBe(`${rentLabel} — ${month}`);
    expect(genRent.costId).toBeTruthy();
    const skippedReasons = new Map(
      gen.body.skipped.map((s: ApiBody) => [s.ruleId, s.reason]),
    );
    if (salariesDue) {
      // آخر يوم في الشهر: الرواتب حلّ يومها فتُولَّد مع الإيجار.
      const genSal = gen.body.generated.find(
        (g: ApiBody) => g.ruleId === salariesRuleId,
      ) as ApiBody;
      expect(genSal).toBeTruthy();
      expect(genSal.date).toBe(dueDateOf(month, notDueDay));
      expect(Number(genSal.amount)).toBe(5000);
      expect(genSal.label).toBe(`${salariesLabel} — ${month}`);
      expect(skippedReasons.has(salariesRuleId)).toBe(false);
    } else {
      expect(skippedReasons.get(salariesRuleId)).toBe('not_due_yet');
    }
    // المصروف المولَّد في تقرير المصروفات + التقرير المالي (المعادلة كما هي).
    const after = await get('/finance/expenses', owner);
    expect(Number(after.body.totals.total) - baseTotal).toBe(firstDelta);
    expect(
      after.body.items.some(
        (i: ApiBody) => i.label === `${rentLabel} — ${month}`,
      ),
    ).toBe(true);
    const rep = await get(
      `/finance/report?from=${monthFrom}&to=${monthTo}`,
      owner,
    );
    const t = rep.body.totals;
    expect(Number(t.costs) - baseCosts).toBe(firstDelta);
    const expected =
      Number(t.paid) +
      Number(t.subscription) +
      Number(t.adRevenue) -
      Number(t.commission) -
      Number(t.refunded) -
      Number(t.costs);
    expect(Number(t.profit)).toBeCloseTo(expected, 2);
    // توليد تانٍ لنفس الشهر: 0 مولَّد — الإيجار already_generated.
    const gen2 = await req(
      'POST',
      '/finance/recurring-expenses/generate',
      empManage.token,
      {},
    );
    expect([200, 201]).toContain(gen2.status);
    expect(gen2.body.counts.generated).toBe(0);
    const skipped2 = new Map(
      gen2.body.skipped.map((s: ApiBody) => [s.ruleId, s.reason]),
    );
    expect(skipped2.get(rentRuleId)).toBe('already_generated');
    expect(skipped2.get(salariesRuleId)).toBe(
      salariesDue ? 'already_generated' : 'not_due_yet',
    );
    const after2 = await get('/finance/expenses', owner);
    expect(Number(after2.body.totals.total) - baseTotal).toBe(firstDelta);
    // شهر ماضٍ: الكل حلّ — القاعدتان معًا، ثم 0 في الإعادة.
    const past = await req(
      'POST',
      '/finance/recurring-expenses/generate',
      empManage.token,
      { month: prevMonth },
    );
    expect([200, 201]).toContain(past.status);
    expect(past.body.counts.generated).toBe(2);
    const past2 = await req(
      'POST',
      '/finance/recurring-expenses/generate',
      empManage.token,
      { month: prevMonth },
    );
    expect(past2.body.counts.generated).toBe(0);
    // شهر مستقبلي وفاسد 400.
    expect(
      (
        await req(
          'POST',
          '/finance/recurring-expenses/generate',
          empManage.token,
          { month: shiftMonth(month, 1) },
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await req(
          'POST',
          '/finance/recurring-expenses/generate',
          empManage.token,
          { month: '2026-13' },
        )
      ).status,
    ).toBe(400);
  });

  it('التذكيرات: متأخر + قرب موعد، والبعيد والمولَّد بحسب نافذة 7 أيام', async () => {
    // الإيجار مولَّد هذا الشهر → لا يظهر متأخرًا رغم أن يوم 1 فات؛
    // لكنه يظهر due-soon في آخر 7 أيام حين يقرب استحقاق الشهر
    // التالي (سلوك مقصود موثّق في recurring-expenses.ts).
    // قواعد جديدة: متأخرة (يوم 1 لم تُولَّد — وفي يوم 1 نفسه تكون
    // due-soon بـ 0 لا متأخرة)، قرب موعد (اليوم + 3)، بعيدة
    // (اليوم + 10، وآخر الشهر قد يقصّرها داخل النافذة).
    // «اليوم» طازج من الخادم قبل الإنشاء، والتوقعات النهائية
    // مشتقة من «اليوم» في رد التذكيرات نفسه — لا افتراض تاريخ.
    const fresh = await get('/finance/recurring-reminders', owner);
    expect(fresh.status).toBe(200);
    const freshMonth = fresh.body.today.slice(0, 7);
    const freshDay = Number(fresh.body.today.slice(8, 10));
    const overdue = await req('POST', '/finance/recurring-rules', owner, {
      categoryId: rentCatId,
      label: `إيجار متأخر ${TAG}`,
      amount: 111,
      dayOfMonth: 1,
    });
    expect([200, 201]).toContain(overdue.status);
    overdueRuleId = overdue.body.id;
    const lastDay = lastDayOf(freshMonth);
    const soonDay = Math.min(freshDay + 3, lastDay);
    const soon = await req('POST', '/finance/recurring-rules', owner, {
      categoryId: salariesCatId,
      label: `راتب قريب ${TAG}`,
      amount: 222,
      dayOfMonth: soonDay,
    });
    expect([200, 201]).toContain(soon.status);
    soonRuleId = soon.body.id;
    const farDay = Math.min(freshDay + 10, lastDay);
    const far = await req('POST', '/finance/recurring-rules', owner, {
      categoryId: salariesCatId,
      label: `راتب بعيد ${TAG}`,
      amount: 333,
      dayOfMonth: farDay,
    });
    expect([200, 201]).toContain(far.status);
    const farRuleId = far.body.id;
    const rem = await get('/finance/recurring-reminders', owner);
    expect(rem.status).toBe(200);
    expect(rem.body.today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const byRule = new Map(rem.body.items.map((i: ApiBody) => [i.ruleId, i]));
    // توقع دقيق لكل قاعدة من «اليوم» الذي أرجعه الخادم في هذا
    // الرد نفسه: الحالة وتاريخ الاستحقاق والأيام المتبقية، أو
    // الغياب التام إن كان خارج النافذة. الإيجار وُلّد في month
    // (شهر اختبار التوليد) — إن عبر الشهر منذ ذلك فهو غير مولَّد
    // في الشهر الجديد وتوقّعه يتبع ذلك بدقة أيضًا.
    const today = rem.body.today;
    const cases: Array<{
      ruleId: string;
      dayOfMonth: number;
      generatedMonth: string | null;
      amount: number;
    }> = [
      {
        ruleId: overdueRuleId,
        dayOfMonth: 1,
        generatedMonth: null,
        amount: 111,
      },
      {
        ruleId: soonRuleId,
        dayOfMonth: soonDay,
        generatedMonth: null,
        amount: 222,
      },
      {
        ruleId: farRuleId,
        dayOfMonth: farDay,
        generatedMonth: null,
        amount: 333,
      },
      {
        ruleId: rentRuleId,
        dayOfMonth: 1,
        generatedMonth: month,
        amount: 2100,
      },
    ];
    for (const c of cases) {
      const expected = expectedReminder(c.dayOfMonth, today, c.generatedMonth);
      const item = rem.body.items.find((i: ApiBody) => i.ruleId === c.ruleId);
      if (expected === null) {
        expect(item).toBeUndefined();
      } else if (!item) {
        throw new Error(
          `missing reminder for rule ${c.ruleId}: expected ${JSON.stringify(expected)} on ${today}`,
        );
      } else {
        expect(item.status).toBe(expected.status);
        expect(item.dueDate).toBe(expected.dueDate);
        expect(item.daysLeft).toBe(expected.daysLeft);
        expect(Number(item.amount)).toBe(c.amount);
      }
    }
    // المولَّدة لا تظهر متأخرة أبدًا ما دامت في شهر توليدها.
    if (today.slice(0, 7) === month) {
      expect(byRule.get(rentRuleId)?.status).not.toBe('overdue');
    }
    // القراءة فقط ترى التذكيرات أيضًا.
    expect(
      (await get('/finance/recurring-reminders', empView.token)).status,
    ).toBe(200);
    // نظافة: مسح القاعدة البعيدة (بلا توليد).
    expect(
      (await req('DELETE', `/finance/recurring-rules/${farRuleId}`, owner))
        .status,
    ).toBe(200);
  });

  it('مسح قاعدة لا يمسح مصروفاتها المولَّدة؛ والتدقيق يسجل الإنشاء والتوليد', async () => {
    // الرواتب وُلّدت في الشهر الماضي — مسح القاعدة يبقي مصروفها.
    const del = await req(
      'DELETE',
      `/finance/recurring-rules/${salariesRuleId}`,
      owner,
    );
    expect([200, 201]).toContain(del.status);
    const past = await get(
      `/finance/expenses?from=${prevMonth}-01&to=${prevMonth}-28`,
      owner,
    );
    expect(past.status).toBe(200);
    expect(
      past.body.items.some(
        (i: ApiBody) => i.label === `${salariesLabel} — ${prevMonth}`,
      ),
    ).toBe(true);
    const list = await get('/finance/recurring-rules', owner);
    expect(
      (list.body as unknown as ApiBody[]).some(
        (r: ApiBody) => r.id === salariesRuleId,
      ),
    ).toBe(false);
    expect(
      (await req('DELETE', `/finance/recurring-rules/${salariesRuleId}`, owner))
        .status,
    ).toBe(404);
    // نظافة: مسح قاعدتي التذكيرات.
    expect(
      (await req('DELETE', `/finance/recurring-rules/${overdueRuleId}`, owner))
        .status,
    ).toBe(200);
    expect(
      (await req('DELETE', `/finance/recurring-rules/${soonRuleId}`, owner))
        .status,
    ).toBe(200);
    // التدقيق.
    const { status, body } = await get('/admin/audit-log', owner);
    expect(status).toBe(200);
    const rows = Array.isArray(body)
      ? (body as unknown as ApiBody[])
      : (body.rows ?? body.items ?? []);
    const actions = rows.map((r: ApiBody) => r.action);
    expect(actions).toContain('budget.recurring_rule_created');
    expect(actions).toContain('budget.recurring_generated');
  });
});
