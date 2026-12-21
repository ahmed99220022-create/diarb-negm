// إشعارات المستحقات — متابعة شريحة المستحقات (ليه وعليه).
// قاعدة الإشعارات العامة (Ahmed 2026-12-08 22:26): كل واحد يتنبّه
// بكل حاجة تخصه في كل خطوة (push + صف جرس). دوال نقية بلا Nest
// وبلا قاعدة بيانات — كل قاعدة هنا، والخادم (finance.module.ts)
// يجمع الصفوف فقط ويمررها — نفس نمط budget-alerts.ts.
//
// القواعد:
// - مستحق متأخر (status = 'overdue') → يُنبَّه الطرفان: المدين
//   والدائن (وإن كان الدائن هو المنصة نفسها فالمالك).
// - استحقاق قادم خلال 7 أيام → يُنبَّه المالك + الطرف المعني
//   (اشتراك قادم: المالك + التاجر؛ مسترد قادم: المالك + التاجر
//   المدين + العميل الدائن).
// - كل مستحق يُنبَّه مرة واحدة بس لكل حالة (قادم/متأخر) — الحالة
//   المرسلة محفوظة في جدول receivable_alerts (قيد فريد
//   receivableId+level)، فلا سبام مع كل فحص بعد الإرسال. انتقال
//   البند من «قادم» إلى «متأخر» يرسل تنبيهًا ثانيًا (حالة جديدة).
// - الفحص مجدول كل 6 ساعات (finance-reminder-checks) ويدوي أيضًا من نقطة
//   POST /finance/receivables/check (مالك/manage) — موثّق في
//   التقرير وفي تعليق نقطة النهاية.
//
// ملاحظة عن هوية البند: معرّف البند المستقر (مثل
// sub:<vendorId>:2026-11 أو ref:<refundId>) هو مفتاح الحالة
// المرسلة. بند عمولة الموظف معرّفه لكل موظف (empcomm:<employeeId>)
// لا لكل طلب — فيُنبَّه مرة واحدة عن عمولته القائمة، ولو نمت
// العمولة بعدها لا يُعاد التنبيه إلا إن تغيّر معرّف البند.
import { dateAr, moneyAr } from '../notification-copy';
import type { ReceivableItem, ReceivableKind } from './budget-receivables';

/** مستوى تنبيه المستحق: 'due_soon' = قادم خلال 7 أيام،
// و'overdue' = متأخر عن موعده. */
export type ReceivableNotifyLevel = 'due_soon' | 'overdue';

/** نافذة «القادم»: مستحق خلال 7 أيام من اليوم (شاملًا اليوم). */
export const RECEIVABLE_DUE_SOON_DAYS = 7;

/** تسمية النوع بالعربية (نفس ألفاظ تبويب المستحقات في الواجهة). */
export const RECEIVABLE_KIND_AR: Record<ReceivableKind, string> = {
  subscription: 'اشتراك',
  installment: 'باقي قسط',
  delivery_company: 'نقدية توصيل',
  employee_commission: 'عمولة موظف',
  refund: 'مسترد',
  salary_rent: 'راتب/إيجار',
  settlement: 'تسوية تاجر',
};

/** مستوى التنبيه لبند مستحق في يوم ما — null حين لا يستحق تنبيهًا.
// المتأخر أولًا؛ ثم «القادم» حين تكون الحالة due_soon صراحةً، أو
// حين تكون الحالة due وتاريخ الاستحقاق خلال 7 أيام (شاملًا اليوم
// وما مضى منه قريبًا — بند «مستحق» بلا موعد تعاقدي مستقبلي، مثل
// مسترد حديث (تاريخ إنشائه) أو اشتراك الشهر الحالي (أول الشهر) أو
// نقدية COD مسلَّمة اليوم، يستحق التنبيه كقادم لا كمتأخر؛ أما بند
// due بتاريخ بعيد (قسط بعد شهر مثلًا) فلا تنبيه له بعد). */
export function receivableNotifyLevel(
  item: Pick<ReceivableItem, 'status' | 'dueDate'>,
  today: string,
): ReceivableNotifyLevel | null {
  if (item.status === 'overdue') return 'overdue';
  if (item.status === 'due_soon') return 'due_soon';
  if (item.status === 'due' && item.dueDate) {
    const horizon = addDays(today, RECEIVABLE_DUE_SOON_DAYS);
    if (item.dueDate <= horizon) return 'due_soon';
  }
  return null;
}

