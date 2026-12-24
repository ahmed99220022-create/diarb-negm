// مصروفات متكررة وتذكيرات (شريحة الميزانية 7/8) — تثبيتات الواجهة.
// الاختبار السلوكي: يُستخرج كتلة «مصروفات متكررة» من index.html
// وتُنفَّذ فعلًا (vm) مع بدائل بسيطة، ثم يُستدعى adminBudgetRecurring()
// بصفتي إدارة وقراءة فقط — لإثبات قاعدة أحمد (20:34): اللي معاه
// قراءة فقط ميشوفش زر توليد ولا نموذج قاعدة ولا أي زر تعديل/إيقاف/
// مسح أصلًا — مش متعطلة ولا باهتة، غير موجودة في الصفحة إطلاقًا.
// والتوليد اليدوي موثّق في نص القسم نفسه (مفيش مجدول داخلي).
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);

function recurringSlice(): string {
  const start = HTML.indexOf('var RECURRING = {');
  const end = HTML.indexOf('/* ---------- العمولات والمتابعة');
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return HTML.slice(start, end);
}

type RecurringSandbox = {
  console: Console;
  escJs: (s: string | number | null | undefined) => string;
  esc: (s: string | number | null | undefined) => string;
  escU: (s: string | number | null | undefined) => string;
  egp: (n: number | null | undefined) => string;
  fmt: (n: number | null | undefined) => string;
  canNow: (domain: string, action: string) => boolean;
  apiGet: () => Promise<Record<string, never>>;
  apiPost: () => Promise<Record<string, never>>;
  apiPatch: () => Promise<Record<string, never>>;
  apiDelete: () => Promise<Record<string, never>>;
  render: () => undefined;
  guardPerm: () => boolean;
  srvErrMsg: () => string;
  w6ConfirmDo: () => undefined;
  toast: () => undefined;
  RECURRING?: {
    rules: Record<string, unknown>[];
    reminders: Record<string, unknown>;
    cats: Record<string, unknown>[];
    loading: boolean;
    error: string | null;
  };
  adminBudgetRecurring?: () => string;
};

function runRecurring(canManage: boolean) {
  const sandbox: RecurringSandbox = {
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
    // manage يضمّ القراءة (نفس serverCan): الإدارة ترى r و m معًا.
    canNow: (domain: string, action: string) =>
      domain === 'budget' ? (action === 'm' ? canManage : true) : false,
    apiGet: () => Promise.resolve({}),
    apiPost: () => Promise.resolve({}),
    apiPatch: () => Promise.resolve({}),
    apiDelete: () => Promise.resolve({}),
    render: () => undefined,
    guardPerm: () => false,
    srvErrMsg: () => 'خطأ',
    w6ConfirmDo: () => undefined,
    toast: () => undefined,
  };
  vm.createContext(sandbox);
  vm.runInContext(recurringSlice(), sandbox);
  if (!sandbox.RECURRING || !sandbox.adminBudgetRecurring) {
    throw new Error(
      'RECURRING/adminBudgetRecurring was not defined by the frontend slice',
    );
  }
  sandbox.RECURRING.rules = [
    {
      id: 'r1',
      categoryId: 'c1',
      categoryName: 'إيجارات',
      label: 'إيجار المقر',
      amount: 2000,
      dayOfMonth: 1,
      isActive: true,
      generatedThisMonth: false,
      createdById: 'u1',
      createdByName: 'أحمد',
      createdAt: '2026-12-01T00:00:00Z',
    },
  ];
  sandbox.RECURRING.reminders = {
    today: '2026-12-08',
    month: '2026-12',
    windowDays: 7,
    items: [
      {
        ruleId: 'r1',
        categoryId: 'c1',
        categoryName: 'إيجارات',
        label: 'إيجار المقر',
        amount: 2000,
        dueDate: '2026-12-01',
        status: 'overdue',
        daysLeft: -7,
      },
    ],
  };
  sandbox.RECURRING.cats = [{ id: 'c1', name: 'إيجارات', isDefault: true }];
  sandbox.RECURRING.loading = false;
  sandbox.RECURRING.error = null;
  return sandbox.adminBudgetRecurring();
}

