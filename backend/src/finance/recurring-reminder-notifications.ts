// إشعارات التذكيرات المتكررة — متابعة شريحة المصروفات المتكررة.
// قاعدة الإشعارات العامة (Ahmed 2026-12-08 22:26): كل واحد يتنبّه
// بكل حاجة تخصه في كل خطوة (push + صف جرس). دوال نقية بلا Nest
// وبلا قاعدة بيانات — كل قاعدة هنا، والخادم (finance.module.ts)
// يجمع الصفوف فقط ويمررها — نفس نمط budget-alerts.ts و
// budget-receivables-notifications.ts.
//
// القواعد:
// - تذكير قرب موعد (due-soon، خلال 7 أيام) → منشئ القاعدة + المالك.
// - قاعدة متأخرة (overdue، فات موعدها ولم تُولَّد) → منشئ القاعدة + المالك.
// - استحقاق راتب/إيجار قادم هو نفسه تذكير قرب الموعد أعلاه (القاعدة
//   فئة رواتب/إيجارات): المالك + منشئ القاعدة — لا مستلم ثالث.
// - اللي ملوش علاقة بالقاعدة لا يصله شيء أصلًا — لا جرس ولا push
//   (حامل budget.view الذي لم ينشئ القاعدة لا يُنبَّه؛ الجرس الشخصي
//   لكل مستلم فقط). الاستثناء الوحيد: المالك يصله كل تذكير.
// - كل قاعدة تُنبَّه مرة واحدة بس لكل حالة ولكل شهر استحقاق — الحالة
//   المرسلة محفوظة في جدول recurring_reminder_alerts (قيد فريد
//   ruleId+level+dueMonth)، فلا سبام مع كل فحص بعد الإرسال. انتقال
//   القاعدة من «قادم» إلى «متأخر» يرسل تنبيهًا ثانيًا (حالة جديدة)،
//   واستحقاق الشهر التالي شهر جديد فيُنبَّه عنه مرة واحدة أيضًا.
// - الفحص مجدول كل 6 ساعات (finance-reminder-checks) ويدوي أيضًا من نقطة
//   POST /finance/recurring-reminders/check (مالك/manage) — موثّق في
//   التقرير وفي تعليق نقطة النهاية وفي الواجهة. لم يُربط الفحص بفتح
//   تبويب التذكيرات عمدًا: فتح التبويب قراءة — ولو أرسل إشعارات
//   لصار كل فتح للتبويب إرسالًا بلا فعل صريح من المستخدم، ولرجع 403
//   لصاحب القراءة فقط وهو يتصفح قسمه؛ فالفحص زر صريح للإدارة فقط.
import { dateAr, moneyAr } from '../notification-copy';
import type { ReminderItem } from './recurring-expenses';

/** مستوى تنبيه التذكير: 'due-soon' = قادم خلال 7 أيام،
 *  و'overdue' = متأخر عن موعده (فات ولم يُولَّد). */
export type RecurringReminderLevel = 'due-soon' | 'overdue';

/** شهر الاستحقاق (YYYY-MM) — جزء من مفتاح الحالة المرسلة. */
export function recurringReminderDueMonth(
  item: Pick<ReminderItem, 'dueDate'>,
): string {
  return item.dueDate.slice(0, 7);
}

/** مستلمو تنبيه تذكير: منشئ القاعدة + المالك (كل admin نشط).
 *  منشئ مجهول (قاعدة قديمة بلا createdById) → المالك وحده؛
 *  والمنشئ المالك نفسه لا يتكرر (مجموعة — بلا ازدواج). */
export function recurringReminderRecipients(
  item: Pick<ReminderItem, 'createdById'>,
  ownerIds: readonly string[],
): string[] {
  const ids = new Set<string>(ownerIds);
  if (item.createdById) ids.add(item.createdById);
  return [...ids];
}

/** عنوان الإشعار داخل التطبيق. */
export function recurringReminderTitleAr(
  level: RecurringReminderLevel,
  item: Pick<ReminderItem, 'label' | 'categoryName'>,
): string {
  const what = item.categoryName
    ? `${item.categoryName} — ${item.label}`
    : item.label;
  return level === 'overdue'
    ? `مصروف متكرر متأخر: ${what}`
    : `مصروف متكرر قرب موعده: ${what}`;
}

/** نص الإشعار داخل التطبيق (المبلغ + تاريخ الاستحقاق + أيام التأخير/الباقية). */
export function recurringReminderBodyAr(
  level: RecurringReminderLevel,
  item: Pick<
    ReminderItem,
    'label' | 'categoryName' | 'amount' | 'dueDate' | 'daysLeft'
  >,
): string {
  const what = item.categoryName
    ? `${item.categoryName} — ${item.label}`
    : item.label;
  const amount = moneyAr(item.amount);
  if (level === 'overdue') {
    return `«${what}» متأخر ${-Number(item.daysLeft)} يوم — كان يستحق ${dateAr(item.dueDate)} بمبلغ ${amount} ولم يُولَّد بعد.`;
  }
  return Number(item.daysLeft) === 0
    ? `«${what}» يستحق اليوم ${dateAr(item.dueDate)} بمبلغ ${amount}.`
    : `«${what}» يستحق بعد ${Number(item.daysLeft)} يوم (${dateAr(item.dueDate)}) بمبلغ ${amount}.`;
}
