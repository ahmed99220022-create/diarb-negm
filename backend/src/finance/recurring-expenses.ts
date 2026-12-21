// مصروفات متكررة وتذكيرات (شريحة الميزانية 7/8، Ahmed 2026-12-08).
// الدوال النقية هنا فقط — بلا Nest وبلا قاعدة بيانات — حتى يغطيها
// الـ unit spec دون تشغيل أي شيء (نفس نمط expenses.ts).
// كل التواريخ سلاسل YYYY-MM-DD على تقويم القاهرة (التطبيق يثبّت
// TZ=Africa/Cairo في main.ts، والخادم يمرر dayStr(new Date())).
import { monthBoundsOf, shiftMonthKey } from '../calendar';
import { round2 } from './finance-buckets';

/** شهر بصيغة YYYY-MM. */
export const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

export function isValidMonth(month: string): boolean {
  return MONTH_RE.test(month);
}

/** مفتاح الشهر (YYYY-MM) الذي فيه هذا اليوم. */
export function monthOf(dateStr: string): string {
  return dateStr.slice(0, 7);
}

/** عدد أيام شهر ما. */
export function daysInMonth(month: string): number {
  return Number(monthBoundsOf(month).last.slice(8, 10));
}

/** تاريخ استحقاق قاعدة في شهر ما: يومها، مقصوصًا إلى آخر يوم
 *  في الشهر إن زاد عنه (قاعدة يوم 31 تستحق 28 فبراير مثلًا). */
export function dueDateForMonth(month: string, dayOfMonth: number): string {
  const day = Math.max(1, Math.min(Math.floor(dayOfMonth), daysInMonth(month)));
  return `${month}-${String(day).padStart(2, '0')}`;
}

/** الفرق بالأيام بين يومين (b − a) — سالب إن كان b قبل a. */
export function dayDiff(a: string, b: string): number {
  const pa = a.split('-').map(Number);
  const pb = b.split('-').map(Number);
  const ta = Date.UTC(pa[0], pa[1] - 1, pa[2]);
  const tb = Date.UTC(pb[0], pb[1] - 1, pb[2]);
  return Math.round((tb - ta) / 86400000);
}

/** نافذة التذكير: موعد خلال هذا العدد من الأيام (شامل اليوم). */
export const REMINDER_WINDOW_DAYS = 7;

export interface RecurringRuleLike {
  id: string;
  categoryId: string;
  categoryName?: string | null;
  label: string;
  amount: number;
  dayOfMonth: number;
  isActive: boolean;
  /** منشئ القاعدة (users.id) — يصله تنبيه التذكير (متابعة الإشعارات). */
  createdById?: string | null;
}

export type ReminderStatus = 'due-soon' | 'overdue';

export interface ReminderItem {
  ruleId: string;
  categoryId: string;
  categoryName: string | null;
  label: string;
  amount: number;
  /** تاريخ الاستحقاق القادم (الشهر الحالي للمتأخر، أو الشهر التالي إن تولّد هذا الشهر). */
  dueDate: string;
  status: ReminderStatus;
  /** أيام حتى الاستحقاق — سالب للمتأخر (مقداره أيام التأخير). */
  daysLeft: number;
  /** منشئ القاعدة — يصله تنبيه التذكير (متابعة الإشعارات). */
  createdById: string | null;
}

/** تصنيف قاعدة واحدة في يوم ما:
 *  - غير نشطة → لا تذكير أبدًا.
 *  - استحقاق هذا الشهر فات ولم تُولَّد → متأخرة (overdue).
 *  - استحقاقها (هذا الشهر أو — إن تولّد هذا الشهر — الشهر التالي)
 *    خلال 7 أيام → قرب موعدها (due-soon).
 *  - غير ذلك → لا تذكير.
 *  generatedThisMonth: هل وُلّدت القاعدة في شهر اليوم؟ */
