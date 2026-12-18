// تنبيهات تجاوز الميزانية (منسق ميزانية الشركة — شريحة 8، الأخيرة،
// Ahmed 2026-12-08). الدوال النقية هنا فقط — بلا Nest وبلا قاعدة
// بيانات — حتى يغطيها الـ unit spec دون تشغيل أي شيء (نفس نمط
// budget-planning.ts وexpenses.ts).
//
// القاعدة: لكل فئة لها ميزانية شهرية (كيان Budget من شريحة
// التخطيطية) عتبتان ثابتتان في هذه الشريحة — 80% (تحذير) و100%
// (تجاوز). جعل العتبتين قابلتين للضبط سؤال مفتوح لاحقًا (موثّق في
// التقرير وفي العقد)، لا كود له هنا. كل عتبة تُرسَل مرة واحدة بس
// في الشهر لكل فئة: الحالة المرسلة محفوظة في جدول budget_alerts
// (قيد فريد فئة+شهر+مستوى)، فلا سبام مع كل مصروف بعد العبور.
//
// الفعلي لا يُخزَّن في التنبيه إلا لحظة الإرسال (لقطة: النسبة
// والمخطط والفعلي وقتها) — أما الحالة الحالية لكل فئة فتُحسب وقت
// القراءة من تقرير المقارنة نفسه، فلا يمكن أن تختلف عن المصروفات
// المسجلة. تنبيه بلا ميزانية لا يُرسَل أبدًا: فئة بلا صف Budget في
// الشهر لا عتبة لها (الخدمة لا تستدعي الفحص إلا لفئة لها ميزانية).
import { moneyAr, monthAr, percentAr } from '../notification-copy';
import type { BudgetComparisonRow } from './budget-planning';

/** عتبة التحذير: مصروفات الفئة وصلت 80% من ميزانيتها الشهرية.
// ثابتة في هذه الشريحة — جعلها قابلة للضبط سؤال مفتوح لاحقًا. */
export const BUDGET_WARNING_THRESHOLD = 80;
/** عتبة التجاوز: مصروفات الفئة عدّت 100% من ميزانيتها الشهرية.
// ثابتة في هذه الشريحة — جعلها قابلة للضبط سؤال مفتوح لاحقًا. */
export const BUDGET_OVER_THRESHOLD = 100;

/** مستوى التنبيه: 'warning' = وصل 80%، و'over' = تجاوز 100%. */
export type BudgetAlertLevel = 'warning' | 'over';

/** حالة الفئة الحالية: 'ok' أخضر (تحت 80%)، و'warning' أصفر
 *  (80% فأكثر ولم يتجاوز)، و'over' أحمر (تجاوز الميزانية). */
export type BudgetCategoryStatus = 'ok' | 'warning' | 'over';

/** مفتاح الشهر YYYY-MM من تاريخ مصروف YYYY-MM-DD. */
export function monthOfExpenseDate(dateStr: string): string {
  return dateStr.slice(0, 7);
}

/** حالة الفئة الحالية من صف مقارنة واحد (نفس تعريف overBudget في
 *  budget-planning.ts: الفعلي > المخطط — ومنها المخطط صفر).
 *  عند 100% بالضبط لا تجاوز بعد (الفعلي = المخطط لا > المخطط)
 *  فالحالة صفراء لا حمراء. */
export function budgetCategoryStatus(
  row: Pick<BudgetComparisonRow, 'planned' | 'usedPercent' | 'overBudget'>,
): BudgetCategoryStatus {
  if (row.overBudget) return 'over';
  if (
    row.planned > 0 &&
    row.usedPercent != null &&
    row.usedPercent >= BUDGET_WARNING_THRESHOLD
  )
    return 'warning';
  return 'ok';
}

/** العتبات المتجاوَزة حديثًا في صف مقارنة — أي التي عُبرت ولم
 *  تُرسَل بعد في هذا الشهر لهذه الفئة (sentLevels = المستويات
 *  المحفوظة في budget_alerts). الترتيب ثابت: التحذير قبل التجاوز.
 *  قفزة واحدة من 0% إلى فوق 100% تُرسل العتبتين معًا (كل عتبة
 *  تُرسَل مرة واحدة في الشهر، لا مرة واحدة في الفحص). */
export function newlyCrossedLevels(
  row: Pick<BudgetComparisonRow, 'planned' | 'usedPercent' | 'overBudget'>,
  sentLevels: ReadonlySet<BudgetAlertLevel>,
): BudgetAlertLevel[] {
  const out: BudgetAlertLevel[] = [];
  if (
    row.planned > 0 &&
    row.usedPercent != null &&
    row.usedPercent >= BUDGET_WARNING_THRESHOLD &&
    !sentLevels.has('warning')
  ) {
    out.push('warning');
  }
  if (row.overBudget && !sentLevels.has('over')) {
    out.push('over');
  }
  return out;
}

/** تسمية المستوى بالعربية للعرض (القائمة + الإشعار). */
export function budgetAlertLevelAr(level: BudgetAlertLevel): string {
  return level === 'warning' ? 'وصل 80٪ من الميزانية' : 'تجاوز الميزانية';
}

/** عنوان الإشعار داخل التطبيق لمستوى ما. */
export function budgetAlertTitleAr(
  level: BudgetAlertLevel,
  categoryName: string,
  month: string,
): string {
  return level === 'warning'
    ? `اقتربت فئة «${categoryName}» من ميزانيتها (${monthAr(month)})`
    : `تجاوزت فئة «${categoryName}» ميزانيتها (${monthAr(month)})`;
}

/** نص الإشعار داخل التطبيق: النسبة والمخطط والفعلي وقت الإرسال. */
export function budgetAlertBodyAr(
  level: BudgetAlertLevel,
  categoryName: string,
  month: string,
  usedPercent: number | null,
  planned: number,
  actual: number,
): string {
  const pct = usedPercent == null ? '—' : percentAr(usedPercent);
  const money = `المصروف الفعلي ${moneyAr(actual)} من ميزانية ${moneyAr(planned)}`;
  return level === 'warning'
    ? `وصلت مصروفات فئة «${categoryName}» في شهر ${monthAr(month)} إلى ${pct} من الميزانية — ${money}.`
    : `تجاوزت مصروفات فئة «${categoryName}» في شهر ${monthAr(month)} الميزانية بنسبة ${pct} — ${money}.`;
}
