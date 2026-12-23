// تصدير التقارير المالية — شريحة 3 من 8 (منسق ميزانية الشركة).
// CSV خادمي مبني من الردود القانونية نفسها (GET /finance/report +
// /finance/ledger + /finance/costs): لا حساب جديد هنا إطلاقًا —
// الأرقام منسوخة من التقرير كما هي، فلا يمكن أن يختلف الملف عن
// الشاشة. معادلة الربح (commission + subscription + adRevenue −
// costs − employeeCommission)؛ الربح يُنسخ من
// totals.profit كما هو، لا يُعاد حسابه من السطور.
// الدوال نقية (بلا Nest وبلا قاعدة بيانات) حتى يغطيها الـ unit spec
// دون تشغيل أي شيء — نفس نمط finance-buckets.ts.
// الصيغة: UTF-8 BOM + CRLF + اقتباس عند الحاجة (RFC 4180) حتى
// يفتح Excel الملف عربيًا سليمًا؛ المبالغ برقمين عشريين دائمًا.
import { formatMoney, round2 } from '../money';
import { buildXlsx } from '../xlsx';
import type { XlsxCell } from '../xlsx';
import type { MoneyInput } from '../money';

/** الفئة الافتراضية للتكاليف: جدول PlatformCost على main بلا حقل
 *  فئة أصلًا، فكل تكلفة قديمة «غير مصنّف» — نفس لفظ مواصفة
 *  مصروفات الشركة (فرع fix-company-expenses غير المندمج) لصف
 *  التكاليف بلا فئة. حين تُدمج الفئات يُغذَّى هذا العمود منها
 *  دون تغيير شكل الملف. */
export const UNCATEGORIZED_COST_CATEGORY = 'غير مصنّف';

/** خلية CSV: تُقتبس فقط عند وجود فاصلة أو علامة اقتباس أو سطر
 *  جديد (سابقة bookingsCountsCsv في admin.module.ts). */
