// قائمة الدخل — وحدة رياضيات العرض (شريحة 1 من 8، 2026-12-08).
// تثبت أن الصافي المحسوب من السطور يساوي ربح الخادم دائمًا، وأن
// العمولة المسددة (حيث وُجدت) لا تدخل المعادلة، وأن الفترة
// الافتراضية هي الشهر الحالي.
import {
  computeBudgetPL,
  currentMonthRange,
  filterCostsToRange,
} from './budget-pl';

describe('budget-pl — قائمة الدخل من totals التقرير', () => {
  it('ربح: إيرادات − مصروفات = ربح الخادم', () => {
    const pl = computeBudgetPL({
      paid: 240,
      subscription: 100,
      adRevenue: 50,
      commission: 24,
      refunded: 10,
      costs: 30,
      profit: 144,
    });
    expect(pl.revenue).toEqual({
      paid: 240,
      subscription: 100,
      adRevenue: 50,
      vendorCommission: 24,
      total: 174,
    });
    expect(pl.expenses).toEqual({
      employeeCommission: 0,
      refunded: 10,
      costs: 30,
      total: 30,
    });
    expect(pl.net).toBe(144);
    expect(pl.serverProfit).toBe(144);
    expect(pl.matchesServerProfit).toBe(true);
    expect(pl.isProfit).toBe(true);
    expect(pl.formula).toBe(
      'commission + subscription + adRevenue - costs - employeeCommission',
    );
  });

  it('خسارة: صافي سالب يُعلَّم خسارة لا ربحًا', () => {
    const pl = computeBudgetPL({
      paid: 10,
      subscription: 0,
      adRevenue: 0,
      commission: 0,
      refunded: 0,
      costs: 100,
      profit: -100,
    });
    expect(pl.net).toBe(-100);
    expect(pl.isProfit).toBe(false);
    expect(pl.matchesServerProfit).toBe(true);
  });

  it('صفر كامل: صافي صفر وربح صفري', () => {
    const pl = computeBudgetPL({
      paid: 0,
      subscription: 0,
      adRevenue: 0,
      commission: 0,
      refunded: 0,
      costs: 0,
      profit: 0,
    });
    expect(pl.net).toBe(0);
    expect(pl.isProfit).toBe(true);
    expect(pl.matchesServerProfit).toBe(true);
  });

  it('إيراد المنصة عمولة+اشتراك+إعلانات: المدفوع والمسترد خارج الإجماليين', () => {
    // المدفوع 240 مال التاجر والمسترد 10 مال تاجر راجع: الإيرادات
    // 24+100+50=174 والمصروفات 30 والصافي 144.
    const pl = computeBudgetPL({
      paid: 240,
      subscription: 100,
      adRevenue: 50,
      commission: 24,
      refunded: 10,
      costs: 30,
      profit: 144,
    });
    expect(pl.revenue.vendorCommission).toBe(24);
    expect(pl.revenue.total).toBe(174);
    expect(pl.expenses.employeeCommission).toBe(0);
    expect(pl.expenses.total).toBe(30);
    expect(pl.net).toBe(144);
  });

  it('عمولة الموظفين (إحالة) سطر مصروف: تُطرح حين تُمرَّر', () => {
    // بلا إجمالي من الخادم في هذا الفرع (افتراضي 0)؛ وعند دمج فرع
    // عمولات الموظفين تُمرَّر totals.employeeCommission هنا وتُطرح.
    const pl = computeBudgetPL({
      paid: 240,
      subscription: 100,
      adRevenue: 50,
      commission: 24,
      employeeCommission: 5,
      refunded: 10,
      costs: 30,
      profit: 139,
    });
    expect(pl.expenses.employeeCommission).toBe(5);
    expect(pl.expenses.total).toBe(35);
    expect(pl.net).toBe(139);
    expect(pl.matchesServerProfit).toBe(true);
  });

  it('عدم تطابق ربح الخادم يُكشف ولا يُخفى', () => {
    const pl = computeBudgetPL({
      paid: 100,
      subscription: 0,
      adRevenue: 0,
      commission: 0,
      refunded: 0,
      costs: 0,
      profit: 99,
    });
    expect(pl.net).toBe(0); // المدفوع 100 مال التاجر لا ربح منصة
    expect(pl.matchesServerProfit).toBe(false);
  });

  it('الفترة الافتراضية: أول الشهر الحالي إلى اليوم', () => {
    expect(currentMonthRange('2026-12-08')).toEqual({
      from: '2026-12-01',
      to: '2026-12-08',
    });
    expect(currentMonthRange('2026-01-31')).toEqual({
      from: '2026-01-01',
      to: '2026-01-31',
    });
    expect(() => currentMonthRange('8-12-2026')).toThrow();
  });

  it('تكاليف الفترة: تصفية قائمة GET /finance/costs حسب من–إلى', () => {
    const rows = [
      { date: '2026-11-30', label: 'قبل', amount: 1 },
      { date: '2026-12-01', label: 'أول', amount: 2 },
      { date: '2026-12-08', label: 'اليوم', amount: 3 },
      { date: '2026-12-09', label: 'بعد', amount: 4 },
    ];
    expect(filterCostsToRange(rows, '2026-12-01', '2026-12-08')).toEqual([
      rows[1],
      rows[2],
    ]);
    expect(filterCostsToRange(rows, null, null)).toEqual(rows);
  });
});
