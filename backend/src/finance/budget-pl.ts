// قائمة الدخل (شريحة 1 من 8 — منسق ميزانية الشركة، 2026-12-08).
// الدوال النقية هنا فقط — بلا Nest وبلا قاعدة بيانات — حتى يغطيها
// الـ unit spec دون تشغيل أي شيء (نفس نمط finance-buckets.ts).
//
// القاعدة المحاسبية (العقد FINANCE_API_CONTRACT.md + computeTotals
// في finance-buckets.ts)، بعد تصحيح اتجاه العمولة بقرار أحمد
// 2026-12-08 23:09 «طالعة من التاجر وداخلة عندي»:
//   الربح = مدفوع + اشتراك + إعلانات − مسترد − تكاليف
// قائمة الدخل عرضٌ موحّد لهذه المعادلة نفسها لا حساب جديد:
//   الإيرادات = مدفوع + اشتراك + إعلانات
//     (منها: عمولة التجار المستحقة — دخل للمنصة، شريحة من
//      «المدفوع» نفسه فتُعرض ولا تُضاف مرة ثانية)
//   المصروفات = عمولة موظفين (إحالة) + مسترد + تكاليف
//   الصافي = الإيرادات − المصروفات = totals.profit من الخادم.
// سطور الإيرادات من totals في GET /finance/report، وسطور المصروفات
// من totals نفسه + التكاليف من GET /finance/costs الحالي (PlatformCost).
// عمولة الموظفين: لا إجمالي لها في هذا الفرع (فرع
// fix-employee-referral-commission غير مدموج) — فالدخل اختياري
// (افتراضي 0)؛ وعند الدمج يمرَّر totals.employeeCommission هنا
// ويُطرح في الربح من الخادم نفسه (خطاف الدمج في تقرير الشريحة).
// فرع مصروفات الشركة (fix-company-expenses) لم يكتمل بعد — نقطة
// الربط: حين يكتمل ستُغذّى التكاليف منه عبر totals.costs نفسه
// (مصروفات الشركة تدخل بند «التكاليف» في تقرير المالك المالي)،
// فتلتقطها قائمة الدخل تلقائيًا بلا أي تغيير هنا.
import { round2, PROFIT_FORMULA } from './finance-buckets';

/** مدخلات قائمة الدخل — totals من GET /finance/report كما هي. */
export interface BudgetPLTotalsInput {
  paid: number;
  subscription: number;
  adRevenue: number;
  /** عمولة التجار المستحقة (totals.commission): دخل للمنصة مضمّن
   *  في «المدفوع» — تُعرض في الإيرادات ولا تُضاف إلى الإجمالي. */
  commission: number;
  refunded: number;
  costs: number;
  /** عمولة الموظفين (إحالة) — اختياري: لا إجمالي لها في هذا الفرع
   *  (افتراضي 0)؛ وعند دمج فرع عمولات الموظفين تُمرَّر هنا من
   *  totals.employeeCommission وتُطرح كمصروف. */
  employeeCommission?: number;
  /** ربح الخادم (totals.profit) — للمطابقة فقط، لا يُحسب منه شيء. */
  profit?: number;
}

export interface BudgetPL {
  /** عمولة التجار سطر إيراد إخباري (جزء من المدفوع) — لا تُضاف
   *  إلى الإجمالي حتى لا تُحسب مرتين. */
  revenue: { paid: number; subscription: number; adRevenue: number; vendorCommission: number; total: number };
  /** عمولة الموظفين هي المصروف الوحيد من نوع العمولة. */
  expenses: { employeeCommission: number; refunded: number; costs: number; total: number };
  /** الصافي المحسوب من السطور — يجب أن يساوي totals.profit. */
  net: number;
  /** ربح الخادم كما وصل (undefined إن لم يُرسل). */
  serverProfit: number | null;
  /** هل طابق الصافي المحسوب ربح الخادم (فرق ≤ قرش)؟ */
  matchesServerProfit: boolean;
  /** ربح (true) أم خسارة (false — الصافي سالب). الصفر يُعد ربحًا صفريًا. */
  isProfit: boolean;
  formula: string;
}

// قائمة الدخل من إجماليات التقرير: إيرادات − مصروفات = الصافي.
// عمولة التجار دخلٌ للمنصة (قرار أحمد 2026-12-08: «طالعة من التاجر
// وداخلة عندي») — تُعرض سطر إيراد، وهي شريحة من «المدفوع» فلا
// تُضاف إلى إجمالي الإيرادات. وعمولة الموظفين (إحالة) هي وحدها
// سطر مصروف من نوع العمولة (0 في هذا الفرع بلا إجمالي من الخادم).
export function computeBudgetPL(t: BudgetPLTotalsInput): BudgetPL {
  const paid = round2(t.paid);
  const subscription = round2(t.subscription);
  const adRevenue = round2(t.adRevenue);
  const vendorCommission = round2(t.commission);
  const employeeCommission = round2(t.employeeCommission ?? 0);
  const refunded = round2(t.refunded);
  const costs = round2(t.costs);
  const revenueTotal = round2(paid + subscription + adRevenue);
  const expensesTotal = round2(employeeCommission + refunded + costs);
  const net = round2(revenueTotal - expensesTotal);
  const serverProfit = t.profit == null ? null : round2(t.profit);
  return {
    revenue: { paid, subscription, adRevenue, vendorCommission, total: revenueTotal },
    expenses: { employeeCommission, refunded, costs, total: expensesTotal },
    net,
    serverProfit,
    matchesServerProfit: serverProfit == null ? true : Math.abs(net - serverProfit) <= 0.01,
    isProfit: net >= 0,
    formula: PROFIT_FORMULA,
  };
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** الفترة الافتراضية لقائمة الدخل: الشهر الحالي (من أول الشهر إلى
 *  اليوم) بتوقيت القاهرة — التاريخ يُمرَّر YYYY-MM-DD (cairoToday). */
export function currentMonthRange(today: string): { from: string; to: string } {
  if (!DATE_RE.test(today)) throw new Error('تاريخ النهاردة لازم يكون بصيغة YYYY-MM-DD');
  return { from: `${today.slice(0, 8)}01`, to: today };
}

/** صفوف GET /finance/costs بلا بارامتر فترة، فقائمة الدخل تصفّيها
 *  على العميل حسب الفترة المختارة — أما totals.costs في التقرير
 *  فمجموع الخادم للفترة نفسها وهو المرجع. */
export function filterCostsToRange<T extends { date: string }>(
  costs: T[], from: string | null, to: string | null,
): T[] {
  return (costs || []).filter((c) => {
    if (from && c.date < from) return false;
    if (to && c.date > to) return false;
    return true;
  });
}
