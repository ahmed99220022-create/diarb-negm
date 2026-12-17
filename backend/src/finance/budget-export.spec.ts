// اختبارات وحدة تصدير التقارير المالية CSV — شريحة 3 من 8
// (منسق ميزانية الشركة). دوال نقية بلا Nest وبلا قاعدة بيانات.
// القاعدة: الملف نسخة من التقرير نفسه — أي رقم في CSV يجب أن
// يطابق رقم التقرير عدديًا، والمعادلة لا تُعاد هنا.
import {
  csvCell,
  fmtMoney,
  csvBuild,
  reportExportCsv,
  ledgerExportCsv,
  costsExportCsv,
  UNCATEGORIZED_COST_CATEGORY,
} from './budget-export';
import type { ExportReportInput } from './budget-export';
import { computeTotals } from './finance-buckets';

// تقرير ثابت متسق: الإجماليات من computeTotals نفسه حتى لا يحمل
// الاختبار رقمًا مكتوبًا يدًا يخالف قاعدة الحساب.
function fixtureReport(): ExportReportInput {
  const lines: ExportReportInput['lines'] = [
    {
      kind: 'order',
      no: 'DN-1001',
      date: '2026-12-08',
      time: '10:30',
      item: 'فراخ مشوية',
      vendorName: 'مطعم الشيف',
      customerName: 'عميل اختبار',
      customerPhone: '01000000997',
      quantity: 2,
      itemsAmount: 240,
      discount: 24,
      couponCode: 'DIARB10',
      deliveryFee: 15,
      amount: 255,
      paymentMethod: 'فودافون كاش',
      status: 'مؤكد',
      bucket: 'sold',
      paid: 240,
      supplied: 240,
      hold: 0,
      refunded: 0,
      commission: 24,
      gross: 255,
      netSales: 240,
    },
    {
      kind: 'booking',
      no: 'BK-77',
      date: '2026-12-08',
      time: '12:00',
      item: 'ملعب',
      vendorName: 'ملعب النجم',
      customerName: 'عميل اختبار',
      customerPhone: '01000000997',
      quantity: 1,
      itemsAmount: 100,
      deliveryFee: 0,
      amount: 100,
      paymentMethod: 'فودافون كاش',
      status: 'بانتظار تأكيد الدفع',
      bucket: 'pending',
      paid: 0,
      supplied: 0,
      hold: 100,
      refunded: 0,
      commission: 0,
      gross: 100,
      netSales: 0,
    },
    {
      kind: 'subscription',
      no: 'SUB-abc',
      date: '2026-12-01',
      time: '09:00',
      item: 'اشتراك شهري — مطعم الشيف',
      vendorName: 'مطعم الشيف',
      customerName: null,
      customerPhone: null,
      quantity: 1,
      itemsAmount: 50,
      deliveryFee: 0,
      amount: 50,
      paymentMethod: '',
      status: 'مدفوع',
      bucket: 'sold',
      paid: 0,
      supplied: 0,
      hold: 0,
      refunded: 0,
      commission: 0,
      gross: 50,
      netSales: 0,
    },
    {
      kind: 'ad',
      no: 'AD-def',
      date: '2026-12-02',
      time: '09:00',
      item: 'إعلان ممول',
      vendorName: 'مطعم الشيف',
      customerName: null,
      customerPhone: null,
      quantity: 1,
      itemsAmount: 30,
      deliveryFee: 0,
      amount: 30,
      paymentMethod: '',
      status: 'مدفوع',
      bucket: 'sold',
      paid: 0,
      supplied: 0,
      hold: 0,
      refunded: 0,
      commission: 0,
      gross: 30,
      netSales: 0,
    },
  ];
  const totals = computeTotals({
    lines,
    buckets: lines.map(
      (l) => l.bucket as 'sold' | 'pending' | 'refunded' | 'cancelled',
    ),
    subscription: 50,
    adRevenue: 30,
    costs: 40,
  });
  return {
    from: '2026-12-01',
    to: '2026-12-08',
    scope: 'all',
    person: null,
    lines,
    totals,
    byVendor: [
      {
        name: 'مطعم الشيف',
        count: 3,
        paid: 240,
        supplied: 240,
        hold: 0,
        refunded: 0,
        commission: 24,
        gross: 335,
        subscription: 50,
        adRevenue: 30,
        commissionRate: 10,
      },
    ],
    byCustomer: [
      {
        name: 'عميل اختبار',
        phone: '01000000997',
        count: 2,
        paid: 240,
        supplied: 240,
        hold: 100,
        refunded: 0,
        gross: 355,
      },
      {
        name: 'بلا عميل محدد',
        phone: null,
        count: 2,
        paid: 0,
        supplied: 0,
        hold: 0,
        refunded: 0,
        gross: 80,
      },
    ],
    daily: [
      {
        date: '2026-12-01',
        count: 1,
        paid: 0,
        supplied: 0,
        hold: 0,
        refunded: 0,
      },
      {
        date: '2026-12-02',
        count: 1,
        paid: 0,
        supplied: 0,
        hold: 0,
        refunded: 0,
      },
      {
        date: '2026-12-08',
        count: 2,
        paid: 240,
        supplied: 240,
        hold: 100,
        refunded: 0,
      },
    ],
    approvals: [
      {
        time: '2026-12-08T08:30:00.000Z',
        actorName: 'منى عبد الله',
        actorRole: 'محاسب',
        action: 'order.payment_confirmed',
        resourceName: 'DN-1001',
      },
    ],
  };
}