export function classifyReminder(
  rule: RecurringRuleLike,
  today: string,
  generatedThisMonth: boolean,
): ReminderItem | null {
  if (!rule.isActive) return null;
  const month = monthOf(today);
  const dueThisMonth = dueDateForMonth(month, rule.dayOfMonth);
  if (!generatedThisMonth && dueThisMonth < today) {
    return {
      ruleId: rule.id,
      categoryId: rule.categoryId,
      categoryName: rule.categoryName ?? null,
      label: rule.label,
      amount: round2(Number(rule.amount)),
      dueDate: dueThisMonth,
      status: 'overdue',
      daysLeft: dayDiff(today, dueThisMonth),
      createdById: rule.createdById ?? null,
    };
  }
  const nextDue =
    dueThisMonth >= today
      ? dueThisMonth
      : dueDateForMonth(shiftMonthKey(month, 1), rule.dayOfMonth);
  const left = dayDiff(today, nextDue);
  if (left < 0 || left > REMINDER_WINDOW_DAYS) return null;
  return {
    ruleId: rule.id,
    categoryId: rule.categoryId,
    categoryName: rule.categoryName ?? null,
    label: rule.label,
    amount: round2(Number(rule.amount)),
    dueDate: nextDue,
    status: 'due-soon',
    daysLeft: left,
    createdById: rule.createdById ?? null,
  };
}

/** قائمة «مستحقات قادمة»: كل القواعد النشطة المصنّفة، مرتبة
 *  بالاستحقاق (المتأخر أولًا — الأقدم استحقاقًا أولًا). */
export function buildReminders(
  rules: RecurringRuleLike[],
  today: string,
  generatedRuleIds: ReadonlySet<string>,
): ReminderItem[] {
  const out: ReminderItem[] = [];
  for (const r of rules) {
    const item = classifyReminder(r, today, generatedRuleIds.has(r.id));
    if (item) out.push(item);
  }
  out.sort(
    (a, b) =>
      a.dueDate.localeCompare(b.dueDate) ||
      a.label.localeCompare(b.label, 'ar'),
  );
  return out;
}

export type GenerationAction =
  | 'generate'
  | 'already_generated'
  | 'not_due_yet'
  | 'inactive'
  | 'future_month';

export interface GenerationPlanItem {
  rule: RecurringRuleLike;
  /** تاريخ المصروف الذي سيُنشأ (إن وُلّد). */
  dueDate: string;
  action: GenerationAction;
}

/** خطة توليد شهر: لكل قاعدة ماذا يحدث —
 *  - متوقفة → inactive (لا توليد).
 *  - وُلّدت في هذا الشهر → already_generated (لا تكرار).
 *  - الشهر الحالي ويومها لم يحلّ بعد → not_due_yet.
 *  - غير ذلك → generate (الشهر الماضي كله حلّت أيامه).
 *  generatedRuleIds: القواعد المولَّدة في هذا الشهر فعلًا. */
export function planGeneration(
  rules: RecurringRuleLike[],
  month: string,
  today: string,
  generatedRuleIds: ReadonlySet<string>,
): GenerationPlanItem[] {
  const isCurrent = monthOf(today) === month;
  // Coverage1 P2-11: defense in depth — a future month never
  // generates, even if a caller forgets its own guard.
  const isFuture = month > monthOf(today);
  return rules.map((rule) => {
    const dueDate = dueDateForMonth(month, rule.dayOfMonth);
    if (isFuture) return { rule, dueDate, action: 'future_month' as const };
    if (!rule.isActive) return { rule, dueDate, action: 'inactive' as const };
    if (generatedRuleIds.has(rule.id))
      return { rule, dueDate, action: 'already_generated' as const };
    if (isCurrent && dueDate > today)
      return { rule, dueDate, action: 'not_due_yet' as const };
    return { rule, dueDate, action: 'generate' as const };
  });
}

/** بيان المصروف المولَّد: بيان القاعدة + شهر التوليد (حتى تتميز
 *  مصروفات الشهور المتتالية لنفس القاعدة في تقرير المصروفات). */
export function generatedCostLabel(label: string, month: string): string {
  return `${label} — ${month}`;
}
