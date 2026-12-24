// تنبيهات تجاوز الميزانية (منسق ميزانية الشركة — شريحة 8، الأخيرة،
// Ahmed 2026-12-08) — تثبيتات الواجهة. الاختبار السلوكي: يُستخرج
// كتلة «تنبيهات الميزانية» من index.html وتُنفَّذ فعلًا (vm) مع
// بدائل بسيطة، ثم يُستدعى adminBudgetAlerts() بصفتي إدارة وقراءة
// فقط — لإثبات قاعدة أحمد (20:34): اللي معاه قراءة فقط ميشوفش
// زر «فحص التنبيهات» ولا زر «تعليم كمقروء» أصلًا — مش متعطلين
// ولا باهتين، غير موجودين في الصفحة إطلاقًا؛ ولإثبات ألوان حالة
// كل فئة (أخضر/أصفر 80%+/أحمر متجاوز) والنسبة وقت الإرسال.
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);

function alertsSlice(): string {
  const start = HTML.indexOf('var BUDGET_ALERTS = {');
  const end = HTML.indexOf('/* ---------- العمولات والمتابعة');
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return HTML.slice(start, end);
}

type BudgetAlertsSandbox = {
  console: Console;
  escJs: (s: string | number | null | undefined) => string;
  esc: (s: string | number | null | undefined) => string;
  escU: (s: string | number | null | undefined) => string;
  egp: (n: number | null | undefined) => string;
  fmt: (n: number | null | undefined) => string;
  dateISO: () => string;
  cairoToday: () => string;
  canNow: (domain: string, action: string) => boolean;
  apiGet: () => Promise<Record<string, never>>;
  apiPost: () => Promise<Record<string, never>>;
  apiPatch: () => Promise<Record<string, never>>;
  render: () => undefined;
  guardPerm: () => boolean;
  srvErrMsg: () => string;
  w6ConfirmDo: () => undefined;
  toast: () => undefined;
  budgetMonthDefault: () => string;
  BUDGET_ALERTS?: {
    data: unknown;
    month: string;
    loading: boolean;
    error: string | null;
  };
  adminBudgetAlerts?: () => string;
};

