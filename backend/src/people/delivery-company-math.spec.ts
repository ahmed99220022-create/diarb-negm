// اختبارات وحدة لحسابات مستحقات شركة التوصيل (دوال نقية).
import {
  companyBillable,
  rateRowCoveringMonth,
  rateRowAtDate,
  subscriptionAmountAtMonth,
  commissionPercentAtDate,
  computeCompanyBilling,
  type CompanyRateRow,
} from './delivery-company-math';

const NOW = new Date('2026-12-08T12:00:00');

function hist(
  rows: Array<
    Partial<CompanyRateRow> & { validFrom: string; validTo?: string | null }
  >,
): CompanyRateRow[] {
  return rows.map((r) => ({
    revenueModel: r.revenueModel ?? 'subscription',
    subscriptionAmountMonthly: r.subscriptionAmountMonthly ?? 0,
    commissionPercent: r.commissionPercent ?? 0,
    validFrom: r.validFrom,
    validTo: r.validTo ?? null,
  }));
}

describe('companyBillable', () => {
  it('شركة بلا نموذج محاسبة غير قابلة للمحاسبة', () => {
    expect(companyBillable(null, 300, 10)).toBe(false);
  });
  it('اشتراك 0 جنيه غير قابل للمحاسبة (مثل التاجر 0 جنيه)', () => {
    expect(companyBillable('subscription', 0, 0)).toBe(false);
  });
  it('اشتراك 300 قابل للمحاسبة', () => {
    expect(companyBillable('subscription', 300, 0)).toBe(true);
  });
  it('عمولة 10% قابلة للمحاسبة', () => {
    expect(companyBillable('commission', 0, 10)).toBe(true);
  });
  it('عمولة 0% غير قابلة للمحاسبة', () => {
    expect(companyBillable('commission', 0, 0)).toBe(false);
  });
  it('الاتنان بمبالغ صفر غير قابل للمحاسبة', () => {
    expect(companyBillable('both', 0, 0)).toBe(false);
  });
});

describe('rate history — forward-only', () => {
  const h = hist([
    {
      revenueModel: 'subscription',
      subscriptionAmountMonthly: 300,
      validFrom: '2026-11-01T00:00:00',
      validTo: '2026-12-05T00:00:00',
    },
    {
      revenueModel: 'both',
      subscriptionAmountMonthly: 500,
      commissionPercent: 10,
      validFrom: '2026-12-05T00:00:00',
      validTo: null,
    },
  ]);
  it('شهر مضى يُسعَّر من صفه القديم (300) رغم التغيير اللاحق', () => {
    expect(rateRowCoveringMonth(h, '2026-11')?.subscriptionAmountMonthly).toBe(
      300,
    );
    expect(subscriptionAmountAtMonth(h, 'both', 500, '2026-11')).toBe(300);
  });
  it('الشهر الحالي يُسعَّر من أحدث صف يغطيه (500)', () => {
    expect(subscriptionAmountAtMonth(h, 'both', 500, '2026-12')).toBe(500);
  });
  it('عمولة طلب قبل التغيير 0% (نموذج اشتراك فقط)، وبعده 10%', () => {
    expect(commissionPercentAtDate(h, 'both', 10, '2026-12-01T10:00:00')).toBe(
      0,
    );
    expect(commissionPercentAtDate(h, 'both', 10, '2026-12-06T10:00:00')).toBe(
      10,
    );
  });
  it('تاريخ قبل أول سجل يأخذ أقدم صف (الشروط الأصلية)', () => {
    expect(
      rateRowAtDate(h, '2026-10-15T10:00:00')?.subscriptionAmountMonthly,
    ).toBe(300);
  });
});

