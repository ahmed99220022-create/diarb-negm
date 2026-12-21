// اختبارات وحدة لإصلاح فلوس 2026-12-11 (دوال نقية، بلا DB):
// 1) فترة التجربة لا تُحسب اشتراكًا ولا عمولة.
// 2) تغيير الرسوم لا يعيد تسعير متأخرات الشهور القديمة.
// 4) كشف العمولة مربوط بفترته + استرداد بعد الكشف لا يترك
//    رصيدًا وهميًا.
// 5) تبديل نموذج الإيراد يسري لقدام بس، لا بأثر رجعي.
// (البند 3 — دفعة شركة التوصيل الجزئية — في
// delivery-company-math.spec.ts.)
import {
  vendorSubscriptionDueForMonth,
  vendorCommissionTermsAt,
  vendorInTrialAt,
  owedSubscriptionMonths,
  commissionStatementAmountForPeriod,
  reconcileOpenStatements,
  type VendorTermsRow,
} from './vendor-terms-math';

function row(
  r: Partial<VendorTermsRow> & { validFrom: string },
): VendorTermsRow {
  return {
    revenueModel: r.revenueModel ?? 'both',
    amountMonthly: r.amountMonthly ?? 0,
    commissionPercent: r.commissionPercent ?? 0,
    kind: r.kind ?? 'terms',
    validFrom: r.validFrom,
    validTo: r.validTo ?? null,
  };
}

describe('1) فترة التجربة بلا رسوم', () => {
  // اعتماد 20 ديسمبر، تجربة 30 يوم لحد 18 يناير، شروط بعدها
  // اشتراك 500 + عمولة 10%.
  const hist = [
    row({
      amountMonthly: 500,
      commissionPercent: 10,
      validFrom: '2026-12-20T10:00:00',
      validTo: '2026-12-20T10:00:00',
    }),
    row({
      kind: 'trial',
      amountMonthly: 0,
      commissionPercent: 0,
      validFrom: '2026-12-20T10:00:00',
      validTo: '2027-01-19T00:00:00',
    }),
  ];
  const fallback = {
    revenueModel: 'both',
    amountMonthly: 500,
    commissionPercent: 10,
  };

  it('صفر التجربة على أيامها بس بتناسب يومي (P1-2)', () => {
    // ديسمبر: قبل الاعتماد (20) لا التزام وبعده تجربة = صفر.
    expect(vendorSubscriptionDueForMonth(hist, fallback, '2026-12')).toBe(0);
    // يناير: التجربة لحد 18، و19–31 (13 يوم) بالشروط الحالية.
    expect(vendorSubscriptionDueForMonth(hist, fallback, '2027-01')).toBe(
      209.68,
    );
  });
  it('تجربة يومين تعبر حد شهر لا تُصفّر شهرين كاملين (P1-2)', () => {
    const short = [
      row({
        amountMonthly: 310,
        validFrom: '2026-01-01T00:00:00',
        validTo: '2026-01-31T09:00:00',
      }),
      row({
        kind: 'trial',
        amountMonthly: 0,
        validFrom: '2026-01-31T09:00:00',
        validTo: '2027-02-02T00:00:00',
      }),
    ];
    const fb = {
      revenueModel: 'both',
      amountMonthly: 310,
      commissionPercent: 0,
    };
    // يناير: 30 يوم شروط من 31؛ فبراير: يوم تجربة واحد (1 فبراير)
    // و27 يوم شروط من 28 بسعر 310.
    expect(vendorSubscriptionDueForMonth(short, fb, '2026-01')).toBe(300);
    expect(vendorSubscriptionDueForMonth(short, fb, '2027-02')).toBe(298.93);
  });
  it('الشهر بعد التجربة يرجع للشروط الحالية (التجربة مش صفر للأبد)', () => {
    expect(vendorSubscriptionDueForMonth(hist, fallback, '2027-02')).toBe(500);
  });
  it('عمولة معاملة أثناء التجربة صفر، وبعدها بالنسبة السارية', () => {
    expect(vendorInTrialAt(hist, '2027-01-05T12:00:00')).toBe(true);
    expect(
      vendorCommissionTermsAt(
        hist,
        { revenueModel: 'both', effectivePercent: 10 },
        '2027-01-05T12:00:00',
      ),
    ).toEqual({ accrues: false, percent: 0 });
    expect(vendorInTrialAt(hist, '2027-02-01T12:00:00')).toBe(false);
    expect(
      vendorCommissionTermsAt(
        hist,
        { revenueModel: 'both', effectivePercent: 10 },
        '2027-02-01T12:00:00',
      ),
    ).toEqual({ accrues: true, percent: 10 });
  });
  it('المتأخرات: شهر بدء التجربة برّه، وشهر انتهائها بتناسبه', () => {
    const owed = owedSubscriptionMonths(
      ['2026-12', '2027-01', '2027-02'],
      (mm) => vendorSubscriptionDueForMonth(hist, fallback, mm),
    );
    expect(owed).toEqual([
      { month: '2027-01', amount: 209.68 },
      { month: '2027-02', amount: 500 },
    ]);
  });
});

