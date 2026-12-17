// مقارنة الفترات — شريحة 2 من 8 (منسق ميزانية الشركة، 2026-12-08).
// وحدة: الفترة السابقة التلقائية، والفرق والنسبة لكل بند، والصافي
// من معادلة الربح الثابتة، واتحاد الأقسام بين الفترتين.
import {
  previousRange,
  currentMonthRange,
  pctChange,
  compareValue,
  computeBudgetCompare,
  computeBudgetCompareSections,
} from './budget-compare';

describe('budget-compare — previousRange (الفترة السابقة المساوية في الطول)', () => {
  it('شهر كامل 30 يومًا ← 30 يومًا تنتهي قبل بدايته', () => {
    expect(previousRange('2026-11-01', '2026-11-30')).toEqual({
      from: '2026-10-02',
      to: '2026-10-31',
    });
  });
  it('شهر 31 يومًا ← 31 يومًا', () => {
    expect(previousRange('2026-12-01', '2026-12-31')).toEqual({
      from: '2026-10-31',
      to: '2026-11-30',
    });
  });
  it('يوم واحد ← اليوم السابق له', () => {
    expect(previousRange('2026-12-08', '2026-12-08')).toEqual({
      from: '2026-12-07',
      to: '2026-12-07',
    });
  });
  it('أسبوع (7 أيام) يعبر حدود الشهر', () => {
    expect(previousRange('2026-12-01', '2026-12-07')).toEqual({
      from: '2026-11-24',
      to: '2026-11-30',
    });
  });
  it('فبراير الكبيس: 2026-02-01..28 (28 يومًا) ← 2026-01-04..31', () => {
    expect(previousRange('2026-02-01', '2026-02-28')).toEqual({
      from: '2026-01-04',
      to: '2026-01-31',
    });
  });
  it('من > إلى وتاريخ فاسد يرفضان', () => {
    expect(() => previousRange('2026-12-08', '2026-12-01')).toThrow(
      'تاريخ البدء لازم يكون قبل تاريخ النهاية',
    );
    expect(() => previousRange('08-12-2026', '2026-12-08')).toThrow(
      'بصيغة YYYY-MM-DD',
    );
  });
  it('الشهر الحالي الافتراضي من أوله إلى اليوم', () => {
    expect(currentMonthRange('2026-12-08')).toEqual({
      from: '2026-12-01',
      to: '2026-12-08',
    });
    expect(currentMonthRange('2026-12-01')).toEqual({
      from: '2026-12-01',
      to: '2026-12-01',
    });
    expect(() => currentMonthRange('2026/12/08')).toThrow('بصيغة YYYY-MM-DD');
  });
});

describe('budget-compare — pctChange / compareValue', () => {
  it('زيادة ونقصان وثبات بالنسب الصحيحة', () => {
    expect(pctChange(150, 100)).toBe(50);
    expect(pctChange(50, 100)).toBe(-50);
    expect(pctChange(100, 100)).toBe(0);
    expect(compareValue(150, 100)).toEqual({
      current: 150,
      previous: 100,
      diff: 50,
      pct: 50,
      direction: 'up',
    });
    expect(compareValue(50, 100).direction).toBe('down');
    expect(compareValue(100, 100).direction).toBe('flat');
  });
  it('السابق صفر ← لا نسبة (null) لا رقم مختلق', () => {
    expect(pctChange(100, 0)).toBeNull();
    expect(pctChange(0, 0)).toBeNull();
    expect(compareValue(100, 0).pct).toBeNull();
  });
  it('السابق سالب (ربح سالب): الاتجاه من الفرق لا من إشارة المقسوم', () => {
    // من خسارة 100 إلى ربح 50: الفرق +150، والنسبة +150%.
    expect(compareValue(50, -100)).toEqual({
      current: 50,
      previous: -100,
      diff: 150,
      pct: 150,
      direction: 'up',
    });
  });
  it('تقريب لقروش: 10.005 لا يصنع فرقًا وهميًا', () => {
    expect(compareValue(10.004, 10).diff).toBe(0);
  });
});

