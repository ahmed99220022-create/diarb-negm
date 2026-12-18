// مقارنة الفترات — شريحة 2 من 8 (منسق ميزانية الشركة، 2026-12-08).
// الدوال النقية هنا فقط — بلا Nest وبلا قاعدة بيانات — حتى يغطيها
// الـ unit spec دون تشغيل أي شيء (نفس نمط finance-buckets.ts).
//
// القاعدة المحاسبية ثابتة وممنوع تغييرها (العقد
// FINANCE_API_CONTRACT.md + computeTotals في finance-buckets.ts):
//   الربح = عمولة + اشتراك + إعلانات − تكاليف − عمولة موظفين
// المقارنة عرضٌ لهذه المعادلة نفسها على فترتين لا حساب جديد:
//   الإيرادات = عمولة + اشتراك + إعلانات (المدفوع مال التاجر)
//   المصروفات = عمولة موظفين + تكاليف (المسترد مال تاجر)
//   الصافي = الإيرادات − المصروفات = totals.profit من الخادم.
// لكل بند: قيمة الفترة الحالية، وقيمة الفترة السابقة، والفرق
// (حالية − سابقة)، ونسبة التغير % (null حين السابقة صفر — لا نسبة
// ذات معنى، والواجهة تعرض «—» لا رقمًا مختلقًا).
//
// الفترة السابقة مساوية في الطول تلقائيًا: طولها عدد أيام الفترة
// الحالية نفسه، وتنتهي في اليوم السابق لبداية الحالية. الافتراضي
// (بلا من–إلى): الشهر الحالي من أوله إلى اليوم، والسابقة ما يعادلها
// من الشهر السابق. كل الحسابات بتقويم UTC حتى لا يزحزح توقيت
// الخادم المحلي حدود الأيام.
//
// مصدر الأرقام: GET /finance/report مرتين (الحالية + السابقة) —
// والمقارنة حسب القسم من bySection في الردين نفسهما. التكاليف
// (PlatformCost) تدخل عبر totals.costs في التقرير نفسه.
// نقطة ربط مصروفات الشركة: فرع fix-company-expenses لم يكتمل بعد؛
// حين يكتمل ستُغذّى التكاليف منه عبر totals.costs نفسه (مصروفات
// الشركة تدخل بند «التكاليف» في تقرير المالك المالي)، فتلتقطها
// المقارنة تلقائيًا بلا أي تغيير هنا — أما تفصيل فئات المصروفات
// (تقسيم بند «تكاليف المنصة» إلى فئات) فيُعمَّق حينها فقط، وهو
// خارج هذه الشريحة عمدًا: لا نعتمد على ذلك الفرع ولا ننتظره.
import { round2, PROFIT_FORMULA } from './finance-buckets';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** إجماليات فترة واحدة — totals من GET /finance/report كما هي. */
export interface BudgetCompareTotalsInput {
  paid: number;
  subscription: number;
  adRevenue: number;
  commission: number;
  refunded: number;
  costs: number;
  /** عمولة الموظفين (إحالة) المتراكمة في الفترة — المصروف الوحيد
   *  من العمولات (قرار أحمد 2026-12-08 23:09: عمولة التجار دخل). */
  employeeCommission?: number;
  /** ربح الخادم (totals.profit) — للمطابقة فقط، لا يُحسب منه شيء. */
  profit?: number;
}

/** صف قسم واحد — bySection من GET /finance/report كما هو. */
export interface BudgetCompareSectionInput {
  id: string | null;
  name: string;
  count: number;
  paid: number;
  subscription: number;
  adRevenue: number;
  commission: number;
  refunded: number;
  gross: number;
  commissionPaid?: number;
}

/** بند واحد بعد المقارنة: الحالي، السابق، الفرق، ونسبة التغير. */
export interface BudgetCompareValue {
  current: number;
  previous: number;
  /** الفرق = الحالي − السابق (موجب = زيادة، سالب = نقصان). */
  diff: number;
  /** نسبة التغير % = الفرق ÷ |السابق| × 100 — null حين السابق صفر. */
  pct: number | null;
  /** زيادة (true) / نقصان (false) / ثابت (الفرق صفر) — للعرض. */
  direction: 'up' | 'down' | 'flat';
}

/** نسبة التغير % — null حين السابق صفر (لا نسبة ذات معنى). */
export function pctChange(current: number, previous: number): number | null {
  const prev = round2(previous);
  if (prev === 0) return null;
  return round2(((round2(current) - prev) / Math.abs(prev)) * 100);
}