describe('2) تغيير الرسوم يجمّد سعر الشهور القديمة', () => {
  // اشتراك 300 من أكتوبر، اترفع لـ500 من 15 ديسمبر.
  const hist = [
    row({
      revenueModel: 'subscription',
      amountMonthly: 300,
      validFrom: '2026-10-01T00:00:00',
      validTo: '2026-12-15T09:00:00',
    }),
    row({
      revenueModel: 'subscription',
      amountMonthly: 500,
      validFrom: '2026-12-15T09:00:00',
    }),
  ];
  const fallback = {
    revenueModel: 'subscription',
    amountMonthly: 500,
    commissionPercent: 0,
  };

  it('متأخرات أكتوبر/نوفمبر بسعرها القديم 300 رغم التغيير', () => {
    expect(vendorSubscriptionDueForMonth(hist, fallback, '2026-10')).toBe(300);
    expect(vendorSubscriptionDueForMonth(hist, fallback, '2026-11')).toBe(300);
  });
  it('شهر التغيير واللي بعده بالسعر الجديد 500', () => {
    expect(vendorSubscriptionDueForMonth(hist, fallback, '2026-12')).toBe(500);
    expect(vendorSubscriptionDueForMonth(hist, fallback, '2027-01')).toBe(500);
  });
  it('إجمالي المتأخرات = 300+300+500 لا 500×3', () => {
    const owed = owedSubscriptionMonths(
      ['2026-10', '2026-11', '2026-12'],
      (mm) => vendorSubscriptionDueForMonth(hist, fallback, mm),
    );
    expect(owed.reduce((s, r) => s + r.amount, 0)).toBe(1100);
  });
  it('تخفيض الرسوم برضه ما يرخصش الماضي', () => {
    const cut = [
      row({
        revenueModel: 'subscription',
        amountMonthly: 500,
        validFrom: '2026-10-01T00:00:00',
        validTo: '2026-12-15T09:00:00',
      }),
      row({
        revenueModel: 'subscription',
        amountMonthly: 200,
        validFrom: '2026-12-15T09:00:00',
      }),
    ];
    expect(
      vendorSubscriptionDueForMonth(
        cut,
        { ...fallback, amountMonthly: 200 },
        '2026-11',
      ),
    ).toBe(500);
    expect(
      vendorSubscriptionDueForMonth(
        cut,
        { ...fallback, amountMonthly: 200 },
        '2026-12',
      ),
    ).toBe(200);
  });
});

