// مصروفات الشركة (Ahmed 2026-12-08 20:34) — تثبيتات الواجهة.
// الاختبار السلوكي: يُستخرج كتلة «مصروفات الشركة» من index.html
// وتُنفَّذ فعلًا (vm) مع بدائل بسيطة، ثم يُستدعى adminExpenses()
// بصفتي إدارة وقراءة فقط — لإثبات قاعدة أحمد (20:34): اللي معاه
// قراءة فقط ميشوفش أي زر إضافة/تعديل/مسح ولا إدارة فئات أصلًا —
// مش متعطلة ولا باهتة، غير موجودة في الصفحة إطلاقًا.
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);

function expenseSlice(): string {
  const start = HTML.indexOf('var EXPENSES = {');
  const end = HTML.indexOf('/* ---------- العمولات والمتابعة');
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return HTML.slice(start, end);
}

interface ExpensesState {
  data: unknown;
  from: string;
  to: string;
  loading: boolean;
  error: string | null;
}

interface ExpensesSandbox {
  console: Console;
  escJs: (s: unknown) => string;
  esc: (s: unknown) => string;
  escU: (s: unknown) => string;
  egp: (n: unknown) => string;
  fmt: (n: unknown) => string;
  dateISO: () => string;
  cairoToday: () => string;
  canNow: (domain: string, action: string) => boolean;
  apiGet: () => Promise<Record<string, never>>;
  render: () => undefined;
  guardPerm: () => boolean;
  srvErrMsg: () => string;
  uploadPhotoFile: () => Promise<string>;
  w6ConfirmDo: () => undefined;
  toast: () => undefined;
  safeUrl: (u: unknown, opts?: { image?: boolean }) => string;
  safeHref: (u: unknown, opts?: { image?: boolean }) => string;
  EXPENSES: ExpensesState;
  adminExpenses: () => string;
}

const textOf = (v: unknown): string =>
  typeof v === 'string' ||
  typeof v === 'number' ||
  typeof v === 'boolean' ||
  typeof v === 'bigint'
    ? String(v)
    : '';

