// التدفق النقدي — شريحة 4 من 8 (منسق ميزانية الشركة).
// الدوال النقية في budget-cashflow.ts: تجميع الدفتر يوميًا/أسبوعيًا،
// والإيرادات المتوقعة من الاشتراكات. لا معادلة ربح هنا — المعادلة
// (commission + subscription + adRevenue − costs
// − employeeCommission) لا تُحسب ولا تُعاد هنا أبدًا.
import {
  CASHFLOW_GAPS,
  FORECAST_HORIZON_DAYS,
  cashflowDailySeries,
  cashflowTotals,
  cashflowWeeklySeries,
  currentMonthRange,
  dueSubscriptions,
} from './budget-cashflow';
import type { CashflowLedgerRow } from './budget-cashflow';

describe('budget-cashflow — السلسلة اليومية من الدفتر', () => {
  const rows: CashflowLedgerRow[] = [
    { date: '2026-12-03', amount: 100, direction: 'in' },
    { date: '2026-12-03', amount: 40, direction: 'out' },
    { date: '2026-12-05', amount: 250.5, direction: 'in' },
    { date: '2026-12-09', amount: 10, direction: 'in' }, // خارج الفترة — يُتجاهل
    { date: '2026-12-04', amount: 0, direction: 'in' }, // صفر — لا يصنع حركة
  ];
  it('يوم لكل يوم في الفترة حتى بلا حركة، والداخل/الخارج من الدفتر فقط', () => {
    const daily = cashflowDailySeries(rows, '2026-12-03', '2026-12-05');
    expect(daily).toHaveLength(3);
    expect(daily[0]).toEqual({ date: '2026-12-03', in: 100, out: 40, net: 60 });
    expect(daily[1]).toEqual({ date: '2026-12-04', in: 0, out: 0, net: 0 });
    expect(daily[2]).toEqual({
      date: '2026-12-05',
      in: 250.5,
      out: 0,
      net: 250.5,
    });
  });
  it('الإجماليات = مجموع السلسلة، والصافي = داخل − خارج', () => {
    const daily = cashflowDailySeries(rows, '2026-12-03', '2026-12-05');
    expect(cashflowTotals(daily)).toEqual({ in: 350.5, out: 40, net: 310.5 });
  });
  it('فترة فارغة تمامًا تعطي أصفارًا لا خطأ', () => {
    const daily = cashflowDailySeries([], '2026-12-01', '2026-12-02');
    expect(daily).toEqual([
      { date: '2026-12-01', in: 0, out: 0, net: 0 },
      { date: '2026-12-02', in: 0, out: 0, net: 0 },
    ]);
    expect(cashflowTotals(daily)).toEqual({ in: 0, out: 0, net: 0 });
  });
  it('الفترة الافتراضية: الشهر الحالي من أوله إلى اليوم', () => {
    expect(currentMonthRange('2026-12-08')).toEqual({
      from: '2026-12-01',
      to: '2026-12-08',
    });
  });
});

describe('budget-cashflow — السلسلة الأسبوعية', () => {
  it('الأسبوع يبدأ الاثنين: 2026-12-07 اثنين، و2026-12-06 أحد يتبع أسبوع 11-30', () => {
    // 2026-12-07 اثنين؛ 2026-12-05 سبت و06 أحد في أسبوع الاثنين 2026-11-30.
    const daily = cashflowDailySeries(
      [
        { date: '2026-12-05', amount: 10, direction: 'in' },
        { date: '2026-12-06', amount: 20, direction: 'in' },
        { date: '2026-12-07', amount: 30, direction: 'in' },
        { date: '2026-12-07', amount: 5, direction: 'out' },
      ],
      '2026-12-05',
      '2026-12-07',
    );
    expect(cashflowWeeklySeries(daily)).toEqual([
      { weekStart: '2026-11-30', in: 30, out: 0, net: 30 },
      { weekStart: '2026-12-07', in: 30, out: 5, net: 25 },
    ]);
  });
});

describe('budget-cashflow — المتوقع من الاشتراكات', () => {
  const subs = [
    {
      vendorId: 'v1',
      vendorName: 'أ',
      endsAt: '2026-12-05',
      status: 'active',
      priceMonthly: 100,
    },
    {
      vendorId: 'v2',
      vendorName: 'ب',
      endsAt: '2026-12-31',
      status: 'active',
      priceMonthly: 200,
    },
    {
      vendorId: 'v3',
      vendorName: 'ج',
      endsAt: '2027-02-01',
      status: 'active',
      priceMonthly: 300,
    },
    {
      vendorId: 'v4',
      vendorName: 'د',
      endsAt: '2026-12-20',
      status: 'cancelled',
      priceMonthly: 400,
    },
    {
      vendorId: 'v5',
      vendorName: 'هـ',
      endsAt: '2026-12-20',
      status: 'suspended',
      priceMonthly: 500,
    },
    {
      vendorId: 'v6',
      vendorName: 'و',
      endsAt: '2026-12-20',
      status: 'active',
      priceMonthly: null,
    },
  ];
  it('مستحق قبل اليوم + قرب استحقاقه خلال 30 يومًا فقط، مرتبًا بالتاريخ', () => {
    const due = dueSubscriptions(subs, '2026-12-08');
    expect(due).toEqual([
      {
        vendorId: 'v1',
        vendorName: 'أ',
        dueDate: '2026-12-05',
        amount: 100,
        status: 'overdue',
      },
      {
        vendorId: 'v2',
        vendorName: 'ب',
        dueDate: '2026-12-31',
        amount: 200,
        status: 'dueSoon',
      },
    ]);
  });
  it('الملغي والموقوف وبلا سعر باقة مستبعدون — لا مبلغ مخترع', () => {
    const due = dueSubscriptions(subs, '2026-12-08');
    expect(due.map((r) => r.vendorId).sort()).toEqual(['v1', 'v2']);
  });
  it('الفجوات موثقة: بواقي التقسيط والمصروفات المتكررة مذكورتان صراحةً', () => {
    expect(CASHFLOW_GAPS.join(' ')).toMatch(/بواقي الدفعات المقسطة/);
    expect(CASHFLOW_GAPS.join(' ')).toMatch(/المصروفات المتكررة/);
    expect(FORECAST_HORIZON_DAYS).toBe(30);
  });
});