describe('5) تبديل نموذج الإيراد للأمام بس', () => {
  it('اشتراك-فقط ثم عمولة-فقط: شهور الاشتراك القديمة دين، وشهور العمولة صفر', () => {
    const hist = [
      row({
        revenueModel: 'subscription',
        amountMonthly: 400,
        commissionPercent: 0,
        validFrom: '2026-09-01T00:00:00',
        validTo: '2026-11-10T00:00:00',
      }),
      row({
        revenueModel: 'commission',
        amountMonthly: 400,
        commissionPercent: 10,
        validFrom: '2026-11-10T00:00:00',
      }),
    ];
    const fallback = {
      revenueModel: 'commission',
      amountMonthly: 400,
      commissionPercent: 10,
    };
    expect(vendorSubscriptionDueForMonth(hist, fallback, '2026-09')).toBe(400);
    expect(vendorSubscriptionDueForMonth(hist, fallback, '2026-10')).toBe(400);
    // شهر التبديل نفسه بأحدث صف يغطيه (عمولة-فقط) = صفر،
    // والشهور بعده صفر — ولو بدّل راجع لاشتراك بعدين، شهور
    // العمولة دي ما ترجعش دينًا لأن صفها محفوظ.
    expect(vendorSubscriptionDueForMonth(hist, fallback, '2026-12')).toBe(0);
  });
  it('عمولة-فقط ثم اشتراك-فقط: عمولة الماضي بنسبة وقتها، والجديد صفر', () => {
    const hist = [
      row({
        revenueModel: 'commission',
        amountMonthly: 0,
        commissionPercent: 10,
        validFrom: '2026-09-01T00:00:00',
        validTo: '2026-11-10T00:00:00',
      }),
      row({
        revenueModel: 'subscription',
        amountMonthly: 400,
        commissionPercent: 10,
        validFrom: '2026-11-10T00:00:00',
      }),
    ];
    const fb = { revenueModel: 'subscription', effectivePercent: 0 };
    expect(vendorCommissionTermsAt(hist, fb, '2026-10-05T12:00:00')).toEqual({
      accrues: true,
      percent: 10,
    });
    expect(vendorCommissionTermsAt(hist, fb, '2026-12-05T12:00:00')).toEqual({
      accrues: false,
      percent: 0,
    });
  });
  it('تغيير النسبة بس: طلب قبلها بالنسبة القديمة', () => {
    const hist = [
      row({
        revenueModel: 'both',
        amountMonthly: 300,
        commissionPercent: 10,
        validFrom: '2026-09-01T00:00:00',
        validTo: '2026-11-10T00:00:00',
      }),
      row({
        revenueModel: 'both',
        amountMonthly: 300,
        commissionPercent: 20,
        validFrom: '2026-11-10T00:00:00',
      }),
    ];
    const fb = { revenueModel: 'both', effectivePercent: 20 };
    expect(
      vendorCommissionTermsAt(hist, fb, '2026-10-05T12:00:00').percent,
    ).toBe(10);
    expect(
      vendorCommissionTermsAt(hist, fb, '2026-12-05T12:00:00').percent,
    ).toBe(20);
  });
  it('بلا سجل: الشروط الحالية (سلوك قديم للتاجر اللي ما اتغيرش)', () => {
    expect(
      vendorSubscriptionDueForMonth(
        [],
        {
          revenueModel: 'subscription',
          amountMonthly: 350,
          commissionPercent: 0,
        },
        '2026-10',
      ),
    ).toBe(350);
    expect(
      vendorSubscriptionDueForMonth(
        [],
        {
          revenueModel: 'commission',
          amountMonthly: 350,
          commissionPercent: 10,
        },
        '2026-10',
      ),
    ).toBe(0);
    expect(
      vendorCommissionTermsAt(
        [],
        { revenueModel: 'both', effectivePercent: 10 },
        '2026-10-05T12:00:00',
      ),
    ).toEqual({ accrues: true, percent: 10 });
  });
});