describe('budget-compare — computeBudgetCompare (معادلة الربح الثابتة)', () => {
  const cur = {
    paid: 1000,
    subscription: 200,
    adRevenue: 100,
    commission: 50,
    refunded: 30,
    costs: 120,
    profit: 230,
  };
  const prev = {
    paid: 800,
    subscription: 200,
    adRevenue: 0,
    commission: 40,
    refunded: 10,
    costs: 100,
    profit: 140,
  };
  it('كل بند: الحالي والسابق والفرق والنسبة', () => {
    const c = computeBudgetCompare(cur, prev);
    expect(c.paid).toEqual({
      current: 1000,
      previous: 800,
      diff: 200,
      pct: 25,
      direction: 'up',
    });
    expect(c.subscription.direction).toBe('flat');
    expect(c.adRevenue.pct).toBeNull(); // السابق صفر
    expect(c.revenueTotal).toEqual({
      current: 350,
      previous: 240,
      diff: 110,
      pct: 45.83,
      direction: 'up',
    });
    expect(c.commission.diff).toBe(10); // عمولة التجار إيراد المنصة الأول
    expect(c.employeeCommission).toEqual({
      current: 0,
      previous: 0,
      diff: 0,
      pct: null,
      direction: 'flat',
    });
    expect(c.expensesTotal).toEqual({
      current: 120,
      previous: 100,
      diff: 20,
      pct: 20,
      direction: 'up',
    });
    // الصافي = ربح الخادم في كل فترة، وفرقه فرق الربحين.
    expect(c.net).toEqual({
      current: 230,
      previous: 140,
      diff: 90,
      pct: 64.29,
      direction: 'up',
    });
    expect(c.matchesServerProfit).toBe(true);
    expect(c.formula).toBe(
      'commission + subscription + adRevenue - costs - employeeCommission',
    );
  });
  it('الصافي المحسوب يطابق ربح الخادم، وفرق الصافي = فرق الإيرادات − فرق المصروفات', () => {
    const c = computeBudgetCompare(cur, prev);
    expect(c.net.diff).toBe(c.revenueTotal.diff - c.expensesTotal.diff);
    expect(c.net.current).toBe(
      c.revenueTotal.current - c.expensesTotal.current,
    );
  });
  it('عمولة الموظفين هي المصروف الوحيد من العمولات: تُطرح في الصافي والمصروفات', () => {
    const withEmp = computeBudgetCompare(
      { ...cur, employeeCommission: 20, profit: 210 },
      prev,
    );
    expect(withEmp.employeeCommission.current).toBe(20);
    expect(withEmp.expensesTotal.current).toBe(140); // 20 + 120 (المسترد مال تاجر)
    expect(withEmp.net.current).toBe(210); // 350 − 140
    expect(withEmp.matchesServerProfit).toBe(true);
    // عمولة التجار إيراد المنصة: كبرها يرفع الصافي بنفس القدر،
    // والمدفوع (مال التاجر) لا يدخل أصلًا.
    const bigVendorComm = computeBudgetCompare(
      { ...cur, commission: 500, profit: 680 },
      prev,
    );
    expect(bigVendorComm.net.current).toBe(680);
    expect(bigVendorComm.matchesServerProfit).toBe(true);
  });
  it('ربح خادم مخالف للسطور ← matchesServerProfit false (تنبيه لا رقم بديل)', () => {
    const bad = computeBudgetCompare({ ...cur, profit: 9999 }, prev);
    expect(bad.matchesServerProfit).toBe(false);
    // الصافي المعروض يبقى ربح الخادم نفسه (9999) لا المحسوب.
    expect(bad.net.current).toBe(9999);
  });
  it('بلا ربح خادم: الصافي من السطور والمطابقة true', () => {
    const curNoProfit = { ...cur, profit: undefined };
    const prevNoProfit = { ...prev, profit: undefined };
    const c = computeBudgetCompare(curNoProfit, prevNoProfit);
    expect(c.net.current).toBe(230);
    expect(c.serverProfit).toEqual({ current: null, previous: null });
    expect(c.matchesServerProfit).toBe(true);
  });
});

describe('budget-compare — computeBudgetCompareSections (اتحاد الأقسام)', () => {
  const sec = (
    id: string | null,
    name: string,
    gross: number,
    paid: number,
    extra: Partial<Record<string, number>> = {},
  ) => ({
    id,
    name,
    count: extra.count ?? 1,
    paid,
    subscription: extra.subscription ?? 0,
    adRevenue: extra.adRevenue ?? 0,
    commission: extra.commission ?? 0,
    refunded: extra.refunded ?? 0,
    gross,
  });
  it('قسم في الفترتين: إجمالي وصافي وعدد بفروقهم', () => {
    const rows = computeBudgetCompareSections(
      [sec('a', 'مطاعم', 500, 400, { commission: 40 })],
      [sec('a', 'مطاعم', 400, 300, { commission: 30 })],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].gross).toEqual({
      current: 500,
      previous: 400,
      diff: 100,
      pct: 25,
      direction: 'up',
    });
    expect(rows[0].net.current).toBe(40); // صافي القسم = عمولته (إيراد المنصة) لا مدفوعه
    expect(rows[0].net.previous).toBe(30);
    expect(rows[0].net.diff).toBe(10);
  });
  it('قسم جديد في الحالية فقط يُقارَن بصفر لا يختفي، والقديم فقط كذلك', () => {
    const rows = computeBudgetCompareSections(
      [sec('a', 'مطاعم', 500, 400), sec('b', 'صيدليات', 200, 200)],
      [sec('a', 'مطاعم', 400, 300), sec('c', 'خضار', 100, 100)],
    );
    expect(rows.map((r) => r.id).sort()).toEqual(['a', 'b', 'c']);
    const b = rows.find((r) => r.id === 'b')!;
    expect(b.gross).toEqual({
      current: 200,
      previous: 0,
      diff: 200,
      pct: null,
      direction: 'up',
    });
    const cRow = rows.find((r) => r.id === 'c')!;
    expect(cRow.gross).toEqual({
      current: 0,
      previous: 100,
      diff: -100,
      pct: -100,
      direction: 'down',
    });
  });
  it('«غير مصنّف» (id null) قسم كغيره، والأكبر إجماليًا أولًا', () => {
    const rows = computeBudgetCompareSections(
      [sec(null, 'غير مصنّف', 50, 50), sec('a', 'مطاعم', 500, 400)],
      [sec(null, 'غير مصنّف', 60, 60)],
    );
    expect(rows[0].id).toBe('a');
    expect(rows[1].id).toBeNull();
    expect(rows[1].gross.diff).toBe(-10);
  });
  it('قائمتان فارغتان ← لا صفوف', () => {
    expect(computeBudgetCompareSections([], [])).toEqual([]);
  });
});
