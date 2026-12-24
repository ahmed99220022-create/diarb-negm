// الميزانية التخطيطية (منسق ميزانية الشركة — شريحة 6، Ahmed 2026-12-08)
// — تثبيتات الواجهة. الاختبار السلوكي: يُستخرج كتلة «الميزانية
// التخطيطية» من index.html وتُنفَّذ فعلًا (vm) مع بدائل بسيطة، ثم
// يُستدعى adminBudgetPlanning() بصفتي إدارة وقراءة فقط — لإثبات
// قاعدة أحمد (20:34): اللي معاه قراءة فقط ميشوفش أي زر تحديد/
// تعديل/مسح/نسخ أصلًا — مش متعطلة ولا باهتة، غير موجودة في
// الصفحة إطلاقًا؛ ولإثبات أن الفئة المتجاوزة تظهر بالأحمر.
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);

function budgetSlice(): string {
  const start = HTML.indexOf('var BUDGET = {');
  const end = HTML.indexOf('/* ---------- العمولات والمتابعة');
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return HTML.slice(start, end);
}

type BudgetSandbox = {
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
  render: () => undefined;
  guardPerm: () => boolean;
  srvErrMsg: () => string;
  w6ConfirmDo: () => undefined;
  toast: () => undefined;
  BUDGET?: {
    data: unknown;
    month: string;
    loading: boolean;
    error: string | null;
  };
  adminBudgetPlanning?: () => string;
};

function runBudget(canManage: boolean, canView: boolean, data: unknown) {
  const sandbox: BudgetSandbox = {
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
    render: () => undefined,
    guardPerm: () => false,
    srvErrMsg: () => 'خطأ',
    w6ConfirmDo: () => undefined,
    toast: () => undefined,
  };
  vm.createContext(sandbox);
  vm.runInContext(budgetSlice(), sandbox);
  if (!sandbox.BUDGET || !sandbox.adminBudgetPlanning) {
    throw new Error(
      'BUDGET/adminBudgetPlanning was not defined by the frontend slice',
    );
  }
  sandbox.BUDGET.data = data;
  sandbox.BUDGET.month = '2026-12';
  sandbox.BUDGET.loading = false;
  sandbox.BUDGET.error = null;
  return sandbox.adminBudgetPlanning();
}

const FIXTURE = {
  month: '2026-12',
  from: '2026-12-01',
  to: '2026-12-31',
  rows: [
    {
      categoryId: 'c1',
      categoryName: 'رواتب الموظفين',
      planned: 10000,
      actual: 11000,
      remaining: -1000,
      usedPercent: 110,
      overBudget: true,
    },
    {
      categoryId: 'c2',
      categoryName: 'إيجارات',
      planned: 5000,
      actual: 2000,
      remaining: 3000,
      usedPercent: 40,
      overBudget: false,
    },
    {
      categoryId: 'c3',
      categoryName: 'استضافات',
      planned: 0,
      actual: 300,
      remaining: -300,
      usedPercent: null,
      overBudget: true,
    },
    {
      categoryId: null,
      categoryName: 'غير مصنّف',
      planned: 0,
      actual: 500,
      remaining: -500,
      usedPercent: null,
      overBudget: true,
    },
  ],
  totals: {
    planned: 15000,
    actual: 13800,
    remaining: 1200,
    usedPercent: 92,
    overBudgetCount: 3,
    categoriesCount: 4,
  },
  budgets: [
    {
      id: 'b1',
      categoryId: 'c1',
      categoryName: 'رواتب الموظفين',
      month: '2026-12',
      amount: 10000,
      setById: 'u1',
      setByName: 'أحمد',
      setAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-01T10:00:00.000Z',
    },
    {
      id: 'b2',
      categoryId: 'c2',
      categoryName: 'إيجارات',
      month: '2026-12',
      amount: 5000,
      setById: 'u1',
      setByName: 'أحمد',
      setAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-01T10:00:00.000Z',
    },
  ],
  categories: [
    { id: 'c1', name: 'رواتب الموظفين', isDefault: true },
    { id: 'c2', name: 'إيجارات', isDefault: true },
    { id: 'c3', name: 'استضافات', isDefault: true },
  ],
};

