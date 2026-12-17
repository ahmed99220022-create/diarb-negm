// الميزانية التخطيطية (منسق ميزانية الشركة — شريحة 6، Ahmed 2026-12-08)
// — وحدة الرياضيات النقية: تحقق الشهر، صف المقارنة، الإجمالي، الدمج.
import {
  isValidMonth,
  currentBudgetMonth,
  prevMonthKey,
  monthRangeOf,
  budgetComparisonRow,
  budgetComparison,
  mergeBudgetRows,
} from './budget-planning';

describe('budget-planning (pure)', () => {
  it('الشهر الصالح YYYY-MM فقط (الشهر 01–12)', () => {
    expect(isValidMonth('2026-12')).toBe(true);
    expect(isValidMonth('2026-01')).toBe(true);
    expect(isValidMonth('2026-13')).toBe(false);
    expect(isValidMonth('2026-00')).toBe(false);
    expect(isValidMonth('2026-1')).toBe(false);
    expect(isValidMonth('2026/12')).toBe(false);
    expect(isValidMonth('2026-12-01')).toBe(false);
    expect(isValidMonth('')).toBe(false);
    expect(isValidMonth(null)).toBe(false);
    expect(isValidMonth(undefined)).toBe(false);
  });

  it('الشهر الحالي ونطاق أيامه (ديسمبر 2026 = 31 يومًا؛ فبراير 2026 = 28)', () => {
    // التاريخ محلي (تقويم القاهرة مثبّت في main.ts) — ظهر 8 ديسمبر.
    expect(currentBudgetMonth(new Date(2026, 11, 8, 12, 0, 0))).toBe('2026-12');
    expect(monthRangeOf('2026-12')).toEqual({
      from: '2026-12-01',
      to: '2026-12-31',
    });
    expect(monthRangeOf('2026-02')).toEqual({
      from: '2026-02-01',
      to: '2026-02-28',
    });
  });

  it('الشهر السابق (بما فيه عبور السنة)', () => {
    expect(prevMonthKey('2026-12')).toBe('2026-11');
    expect(prevMonthKey('2026-01')).toBe('2025-12');
    expect(prevMonthKey('2026-03')).toBe('2026-02');
  });

  it('صف المقارنة: متبقي ونسبة استهلاك وبلا تجاوز', () => {
    expect(
      budgetComparisonRow({
        categoryId: 'c1',
        categoryName: 'رواتب الموظفين',
        planned: 10000,
        actual: 8000,
      }),
    ).toEqual({
      categoryId: 'c1',
      categoryName: 'رواتب الموظفين',
      planned: 10000,
      actual: 8000,
      remaining: 2000,
      usedPercent: 80,
      overBudget: false,
    });
  });

  it('صف المقارنة: تجاوز الميزانية — متبقي سالب ونسبة فوق 100', () => {
    expect(
      budgetComparisonRow({
        categoryId: 'c1',
        categoryName: 'رواتب الموظفين',
        planned: 5000,
        actual: 6000,
      }),
    ).toEqual({
      categoryId: 'c1',
      categoryName: 'رواتب الموظفين',
      planned: 5000,
      actual: 6000,
      remaining: -1000,
      usedPercent: 120,
      overBudget: true,
    });
  });

  it('صف المقارنة: بلا ميزانية — فعلي فوق صفر تجاوز بلا نسبة', () => {
    expect(
      budgetComparisonRow({
        categoryId: 'c2',
        categoryName: 'إيجارات',
        planned: 0,
        actual: 500,
      }),
    ).toEqual({
      categoryId: 'c2',
      categoryName: 'إيجارات',
      planned: 0,
      actual: 500,
      remaining: -500,
      usedPercent: null,
      overBudget: true,
    });
    expect(
      budgetComparisonRow({
        categoryId: 'c2',
        categoryName: 'إيجارات',
        planned: 0,
        actual: 0,
      }),
    ).toEqual({
      categoryId: 'c2',
      categoryName: 'إيجارات',
      planned: 0,
      actual: 0,
      remaining: 0,
      usedPercent: 0,
      overBudget: false,
    });
  });

  it('المقارنة الكاملة: صفوف مرتبة بالفعلي + إجمالي عام وعدّ المتجاوز', () => {
    const { rows, totals } = budgetComparison([
      {
        categoryId: 'c1',
        categoryName: 'رواتب الموظفين',
        planned: 10000,
        actual: 8000,
      },
      {
        categoryId: 'c2',
        categoryName: 'إيجارات',
        planned: 5000,
        actual: 6000,
      },
      { categoryId: 'c3', categoryName: 'استضافات', planned: 1000, actual: 0 },
    ]);
    expect(rows.map((r) => r.categoryName)).toEqual([
      'رواتب الموظفين',
      'إيجارات',
      'استضافات',
    ]);
    expect(totals).toEqual({
      planned: 16000,
      actual: 14000,
      remaining: 2000,
      usedPercent: 87.5,
      overBudgetCount: 1,
      categoriesCount: 3,
    });
  });

  it('المقارنة الفارغة: صفر بلا صفوف', () => {
    expect(budgetComparison([])).toEqual({
      rows: [],
      totals: {
        planned: 0,
        actual: 0,
        remaining: 0,
        usedPercent: 0,
        overBudgetCount: 0,
        categoriesCount: 0,
      },
    });
  });

  it('الدمج: ميزانية بلا فعلي + فعلي بلا ميزانية + الاثنان معًا', () => {
    const rows = mergeBudgetRows(
      [
        { categoryId: 'c1', categoryName: 'رواتب الموظفين', amount: 10000 },
        { categoryId: 'c2', categoryName: 'إيجارات', amount: 5000 },
      ],
      [
        { categoryId: 'c2', categoryName: 'إيجارات', amount: 2000 },
        { categoryId: 'c3', categoryName: 'استضافات', amount: 150 },
      ],
    );
    const byId = new Map(rows.map((r) => [r.categoryId, r]));
    expect(byId.get('c1')).toEqual({
      categoryId: 'c1',
      categoryName: 'رواتب الموظفين',
      planned: 10000,
      actual: 0,
    });
    expect(byId.get('c2')).toEqual({
      categoryId: 'c2',
      categoryName: 'إيجارات',
      planned: 5000,
      actual: 2000,
    });
    expect(byId.get('c3')).toEqual({
      categoryId: 'c3',
      categoryName: 'استضافات',
      planned: 0,
      actual: 150,
    });
    expect(rows).toHaveLength(3);
  });

  it('الدمج: مصروف بلا فئة يجمع في صف «غير مصنّف» بمخطط صفر', () => {
    const rows = mergeBudgetRows(
      [{ categoryId: 'c1', categoryName: 'رواتب الموظفين', amount: 10000 }],
      [
        { categoryId: null, categoryName: null, amount: 100 },
        { categoryId: null, categoryName: '', amount: 50 },
      ],
    );
    const uncat = rows.find((r) => r.categoryId === null)!;
    expect(uncat).toEqual({
      categoryId: null,
      categoryName: null,
      planned: 0,
      actual: 150,
    });
    expect(
      budgetComparison(rows).rows.find((r) => r.categoryId === null)!
        .categoryName,
    ).toBe('غير مصنّف');
  });

  it('التقريب لقروش: 0.1 + 0.2 = 0.3 لا 0.30000000000000004', () => {
    const { totals } = budgetComparison([
      {
        categoryId: 'c5',
        categoryName: 'لوازم للشركة',
        planned: 0.1,
        actual: 0.2,
      },
    ]);
    expect(totals.planned).toBe(0.1);
    expect(totals.actual).toBe(0.2);
    expect(totals.remaining).toBe(-0.1);
  });
});