function runExpenses(canManage: boolean, data: unknown): string {
  const sandbox = {
    console,
    escJs: (s: unknown) =>
      textOf(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'"),
    esc: (s: unknown) =>
      textOf(s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;'),
    escU: (s: unknown) =>
      '<bdi data-no-i18n data-user-content>' +
      String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;') +
      '</bdi>',
    egp: (n: unknown) => `${Number(n || 0)} ج.م`,
    fmt: (n: unknown) => String(Number(n || 0)),
    dateISO: () => '2026-12-08',
    cairoToday: () => '2026-12-08',
    canNow: (domain: string, action: string) =>
      domain === 'expenses' && action === 'm'
        ? canManage
        : domain === 'expenses' && action === 'r',
    apiGet: () => Promise.resolve({}),
    render: () => undefined,
    guardPerm: () => false,
    srvErrMsg: () => 'خطأ',
    uploadPhotoFile: () => Promise.resolve(''),
    w6ConfirmDo: () => undefined,
    toast: () => undefined,
    // R4-D428: adminExpenses() guards the receipt link with the page's
    // safeUrl/safeHref helpers (defined before this slice in the real
    // page). Stub them with the same allowlist semantics — https, plus
    // data:image/(png|jpeg|webp|gif) for {image:true} — not a pass-through,
    // so a poisoned receiptUrl stays unlinked here exactly as live.
    safeUrl: (u: unknown, opts?: { image?: boolean }) => {
      const v = textOf(u).trim();
      if (/^https:\/\/[^\s"'<>]+$/i.test(v)) return v;
      if (opts?.image && /^data:image\/(png|jpe?g|webp|gif);/i.test(v))
        return v;
      return '';
    },
  } as unknown as ExpensesSandbox;
  sandbox.safeHref = (u: unknown, opts?: { image?: boolean }) =>
    sandbox.esc(sandbox.safeUrl(u, opts));
  vm.createContext(sandbox);
  vm.runInContext(expenseSlice(), sandbox);
  sandbox.EXPENSES.data = data;
  sandbox.EXPENSES.from = '2026-12-01';
  sandbox.EXPENSES.to = '2026-12-31';
  sandbox.EXPENSES.loading = false;
  sandbox.EXPENSES.error = null;
  return sandbox.adminExpenses();
}

const FIXTURE = {
  from: '2026-12-01',
  to: '2026-12-31',
  categories: [{ id: 'c1', name: 'رواتب الموظفين', isDefault: true }],
  items: [
    {
      id: 'e1',
      date: '2026-12-01',
      label: 'راتب موظف أ',
      amount: 5000,
      categoryId: 'c1',
      categoryName: 'رواتب الموظفين',
      receiptUrl: null,
      createdById: 'u1',
      createdByName: 'أحمد',
      createdAt: '2026-12-01T00:00:00Z',
    },
  ],
  totals: {
    byCategory: [
      {
        categoryId: 'c1',
        categoryName: 'رواتب الموظفين',
        count: 1,
        total: 5000,
      },
    ],
    total: 5000,
    count: 1,
  },
};

describe('company-expenses — frontend pins', () => {
  it('التبويب مربوط بنطاق الصلاحية، والمجموعة والصلاحيات مسجلة', () => {
    expect(HTML).toContain("expenses:'expenses'");
    // Round 3: الترتيب المجاور القديم في PERM_DOMAINS/المجموعة لم يعد
    // قائمًا بعد دمج الشرائح — الوجود نفسه هو المثبَّت هنا.
    expect(HTML).toContain("['budget','قائمة الدخل (الميزانية)']");
    expect(HTML).toContain("['admin.reports','التقارير المالية']");
    expect(HTML).toContain("['expenses','مصروفات الشركة']");
    expect(HTML).toContain("['recurring','مصروفات متكررة']");
    expect(HTML).toContain(
      "else if(adminTab==='expenses') h += adminExpenses();",
    );
  });

  it('تفصيلة التكاليف بالفئة معروضة في التقرير المالي', () => {
    expect(HTML).toContain('function wfinCostsByCategoryHTML(rows)');
    expect(HTML).toContain(
      'if(d.costsByCategory && d.costsByCategory.length) h += wfinCostsByCategoryHTML(d.costsByCategory);',
    );
    expect(HTML).toContain(
      '<th scope="col">الفئة</th><th scope="col">البيان</th>',
    );
  });

  it('الإدارة ترى أزرار الإضافة/التعديل/المسح وإدارة الفئات', () => {
    const h = runExpenses(true, FIXTURE);
    expect(h).toContain('تسجيل مصروف جديد');
    expect(h).toContain('إدارة الفئات');
    expect(h).toContain('onclick="expSave()"');
    expect(h).toContain('onclick="expEdit(');
    expect(h).toContain('onclick="expDel(');
    expect(h).toContain('راتب موظف أ');
    expect(h).toContain('5000');
  });

  it('القراءة فقط: لا زر إضافة ولا تعديل ولا مسح ولا إدارة فئات — مخفية تمامًا لا معطلة', () => {
    const h = runExpenses(false, FIXTURE);
    // الأرقام والتفصيلة ظاهرة.
    expect(h).toContain('راتب موظف أ');
    expect(h).toContain('5000');
    expect(h).toContain('رواتب الموظفين');
    // لا أثر لأي عنصر تعديل: لا نموذج ولا معالج ولا عمود إجراءات.
    // (كلمتا «تعديل/مسح» قد تردان في نص وصفي — الفحص على العناصر لا الكلمات.)
    expect(h).not.toContain('تسجيل مصروف');
    expect(h).not.toContain('إدارة الفئات');
    expect(h).not.toContain('expSave');
    expect(h).not.toContain('expEdit');
    expect(h).not.toContain('expDel');
    expect(h).not.toContain('expCatAdd');
    expect(h).not.toContain('expCatRename');
    expect(h).not.toContain('expCatDel');
    expect(h).not.toContain('exp-form-head');
    expect(h).not.toContain('<th>إجراءات</th>');
    expect(h).not.toContain('حفظ الاسم');
    // ولا زر معطّل/باهت يتظاهر بالإخفاء.
    expect(h).not.toContain('disabled');
  });
});
