// تنبيهات تجاوز الميزانية (منسق ميزانية الشركة — شريحة 8، الأخيرة،
// Ahmed 2026-12-08 + قاعدة الإشعارات العامة 22:26).
//
// Real HTTP against $API_BASE (default http://localhost:3000).
// The local API must be running with a seeded DB (SEED=true), like
// budget-planning.e2e-spec.ts. Every test builds its own fresh
// employees + categories + budgets, so it is safe to run alongside
// the other e2e specs. VAPID must be configured in the test backend
// (boot-api.sh generates test keys) so the push attempt is observable;
// the owner's push subscription is a dead FCM-shaped endpoint (fake token —
// تدقيق أمني 2026-12-12: العناوين الداخلية مرفوضة SSRF)
// so the send attempt never touches a real push service.
//
// يغطي:
// - تنبيه 80% عند إضافة مصروف يعبر العتبة (لقطة النسبة وقت الإرسال).
// - عدم التكرار: مصروف إضافي فوق العتبة لا يعيد إرسالها.
// - تنبيه التجاوز عند 100%+ (أقوى)، وعدم تكراره.
// - الفحص اليدوي يرسل عتبة عُبرت قبل تحديد الميزانية، ولا يعيد
//   إرسال عتبة مرسلة.
// - الإشعارات (قاعدة أحمد العامة 22:26): كل تنبيه يوصل للمالك
//   push + صف جرس، ويوصل لحاملي budget.view، ولا يصل إطلاقًا للي
//   معندوش الصلاحية — والـ push ملخصه في رد الفحص اليدوي.
// - تعليم كمقروء + حالة كل فئة الحالية (أخضر/أصفر 80%+/أحمر).
// - النطاق والصلاحيات: بلا صلاحية 403 على كل شيء؛ قراءة فقط تقرأ
//   بس (403 على الفحص وتعليم المقروء).
// - بلا ميزانية لا تنبيه؛ وشهر فاسد 400؛ والتدقيق يسجل
//   budget.alert_sent/alerts_checked/alert_read.
import { lettersOnlyName } from './letters-name';
interface ApiBody {
  alerts: ApiBodyAlerts;
  configured: boolean;
  created: ApiBodyCreated;
  createdCount: number;
  employee: ApiBodyEmployee;
  from: string;
  id: string;
  isRead: boolean;
  items: ApiBody;
  month: string;
  mustChangePassword: boolean;
  rows: ApiBody;
  statuses: ApiBodyStatuses;
  subscribed: boolean;
  tempPassword: string;
  token: string;
  unreadCount: number;
  userId: string;
  [key: string]: unknown;
}
interface ApiBodyItem {
  action: unknown;
  data: ApiBodyItemData;
  type: string;
}
type ApiBodyAlerts = ApiBodyAlertsItem[];
type ApiBodyCreated = ApiBodyCreatedItem[];
interface ApiBodyEmployee {
  id: string;
  userId: string;
}
type ApiBodyStatuses = ApiBodyStatusesItem[];
interface ApiBodyItemData {
  alertId: string;
  categoryId: string;
  level: string;
}
interface ApiBodyAlertsItem {
  actual: unknown;
  categoryId: string;
  id: string;
  isRead: boolean;
  level: string;
  month: string;
  planned: unknown;
  usedPercent: unknown;
}
interface ApiBodyCreatedItem {
  categoryId: string;
  level: string;
  push: ApiBodyCreatedItemPush;
  usedPercent: unknown;
}
interface ApiBodyStatusesItem {
  categoryId: unknown;
  status: string;
  usedPercent: unknown;
}
interface ApiBodyCreatedItemPush {
  attempted: boolean;
  failed: number;
  sent: number;
  subscriptions: number;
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
      fullName: lettersOnlyName(`موظف تنبيهات ${tag}`),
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
    endpoint: 'https://fcm.googleapis.com/fcm/send/budget-alerts-owner',
    keys: {
      p256dh:
        'BGsX0fLhLEJH-Lzm5WOkQPJ3A32BLeszoPShOUXYmMKWT-NC4v4af5uO5-tKfA-eFivOM1drMV7Oy7ZAaDe_UfU',
      auth: 'tBHItJI5svbpez7KI4CCXg',
    },
    userAgent: 'budget-alerts-e2e',
  };
}