describe('budget-planning — frontend pins', () => {
  it('التبويب مربوط بنطاق الصلاحية، والمجموعة والصلاحيات مسجلة', () => {
    expect(HTML).toContain("budget:'budget'");
    // Round 3: تبويب التخطيط أُعيدت تسميته 'budget' ← 'budget-planning'
    // (تعارض مع تبويب قائمة الدخل)، ونطاق 'budget' يحمل تسمية قائمة
    // الدخل في PERM_DOMAINS — الترتيب المجاور القديم لم يعد قائمًا.
    expect(HTML).toContain("'budget-planning':'budget'");
    expect(HTML).toContain("['budget-planning','الميزانية التخطيطية']");
    expect(HTML).toContain("['budget','قائمة الدخل (الميزانية)']");
    expect(HTML).toContain("['admin.reports','التقارير المالية']");
    expect(HTML).toContain("['expenses','مصروفات الشركة']");
    expect(HTML).toContain(
      "else if(adminTab==='budget-planning') h += adminBudgetPlanning();",
    );
  });

  it('الإدارة ترى نموذج التحديد وزر النسخ وأزرار التعديل/المسح', () => {
    const h = runBudget(true, true, FIXTURE);
    expect(h).toContain('تحديد ميزانية لشهر 2026-12');
    expect(h).toContain('نسخ ميزانية الشهر السابق');
    expect(h).toContain('الميزانيات المحددة لشهر 2026-12');
    expect(h).toContain('onclick="budgetSave()"');
    expect(h).toContain('onclick="budgetCopyPrev()"');
    expect(h).toContain('onclick="budgetEdit(');
    expect(h).toContain('onclick="budgetDel(');
    expect(h).toContain('onclick="budgetSetForCategory(');
    expect(h).toContain('أحمد');
    expect(h).toContain('رواتب الموظفين');
    expect(h).toContain('11000');
  });

  it('الفئة المتجاوزة تظهر بالأحمر (صف + مبلغ + حالة)، والسليمة بلا أحمر', () => {
    const h = runBudget(true, true, FIXTURE);
    expect(h).toContain('style="background:#fdecea"');
    expect(h).toContain('style="color:#c0392b;font-weight:700"');
    expect(h).toContain('تجاوز الميزانية');
    expect(h).toContain('ضمن الميزانية');
    // الإجمالي العام حاضر: مخطط 15000، فعلي 13800، متبقي 1200.
    expect(h).toContain('15000');
    expect(h).toContain('13800');
    expect(h).toContain('1200');
    expect(h).toContain('3 فئة متجاوزة');
  });

  it('القراءة فقط: الأرقام ظاهرة، ولا زر تحديد ولا تعديل ولا مسح ولا نسخ — مخفية تمامًا لا معطلة', () => {
    const h = runBudget(false, true, FIXTURE);
    // الأرقام والمقارنة ظاهرة.
    expect(h).toContain('رواتب الموظفين');
    expect(h).toContain('11000');
    expect(h).toContain('10000');
    expect(h).toContain('تجاوز الميزانية');
    // لا أثر لأي عنصر تعديل: لا نموذج ولا معالج ولا عمود إجراءات.
    // (عبارة «نسخ ميزانية الشهر السابق» ترد في الفقرة الوصفية أعلى
    // القسم — الفحص على الزر نفسه لا الكلمات، نفس قيد مواصفة المصروفات.)
    expect(h).not.toContain('تحديد ميزانية لشهر');
    expect(h).not.toContain('onclick="budgetCopyPrev()"');
    expect(h).not.toContain('الميزانيات المحددة');
    expect(h).not.toContain('budgetSave');
    expect(h).not.toContain('budgetEdit');
    expect(h).not.toContain('budgetDel');
    expect(h).not.toContain('budgetCopyPrev');
    expect(h).not.toContain('budgetSetForCategory');
    expect(h).not.toContain('bud-form-head');
    expect(h).not.toContain('<th>إجراءات</th>');
    // ولا زر معطّل/باهت يتظاهر بالإخفاء.
    expect(h).not.toContain('disabled');
  });

  it('بلا صلاحية: القسم نفسه يرفض العرض (دفاع في العمق داخل الدالة)', () => {
    const h = runBudget(false, false, FIXTURE);
    expect(h).toContain('لا تملك صلاحية عرض الميزانية التخطيطية.');
    expect(h).not.toContain('رواتب الموظفين');
    expect(h).not.toContain('budgetSave');
  });
});