function scalarText(value: unknown): string {
  return typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'bigint' ||
    typeof value === 'boolean'
    ? String(value)
    : '';
}
export function csvCell(value: unknown): string {
  let s = scalarText(value);
  // Ultimate-security (CSV formula injection): a user-controlled
  // string starting with = + - @ (or tab/CR then one) executes as a
  // spreadsheet formula when the owner opens the export. Prefix a
  // single quote (Excel/Sheets show the text, never evaluate it).
  // Real numbers (typeof number) are untouched, so -5 stays -5.
  // Pure numeric STRINGS are also untouched: fmtMoney returns
  // '-147.00' for a negative profit, and prefixing it turned the
  // amount into text (budget-export e2e: Number('...') = NaN).
  // '-2+5' is not pure numeric and stays neutralised.
  if (
    typeof value === 'string' &&
    !/^[+-]?\d+(\.\d+)?$/.test(s) &&
    /^[\t\r\n \uFEFF\u00A0\u200B-\u200D\u2060]*[=+\-@|%\uFF1D\uFF0B\uFF0D\uFF20]/.test(
      s,
    )
  )
    s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** مبلغ جنيه برقمين عشريين دائمًا — حتى تطابق الأرقام في الملف
 *  أرقام التقرير عدديًا بلا غموض تقريب. */
export function fmtMoney(n: MoneyInput): string {
  // exact من القروش (ultimate-money) لا toFixed على float.
  return formatMoney(n ?? 0);
}

/** صفوف CSV إلى نص ملف كامل: BOM + CRLF + سطر أخير فارغ. */
export function csvBuild(rows: unknown[][]): string {
  return (
    '\uFEFF' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n'
  );
}

/** تسميات أنواع السطور والدفتر بالعربية — نفس ألفاظ الواجهة. */
export const REPORT_KIND_AR: Record<string, string> = {
  order: 'طلب',
  booking: 'حجز',
  delivery: 'توصيل',
  subscription: 'اشتراك',
  commission: 'عمولة مسددة',
  ad: 'إعلان',
};
export const LEDGER_KIND_AR: Record<string, string> = {
  receipt: 'إيصال مؤكد',
  subscription: 'اشتراك مسدد',
  commission: 'عمولة مسددة',
  ad: 'إعلان مدفوع',
  refund: 'استرداد معتمد',
  cost: 'تكلفة',
  order: 'تحصيل نقدي',
};
export const BUCKET_AR: Record<string, string> = {
  sold: 'مباعة / مؤكدة',
  pending: 'بانتظار الدفع',
  refunded: 'مستردة',
  cancelled: 'ملغاة',
};

/** حد أدنى من شكل رد GET /finance/report كما يبنيه report() —
 *  بنيوي فقط، حتى تبقى هذه الوحدة نقية بلا استيراد من الوحدة. */
export interface ExportReportInput {
  truncated?: boolean;
  scanCap?: number;
  truncatedWarningAr?: string | null;
  from: string | null;
  to: string | null;
  scope: string;
  person: { type: string; id: string; name: string } | null;
  lines: {
    kind: string;
    no: string;
    date: string;
    time: string;
    item: string;
    vendorName: string | null;
    customerName: string | null;
    customerPhone: string | null;
    quantity: number;
    itemsAmount: number;
    deliveryFee: number;
    amount: number;
    /** F32 orders-deep: coupon discount + code (order lines). */
    discount?: number;
    couponCode?: string | null;
    paymentMethod: string;
    status: string;
    bucket: string;
    paid: number;
    supplied: number;
    hold: number;
    refunded: number;
    commission: number;
    gross: number;
    netSales: number;
  }[];
  totals: {
    count: number;
    soldCount: number;
    pendingCount: number;
    refundedCount: number;
    paid: number;
    supplied: number;
    hold: number;
    refunded: number;
    gross: number;
    commission: number;
    subscription: number;
    adRevenue: number;
    costs: number;
    /** عمولة الموظفين (إحالة) — مصروف في معادلة الربح؛ غيابها كان
     *  يخلي أرقام الملف لا تتصالح مع صافي الربح المنسوخ. */
    employeeCommission?: number;
    holdUnknownMethod?: number;
    depositSurplusLiability?: number;
    unbucketedBalance?: number;
    excessRefund?: number;
    paidUnknownCount?: number;
    moneyExceptionCount?: number;
    profit: number;
    profitFormula: string;
  };
  byVendor: {
    name: string;
    count: number;
    paid: number;
    supplied: number;
    hold: number;
    refunded: number;
    commission: number;
    gross: number;
    subscription: number;
    adRevenue: number;
    commissionRate: number;
  }[];
  byCustomer: {
    name: string | null;
    phone: string | null;
    count: number;
    paid: number;
    supplied: number;
    hold: number;
    refunded: number;
    gross: number;
  }[];
  daily: {
    date: string;
    count: number;
    paid: number;
    supplied: number;
    hold: number;
    refunded: number;
  }[];
  approvals: {
    time: string;
    actorName: string | null;
    actorRole: string | null;
    action: string;
    resourceName: string | null;
  }[];
}

export interface ExportLedgerRow {
  date: string;
  time: string;
  kind: string;
  label: string;
  amount: number;
  direction: 'in' | 'out';
  ref: string | null;
  actorName: string | null;
}

export interface ExportCostRow {
  date: string;
  label: string;
  amount: number;
  actorName: string | null;
  /** فئة المصروف (رواتب/إيجارات/...) — null/غيابها = غير مصنّف.
   *  الفئات موجودة في PlatformCost.categoryId منذ مصروفات الشركة؛
   *  تجاهلها كان يجمّع الرواتب والإيجارات كلها «غير مصنّف». */
  categoryName?: string | null;
}

// ---- التقرير المالي الكامل ----
// فلتر المسار (bucket) اختياري: يصفّي قسم السطور فقط — الإجماليات
// والتجميعات تبقى إجماليات الفترة كلها، كما يفعل فلتر المسار على
// الشاشة (wfinBucketFilter). سطر التعريف يذكر المسار صراحةً فلا
// يظن قارئ الملف أن الإجماليات مصفّاة.
export function reportExportRows(
  report: ExportReportInput,
  opts?: {
    bucket?: string;
    includeSensitiveColumns?: boolean;
    filters?: string;
  },
): unknown[][] {
  const bucket = opts?.bucket ?? '';
  const lines = bucket
    ? report.lines.filter((l) => l.bucket === bucket)
    : report.lines;
  const t = report.totals;
  const rows: unknown[][] = [];
  rows.push(['التقرير المالي — المنصة الخدمية - ديرب نجم']);
  rows.push(['الفترة من', report.from ?? 'البداية']);
  rows.push(['الفترة إلى', report.to ?? 'اليوم']);
  rows.push(['النطاق', report.scope]);
  rows.push([
    'الشخص',
    report.person ? `${report.person.name} (${report.person.type})` : 'الكل',
  ]);
  rows.push(['المسار', bucket ? (BUCKET_AR[bucket] ?? bucket) : 'الكل']);
  rows.push(['المنطقة الزمنية', 'Africa/Cairo']);
  rows.push(['الفلاتر المطبقة', opts?.filters ?? 'بدون فلاتر إضافية']);
  rows.push([
    'أعمدة مستبعدة',
    opts?.includeSensitiveColumns
      ? 'لا شيء'
      : 'هاتف العميل (حساس — يحتاج صلاحية منفصلة)',
  ]);
  // adv5 admin P1-2: the file must carry the truncation warning in
  // its header — exported totals are capped-scan totals.
  if (report.truncated)
    rows.push([
      'تحذير قطع البيانات',
      report.truncatedWarningAr ??
        'البيانات مقطوعة عند ' +
          (report.scanCap ?? 20000) +
          ' سطر لكل مصدر — الإجماليات مش كاملة، ضيّق الفترة',
    ]);
  rows.push([]);
  // الإجماليات: نسخة حرفية من totals — لا رقم محسوب هنا.
  rows.push(['البند', 'القيمة (ج.م)']);
  rows.push(['عدد السطور', t.count]);
  rows.push(['سطور مباعة', t.soldCount]);
  rows.push(['سطور معلقة', t.pendingCount]);
  rows.push(['سطور مستردة', t.refundedCount]);
  rows.push(['مدفوع', fmtMoney(t.paid)]);
  rows.push(['مورَّد', fmtMoney(t.supplied)]);
  rows.push(['معلَّق', fmtMoney(t.hold)]);
  // OrderMoney supplement: unknown-method hold / surplus liability /
  // unbucketed / excess refund / unknown-paid flags are shown when
  // present, never silently dropped from the file.
  if ((t.holdUnknownMethod ?? 0) > 0)
    rows.push(['معلَّق غير معروف الطريقة', fmtMoney(t.holdUnknownMethod!)]);
  if ((t.depositSurplusLiability ?? 0) > 0)
    rows.push([
      'فائض عربون مستحق للعميل',
      fmtMoney(t.depositSurplusLiability!),
    ]);
  if ((t.unbucketedBalance ?? 0) > 0)
    rows.push(['رصيد غير مصنّف', fmtMoney(t.unbucketedBalance!)]);
  if ((t.excessRefund ?? 0) > 0)
    rows.push(['استرداد زائد عن المدفوع', fmtMoney(t.excessRefund!)]);
  if ((t.paidUnknownCount ?? 0) > 0)
    rows.push(['سطور مدفوعها غير معروف', t.paidUnknownCount!]);
  if ((t.moneyExceptionCount ?? 0) > 0)
    rows.push(['تنبيهات مال (استثناءات)', t.moneyExceptionCount!]);
  rows.push(['مسترد', fmtMoney(t.refunded)]);
  rows.push(['إجمالي (بضاعة + توصيل)', fmtMoney(t.gross)]);
  rows.push(['عمولة مستحقة', fmtMoney(t.commission)]);
  rows.push(['اشتراكات', fmtMoney(t.subscription)]);
  rows.push(['إعلانات', fmtMoney(t.adRevenue)]);
  rows.push(['تكاليف المنصة', fmtMoney(t.costs)]);
  rows.push(['عمولة موظفين', fmtMoney(t.employeeCommission ?? 0)]);
  rows.push(['صافي الربح', fmtMoney(t.profit)]);
  rows.push(['معادلة الربح', t.profitFormula]);
  rows.push([]);
  // سطور التقرير — نفس أعمدة التصدير القديم على الشاشة + العمولة.
  rows.push([
    'التاريخ',
    'الوقت',
    'النوع',
    'رقم الطلب/الحجز',
    'الصنف',
    'النشاط',
    'العميل',
    ...(opts?.includeSensitiveColumns ? ['هاتف العميل'] : []),
    'الكمية',
    'البضاعة (ج.م)',
    'خصم (ج.م)',
    'كود الكوبون',
    'التوصيل (ج.م)',
    'الإجمالي (ج.م)',
    'طريقة الدفع',
    'الحالة',
    'المسار',
    'مدفوع',
    'مورَّد',
    'معلَّق',
    'مسترد',
    'عمولة (ج.م)',
  ]);
  for (const l of lines) {
    rows.push([
      l.date,
      l.time,
      REPORT_KIND_AR[l.kind] ?? l.kind,
      l.no,
      l.item,
      l.vendorName ?? '',
      l.customerName ?? '',
      ...(opts?.includeSensitiveColumns ? [l.customerPhone ?? ''] : []),
      l.quantity,
      fmtMoney(l.itemsAmount),
      fmtMoney(l.discount ?? 0),
      l.couponCode ?? '',
      fmtMoney(l.deliveryFee),
      fmtMoney(l.amount),
      l.paymentMethod,
      l.status,
      BUCKET_AR[l.bucket] ?? l.bucket,
      fmtMoney(l.paid),
      fmtMoney(l.supplied),
      fmtMoney(l.hold),
      fmtMoney(l.refunded),
      fmtMoney(l.commission),
    ]);
  }
  rows.push([]);
  rows.push(['الإيرادات حسب النشاط']);
  rows.push([
    'النشاط',
    'عدد السطور',
    'مدفوع',
    'مورَّد',
    'معلَّق',
    'مسترد',
    'عمولة',
    'إجمالي',
    'اشتراكات',
    'إعلانات',
    'نسبة العمولة %',
  ]);
  for (const r of report.byVendor) {
    rows.push([
      r.name,
      r.count,
      fmtMoney(r.paid),
      fmtMoney(r.supplied),
      fmtMoney(r.hold),
      fmtMoney(r.refunded),
      fmtMoney(r.commission),
      fmtMoney(r.gross),
      fmtMoney(r.subscription),
      fmtMoney(r.adRevenue),
      r.commissionRate,
    ]);
  }
  rows.push([]);
  rows.push(['الإيرادات حسب العميل']);
  rows.push([
    'العميل',
    'الهاتف',
    'عدد السطور',
    'مدفوع',
    'مورَّد',
    'معلَّق',
    'مسترد',
    'إجمالي',
  ]);
  for (const r of report.byCustomer) {
    rows.push([
      r.name ?? '',
      opts?.includeSensitiveColumns ? (r.phone ?? '') : '',
      r.count,
      fmtMoney(r.paid),
      fmtMoney(r.supplied),
      fmtMoney(r.hold),
      fmtMoney(r.refunded),
      fmtMoney(r.gross),
    ]);
  }
  rows.push([]);
  rows.push(['التفصيل اليومي']);
  rows.push(['التاريخ', 'عدد السطور', 'مدفوع', 'مورَّد', 'معلَّق', 'مسترد']);
  for (const r of report.daily) {
    rows.push([
      r.date,
      r.count,
      fmtMoney(r.paid),
      fmtMoney(r.supplied),
      fmtMoney(r.hold),
      fmtMoney(r.refunded),
    ]);
  }
  rows.push([]);
  rows.push(['اعتمادات الموظفين — مَن وافق ومتى']);
  rows.push(['الوقت', 'الموظف', 'الدور', 'الإجراء', 'المورد']);
  for (const a of report.approvals) {
    rows.push([
      a.time,
      a.actorName ?? '',
      a.actorRole ?? '',
      a.action,
      a.resourceName ?? '',
    ]);
  }
  return rows;
}

export function reportExportCsv(
  report: ExportReportInput,
  opts?: {
    bucket?: string;
    includeSensitiveColumns?: boolean;
    filters?: string;
  },
): string {
  return csvBuild(reportExportRows(report, opts));
}

// ---- دفتر العمليات المالية ----
// المبلغ موجب دائمًا وعمود «الاتجاه» يفرّق الداخل عن الخارج —
// نفس شكل صفوف GET /finance/ledger. صفوف الإجمالي في آخر الملف
// من الصفوف نفسها (لا مصدر ثانٍ).
export function ledgerExportRows(
  rowsIn: ExportLedgerRow[],
  opts?: {
    from?: string | null;
    to?: string | null;
    filters?: string;
    truncatedWarningAr?: string | null;
  },
): unknown[][] {
  const rows: unknown[][] = [];
  rows.push(['دفتر العمليات المالية — المنصة الخدمية - ديرب نجم']);
  rows.push(['الفترة من', opts?.from ?? 'البداية']);
  rows.push(['الفترة إلى', opts?.to ?? 'اليوم']);
  rows.push(['المنطقة الزمنية', 'Africa/Cairo']);
  rows.push(['الفلاتر المطبقة', opts?.filters ?? 'بدون فلاتر إضافية']);
  rows.push(['أعمدة مستبعدة', 'لا شيء']);
  if (opts?.truncatedWarningAr)
    rows.push(['تحذير قطع البيانات', opts.truncatedWarningAr]);
  rows.push([
    'التاريخ',
    'الوقت',
    'النوع',
    'البيان',
    'المبلغ (ج.م)',
    'الاتجاه',
    'المرجع',
    'المنفذ',
  ]);
  let inTotal = 0;
  let outTotal = 0;
  for (const r of rowsIn) {
    // Amount is positive by contract (direction carries the sign);
    // a signed legacy row must print/total as its magnitude or the
    // file's net disagrees with the rows above it.
    const amount = Math.abs(round2(Number(r.amount ?? 0)));
    if (r.direction === 'out') outTotal = round2(outTotal + amount);
    else inTotal = round2(inTotal + amount);
    rows.push([
      r.date,
      r.time,
      LEDGER_KIND_AR[r.kind] ?? r.kind,
      r.label,
      fmtMoney(amount),
      r.direction === 'out' ? 'خارج' : 'داخل',
      r.ref ?? '',
      r.actorName ?? '',
    ]);
  }
  rows.push([]);
  rows.push(['إجمالي الداخل (ج.م)', fmtMoney(inTotal)]);
  rows.push(['إجمالي الخارج (ج.م)', fmtMoney(outTotal)]);
  rows.push([
    'الصافي — داخل ناقص خارج (ج.م)',
    fmtMoney(round2(inTotal - outTotal)),
  ]);
  return rows;
}

export function ledgerExportCsv(
  rowsIn: ExportLedgerRow[],
  opts?: {
    from?: string | null;
    to?: string | null;
    filters?: string;
    truncatedWarningAr?: string | null;
  },
): string {
  return csvBuild(ledgerExportRows(rowsIn, opts));
}

// ---- ملخص المصروفات (التكاليف) بالفئة ----
// الصفوف من GET /finance/costs في الفترة نفسها؛ الملخص يجمع حسب
// الفئة. على main لا فئة في PlatformCost، فكل الصفوف «غير مصنّف»
// وصف الملخص واحد — الشكل جاهز للفئات حين تُدمج.
export function costsExportRows(
  costs: ExportCostRow[],
  from?: string | null,
  to?: string | null,
): unknown[][] {
  const rows: unknown[][] = [];
  rows.push(['ملخص المصروفات — المنصة الخدمية - ديرب نجم']);
  rows.push(['الفترة من', from ?? 'البداية']);
  rows.push(['الفترة إلى', to ?? 'اليوم']);
  rows.push([]);
  rows.push(['التاريخ', 'البيان', 'الفئة', 'المبلغ (ج.م)', 'سجّله']);
  const byCategory = new Map<string, { count: number; total: number }>();
  let total = 0;
  for (const c of costs) {
    const amount = round2(Number(c.amount ?? 0));
    total = round2(total + amount);
    const category =
      (c.categoryName || '').trim() || UNCATEGORIZED_COST_CATEGORY;
    const cat = byCategory.get(category) ?? { count: 0, total: 0 };
    cat.count += 1;
    cat.total = round2(cat.total + amount);
    byCategory.set(category, cat);
    rows.push([c.date, c.label, category, fmtMoney(amount), c.actorName ?? '']);
  }
  rows.push([]);
  rows.push(['ملخص المصروفات بالفئة']);
  rows.push(['الفئة', 'عدد التكاليف', 'الإجمالي (ج.م)']);
  for (const [name, agg] of [...byCategory.entries()].sort(
    (a, b) => b[1].total - a[1].total,
  )) {
    rows.push([name, agg.count, fmtMoney(agg.total)]);
  }
  rows.push(['الإجمالي العام', costs.length, fmtMoney(total)]);
  return rows;
}

export function costsExportCsv(
  costs: ExportCostRow[],
  from?: string | null,
  to?: string | null,
): string {
  return csvBuild(costsExportRows(costs, from, to));
}

// ---- .xlsx حرفي (batch gaps): نفس صفوف CSV بالحرف، فلا رقم
// جديد ولا إجمالي مختلف عن الشاشة. السلاسل الرقمية الصرفة
// (مبالغ fmtMoney برقمين عشريين) تتحول لخلايا رقمية حقيقية
// حتى تجمعها Excel؛ أي نص آخر يبقى نصًا محميًا من المعادلات.
export function exportRowsToXlsx(sheetName: string, rows: unknown[][]): Buffer {
  const cells: XlsxCell[][] = rows.map((r) =>
    r.map((v) => {
      if (typeof v === 'number') return v;
      // Money only (fmtMoney 2dp): a bare integer STRING is an
      // identifier (phone/order no) — numeric conversion would eat
      // its leading zero. Real counts already arrive as numbers.
      if (typeof v === 'string' && /^[+-]?\d+\.\d{2}$/.test(v.trim()))
        return Number(v);
      return scalarText(v);
    }),
  );
  return buildXlsx([{ name: sheetName, rows: cells }]);
}

export function reportExportXlsx(
  report: ExportReportInput,
  opts?: {
    bucket?: string;
    includeSensitiveColumns?: boolean;
    filters?: string;
  },
): Buffer {
  return exportRowsToXlsx('التقرير المالي', reportExportRows(report, opts));
}
export function ledgerExportXlsx(
  rowsIn: ExportLedgerRow[],
  opts?: {
    from?: string | null;
    to?: string | null;
    filters?: string;
    truncatedWarningAr?: string | null;
  },
): Buffer {
  return exportRowsToXlsx('دفتر العمليات', ledgerExportRows(rowsIn, opts));
}
export function costsExportXlsx(
  costs: ExportCostRow[],
  from?: string | null,
  to?: string | null,
): Buffer {
  return exportRowsToXlsx('المصروفات', costsExportRows(costs, from, to));
}

// ---- تصدير المستحقات (ليه وعليه) ----
// من كائن GET /finance/receivables نفسه بعد فلاتره: العنوان
// (totals) والتفصيل (items) والملف أرقام واحدة، وبلا مطابقة
// صفوف صفرية صريحة. التفاصيل الخام (ملاحظة إثبات الاسترداد
// وغيرها) عمود حساس منفصل: للمالك/تقارير المنصة بس، وصاحب
// النشاط المصدِّر لنطاقه يأخذ الملف بلا هذا العمود.
export interface ExportReceivablesInput {
  asOf: string;
  scope: string;
  dueToUs: { total: number; count: number; items: ExportReceivableItem[] };
  dueFromUs: { total: number; count: number; items: ExportReceivableItem[] };
  totals: {
    dueToUs: number;
    dueFromUs: number;
    net: number;
    countToUs: number;
    countFromUs: number;
  };
}
export interface ExportReceivableItem {
  kind: string;
  side: string;
  amount: number;
  dueDate: string | null;
  status: string;
  debtorName: string | null;
  creditorName: string | null;
  ref: string | null;
  label: string;
  details?: Record<string, unknown>;
}
export const RECEIVABLE_KIND_AR: Record<string, string> = {
  subscription: 'اشتراك متأخر',
  installment: 'باقي قسط',
  delivery_company: 'نقدية توصيل',
  employee_commission: 'عمولة موظف',
  refund: 'مسترد معلّق',
  salary_rent: 'راتب/إيجار',
  settlement: 'تسوية تاجر',
};
export const RECEIVABLE_STATUS_AR: Record<string, string> = {
  overdue: 'متأخر',
  due: 'مستحق',
  due_soon: 'قرب موعده',
};

export function receivablesExportRows(
  rep: ExportReceivablesInput,
  opts?: { includeSensitiveColumns?: boolean; filters?: string },
): unknown[][] {
  const sensitive = !!opts?.includeSensitiveColumns;
  const rows: unknown[][] = [];
  rows.push(['المستحقات (ليه وعليه) — المنصة الخدمية - ديرب نجم']);
  rows.push(['بتاريخ', rep.asOf]);
  rows.push(['النطاق', rep.scope]);
  rows.push(['المنطقة الزمنية', 'Africa/Cairo']);
  rows.push(['الفلاتر المطبقة', opts?.filters ?? 'بدون فلاتر إضافية']);
  rows.push([
    'أعمدة مستبعدة',
    sensitive ? 'لا شيء' : 'تفاصيل حساسة (حساسة — تحتاج صلاحية منفصلة)',
  ]);
  rows.push([]);
  // العنوان: نسخة حرفية من totals الشاشة (المفلترة).
  rows.push(['البند', 'العدد', 'القيمة (ج.م)']);
  rows.push([
    'ليه — مستحق للمنصة',
    rep.totals.countToUs,
    fmtMoney(rep.totals.dueToUs),
  ]);
  rows.push([
    'وعليه — مستحق على المنصة',
    rep.totals.countFromUs,
    fmtMoney(rep.totals.dueFromUs),
  ]);
  rows.push([
    'الصافي (ليه − عليه)',
    rep.totals.countToUs + rep.totals.countFromUs,
    fmtMoney(rep.totals.net),
  ]);
  rows.push([]);
  const header = [
    'الاتجاه',
    'النوع',
    'البيان',
    'المدين',
    'الدائن',
    'المرجع',
    'تاريخ الاستحقاق',
    'الحالة',
    'المبلغ (ج.م)',
    ...(sensitive ? ['تفاصيل حساسة'] : []),
  ];
  const section = (
    title: string,
    sideAr: string,
    sec: { total: number; count: number; items: ExportReceivableItem[] },
  ) => {
    rows.push([title]);
    rows.push(header);
    for (const it of sec.items) {
      rows.push([
        sideAr,
        RECEIVABLE_KIND_AR[it.kind] ?? it.kind,
        it.label,
        it.debtorName ?? '',
        it.creditorName ?? '',
        it.ref ?? '',
        it.dueDate ?? '',
        RECEIVABLE_STATUS_AR[it.status] ?? it.status,
        fmtMoney(it.amount),
        ...(sensitive ? [JSON.stringify(it.details ?? {})] : []),
      ]);
    }
    // إجمالي القسم من عنوان الشاشة نفسه؛ بلا بنود = 0.00 صريح.
    rows.push([
      'الإجمالي',
      '',
      '',
      '',
      '',
      '',
      '',
      sec.count,
      fmtMoney(sec.total),
      ...(sensitive ? [''] : []),
    ]);
    rows.push([]);
  };
  section('ليه — مستحق للمنصة', 'ليه', rep.dueToUs);
  section('وعليه — مستحق على المنصة', 'وعليه', rep.dueFromUs);
  rows.push(['الصافي (ليه − عليه) (ج.م)', fmtMoney(rep.totals.net)]);
  return rows;
}

export function receivablesExportCsv(
  rep: ExportReceivablesInput,
  opts?: { includeSensitiveColumns?: boolean; filters?: string },
): string {
  return csvBuild(receivablesExportRows(rep, opts));
}
export function receivablesExportXlsx(
  rep: ExportReceivablesInput,
  opts?: { includeSensitiveColumns?: boolean; filters?: string },
): Buffer {
  return exportRowsToXlsx('المستحقات', receivablesExportRows(rep, opts));
}