/** بند واحد: الحالي والسابق والفرق والنسبة والاتجاه. */
export function compareValue(
  current: number,
  previous: number,
): BudgetCompareValue {
  const cur = round2(current);
  const prev = round2(previous);
  const diff = round2(cur - prev);
  return {
    current: cur,
    previous: prev,
    diff,
    pct: pctChange(cur, prev),
    direction: diff > 0 ? 'up' : diff < 0 ? 'down' : 'flat',
  };
}

/** أيام تقويمية: YYYY-MM-DD ←→ يوم UTC (بلا توقيت محلي). */
function parseDay(s: string): Date {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

function formatDay(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
}

function addDays(d: Date, n: number): Date {
  return new Date(d.getTime() + n * 86400000);
}

/** الفترة الحالية الافتراضية: الشهر الحالي (من أول الشهر إلى اليوم).
 *  التاريخ يُمرَّر YYYY-MM-DD (اليوم بتوقيت القاهرة). */
export function currentMonthRange(today: string): { from: string; to: string } {
  if (!DATE_RE.test(today))
    throw new Error('تاريخ النهاردة لازم يكون بصيغة YYYY-MM-DD');
  return { from: `${today.slice(0, 8)}01`, to: today };
}

/** الفترة السابقة المساوية في الطول تلقائيًا: طولها عدد أيام الفترة
 *  الحالية نفسه، وتنتهي في اليوم السابق لبداية الحالية.
 *  مثال: 2026-11-01..2026-11-30 (30 يومًا) ← 2026-10-02..2026-10-31.
 *  يوم واحد 2026-12-08 ← 2026-12-07. */
export function previousRange(
  from: string,
  to: string,
): { from: string; to: string } {
  if (!DATE_RE.test(from) || !DATE_RE.test(to)) {
    throw new Error('تاريخ البدء والنهاية لازم يكونا بصيغة YYYY-MM-DD');
  }
  const start = parseDay(from);
  const end = parseDay(to);
  if (start > end)
    throw new Error('تاريخ البدء لازم يكون قبل تاريخ النهاية أو يساويها');
  const lengthDays =
    Math.round((end.getTime() - start.getTime()) / 86400000) + 1;
  const prevTo = addDays(start, -1);
  const prevFrom = addDays(prevTo, -(lengthDays - 1));
  return { from: formatDay(prevFrom), to: formatDay(prevTo) };
}

/** سطور المقارنة لمجموعة إجماليات واحدة (إيرادات/مصروفات/صافي). */
export interface BudgetCompareLines {
  paid: BudgetCompareValue;
  subscription: BudgetCompareValue;
  adRevenue: BudgetCompareValue;
  revenueTotal: BudgetCompareValue;
  commission: BudgetCompareValue;
  employeeCommission: BudgetCompareValue;
  refunded: BudgetCompareValue;
  costs: BudgetCompareValue;
  expensesTotal: BudgetCompareValue;
  /** الصافي — من ربح الخادم (totals.profit) حيث وُجد، وإلا من السطور. */
  net: BudgetCompareValue;
  /** ربح الخادم كما وصل في كل فترة (للمطابقة). */
  serverProfit: { current: number | null; previous: number | null };
  /** هل طابق الصافي المحسوب ربح الخادم في الفترتين (فرق ≤ قرش)؟ */
  matchesServerProfit: boolean;
  formula: string;
}

function totalsToLines(t: BudgetCompareTotalsInput): {
  paid: number;
  subscription: number;
  adRevenue: number;
  revenueTotal: number;
  commission: number;
  employeeCommission: number;
  refunded: number;
  costs: number;
  expensesTotal: number;
  net: number;
  serverProfit: number | null;
} {
  const paid = round2(t.paid);
  const subscription = round2(t.subscription);
  const adRevenue = round2(t.adRevenue);
  const commission = round2(t.commission);
  // عمولة التجار دخل المنصة — بند الإيراد الأول؛ المدفوع مال
  // التاجر إخباري. المصروف الوحيد من العمولات عمولة الموظفين.
  const employeeCommission = round2(t.employeeCommission ?? 0);
  const refunded = round2(t.refunded);
  const costs = round2(t.costs);
  const revenueTotal = round2(commission + subscription + adRevenue);
  const expensesTotal = round2(employeeCommission + costs);
  const computedNet = round2(revenueTotal - expensesTotal);
  const serverProfit = t.profit == null ? null : round2(t.profit);
  return {
    paid,
    subscription,
    adRevenue,
    revenueTotal,
    commission,
    employeeCommission,
    refunded,
    costs,
    expensesTotal,
    // الصافي المعروض هو ربح الخادم نفسه حيث وُجد — المحسوب من
    // السطور للمطابقة فقط (إن اختلفا ظهر تنبيه لا رقم بديل).
    net: serverProfit ?? computedNet,
    serverProfit,
  };
}

/** مقارنة فترتين من إجمالياتهما: الفرق والنسبة لكل بند والصافي. */
export function computeBudgetCompare(
  current: BudgetCompareTotalsInput,
  previous: BudgetCompareTotalsInput,
): BudgetCompareLines {
  const c = totalsToLines(current);
  const p = totalsToLines(previous);
  // مطابقة الصافي المحسوب من السطور مع ربح الخادم في كل فترة:
  // أعد الحساب من المدخلات الخام لا من net المعروض (هو ربح الخادم).
  const computedNet = (t: BudgetCompareTotalsInput): number =>
    round2(
      round2(t.commission) +
        round2(t.subscription) +
        round2(t.adRevenue) -
        round2(t.employeeCommission ?? 0) -
        round2(t.costs),
    );
  const matchesServerProfit =
    (current.profit == null ||
      Math.abs(computedNet(current) - round2(current.profit)) <= 0.01) &&
    (previous.profit == null ||
      Math.abs(computedNet(previous) - round2(previous.profit)) <= 0.01);
  return {
    paid: compareValue(c.paid, p.paid),
    subscription: compareValue(c.subscription, p.subscription),
    adRevenue: compareValue(c.adRevenue, p.adRevenue),
    revenueTotal: compareValue(c.revenueTotal, p.revenueTotal),
    commission: compareValue(c.commission, p.commission),
    employeeCommission: compareValue(
      c.employeeCommission,
      p.employeeCommission,
    ),
    refunded: compareValue(c.refunded, p.refunded),
    costs: compareValue(c.costs, p.costs),
    expensesTotal: compareValue(c.expensesTotal, p.expensesTotal),
    net: compareValue(c.net, p.net),
    serverProfit: { current: c.serverProfit, previous: p.serverProfit },
    matchesServerProfit,
    formula: PROFIT_FORMULA,
  };
}

/** صف قسم بعد المقارنة — الإيراد الإجمالي والصافي والعدد.
 *  صافي القسم = مدفوع + اشتراك + إعلانات − مسترد؛ عمولة التجار
 *  دخل مضمّن في «المدفوع» فلا تُطرح (قرار أحمد 2026-12-08
 *  23:09)، وعمولة الموظفين والتكاليف تكاليف منصة عامة لا تُنسَب
 *  لقسم بعينه فلا تدخل في صافي القسم (الصافي الكلي وحده
 *  يطرحها — انظر computeBudgetCompare). */
export interface BudgetCompareSectionRow {
  id: string | null;
  name: string;
  gross: BudgetCompareValue;
  net: BudgetCompareValue;
  count: BudgetCompareValue;
}

function sectionNet(s: BudgetCompareSectionInput): number {
  return round2(
    round2(s.commission) + round2(s.subscription) + round2(s.adRevenue),
  );
}

/** مقارنة bySection للفترتين: اتحاد الأقسام من الردين (قسم ظهر في
 *  فترة واحدة فقط يُقارَن بصفر في الأخرى — لا يختفي). المفتاح هو
 *  id القسم؛ null («غير مصنّف») مفتاحه النصي 'null'. */
export function computeBudgetCompareSections(
  current: BudgetCompareSectionInput[],
  previous: BudgetCompareSectionInput[],
): BudgetCompareSectionRow[] {
  const key = (id: string | null): string => id ?? 'null';
  const curMap = new Map((current || []).map((s) => [key(s.id), s]));
  const prevMap = new Map((previous || []).map((s) => [key(s.id), s]));
  const zero: BudgetCompareSectionInput = {
    id: null,
    name: '',
    count: 0,
    paid: 0,
    subscription: 0,
    adRevenue: 0,
    commission: 0,
    refunded: 0,
    gross: 0,
  };
  const rows: BudgetCompareSectionRow[] = [];
  for (const [k, c] of curMap) {
    const p = prevMap.get(k) ?? { ...zero, id: c.id, name: c.name };
    rows.push({
      id: c.id,
      name: c.name || p.name || 'غير مصنّف',
      gross: compareValue(c.gross, p.gross),
      net: compareValue(sectionNet(c), sectionNet(p)),
      count: compareValue(c.count, p.count),
    });
  }
  for (const [k, p] of prevMap) {
    if (curMap.has(k)) continue;
    const c = { ...zero, id: p.id, name: p.name };
    rows.push({
      id: p.id,
      name: p.name || 'غير مصنّف',
      gross: compareValue(c.gross, p.gross),
      net: compareValue(sectionNet(c), sectionNet(p)),
      count: compareValue(c.count, p.count),
    });
  }
  // الأكبر إجماليًا أولًا — الأقسام الصامتة في آخر الجدول.
  rows.sort(
    (a, b) =>
      b.gross.current + b.gross.previous - (a.gross.current + a.gross.previous),
  );
  return rows;
}
