// مصروفات الشركة (Ahmed 2026-12-08 20:34) — وحدة الرياضيات النقية.
import {
  DEFAULT_EXPENSE_CATEGORIES,
  UNCATEGORIZED_EXPENSE_NAME,
  currentMonthRange,
  expenseReportRange,
  groupExpensesByCategory,
} from './expenses';

describe('expenses (pure)', () => {
  it('الفئات الجاهزة خمس بالضبط بالأسماء المتفق عليها', () => {
    expect(DEFAULT_EXPENSE_CATEGORIES).toEqual([
      'رواتب الموظفين',
      'عمولات',
      'إيجارات',
      'لوازم للشركة',
      'استضافات',
    ]);
  });

  it('نطاق الشهر الحالي: أول الشهر إلى آخره (ديسمبر 2026 = 31 يومًا)', () => {
    // التاريخ محلي (تقويم القاهرة مثبّت في main.ts) — ظهر 8 ديسمبر.
    const r = currentMonthRange(new Date(2026, 11, 8, 12, 0, 0));
    expect(r).toEqual({ from: '2026-12-01', to: '2026-12-31' });
  });

  it('نطاق التقرير: من–إلى إن أُعطيا، وإلا الشهر الحالي', () => {
    expect(expenseReportRange('2026-11-01', '2026-11-30')).toEqual({
      from: '2026-11-01',
      to: '2026-11-30',
    });
    const cur = expenseReportRange();
    expect(cur.from).toMatch(/^\d{4}-\d{2}-01$/);
    expect(cur.to).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('التجميع حسب الفئة: إجمالي كل فئة + الإجمالي العام + العدّ', () => {
    const t = groupExpensesByCategory([
      { categoryId: 'c1', categoryName: 'رواتب الموظفين', amount: 5000 },
      { categoryId: 'c1', categoryName: 'رواتب الموظفين', amount: 3000 },
      { categoryId: 'c2', categoryName: 'إيجارات', amount: 2000 },
      { categoryId: 'c3', categoryName: 'استضافات', amount: 150.5 },
    ]);
    expect(t.total).toBe(10150.5);
    expect(t.count).toBe(4);
    expect(t.byCategory).toEqual([
      {
        categoryId: 'c1',
        categoryName: 'رواتب الموظفين',
        count: 2,
        total: 8000,
      },
      { categoryId: 'c2', categoryName: 'إيجارات', count: 1, total: 2000 },
      { categoryId: 'c3', categoryName: 'استضافات', count: 1, total: 150.5 },
    ]);
  });

  it('مصروف بلا فئة يجمع في صف «غير مصنّف» ولا يضيع', () => {
    const t = groupExpensesByCategory([
      { categoryId: null, categoryName: null, amount: 100 },
      { categoryId: null, categoryName: '', amount: 50 },
      { categoryId: 'c4', categoryName: 'عمولات', amount: 25 },
    ]);
    expect(t.total).toBe(175);
    expect(t.byCategory).toEqual([
      {
        categoryId: null,
        categoryName: UNCATEGORIZED_EXPENSE_NAME,
        count: 2,
        total: 150,
      },
      { categoryId: 'c4', categoryName: 'عمولات', count: 1, total: 25 },
    ]);
  });

  it('قائمة فارغة: صفر بلا صفوف', () => {
    expect(groupExpensesByCategory([])).toEqual({
      byCategory: [],
      total: 0,
      count: 0,
    });
  });

  it('التقريب لقروش: 0.1 + 0.2 = 0.3 لا 0.30000000000000004', () => {
    const t = groupExpensesByCategory([
      { categoryId: 'c5', categoryName: 'لوازم للشركة', amount: 0.1 },
      { categoryId: 'c5', categoryName: 'لوازم للشركة', amount: 0.2 },
    ]);
    expect(t.total).toBe(0.3);
  });
});
