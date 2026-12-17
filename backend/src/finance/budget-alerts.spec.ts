// تنبيهات تجاوز الميزانية (منسق ميزانية الشركة — شريحة 8، الأخيرة،
// Ahmed 2026-12-08) — تثبيتات الرياضيات النقية: العتبتان 80% و100%
// ثابتتان، وكل عتبة تُرسَل مرة واحدة بس في الشهر لكل فئة.
import {
  BUDGET_WARNING_THRESHOLD,
  BUDGET_OVER_THRESHOLD,
  budgetCategoryStatus,
  newlyCrossedLevels,
  budgetAlertLevelAr,
  budgetAlertTitleAr,
  budgetAlertBodyAr,
  monthOfExpenseDate,
} from './budget-alerts';

describe('budget-alerts — pure math', () => {
  it('العتبتان ثابتتان: 80% تحذير و100% تجاوز', () => {
    expect(BUDGET_WARNING_THRESHOLD).toBe(80);
    expect(BUDGET_OVER_THRESHOLD).toBe(100);
  });

  it('شهر تاريخ المصروف YYYY-MM-DD هو أول 7 حروف منه', () => {
    expect(monthOfExpenseDate('2026-12-08')).toBe('2026-12');
    expect(monthOfExpenseDate('2027-01-31')).toBe('2027-01');
  });

  it('حالة الفئة: أخضر تحت 80%، أصفر من 80%، أحمر عند التجاوز — و100% بالضبط صفراء لا حمراء', () => {
    expect(
      budgetCategoryStatus({
        planned: 10000,
        usedPercent: 0,
        overBudget: false,
      }),
    ).toBe('ok');
    expect(
      budgetCategoryStatus({
        planned: 10000,
        usedPercent: 79.99,
        overBudget: false,
      }),
    ).toBe('ok');
    expect(
      budgetCategoryStatus({
        planned: 10000,
        usedPercent: 80,
        overBudget: false,
      }),
    ).toBe('warning');
    expect(
      budgetCategoryStatus({
        planned: 10000,
        usedPercent: 99,
        overBudget: false,
      }),
    ).toBe('warning');
    // 100% بالضبط: الفعلي = المخطط لا > المخطط، فلا تجاوز بعد.
    expect(
      budgetCategoryStatus({
        planned: 10000,
        usedPercent: 100,
        overBudget: false,
      }),
    ).toBe('warning');
    expect(
      budgetCategoryStatus({
        planned: 10000,
        usedPercent: 105,
        overBudget: true,
      }),
    ).toBe('over');
    // مخطط صفر وفعلي فوقه: تجاوز (نفس تعريف المقارنة) — بلا نسبة.
    expect(
      budgetCategoryStatus({ planned: 0, usedPercent: null, overBudget: true }),
    ).toBe('over');
    expect(
      budgetCategoryStatus({
        planned: 0,
        usedPercent: null,
        overBudget: false,
      }),
    ).toBe('ok');
  });

  it('80% تُرسَل مرة واحدة: عبورها يطلق التحذير، والمصروف التالي فوقها لا يعيد إرساله', () => {
    const row = { planned: 10000, usedPercent: 80, overBudget: false };
    expect(newlyCrossedLevels(row, new Set())).toEqual(['warning']);
    expect(
      newlyCrossedLevels(
        { planned: 10000, usedPercent: 85, overBudget: false },
        new Set(['warning']),
      ),
    ).toEqual([]);
  });

  it('تحت 80% لا شيء يُرسَل — ولا حتى مع فعلي فوق الصفر', () => {
    expect(
      newlyCrossedLevels(
        { planned: 10000, usedPercent: 50, overBudget: false },
        new Set(),
      ),
    ).toEqual([]);
    expect(
      newlyCrossedLevels(
        { planned: 10000, usedPercent: 0, overBudget: false },
        new Set(),
      ),
    ).toEqual([]);
  });

  it('قفزة واحدة من 0% إلى فوق 100% تُرسل العتبتين معًا — ثم لا تكرار لأي منهما', () => {
    const row = { planned: 10000, usedPercent: 150, overBudget: true };
    expect(newlyCrossedLevels(row, new Set())).toEqual(['warning', 'over']);
    expect(newlyCrossedLevels(row, new Set(['warning']))).toEqual(['over']);
    expect(newlyCrossedLevels(row, new Set(['warning', 'over']))).toEqual([]);
  });

  it('التجاوز وحده: فئة عبرت 80% وأُرسل تحذيرها ثم تجاوزت — يُرسَل التجاوز فقط', () => {
    expect(
      newlyCrossedLevels(
        { planned: 10000, usedPercent: 105, overBudget: true },
        new Set(['warning']),
      ),
    ).toEqual(['over']);
  });

  it('بلا ميزانية (مخطط صفر): لا تحذير أبدًا — والتجاوز يتبع تعريف المقارنة', () => {
    // الخدمة لا تستدعي الفحص أصلًا لفئة بلا ميزانية؛ الدالة النقية
    // نفسها: بلا مقام لا نسبة 80%، والتجاوز يبقى تجاوزًا.
    expect(
      newlyCrossedLevels(
        { planned: 0, usedPercent: null, overBudget: true },
        new Set(),
      ),
    ).toEqual(['over']);
    expect(
      newlyCrossedLevels(
        { planned: 0, usedPercent: null, overBudget: false },
        new Set(),
      ),
    ).toEqual([]);
  });

  it('تسميات وعناوين ونصوص عربية تحمل الفئة والشهر والنسبة والمبالغ', () => {
    expect(budgetAlertLevelAr('warning')).toContain('80٪');
    expect(budgetAlertLevelAr('over')).toContain('تجاوز');
    const title = budgetAlertTitleAr('warning', 'رواتب الموظفين', '2026-12');
    expect(title).toContain('رواتب الموظفين');
    expect(title).toContain('ديسمبر 2026');
    const body = budgetAlertBodyAr(
      'over',
      'إيجارات',
      '2026-12',
      105,
      5000,
      5250,
    );
    expect(body).toContain('إيجارات');
    expect(body).toContain('105٪');
    expect(body).toContain('5250');
    expect(body).toContain('5000');
    // بلا نسبة (مخطط صفر) يظهر شرطة لا NaN.
    expect(
      budgetAlertBodyAr('over', 'إيجارات', '2026-12', null, 0, 300),
    ).toContain('—');
  });
});