describe('budget-export — خلايا CSV', () => {
  it('يقتبس عند الفاصلة والاقتباس والسطر الجديد فقط', () => {
    expect(csvCell('بسيط')).toBe('بسيط');
    expect(csvCell('فيه، فاصلة عربية')).toBe('فيه، فاصلة عربية');
    expect(csvCell('فيه, فاصلة')).toBe('"فيه, فاصلة"');
    expect(csvCell('قال "نعم"')).toBe('"قال ""نعم"""');
    expect(csvCell('سطر\nثانٍ')).toBe('"سطر\nثانٍ"');
    expect(csvCell(null)).toBe('');
    expect(csvCell(12.5)).toBe('12.5');
  });
  it('المبالغ برقمين عشريين دائمًا', () => {
    expect(fmtMoney(50)).toBe('50.00');
    expect(fmtMoney(12.345)).toBe('12.35');
    expect(fmtMoney(0)).toBe('0.00');
    expect(fmtMoney(null)).toBe('0.00');
  });
  it('الملف يبدأ بـ BOM وينتهي بسطر جديد (CRLF)', () => {
    const csv = csvBuild([
      ['أ', 'ب'],
      ['1', '2'],
    ]);
    expect(csv.charCodeAt(0)).toBe(0xfeff);
    expect(csv).toContain('\r\n');
    expect(csv.endsWith('\r\n')).toBe(true);
  });
});

