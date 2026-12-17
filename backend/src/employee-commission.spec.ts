// عمولة الموظف على التجار اللي جابهم — unit spec للدوال النقية في
// employee-commission.ts (بلا Nest وبلا قاعدة بيانات).
import { rateAt, computeEmployeeCommission } from './employee-commission';

describe('rateAt', () => {
  const rates = [
    { ratePercent: 1, effectiveFrom: new Date('2026-01-01T00:00:00Z') },
    { ratePercent: 2, effectiveFrom: new Date('2026-02-01T00:00:00Z') },
  ];
  it('قبل أول نسبة = 0 (بلا نسبة = بلا عمولة)', () => {
    expect(rateAt(rates, new Date('2025-12-31T23:59:59Z'))).toBe(0);
  });
  it('بين التغييرين يأخذ القديمة', () => {
    expect(rateAt(rates, new Date('2026-01-15T12:00:00Z'))).toBe(1);
  });
  it('عند لحظة التغيير نفسها يأخذ الجديدة', () => {
    expect(rateAt(rates, new Date('2026-02-01T00:00:00Z'))).toBe(2);
  });
  it('بعد التغيير يأخذ الجديدة', () => {
    expect(rateAt(rates, new Date('2026-03-01T00:00:00Z'))).toBe(2);
  });
  it('بلا سجلات = 0', () => {
    expect(rateAt([], new Date('2026-03-01T00:00:00Z'))).toBe(0);
  });
});

describe('computeEmployeeCommission', () => {
  const rates = [
    { ratePercent: 2, effectiveFrom: new Date('2026-01-01T00:00:00Z') },
  ];
  const orders = [
    {
      vendorId: 'v1',
      total: 1000,
      status: 'delivered',
      createdAt: new Date('2026-01-10T10:00:00Z'),
    },
    {
      vendorId: 'v1',
      total: 500,
      status: 'confirmed',
      createdAt: new Date('2026-01-11T10:00:00Z'),
    },
    {
      vendorId: 'v1',
      total: 300,
      status: 'awaiting_payment_confirmation',
      createdAt: new Date('2026-01-12T10:00:00Z'),
    },
    {
      vendorId: 'v1',
      total: 700,
      status: 'cancelled',
      createdAt: new Date('2026-01-12T10:00:00Z'),
    },
    {
      vendorId: 'v2',
      total: 200,
      status: 'new',
      createdAt: new Date('2026-01-13T10:00:00Z'),
    },
  ];
  it('يقسّم المنفذ/المعلّق ويتجاهل الملغي', () => {
    const r = computeEmployeeCommission(orders, [], rates);
    expect(r.executedCount).toBe(2);
    expect(r.executedTotal).toBe(1500);
    expect(r.pendingCount).toBe(2);
    expect(r.pendingTotal).toBe(500);
  });
  it('الصافي = المنفذ − المسترد، والمعلّق برّه الصافي', () => {
    const refunds = [
      { vendorId: 'v1', amount: 400, at: new Date('2026-01-15T10:00:00Z') },
    ];
    const r = computeEmployeeCommission(orders, refunds, rates);
    expect(r.refundedCount).toBe(1);
    expect(r.refundedTotal).toBe(400);
    expect(r.net).toBe(1100);
    // العمولة: 1500×2% − 400×2% = 30 − 8 = 22
    expect(r.commission).toBe(22);
  });
  it('تغيير النسبة من تاريخه: طلب قبل التغيير بالقديمة وبعده بالجديدة', () => {
    const changing = [
      { ratePercent: 1, effectiveFrom: new Date('2026-01-01T00:00:00Z') },
      { ratePercent: 2, effectiveFrom: new Date('2026-01-20T00:00:00Z') },
    ];
    const os = [
      {
        vendorId: 'v1',
        total: 1000,
        status: 'delivered',
        createdAt: new Date('2026-01-10T10:00:00Z'),
      },
      {
        vendorId: 'v1',
        total: 1000,
        status: 'delivered',
        createdAt: new Date('2026-01-25T10:00:00Z'),
      },
    ];
    const r = computeEmployeeCommission(os, [], changing);
    // 1000×1% + 1000×2% = 10 + 20 = 30
    expect(r.commission).toBe(30);
    expect(r.ratesUsed).toEqual([1, 2]);
  });
  it('بلا نسبة = عمولة صفر مع بقاء الإجماليات', () => {
    const r = computeEmployeeCommission(orders, [], []);
    expect(r.executedTotal).toBe(1500);
    expect(r.commission).toBe(0);
  });
  it('الصافي والعمولة لا ينزلان تحت الصفر لو المسترد أكبر من المنفذ', () => {
    const refunds = [
      { vendorId: 'v1', amount: 99999, at: new Date('2026-01-15T10:00:00Z') },
    ];
    const r = computeEmployeeCommission(orders, refunds, rates);
    expect(r.net).toBe(0);
    expect(r.commission).toBe(0);
  });
  it('تفصيلة كل تاجر منفصلة', () => {
    const r = computeEmployeeCommission(orders, [], rates);
    expect(r.perVendor).toHaveLength(2);
    const v1 = r.perVendor.find((x) => x.vendorId === 'v1')!;
    const v2 = r.perVendor.find((x) => x.vendorId === 'v2')!;
    expect(v1.executedTotal).toBe(1500);
    expect(v1.commission).toBe(30);
    expect(v2.executedTotal).toBe(0);
    expect(v2.pendingTotal).toBe(200);
  });
});