describe('4) كشف العمولة مربوط بفترته', () => {
  it('كشف ديسمبر لا يشمل كسب يناير (تعويض متأخر)', () => {
    // متراكم حتى نهاية ديسمبر 1000، وكسب يناير 600 برّه.
    expect(
      commissionStatementAmountForPeriod({
        accruedThroughPeriod: 1000,
        commissionPaidTotal: 0,
        openStatementRemaining: 0,
      }),
    ).toBe(1000);
  });
  it('المدفوع ومتبقي الكشوف المفتوحة يتخصموا — لا ازدواج', () => {
    expect(
      commissionStatementAmountForPeriod({
        accruedThroughPeriod: 1000,
        commissionPaidTotal: 300,
        openStatementRemaining: 200,
      }),
    ).toBe(500);
  });
  it('أرضية صفر: مدفوع/مكشوف أكتر من متراكم الفترة = لا كشف', () => {
    expect(
      commissionStatementAmountForPeriod({
        accruedThroughPeriod: 400,
        commissionPaidTotal: 300,
        openStatementRemaining: 200,
      }),
    ).toBe(0);
  });
});

describe('4) استرداد بعد الكشف لا يترك رصيدًا وهميًا', () => {
  it('كشف 1000 والمستحق بقى 600 بعد استرداد: الكشف ينزل لـ600', () => {
    const changed = reconcileOpenStatements(
      [
        {
          id: 's1',
          period: '2026-11',
          amount: 1000,
          paidAmount: 0,
          status: 'pending',
        },
      ],
      600,
    );
    expect(changed).toEqual([
      { id: 's1', amount: 600, paidAmount: 0, status: 'pending' },
    ]);
  });
  it('استرداد صفّر المستحق: الكشف يبقى مدفوعًا بصفر متبقٍّ', () => {
    const changed = reconcileOpenStatements(
      [
        {
          id: 's1',
          period: '2026-11',
          amount: 1000,
          paidAmount: 0,
          status: 'pending',
        },
      ],
      0,
    );
    expect(changed).toEqual([
      { id: 's1', amount: 0, paidAmount: 0, status: 'paid' },
    ]);
  });
  it('كشف مدفوع جزئيًا: المبلغ لا ينزل تحت المدفوع', () => {
    // دُفع 400 من 1000، والاسترداد صفّر المستحق: المتبقي
    // الوهمي 600 يتشال والكشف يبقى مدفوعًا بمبلغه المدفوع.
    const changed = reconcileOpenStatements(
      [
        {
          id: 's1',
          period: '2026-11',
          amount: 1000,
          paidAmount: 400,
          status: 'partial',
        },
      ],
      0,
    );
    expect(changed).toEqual([
      { id: 's1', amount: 400, paidAmount: 400, status: 'paid' },
    ]);
  });
  it('التخفيض من أحدث كشف أولًا — الأقدم يفضل كما هو', () => {
    const changed = reconcileOpenStatements(
      [
        {
          id: 'old',
          period: '2026-10',
          amount: 500,
          paidAmount: 0,
          status: 'pending',
        },
        {
          id: 'new',
          period: '2026-11',
          amount: 500,
          paidAmount: 0,
          status: 'pending',
        },
      ],
      700,
    );
    expect(changed).toEqual([
      { id: 'new', amount: 200, paidAmount: 0, status: 'pending' },
    ]);
  });
  it('متبقي الكشوف = المستحق: لا تعديل', () => {
    expect(
      reconcileOpenStatements(
        [
          {
            id: 's1',
            period: '2026-11',
            amount: 600,
            paidAmount: 100,
            status: 'partial',
          },
        ],
        500,
      ),
    ).toEqual([]);
  });
  it('كشف مدفوع أصلًا لا يُلمس', () => {
    expect(
      reconcileOpenStatements(
        [
          {
            id: 's1',
            period: '2026-11',
            amount: 600,
            paidAmount: 600,
            status: 'paid',
          },
        ],
        0,
      ),
    ).toEqual([]);
  });
});
