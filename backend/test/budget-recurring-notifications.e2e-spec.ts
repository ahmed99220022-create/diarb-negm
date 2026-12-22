// إشعارات التذكيرات المتكررة (متابعة شريحة الميزانية 7/8، Ahmed 2026-12-08).
//
// Real HTTP against $API_BASE (default http://localhost:3000).
// The local API must be running with a seeded DB (SEED=true), like
// budget-recurring.e2e-spec.ts. Every test builds its own fresh
// employees + rules, so it is safe to run alongside the other e2e specs.
// VAPID must be configured in the test backend (boot-api.sh generates
// test keys) so the push attempt is observable; the owner's push
// subscription is a dead FCM-shaped endpoint (fake token;
// تدقيق أمني 2026-12-12: العناوين الداخلية مرفوضة SSRF).
//
// يغطي:
// - الفحص اليدوي يرسل تذكير القادم (خلال 7 أيام) والمتأخر لمنشئ
//   القاعدة والمالك (push + صف جرس) — مع ملخص push في الرد.
// - لا يصل شيء لغير المعنيين: حامل budget.view (لم ينشئ القاعدة)
//   وبلا صلاحية — جرسهما بلا أي صف recurring_reminder.
// - لا تكرار: فحص ثانٍ فورًا createdCount: 0 والجرس ثابت.
// - انتقال قادم ← متأخر (بتعديل يوم القاعدة) يرسل تنبيهًا ثانيًا
//   مرة واحدة فقط، ثم صفر.
// - الصلاحيات: قراءة فقط وبلا صلاحية 403 على الفحص؛ بلا توكن 401.
// - التدقيق يسجل budget.recurring_reminders_checked /
//   budget.recurring_reminder_sent.
// - القاعدة المتوقفة أو المولَّدة هذا الشهر لا تُنبَّه.
import { lettersOnlyName } from './letters-name';
interface ApiBody {
  configured: boolean;
  created: ApiBodyCreated;
  createdCount: number;
  employee: ApiBodyEmployee;
  generated: ApiBodyGenerated;
  id: string;
  items: ApiBody;
  month: string;
  mustChangePassword: boolean;
  rows: ApiBody;
  subscribed: boolean;
  tempPassword: string;
  today: string;
  token: string;
  userId: string;
  [key: string]: unknown;
}
interface ApiBodyItem {
  action: unknown;
  bodyAr: string;
  data: ApiBodyItemData;
  id: string;
  name: string;
  titleAr: string;
  type: string;
}
type ApiBodyCreated = ApiBodyCreatedItem[];
interface ApiBodyEmployee {
  id: string;
  userId: string;
}
type ApiBodyGenerated = ApiBodyGeneratedItem[];
interface ApiBodyItemData {
  categoryName: string;
  level: string;
  ruleId: string;
}
interface ApiBodyCreatedItem {
  dueMonth: string;
  level: string;
  push: ApiBodyCreatedItemPush;
  ruleId: string;
}
interface ApiBodyGeneratedItem {
  ruleId: string;
}
interface ApiBodyCreatedItemPush {
  attempted: boolean;
  failed: unknown;
  sent: unknown;
  subscriptions: unknown;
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
      fullName: lettersOnlyName(`موظف تذكيرات ${tag}`),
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

// اشتراك push ميت: نقطة نهاية ترفض الاتصال فورًا (port 9) —
// محاولة الإرسال تفشل بسرعة دون لمس أي خدمة push حقيقية.
function deadPushSubscription() {
  return {
    endpoint: 'https://fcm.googleapis.com/fcm/send/recurring-reminders-owner',
    keys: {
      p256dh:
        'BGsX0fLhLEJH-Lzm5WOkQPJ3A32BLeszoPShOUXYmMKWT-NC4v4af5uO5-tKfA-eFivOM1drMV7Oy7ZAaDe_UfU',
      auth: 'tBHItJI5svbpez7KI4CCXg',
    },
    userAgent: 'recurring-reminders-e2e',
  };
}

describe('budget-recurring-notifications (إشعارات التذكيرات المتكررة)', () => {
  jest.setTimeout(60000);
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
  let todayDay = 1;
  let soonDay = 1;
  const TAG = Date.now();
  let overdueRuleId = '';
  let soonRuleId = '';
  let ownerRuleId = '';
  let farRuleId = '';
  let hasFarRule = false;
  let transRuleId = '';

  beforeAll(async () => {
    owner = await ownerToken();
    empView = await freshEmployee('قراءة');
    empManage = await freshEmployee('إدارة');
    empNone = await freshEmployee('بلا-صلاحية');
    // دور قراءة فقط + دور إدارة — إنشاؤهما نفسه يثبت أن الصلاحيتين
    // قابلتان للمنح (GRANTABLE_DOMAINS). الدوران يحملان أيضًا
    // notifications.view حتى يقدر حاملاهما على قراءة جرسهما هو.
    const viewRole = await req('POST', '/admin/roles', owner, {
      name: `recn-view-${Date.now()}`,
      permissions: ['budget.view', 'notifications.view'],
    });
    expect([200, 201]).toContain(viewRole.status);
    const manageRole = await req('POST', '/admin/roles', owner, {
      name: `recn-manage-${Date.now()}`,
      permissions: ['budget.manage', 'notifications.view'],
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
    // الـ push قابل للقياس فقط إن كان VAPID مهيأ في باكند الاختبار
    // (boot-api.sh يولّد مفاتيح اختبار) — وإلا يفشل الإعداد صراحةً.
    const vapid = await get('/push/vapid-public-key');
    expect(vapid.status).toBe(200);
    expect(vapid.body.configured).toBe(true);
    const sub = await req(
      'POST',
      '/push/subscriptions',
      owner,
      deadPushSubscription(),
    );
    expect([200, 201]).toContain(sub.status);
    expect(sub.body.subscribed).toBe(true);
    // «اليوم» والشهر من الخادم نفسه (تقويم القاهرة).
    const rem = await get('/finance/recurring-reminders', owner);
    expect(rem.status).toBe(200);
    month = rem.body.month;
    expect(month).toMatch(/^\d{4}-\d{2}$/);
    todayDay = Number(rem.body.today.slice(8, 10));
    expect(todayDay).toBeGreaterThan(1);
    soonDay = todayDay + 3 <= 28 ? todayDay + 3 : 28;
    const cats = await get('/finance/expense-categories', owner);
    expect(cats.status).toBe(200);
    rentCatId = asArray(cats.body).find((c) => c.name === 'إيجارات')!.id;
    salariesCatId = asArray(cats.body).find(
      (c) => c.name === 'رواتب الموظفين',
    )!.id;
    // قواعد الاختبار — ينشئها موظف الإدارة (فهو المنشئ الذي يُنبَّه).
    const mk = async (
      token: string,
      categoryId: string,
      label: string,
      amount: number,
      dayOfMonth: number,
    ) => {
      const r = await req('POST', '/finance/recurring-rules', token, {
        categoryId,
        label,
        amount,
        dayOfMonth,
      });
      expect([200, 201]).toContain(r.status);
      return r.body.id;
    };
    overdueRuleId = await mk(
      empManage.token,
      rentCatId,
      `إيجار تنبيه متأخر ${TAG}`,
      111,
      1,
    );
    soonRuleId = await mk(
      empManage.token,
      salariesCatId,
      `راتب تنبيه قريب ${TAG}`,
      222,
      soonDay,
    );
    // قاعدة أنشأها المالك نفسه: هو المنشئ والمالك معًا — صف جرس واحد.
    ownerRuleId = await mk(
      owner,
      rentCatId,
      `إيجار تنبيه المالك ${TAG}`,
      333,
      1,
    );
    // قاعدة بعيدة (اليوم + 10) — لا تذكير لها ولا تنبيه (إن أمكن يومها).
    if (todayDay + 10 <= 28) {
      farRuleId = await mk(
        empManage.token,
        salariesCatId,
        `راتب تنبيه بعيد ${TAG}`,
        444,
        todayDay + 10,
      );
      hasFarRule = true;
    }
  }, 120000);

  async function bellRows(token: string, type: string) {
    const r = await get('/notifications?limit=100', token);
    expect(r.status).toBe(200);
    const rows = Array.isArray(r.body)
      ? r.body
      : (r.body.rows ?? r.body.items ?? []);
    return asArray(rows).filter((n) => n.type === type);
  }

  async function check(token?: string) {
    return req('POST', '/finance/recurring-reminders/check', token, {});
  }

  it('الفحص اليدوي يرسل القادم والمتأخر لمنشئ القاعدة والمالك — مع ملخص push', async () => {
    const chk = await check(empManage.token);
    expect([200, 201]).toContain(chk.status);
    expect(chk.body.month).toBe(month);
    expect(chk.body.createdCount).toBeGreaterThanOrEqual(3);
    const created = chk.body.created;
    const byRule = new Map(created.map((c) => [c.ruleId, c] as const));
    // المتأخر (إيجار يوم 1) والقادم (راتب بعد 3 أيام) وقاعدة المالك.
    expect(byRule.get(overdueRuleId)?.level).toBe('overdue');
    expect(byRule.get(soonRuleId)?.level).toBe('due-soon');
    expect(byRule.get(ownerRuleId)?.level).toBe('overdue');
    expect(byRule.get(overdueRuleId)?.dueMonth).toBe(month);
    if (hasFarRule) expect(byRule.has(farRuleId)).toBe(false);
    // الـ push: محاولة فعلية خرجت لاشتراك المالك الميت (يرفض الاتصال).
    const withPush = created.find((c) => c.push?.attempted === true)!;
    expect(withPush).toBeTruthy();
    expect(Number(withPush.push.subscriptions)).toBeGreaterThanOrEqual(1);
    expect(Number(withPush.push.sent)).toBe(0);
    expect(Number(withPush.push.failed)).toBeGreaterThanOrEqual(1);
    // الجرس: المنشئ يصله تذكيراه (متأخر + قادم) بنص عربي.
    const creatorBell = await bellRows(empManage.token, 'recurring_reminder');
    const creatorByRule = new Map(
      asArray(creatorBell).map((n) => [n.data?.ruleId, n] as const),
    );
    expect(creatorByRule.has(overdueRuleId)).toBe(true);
    expect(creatorByRule.has(soonRuleId)).toBe(true);
    const od = creatorByRule.get(overdueRuleId)!;
    expect(od.titleAr).toContain('مصروف متكرر متأخر');
    expect(od.bodyAr).toContain('لم يُولَّد بعد');
    const sn = creatorByRule.get(soonRuleId)!;
    expect(sn.titleAr).toContain('مصروف متكرر قرب موعده');
    expect(sn.data?.categoryName).toBe('رواتب الموظفين');
    // الجرس: المالك يصله الثلاثة — وقاعدته هو صف واحد لا صفان.
    const ownerBell = await bellRows(owner, 'recurring_reminder');
    const ownerByRule = new Map(
      asArray(ownerBell).map((n) => [n.data?.ruleId, n] as const),
    );
    expect(ownerByRule.has(overdueRuleId)).toBe(true);
    expect(ownerByRule.has(soonRuleId)).toBe(true);
    expect(ownerByRule.has(ownerRuleId)).toBe(true);
    expect(
      asArray(asArray(ownerBell).filter((n) => n.data?.ruleId === ownerRuleId))
        .length,
    ).toBe(1);
    if (hasFarRule) expect(ownerByRule.has(farRuleId)).toBe(false);
  });

  it('لا يصل شيء لغير المعنيين: حامل budget.view وبلا صلاحية جرسهما فارغ من التذكيرات', async () => {
    // حامل budget.view لم ينشئ أي قاعدة — لا يصله تنبيه تذكير إطلاقًا.
    expect(
      asArray(await bellRows(empView.token, 'recurring_reminder')).length,
    ).toBe(0);
    // بلا صلاحية: إما 403 على الجرس أو جرس فارغ — وفي الحالتين لا صف.
    const r = await get('/notifications?limit=100', empNone.token);
    if (r.status === 200) {
      const rows = Array.isArray(r.body)
        ? r.body
        : (r.body.rows ?? r.body.items ?? []);
      expect(
        asArray(asArray(rows).filter((n) => n.type === 'recurring_reminder'))
          .length,
      ).toBe(0);
    } else {
      expect(r.status).toBe(403);
    }
  });

  it('فحص ثانٍ فورًا: صفر تنبيهات جديدة — والجرس ثابت (لا تكرار)', async () => {
    const beforeCreator = await bellRows(empManage.token, 'recurring_reminder');
    const beforeOwner = await bellRows(owner, 'recurring_reminder');
    const chk = await check(owner);
    expect([200, 201]).toContain(chk.status);
    expect(chk.body.createdCount).toBe(0);
    expect(chk.body.created).toEqual([]);
    expect(
      asArray(await bellRows(empManage.token, 'recurring_reminder')).length,
    ).toBe(asArray(beforeCreator).length);
    expect(asArray(await bellRows(owner, 'recurring_reminder')).length).toBe(
      asArray(beforeOwner).length,
    );
  });

  it('انتقال قادم ← متأخر يرسل تنبيهًا ثانيًا مرة واحدة فقط، ثم صفر', async () => {
    // قاعدة قادمة جديدة (اليوم + 3): الفحص يرسل due-soon.
    const r = await req('POST', '/finance/recurring-rules', empManage.token, {
      categoryId: salariesCatId,
      label: `راتب انتقال ${TAG}`,
      amount: 555,
      dayOfMonth: soonDay,
    });
    expect([200, 201]).toContain(r.status);
    transRuleId = r.body.id;
    const chk1 = await check(empManage.token);
    expect([200, 201]).toContain(chk1.status);
    const c1 = chk1.body.created.find((c) => c.ruleId === transRuleId)!;
    expect(c1?.level).toBe('due-soon');
    // تعديل يومها إلى 1 (فات) → صارت متأخرة: الفحص يرسل overdue.
    const upd = await req(
      'PATCH',
      `/finance/recurring-rules/${transRuleId}`,
      empManage.token,
      { dayOfMonth: 1 },
    );
    expect([200, 201]).toContain(upd.status);
    const chk2 = await check(empManage.token);
    expect([200, 201]).toContain(chk2.status);
    const c2 = chk2.body.created.find((c) => c.ruleId === transRuleId)!;
    expect(c2?.level).toBe('overdue');
    // والجرس عند المنشئ يحمل التنبيهين معًا (مستويان مختلفان).
    const bell = await bellRows(empManage.token, 'recurring_reminder');
    const mine = asArray(bell).filter((n) => n.data?.ruleId === transRuleId);
    expect(asArray(mine).length).toBe(2);
    expect(
      asArray(mine)
        .map((n) => n.data?.level)
        .sort(),
    ).toEqual(['due-soon', 'overdue']);
    // فحص ثالث فورًا: صفر — المتأخر لا يعيد نفسه.
    const chk3 = await check(empManage.token);
    expect(chk3.body.createdCount).toBe(0);
    expect(
      asArray(
        asArray(await bellRows(empManage.token, 'recurring_reminder')).filter(
          (n) => n.data?.ruleId === transRuleId,
        ),
      ).length,
    ).toBe(2);
  });

  it('الصلاحيات: قراءة فقط وبلا صلاحية 403 على الفحص؛ بلا توكن 401', async () => {
    expect((await check(empView.token)).status).toBe(403);
    expect((await check(empNone.token)).status).toBe(403);
    expect((await check(undefined)).status).toBe(401);
  });

  it('التدقيق يسجل الفحص والإرسال', async () => {
    const { status, body } = await get('/admin/audit-log', owner);
    expect(status).toBe(200);
    const rows = Array.isArray(body) ? body : (body.rows ?? body.items ?? []);
    const actions = asArray(rows).map((r) => r.action);
    expect(actions).toContain('budget.recurring_reminders_checked');
    expect(actions).toContain('budget.recurring_reminder_sent');
  });

  it('القاعدة المتوقفة أو المولَّدة هذا الشهر لا تُنبَّه — ثم نظافة القواعد', async () => {
    // متوقفة: قاعدة يوم 1 (كانت ستكون متأخرة) تُوقف قبل الفحص.
    const off = await req('POST', '/finance/recurring-rules', empManage.token, {
      categoryId: rentCatId,
      label: `إيجار متوقف ${TAG}`,
      amount: 666,
      dayOfMonth: 1,
    });
    expect([200, 201]).toContain(off.status);
    const offId = off.body.id;
    expect(
      (
        await req(
          'PATCH',
          `/finance/recurring-rules/${offId}`,
          empManage.token,
          { isActive: false },
        )
      ).status,
    ).toBe(200);
    // مولَّدة: قاعدة يوم 1 تُولَّد في الشهر الحالي ثم يُفحص.
    const gen = await req('POST', '/finance/recurring-rules', empManage.token, {
      categoryId: rentCatId,
      label: `إيجار مولَّد ${TAG}`,
      amount: 777,
      dayOfMonth: 1,
    });
    expect([200, 201]).toContain(gen.status);
    const genId = gen.body.id;
    const g = await req(
      'POST',
      '/finance/recurring-expenses/generate',
      empManage.token,
      {},
    );
    expect([200, 201]).toContain(g.status);
    expect(g.body.generated.some((x) => x.ruleId === genId)).toBe(true);
    const chk = await check(empManage.token);
    expect([200, 201]).toContain(chk.status);
    const created = chk.body.created;
    expect(created.some((c) => c.ruleId === offId)).toBe(false);
    expect(created.some((c) => c.ruleId === genId)).toBe(false);
    // نظافة: مسح كل قواعد الاختبار (التنبيهات المرسلة تبقى سجلًا).
    for (const id of [
      overdueRuleId,
      soonRuleId,
      ownerRuleId,
      transRuleId,
      offId,
      genId,
      ...(hasFarRule ? [farRuleId] : []),
    ]) {
      expect(
        (await req('DELETE', `/finance/recurring-rules/${id}`, owner)).status,
      ).toBe(200);
    }
  });
});