describe('budget-export — التقرير المالي', () => {
  const rep = fixtureReport();
  // الربح: عمولة 24 + اشتراك 50 + إعلانات 30 − تكاليف 40 = 64
  // (المدفوع 240 مال التاجر لا إيراد منصة).
  it('إجماليات الملف تطابق إجماليات التقرير (بما فيها الربح والمعادلة)', () => {
    const csv = reportExportCsv(rep);
    expect(csv).toContain('مدفوع,240.00');
    expect(csv).toContain('اشتراكات,50.00');
    expect(csv).toContain('إعلانات,30.00');
    expect(csv).toContain('عمولة مستحقة,24.00');
    expect(csv).toContain('تكاليف المنصة,40.00');
    expect(csv).toContain('صافي الربح,64.00');
    expect(csv).toContain(
      'commission + subscription + adRevenue - costs - employeeCommission',
    );
    expect(csv).toContain('عدد السطور,4');
  });
  it('أعمدة عربية وسطر الطلب بأرقامه كاملة', () => {
    const csv = reportExportCsv(rep);
    expect(csv).toContain('التاريخ,الوقت,النوع,رقم الطلب/الحجز,الصنف,النشاط');
    expect(csv).toContain('DN-1001');
    expect(csv).toContain('فراخ مشوية');
    expect(csv).toContain('البضاعة (ج.م),خصم (ج.م),كود الكوبون,التوصيل (ج.م)');
    expect(csv).toContain('240.00,24.00,DIARB10,15.00,255.00');
    expect(csv).toContain('فودافون كاش');
  });
  it('فلتر المسار يصفّي السطور فقط — الإجماليات تبقى إجماليات الفترة', () => {
    const csv = reportExportCsv(rep, { bucket: 'sold' });
    expect(csv).toContain('DN-1001');
    expect(csv).toContain('SUB-abc');
    expect(csv).not.toContain('BK-77');
    expect(csv).toContain('المسار,مباعة / مؤكدة');
    // الإجماليات لم تُصفَّ: الربح ما زال ربح الفترة الكاملة.
    expect(csv).toContain('صافي الربح,64.00');
  });
  it('أقسام التجميع والاعتمادات في الملف', () => {
    const csv = reportExportCsv(rep);
    expect(csv).toContain('الإيرادات حسب النشاط');
    expect(csv).toContain('مطعم الشيف,3,240.00');
    expect(csv).toContain('الإيرادات حسب العميل');
    expect(csv).toContain('بلا عميل محدد');
    expect(csv).toContain('التفصيل اليومي');
    expect(csv).toContain('2026-12-08,2,240.00');
    expect(csv).toContain('اعتمادات الموظفين');
    expect(csv).toContain('منى عبد الله');
    expect(csv).toContain('order.payment_confirmed');
  });
  it('Batch2 ADM-016: هاتف العميل مستبعد افتراضيًا + بيانات الفترة/الفلاتر', () => {
    const csv = reportExportCsv(rep, { filters: 'from=2026-12-01' });
    expect(csv).toContain('المنطقة الزمنية,Africa/Cairo');
    expect(csv).toContain('الفلاتر المطبقة,from=2026-12-01');
    expect(csv).toContain('أعمدة مستبعدة,هاتف العميل');
    expect(csv).not.toContain(',هاتف العميل,');
    const full = reportExportCsv(rep, { includeSensitiveColumns: true });
    expect(full).toContain('هاتف العميل');
    expect(full).toContain('أعمدة مستبعدة,لا شيء');
  });
  it('تقرير بلا سطور: إجماليات صفر وعناوين موجودة بلا انهيار', () => {
    const empty: ExportReportInput = {
      ...rep,
      lines: [],
      totals: computeTotals({
        lines: [],
        buckets: [],
        subscription: 0,
        adRevenue: 0,
        costs: 0,
      }),
      byVendor: [],
      byCustomer: [],
      daily: [],
      approvals: [],
    };
    const csv = reportExportCsv(empty);
    expect(csv).toContain('عدد السطور,0');
    expect(csv).toContain('صافي الربح,0.00');
    expect(csv).toContain('التاريخ,الوقت,النوع,رقم الطلب/الحجز');
  });
});