function runAlerts(canManage: boolean, canView: boolean, data: unknown) {
  const sandbox: BudgetAlertsSandbox = {
    console,
    escJs: (s: string | number | null | undefined) =>
      String(s ?? '')
        .replace(/\\/g, '\\\\')
        .replace(/'/g, "\\'"),
    esc: (s: string | number | null | undefined) =>
      String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;'),
    escU: (s: string | number | null | undefined) =>
      '<bdi data-no-i18n data-user-content>' +
      String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;') +
      '</bdi>',
    egp: (n: number | null | undefined) => `${Number(n || 0)} ج.م`,
    fmt: (n: number | null | undefined) => String(Number(n || 0)),
    dateISO: () => '2026-12-08',
    cairoToday: () => '2026-12-08',
    canNow: (domain: string, action: string) => {
      if (domain !== 'budget') return false;
      if (action === 'm') return canManage;
      return canView;
    },
    apiGet: () => Promise.resolve({}),
    apiPost: () => Promise.resolve({}),
    apiPatch: () => Promise.resolve({}),
    render: () => undefined,
    guardPerm: () => false,
    srvErrMsg: () => 'خطأ',
    w6ConfirmDo: () => undefined,
    toast: () => undefined,
    budgetMonthDefault: () => '2026-12',
  };
  vm.createContext(sandbox);
  vm.runInContext(alertsSlice(), sandbox);
  if (!sandbox.BUDGET_ALERTS || !sandbox.adminBudgetAlerts) {
    throw new Error(
      'BUDGET_ALERTS/adminBudgetAlerts was not defined by the frontend slice',
    );
  }
  sandbox.BUDGET_ALERTS.data = data;
  sandbox.BUDGET_ALERTS.month = '2026-12';
  sandbox.BUDGET_ALERTS.loading = false;
  sandbox.BUDGET_ALERTS.error = null;
  return sandbox.adminBudgetAlerts();
}

const FIXTURE = {
  month: '2026-12',
  alerts: [
    {
      id: 'a1',
      categoryId: 'c1',
      categoryName: 'رواتب الموظفين',
      month: '2026-12',
      level: 'warning',
      usedPercent: 80,
      planned: 10000,
      actual: 8000,
      isRead: false,
      sentAt: '2026-12-08T10:00:00.000Z',
    },
    {
      id: 'a2',
      categoryId: 'c1',
      categoryName: 'رواتب الموظفين',
      month: '2026-12',
      level: 'over',
      usedPercent: 105,
      planned: 10000,
      actual: 10500,
      isRead: true,
      sentAt: '2026-12-08T11:00:00.000Z',
    },
  ],
  statuses: [
    {
      categoryId: 'c1',
      categoryName: 'رواتب الموظفين',
      planned: 10000,
      actual: 10500,
      remaining: -500,
      usedPercent: 105,
      overBudget: true,
      status: 'over',
    },
    {
      categoryId: 'c2',
      categoryName: 'إيجارات',
      planned: 5000,
      actual: 4200,
      remaining: 800,
      usedPercent: 84,
      overBudget: false,
      status: 'warning',
    },
    {
      categoryId: 'c3',
      categoryName: 'استضافات',
      planned: 2000,
      actual: 500,
      remaining: 1500,
      usedPercent: 25,
      overBudget: false,
      status: 'ok',
    },
  ],
  unreadCount: 1,
};

describe('budget-alerts — frontend pins', () => {
  it('التبويب مربوط بنطاق الصلاحية، والمجموعة والمساران يوزعان عليه', () => {
    expect(HTML).toContain("'budget-alerts':'budget'");
    // Round 3: تبويب التخطيط 'budget' ← 'budget-planning'، والمتكررة
    // تجلس بين التخطيط والتنبيهات في المجموعة — الوجود هو المثبَّت.
    expect(HTML).toContain("['budget-planning','الميزانية التخطيطية']");
    expect(HTML).toContain(
      "['recurring','مصروفات متكررة'],['budget-alerts','تنبيهات الميزانية']",
    );
    expect(
      HTML.match(
        /else if\(adminTab==='budget-alerts'\) h \+= adminBudgetAlerts\(\);/g,
      )?.length,
    ).toBe(1);
  });

  it('الإدارة ترى زر الفحص وزر تعليم المقروء، والقائمة والحالات بألوانها', () => {
    const h = runAlerts(true, true, FIXTURE);
    expect(h).toContain('onclick="budgetAlertsCheck()"');
    expect(h).toContain('فحص التنبيهات');
    expect(h).toContain('onclick="budgetAlertMarkRead(');
    expect(h).toContain('تعليم كمقروء');
    // النسبة وقت الإرسال + المستوى + الوقت + المقروء/غير المقروء.
    expect(h).toContain('80%');
    expect(h).toContain('105%');
    expect(h).toContain('وصل 80% من الميزانية');
    expect(h).toContain('تجاوز الميزانية');
    expect(h).toContain('غير مقروء');
    expect(h).toContain('مقروء');
    expect(h).toContain('1 غير مقروء');
    // حالات الفئات الثلاث: أحمر متجاوز، أصفر 80%+، أخضر ضمن.
    expect(h).toContain('اقترب من الميزانية (80%+)');
    expect(h).toContain('ضمن الميزانية');
    expect(h).toContain('style="background:#fdecea"');
    expect(h).toContain('style="background:#fff8e1"');
    expect(h).toContain('رواتب الموظفين');
    expect(h).toContain('إيجارات');
  });

  it('القراءة فقط: الأرقام والقائمة ظاهرة، ولا زر فحص ولا زر تعليم كمقروء — مخفية تمامًا لا معطلة', () => {
    const h = runAlerts(false, true, FIXTURE);
    // الأرقام والقائمة والحالات ظاهرة.
    expect(h).toContain('رواتب الموظفين');
    expect(h).toContain('80%');
    expect(h).toContain('105%');
    expect(h).toContain('تجاوز الميزانية');
    expect(h).toContain('غير مقروء');
    // لا أثر لأي عنصر تعديل: لا زر فحص ولا زر تعليم كمقروء ولا
    // عمود إجراءات. (عبارة «فحص التنبيهات» ترد في الفقرة الوصفية
    // أعلى القسم — الفحص على الزر نفسه لا الكلمات، نفس قيد مواصفة
    // التخطيطية.)
    expect(h).not.toContain('onclick="budgetAlertsCheck()"');
    expect(h).not.toContain('budgetAlertsCheck');
    expect(h).not.toContain('budgetAlertMarkRead');
    expect(h).not.toContain('<th>إجراءات</th>');
    // ولا زر معطّل/باهت يتظاهر بالإخفاء.
    expect(h).not.toContain('disabled');
  });

  it('بلا صلاحية: القسم نفسه يرفض العرض (دفاع في العمق داخل الدالة)', () => {
    const h = runAlerts(false, false, FIXTURE);
    expect(h).toContain('لا تملك صلاحية عرض تنبيهات الميزانية.');
    expect(h).not.toContain('رواتب الموظفين');
    expect(h).not.toContain('budgetAlertsCheck');
  });

  it('شهر بلا تنبيهات: رسالة فارغة واضحة بلا جدول تنبيهات', () => {
    const h = runAlerts(true, true, {
      month: '2026-12',
      alerts: [],
      statuses: [],
      unreadCount: 0,
    });
    expect(h).toContain('لا توجد تنبيهات مرسلة في هذا الشهر بعد');
    expect(h).not.toContain('onclick="budgetAlertMarkRead(');
  });
});