describe('computeCompanyBilling', () => {
  it('اشتراك 300: شهران مستحقان (نوفمبر + ديسمبر) = 600', () => {
    const b = computeCompanyBilling({
      companyId: 'c1',
      createdAt: '2026-11-15',
      revenueModel: 'subscription',
      subscriptionAmountMonthly: 300,
      commissionPercent: 0,
      history: hist([
        { subscriptionAmountMonthly: 300, validFrom: '2026-11-15T00:00:00' },
      ]),
      deliveries: [],
      payments: [],
      now: NOW,
    });
    expect(b.billable).toBe(true);
    expect(b.subscription.months.map((m) => m.month)).toEqual([
      '2026-11',
      '2026-12',
    ]);
    expect(b.subscription.totalDue).toBe(600);
    expect(b.totals.balance).toBe(600);
  });
  it('دفع نوفمبر يصفّره ويبقي ديسمبر مستحقًا', () => {
    const b = computeCompanyBilling({
      companyId: 'c1',
      createdAt: '2026-11-15',
      revenueModel: 'subscription',
      subscriptionAmountMonthly: 300,
      commissionPercent: 0,
      history: hist([
        { subscriptionAmountMonthly: 300, validFrom: '2026-11-15T00:00:00' },
      ]),
      deliveries: [],
      payments: [
        {
          kind: 'subscription',
          amount: 300,
          paidAt: '2026-11-20T10:00:00',
          periodStart: '2026-11-01',
          periodEnd: '2026-11-30',
        },
      ],
      now: NOW,
    });
    expect(b.subscription.months.find((m) => m.month === '2026-11')?.due).toBe(
      0,
    );
    expect(b.subscription.totalDue).toBe(300);
    expect(b.subscription.totalPaid).toBe(300);
  });
  it('تغيير الشروط لا يعيد تسعير شهر مدفوع: نوفمبر مدفوع 300 يبقى مسددًا بعد رفع السعر لـ 500', () => {
    const b = computeCompanyBilling({
      companyId: 'c1',
      createdAt: '2026-11-15',
      revenueModel: 'both',
      subscriptionAmountMonthly: 500,
      commissionPercent: 10,
      history: hist([
        {
          revenueModel: 'subscription',
          subscriptionAmountMonthly: 300,
          validFrom: '2026-11-15T00:00:00',
          validTo: '2026-12-05T00:00:00',
        },
        {
          revenueModel: 'both',
          subscriptionAmountMonthly: 500,
          commissionPercent: 10,
          validFrom: '2026-12-05T00:00:00',
          validTo: null,
        },
      ]),
      deliveries: [],
      payments: [
        {
          kind: 'subscription',
          amount: 300,
          paidAt: '2026-11-20T10:00:00',
          periodStart: '2026-11-01',
          periodEnd: '2026-11-30',
        },
      ],
      now: NOW,
    });
    expect(
      b.subscription.months.find((m) => m.month === '2026-11'),
    ).toMatchObject({ amount: 300, due: 0 });
    expect(
      b.subscription.months.find((m) => m.month === '2026-12'),
    ).toMatchObject({ amount: 500, due: 500 });
    expect(b.subscription.totalDue).toBe(500);
  });
  it('عمولة 10% من أجرة طلبات منفذة فقط — الملغى لا عمولة عليه', () => {
    const b = computeCompanyBilling({
      companyId: 'c1',
      createdAt: '2026-11-15',
      revenueModel: 'commission',
      subscriptionAmountMonthly: 0,
      commissionPercent: 10,
      history: hist([
        {
          revenueModel: 'commission',
          commissionPercent: 10,
          validFrom: '2026-11-15T00:00:00',
        },
      ]),
      deliveries: [
        {
          id: 'd1',
          orderId: 'o1',
          orderNumber: 'DN-1',
          courierId: 'k1',
          courierName: 'مندوب',
          fee: 50,
          deliveredAt: '2026-12-02T10:00:00',
        },
        {
          id: 'd2',
          orderId: 'o2',
          orderNumber: 'DN-2',
          courierId: 'k1',
          courierName: 'مندوب',
          fee: 30,
          deliveredAt: '2026-12-03T10:00:00',
        },
      ],
      payments: [],
      now: NOW,
    });
    expect(b.commission.orders).toHaveLength(2);
    expect(b.commission.orders[0].commission).toBe(5);
    expect(b.commission.orders[1].commission).toBe(3);
    expect(b.commission.totalAccrued).toBe(8);
    expect(b.commission.balance).toBe(8);
  });
  it('دفع عمولة يخصم من المستحق', () => {
    const b = computeCompanyBilling({
      companyId: 'c1',
      createdAt: '2026-11-15',
      revenueModel: 'commission',
      subscriptionAmountMonthly: 0,
      commissionPercent: 10,
      history: hist([
        {
          revenueModel: 'commission',
          commissionPercent: 10,
          validFrom: '2026-11-15T00:00:00',
        },
      ]),
      deliveries: [
        {
          id: 'd1',
          orderId: 'o1',
          courierId: 'k1',
          fee: 100,
          deliveredAt: '2026-12-02T10:00:00',
        },
      ],
      payments: [
        { kind: 'commission', amount: 4, paidAt: '2026-12-04T10:00:00' },
      ],
      now: NOW,
    });
    expect(b.commission.totalAccrued).toBe(10);
    expect(b.commission.totalPaid).toBe(4);
    expect(b.commission.balance).toBe(6);
  });
  it('نطاق من-إلى يضيّق الشهور والطلبات', () => {
    const b = computeCompanyBilling({
      companyId: 'c1',
      createdAt: '2026-11-15',
      revenueModel: 'both',
      subscriptionAmountMonthly: 300,
      commissionPercent: 10,
      history: hist([
        {
          revenueModel: 'both',
          subscriptionAmountMonthly: 300,
          commissionPercent: 10,
          validFrom: '2026-11-15T00:00:00',
        },
      ]),
      deliveries: [
        {
          id: 'd1',
          orderId: 'o1',
          courierId: 'k1',
          fee: 50,
          deliveredAt: '2026-11-20T10:00:00',
        },
        {
          id: 'd2',
          orderId: 'o2',
          courierId: 'k1',
          fee: 50,
          deliveredAt: '2026-12-02T10:00:00',
        },
      ],
      payments: [],
      from: '2026-12-01',
      to: '2026-12-31',
      now: NOW,
    });
    expect(b.subscription.months.map((m) => m.month)).toEqual(['2026-12']);
    expect(b.commission.orders.map((o) => o.orderId)).toEqual(['o2']);
  });
  it('شركة بلا نموذج: غير قابلة للمحاسبة وكل المبالغ صفر', () => {
    const b = computeCompanyBilling({
      companyId: 'c1',
      createdAt: '2026-11-15',
      revenueModel: null,
      subscriptionAmountMonthly: 0,
      commissionPercent: 0,
      history: [],
      deliveries: [],
      payments: [],
      now: NOW,
    });
    expect(b.billable).toBe(false);
    expect(b.subscription.totalDue).toBe(0);
    expect(b.commission.totalAccrued).toBe(0);
  });
});