describe('budget-export — الدفتر', () => {
  it('صفوف الدفتر + إجمالي الداخل/الخارج والصافي من الصفوف نفسها', () => {
    const csv = ledgerExportCsv([
      {
        date: '2026-12-08',
        time: '10:30',
        kind: 'receipt',
        label: 'إيصال مؤكد RCPT-1 — DN-1001',
        amount: 240,
        direction: 'in',
        ref: 'DN-1001',
        actorName: 'منى عبد الله',
      },
      {
        date: '2026-12-08',
        time: '11:00',
        kind: 'subscription',
        label: 'اشتراك شهري مسدد — مطعم الشيف',
        amount: 50,
        direction: 'in',
        ref: 'مطعم الشيف',
        actorName: null,
      },
      {
        date: '2026-12-08',
        time: '12:00',
        kind: 'cost',
        label: 'إعلان ممول',
        amount: 40,
        direction: 'out',
        ref: null,
        actorName: 'المالك',
      },
      {
        date: '2026-12-08',
        time: '13:00',
        kind: 'refund',
        label: 'استرداد معتمد RR-1',
        amount: 30,
        direction: 'out',
        ref: 'RR-1',
        actorName: 'منى عبد الله',
      },
    ]);
    expect(csv).toContain(
      'التاريخ,الوقت,النوع,البيان,المبلغ (ج.م),الاتجاه,المرجع,المنفذ',
    );
    expect(csv).toContain('إيصال مؤكد');
    expect(csv).toContain('خارج');
    expect(csv).toContain('إجمالي الداخل (ج.م),290.00');
    expect(csv).toContain('إجمالي الخارج (ج.م),70.00');
    expect(csv).toContain('الصافي — داخل ناقص خارج (ج.م),220.00');
  });
  it('دفتر فارغ: الإجماليات صفر', () => {
    const csv = ledgerExportCsv([]);
    expect(csv).toContain('إجمالي الداخل (ج.م),0.00');
    expect(csv).toContain('الصافي — داخل ناقص خارج (ج.م),0.00');
  });
});

describe('budget-export — ملخص المصروفات بالفئة', () => {
  it('الصفوف + فئة «غير مصنّف» + ملخص الفئة + الإجمالي العام', () => {
    const csv = costsExportCsv(
      [
        {
          date: '2026-12-08',
          label: 'راتب موظف',
          amount: 100,
          actorName: 'المالك',
        },
        { date: '2026-12-08', label: 'إيجار', amount: 40, actorName: 'المالك' },
      ],
      '2026-12-01',
      '2026-12-08',
    );
    expect(csv).toContain('التاريخ,البيان,الفئة,المبلغ (ج.م),سجّله');
    expect(csv).toContain(`راتب موظف,${UNCATEGORIZED_COST_CATEGORY},100.00`);
    expect(csv).toContain('ملخص المصروفات بالفئة');
    expect(csv).toContain(`${UNCATEGORIZED_COST_CATEGORY},2,140.00`);
    expect(csv).toContain('الإجمالي العام,2,140.00');
    expect(csv).toContain('الفترة من,2026-12-01');
  });
  it('بلا تكاليف: الملخص بلا صفوف فئات والإجمالي صفر', () => {
    const csv = costsExportCsv([]);
    expect(csv).toContain('الإجمالي العام,0,0.00');
  });
  it('فئات المصروفات الحقيقية تظهر وتتجمع (رواتب/إيجارات لا «غير مصنّف»)', () => {
    const csv = costsExportCsv([
      {
        date: '2026-12-08',
        label: 'راتب موظف',
        amount: 100,
        actorName: 'المالك',
        categoryName: 'رواتب الموظفين',
      },
      {
        date: '2026-12-08',
        label: 'راتب آخر',
        amount: 50,
        actorName: 'المالك',
        categoryName: 'رواتب الموظفين',
      },
      {
        date: '2026-12-08',
        label: 'إيجار',
        amount: 40,
        actorName: 'المالك',
        categoryName: 'إيجارات',
      },
      {
        date: '2026-12-08',
        label: 'قديمة',
        amount: 10,
        actorName: null,
        categoryName: null,
      },
    ]);
    expect(csv).toContain('راتب موظف,رواتب الموظفين,100.00');
    expect(csv).toContain('رواتب الموظفين,2,150.00');
    expect(csv).toContain('إيجارات,1,40.00');
    expect(csv).toContain(`${UNCATEGORIZED_COST_CATEGORY},1,10.00`);
    expect(csv).toContain('الإجمالي العام,4,200.00');
  });
  it('عمولة الموظفين سطر في الإجماليات حتى يتصالح الربح', () => {
    const r = fixtureReport();
    r.totals.employeeCommission = 7;
    r.totals.profit = 57;
    const csv = reportExportCsv(r);
    expect(csv).toContain('عمولة موظفين,7.00');
    expect(csv).toContain('صافي الربح,57.00');
  });
});