describe('budget-recurring — frontend pins', () => {
  it('التبويب مربوط بنطاق budget، والمجموعة والصلاحيات مسجلة', () => {
    expect(HTML).toContain("recurring:'budget'");
    // Round 3: نطاق 'budget' يحمل تسمية قائمة الدخل في PERM_DOMAINS
    // (لا «مصروفات متكررة»)، والترتيب المجاور القديم لم يعد قائمًا
    // بعد دمج الشرائح — الوجود نفسه هو المثبَّت هنا.
    expect(HTML).toContain("['budget','قائمة الدخل (الميزانية)']");
    expect(HTML).toContain("['admin.reports','التقارير المالية']");
    expect(HTML).toContain("['expenses','مصروفات الشركة']");
    expect(HTML).toContain("['recurring','مصروفات متكررة']");
    expect(HTML).toContain(
      "else if(adminTab==='recurring') h += adminBudgetRecurring();",
    );
    // المحاسب يقرأ محليًا أيضًا (بذرة الواجهة).
    expect(HTML).toContain('budget:{r:1,w:0,a:0,d:0,m:0}');
  });

  it('التوليد اليدوي موثّق في نص القسم (مفيش مجدول داخلي)', () => {
    const h = runRecurring(true);
    expect(h).toContain('التوليد يدوي');
    expect(h).toContain('مفيهوش مجدول داخلي');
    expect(h).toContain('POST /finance/recurring-expenses/generate');
  });

  it('الإدارة ترى زر التوليد والنموذج وأزرار التعديل/الإيقاف/المسح والتذكيرات', () => {
    const h = runRecurring(true);
    expect(h).toContain('مستحقات قادمة');
    expect(h).toContain('متأخر 7 يوم');
    expect(h).toContain('إيجار المقر');
    expect(h).toContain('2000');
    expect(h).toContain('توليد مصروفات الشهر');
    expect(h).toContain('onclick="recGen()"');
    expect(h).toContain('إضافة قاعدة مصروف متكرر');
    expect(h).toContain('onclick="recSave()"');
    expect(h).toContain('onclick="recEdit(');
    expect(h).toContain('onclick="recToggle(');
    expect(h).toContain('onclick="recDel(');
    expect(h).toContain('يوم 1');
  });

  it('زر فحص الإشعارات: للإدارة فقط — والقراءة فقط لا تراه أصلًا', () => {
    const h = runRecurring(true);
    expect(h).toContain('إشعارات التذكيرات');
    expect(h).toContain('فحص إشعارات التذكيرات');
    expect(h).toContain('onclick="recCheck()"');
    // الفحص يدوي موثّق في نص القسم (مفيش مجدول داخلي ولا فحص تلقائي).
    expect(h).toContain('الفحص يدوي');
    expect(h).toContain('مفيهوش مجدول داخلي');
    const ro = runRecurring(false);
    expect(ro).not.toContain('فحص إشعارات التذكيرات');
    expect(ro).not.toContain('recCheck');
    expect(ro).not.toContain('إشعارات التذكيرات');
  });

  it('القراءة فقط: ترى القواعد والتذكيرات، ولا زر توليد ولا نموذج ولا أي زر تعديل — مخفية تمامًا لا معطلة', () => {
    const h = runRecurring(false);
    // الأرقام والتذكيرات ظاهرة.
    expect(h).toContain('مستحقات قادمة');
    expect(h).toContain('متأخر 7 يوم');
    expect(h).toContain('إيجار المقر');
    expect(h).toContain('2000');
    // لا أثر لأي عنصر تعديل/توليد: لا زر ولا معالج ولا عمود إجراءات.
    expect(h).not.toContain('onclick="recGen()"');
    expect(h).not.toContain('recGen');
    expect(h).not.toContain('إضافة قاعدة مصروف متكرر');
    expect(h).not.toContain('recSave');
    expect(h).not.toContain('recEdit');
    expect(h).not.toContain('recToggle');
    expect(h).not.toContain('recDel');
    expect(h).not.toContain('rec-form-head');
    expect(h).not.toContain('<th>إجراءات</th>');
    expect(h).not.toContain('>توليد مصروفات الشهر</h3>');
    // ولا زر معطّل/باهت يتظاهر بالإخفاء.
    expect(h).not.toContain('disabled');
  });
});