describe('computeCompanyBilling — دفعة جزئية (إصلاح فلوس 2026-12-11)', () => {
  const base = {
    companyId: 'c1',
    createdAt: '2026-11-15',
    revenueModel: 'subscription',
    subscriptionAmountMonthly: 300,
    commissionPercent: 0,
    history: hist([
      { subscriptionAmountMonthly: 300, validFrom: '2026-11-15T00:00:00' },
    ]),
    deliveries: [],
    now: NOW,
  };
  it('دفعة جزئية 100 من 300 لا تصفّر الشهر — الباقي 200 مستحق', () => {
    const b = computeCompanyBilling({
      ...base,
      payments: [
        {
          kind: 'subscription',
          amount: 100,
          paidAt: '2026-11-20T10:00:00',
          periodStart: '2026-11-01',
          periodEnd: '2026-11-30',
        },
      ],
    });
    expect(
      b.subscription.months.find((m) => m.month === '2026-11'),
    ).toMatchObject({ amount: 300, paid: 100, due: 200 });
    expect(b.subscription.totalDue).toBe(500); // 200 نوفمبر + 300 ديسمبر
    expect(b.totals.balance).toBe(500);
  });
  it('تكملة الجزئي بدفعة تانية لنفس الشهر تسدده', () => {
    const b = computeCompanyBilling({
      ...base,
      payments: [
        {
          kind: 'subscription',
          amount: 100,
          paidAt: '2026-11-20T10:00:00',
          periodStart: '2026-11-01',
          periodEnd: '2026-11-30',
        },
        {
          kind: 'subscription',
          amount: 200,
          paidAt: '2026-11-25T10:00:00',
          periodStart: '2026-11-01',
          periodEnd: '2026-11-30',
        },
      ],
    });
    expect(
      b.subscription.months.find((m) => m.month === '2026-11'),
    ).toMatchObject({ amount: 300, paid: 300, due: 0 });
    expect(b.subscription.totalDue).toBe(300);
  });
  it('زيادة مدفوعة قديمة أرضيتها صفر — لا مستحق سالب', () => {
    const b = computeCompanyBilling({
      ...base,
      payments: [
        {
          kind: 'subscription',
          amount: 450,
          paidAt: '2026-11-20T10:00:00',
          periodStart: '2026-11-01',
          periodEnd: '2026-11-30',
        },
      ],
    });
    expect(b.subscription.months.find((m) => m.month === '2026-11')?.due).toBe(
      0,
    );
    expect(b.subscription.totalDue).toBe(300);
  });
});