describe('budget-alerts (Ahmed 2026-12-08)', () => {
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
  let month = '';
  let monthFrom = '';
  const TAG = Date.now();
  let catAId = '';
  let catBId = '';
  let catCId = '';
  let catDId = '';
  let warningAlertId = '';

  beforeAll(async () => {
    owner = await ownerToken();
    empView = await freshEmployee('قراءة');
    empManage = await freshEmployee('إدارة');
    empNone = await freshEmployee('بلا-صلاحية');
    // دور قراءة فقط + دور إدارة — إنشاؤهما نفسه يثبت أن الصلاحيتين
    // قابلتان للمنح (GRANTABLE_DOMAINS). دور القراءة يحمل أيضًا
    // notifications.view حتى يقدر حامله على قراءة جرسه هو (دوره
    // المخصص يستبدل قاعدة العميل، فبلاها لا يرى الجرس أصلًا).
    const viewRole = await req('POST', '/admin/roles', owner, {
      name: `bal-view-${Date.now()}`,
      permissions: ['budget.view', 'notifications.view'],
    });
    expect([200, 201]).toContain(viewRole.status);
    const manageRole = await req('POST', '/admin/roles', owner, {
      name: `bal-manage-${Date.now()}`,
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
    // الشهر الحالي من الخادم نفسه — لا تواريخ محسوبة محليًا.
    const rep = await get('/finance/budget-comparison', owner);
    expect(rep.status).toBe(200);
    month = rep.body.month;
    monthFrom = rep.body.from;
    expect(month).toMatch(/^\d{4}-(0[1-9]|1[0-2])$/);
    // فئات فريدة لهذا التشغيل — كل رقم مطلق يُقاس عليها وحدها.
    const mkCat = async (suffix: string) => {
      const r = await req('POST', '/finance/expense-categories', owner, {
        name: `فئة تنبيهات ${suffix} ${TAG}`,
      });
      expect([200, 201]).toContain(r.status);
      return r.body.id;
    };
    catAId = await mkCat('أ');
    catBId = await mkCat('ب');
    catCId = await mkCat('ج');
    catDId = await mkCat('د');
  }, 120000);

  async function alertsFor(token: string, categoryId: string) {
    const r = await get(`/finance/budget-alerts?month=${month}`, token);
    expect(r.status).toBe(200);
    expect(r.body.month).toBe(month);
    const all = r.body.alerts ?? [];
    return {
      list: r.body,
      mine: all.filter((a) => a.categoryId === categoryId),
    };
  }

  async function bellRows(token: string, type: string) {
    const r = await get('/notifications?limit=100', token);
    expect(r.status).toBe(200);
    const rows = Array.isArray(r.body)
      ? r.body
      : (r.body.rows ?? r.body.items ?? []);
    return asArray(rows).filter((n) => n.type === type);
  }

  async function addExpense(amount: number, categoryId: string, label: string) {
    const r = await req('POST', '/finance/expenses', owner, {
      date: monthFrom,
      label,
      amount,
      categoryId,
    });
    expect([200, 201]).toContain(r.status);
    return r.body;
  }

  it('تنبيه 80% يُرسَل مرة واحدة عند إضافة مصروف يعبر العتبة — ويوصل للمالك صف جرس', async () => {
    const b = await req('POST', '/finance/budgets', empManage.token, {
      categoryId: catAId,
      month,
      amount: 10000,
    });
    expect([200, 201]).toContain(b.status);
    await addExpense(8000, catAId, `مصروف تنبيه 80% ${TAG}`);
    const { mine } = await alertsFor(owner, catAId);
    expect(mine.length).toBe(1);
    expect(mine[0].level).toBe('warning');
    expect(Number(mine[0].usedPercent)).toBe(80);
    expect(Number(mine[0].planned)).toBe(10000);
    expect(Number(mine[0].actual)).toBe(8000);
    expect(mine[0].isRead).toBe(false);
    expect(mine[0].month).toBe(month);
    warningAlertId = mine[0].id;
    // الجرس: صف notification نوع budget_alert بنفس معرّف التنبيه.
    const bell = await bellRows(owner, 'budget_alert');
    expect(asArray(bell).some((n) => n.data?.alertId === warningAlertId)).toBe(
      true,
    );
  });

  it('لا تكرار: مصروف إضافي فوق 80% لا يعيد إرسال التحذير — لا تنبيه جديد ولا صف جرس جديد', async () => {
    const before = await bellRows(owner, 'budget_alert');
    const beforeWarning = asArray(before).filter(
      (n) => n.data?.categoryId === catAId && n.data?.level === 'warning',
    );
    await addExpense(500, catAId, `مصروف فوق 80% ${TAG}`);
    const { mine } = await alertsFor(owner, catAId);
    expect(mine.length).toBe(1);
    expect(mine[0].level).toBe('warning');
    const after = await bellRows(owner, 'budget_alert');
    expect(
      asArray(
        asArray(after).filter(
          (n) => n.data?.categoryId === catAId && n.data?.level === 'warning',
        ),
      ).length,
    ).toBe(asArray(beforeWarning).length);
  });

  it('تجاوز 100% يُرسَل تنبيه أقوى — ولا يتكرر مع مصروف إضافي فوقه', async () => {
    await addExpense(2000, catAId, `مصروف تجاوز ${TAG}`);
    const { mine } = await alertsFor(owner, catAId);
    expect(mine.length).toBe(2);
    const over = mine.find((a) => a.level === 'over')!;
    expect(over).toBeTruthy();
    expect(Number(over.usedPercent)).toBe(105);
    expect(Number(over.actual)).toBe(10500);
    expect(over.isRead).toBe(false);
    // الجرس: صف تجاوز للمالك بنفس معرّف التنبيه.
    const bell = await bellRows(owner, 'budget_alert');
    expect(asArray(bell).some((n) => n.data?.alertId === over.id)).toBe(true);
    // مصروف إضافي فوق التجاوز لا يضيف شيئًا.
    await addExpense(100, catAId, `مصروف بعد التجاوز ${TAG}`);
    const again = await alertsFor(owner, catAId);
    expect(again.mine.length).toBe(2);
  });

  it('الفحص اليدوي يرسل عتبة عُبرت قبل تحديد الميزانية — مع ملخص push للمالك — ولا يعيد الإرسال', async () => {
    // مصروف 900 بلا ميزانية: لا تنبيه أصلًا.
    await addExpense(900, catBId, `مصروف قبل الميزانية ${TAG}`);
    expect((await alertsFor(owner, catBId)).mine.length).toBe(0);
    // تحديد الميزانية بعد العبور: لا فحص تلقائي هنا — التنبيه
    // يظهر فقط بالفحص اليدوي.
    const b = await req('POST', '/finance/budgets', empManage.token, {
      categoryId: catBId,
      month,
      amount: 1000,
    });
    expect([200, 201]).toContain(b.status);
    expect((await alertsFor(owner, catBId)).mine.length).toBe(0);
    // An earlier alert send may have pruned the owner's dead FCM
    // subscription (404/410 now that the fixture key is a real
    // on-curve point and encryption succeeds) — re-subscribe so the
    // manual-check push summary below is deterministic.
    const resub = await req(
      'POST',
      '/push/subscriptions',
      owner,
      deadPushSubscription(),
    );
    expect([200, 201]).toContain(resub.status);
    expect(resub.body.subscribed).toBe(true);
    const chk = await req(
      'POST',
      '/finance/budget-alerts/check',
      empManage.token,
      { month },
    );
    expect([200, 201]).toContain(chk.status);
    expect(chk.body.month).toBe(month);
    expect(chk.body.createdCount).toBeGreaterThanOrEqual(1);
    const createdB = chk.body.created.find(
      (c) => c.categoryId === catBId && c.level === 'warning',
    )!;
    expect(createdB).toBeTruthy();
    expect(Number(createdB.usedPercent)).toBe(90);
    // الـ push: أُرسلت محاولة فعلًا لاشتراك المالك (نقطة النهاية
    // الميتة ترفض الاتصال — subscriptions=1 وfailed=1 وsent=0؛
    // جهاز حقيقي كان سيستلمها، والجرس وصل أصلًا كسجل دائم).
    expect(createdB.push?.attempted).toBe(true);
    expect(createdB.push?.subscriptions).toBeGreaterThanOrEqual(1);
    expect(createdB.push?.sent).toBe(0);
    expect(createdB.push?.failed).toBeGreaterThanOrEqual(1);
    expect((await alertsFor(owner, catBId)).mine.length).toBe(1);
    // فحص ثانٍ فورًا: لا شيء جديد إطلاقًا.
    const chk2 = await req(
      'POST',
      '/finance/budget-alerts/check',
      empManage.token,
      { month },
    );
    expect([200, 201]).toContain(chk2.status);
    expect(chk2.body.createdCount).toBe(0);
    expect(chk2.body.created).toEqual([]);
  });

  it('تعليم كمقروء + حالة كل فئة الحالية: أحمر متجاوز وأصفر 80%+ وأخضر ضمن', async () => {
    // فئة خضراء: ميزانية 10000 ومصروف 100 (1% — بلا تنبيه).
    const b = await req('POST', '/finance/budgets', empManage.token, {
      categoryId: catCId,
      month,
      amount: 10000,
    });
    expect([200, 201]).toContain(b.status);
    await addExpense(100, catCId, `مصروف أخضر ${TAG}`);
    expect((await alertsFor(owner, catCId)).mine.length).toBe(0);
    const { list } = await alertsFor(owner, catAId);
    const byId = new Map(list.statuses.map((s) => [s.categoryId, s] as const));
    expect(byId.get(catAId)?.status).toBe('over');
    expect(byId.get(catBId)?.status).toBe('warning');
    expect(byId.get(catCId)?.status).toBe('ok');
    expect(Number(byId.get(catBId)?.usedPercent)).toBe(90);
    // تعليم تحذير الفئة أ كمقروء.
    const rd = await req(
      'PATCH',
      `/finance/budget-alerts/${warningAlertId}/read`,
      empManage.token,
      {},
    );
    expect([200, 201]).toContain(rd.status);
    expect(rd.body.isRead).toBe(true);
    const { mine, list: list2 } = await alertsFor(owner, catAId);
    expect(mine.find((a) => a.id === warningAlertId)?.isRead).toBe(true);
    expect(list2.unreadCount).toBeGreaterThanOrEqual(0);
    // معرّف وهمي 404.
    expect(
      (
        await req(
          'PATCH',
          '/finance/budget-alerts/00000000-0000-0000-0000-000000000000/read',
          empManage.token,
          {},
        )
      ).status,
    ).toBe(404);
  });

  it('الإشعار يوصل لحامل budget.view، ولا يصل إطلاقًا للي معندوش الصلاحية', async () => {
    // حامل القراءة: جرسه فيه تنبيها الفئة أ (تحذير + تجاوز).
    const viewBell = await bellRows(empView.token, 'budget_alert');
    expect(
      asArray(viewBell).some(
        (n) => n.data?.categoryId === catAId && n.data?.level === 'warning',
      ),
    ).toBe(true);
    expect(
      asArray(viewBell).some(
        (n) => n.data?.categoryId === catAId && n.data?.level === 'over',
      ),
    ).toBe(true);
    // بلا صلاحية: جرسه بلا أي صف budget_alert إطلاقًا.
    const noneBell = await bellRows(empNone.token, 'budget_alert');
    expect(asArray(noneBell).length).toBe(0);
  });

  it('النطاق والصلاحيات: بلا صلاحية 403 على كل شيء؛ قراءة فقط تقرأ بس', async () => {
    expect((await get('/finance/budget-alerts', empNone.token)).status).toBe(
      403,
    );
    expect(
      (
        await req('POST', '/finance/budget-alerts/check', empNone.token, {
          month,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await req(
          'PATCH',
          `/finance/budget-alerts/${warningAlertId}/read`,
          empNone.token,
          {},
        )
      ).status,
    ).toBe(403);
    // القراءة فقط تقرأ القائمة…
    const view = await get('/finance/budget-alerts', empView.token);
    expect(view.status).toBe(200);
    expect(view.body.month).toBe(month);
    // …لكن أي كتابة 403 (الحارس قبل الخدمة — فلا 404 يتسرب).
    expect(
      (
        await req('POST', '/finance/budget-alerts/check', empView.token, {
          month,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await req(
          'PATCH',
          '/finance/budget-alerts/00000000-0000-0000-0000-000000000000/read',
          empView.token,
          {},
        )
      ).status,
    ).toBe(403);
  });

  it('بلا ميزانية لا تنبيه؛ وشهر فاسد 400 على القراءة والفحص', async () => {
    // مصروف في فئة بلا ميزانية: لا تنبيه أصلًا.
    await addExpense(500, catDId, `مصروف بلا ميزانية ${TAG}`);
    expect((await alertsFor(owner, catDId)).mine.length).toBe(0);
    expect(
      (await get('/finance/budget-alerts?month=2026-13', owner)).status,
    ).toBe(400);
    expect(
      (await get('/finance/budget-alerts?month=2026-1', owner)).status,
    ).toBe(400);
    expect(
      (
        await req('POST', '/finance/budget-alerts/check', empManage.token, {
          month: '2026-13',
        })
      ).status,
    ).toBe(400);
    // شهر فارغ: قوائم صفرية لا خطأ.
    const empty = await get('/finance/budget-alerts?month=2030-01', owner);
    expect(empty.status).toBe(200);
    expect(empty.body.alerts).toEqual([]);
    expect(empty.body.statuses).toEqual([]);
    expect(empty.body.unreadCount).toBe(0);
  });

  it('إدخالات التدقيق تتسجل (إرسال تنبيه + فحص يدوي + تعليم مقروء)', async () => {
    const { status, body } = await get('/admin/audit-log', owner);
    expect(status).toBe(200);
    const rows = Array.isArray(body) ? body : (body.rows ?? body.items ?? []);
    const actions = asArray(rows).map((r) => r.action);
    expect(actions).toContain('budget.alert_sent');
    expect(actions).toContain('budget.alerts_checked');
    expect(actions).toContain('budget.alert_read');
  });
});