/** إضافة أيام لتاريخ YYYY-MM-DD (تقويم ميلادي بسيط — بلا مناطق زمنية). */
export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  const p = (x: number) => String(x).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
}

// ---- الطرفان (نطاق الإشعار) ----

/** نطاق هوية الطرف: التاجر/العميل/المندوب/الموظف معرّفات في جداول
 *  مختلفة، والمنصة (الدائن/المدين حين يكون الطرف هو المنصة نفسها)
 *  تُترجم إلى المالك (كل admin نشط) عند الإرسال. */
export type ReceivablePartyDomain =
  'vendor' | 'customer' | 'courier' | 'employee' | 'platform';
export interface ReceivablePartyRef {
  domain: ReceivablePartyDomain;
  id: string | null;
}

/** طرفا البند من نوعه: المدين والدائن — معرّفا البند (debtorId /
// creditorId) يعيشان في نطاق نوع البند: debtorId للتاجر هو Vendor.id،
// وللعميل هو User.id، وللمندوب هو Courier.id، وللموظف هو Employee.id.
// المنصة طرفها id = null دائمًا (يُترجم للمالك عند الإرسال). */
export function receivableNotifyParties(item: ReceivableItem): {
  debtor: ReceivablePartyRef;
  creditor: ReceivablePartyRef;
} {
  switch (item.kind) {
    case 'subscription':
      // التاجر مدين للمنصة بالاشتراك.
      return {
        debtor: { domain: 'vendor', id: item.debtorId },
        creditor: { domain: 'platform', id: null },
      };
    case 'installment':
      // العميل مدين للتاجر بباقي القسط.
      return {
        debtor: { domain: 'customer', id: item.debtorId },
        creditor: { domain: 'vendor', id: item.creditorId },
      };
    case 'delivery_company':
      // المندوب/شركته مدين للتاجر بالنقدية بحوزته.
      return {
        debtor: { domain: 'courier', id: item.debtorId },
        creditor: { domain: 'vendor', id: item.creditorId },
      };
    case 'refund':
      // التاجر مدين للعميل بالمسترد.
      return {
        debtor: { domain: 'vendor', id: item.debtorId },
        creditor: { domain: 'customer', id: item.creditorId },
      };
    case 'employee_commission':
      // المنصة مدينة للموظف بالعمولة.
      return {
        debtor: { domain: 'platform', id: null },
        creditor: { domain: 'employee', id: item.creditorId },
      };
    case 'salary_rent':
      // المنصة مدينة بالراتب/الإيجار — بلا طرف خارجي.
      return {
        debtor: { domain: 'platform', id: null },
        creditor: { domain: 'platform', id: null },
      };
    case 'settlement':
      // المنصة مدينة للتاجر بالتسوية.
      return {
        debtor: { domain: 'platform', id: null },
        creditor: { domain: 'vendor', id: item.creditorId },
      };
  }
}

// ---- عناوين ونصوص الإشعار (عربية) ----

/** عنوان الإشعار داخل التطبيق لمستوى ما. */
export function receivableAlertTitleAr(
  level: ReceivableNotifyLevel,
  item: ReceivableItem,
): string {
  const kind = RECEIVABLE_KIND_AR[item.kind];
  if (level === 'overdue') return `مستحق متأخر: ${kind} — ${item.label}`;
  return `مستحق يقترب موعده: ${kind} — ${item.label}`;
}

/** نص الإشعار داخل التطبيق: المبلغ + تاريخ الاستحقاق + الطرفان. */
export function receivableAlertBodyAr(
  level: ReceivableNotifyLevel,
  item: ReceivableItem,
): string {
  const amount = moneyAr(item.amount);
  const due = item.dueDate ? dateAr(item.dueDate) : '—';
  const debtor = item.debtorName ?? '—';
  const creditor = item.creditorName ?? '—';
  if (level === 'overdue') {
    return `تأخر مستحق (${RECEIVABLE_KIND_AR[item.kind]}) بمبلغ ${amount} — المدين: ${debtor}، والدائن: ${creditor}، وتاريخ الاستحقاق: ${due}.`;
  }
  return `مستحق (${RECEIVABLE_KIND_AR[item.kind]}) بمبلغ ${amount} يقترب موعده — المدين: ${debtor}، والدائن: ${creditor}، وتاريخ الاستحقاق: ${due}.`;
}
