// تأخر عمولة التاجر + زر «تجميد النشاط» (أحمد 2026-12-11 19:41+19:43،
// أكد التنفيذ 19:52). القاعدة:
//  1) تاجر اتأخر في العمولة (عدّى مهلة أسبوع التذكير بعد كشف الشهر،
//     أو عدّى المهلة الممدودة) → إشعار لأحمد (المالكون) وللموظف صاحب
//     صلاحية التواصل مع التاجر وفريقه لمطالبتهم بالعمولة — الصلاحية
//     هي subscriptions.manage (نفس بوابة إدارة اشتراكات/عمولات التجار
//     القائمة) + المفوَّض المضبوط من اللوحة إن وُجد. الاتنين معًا،
//     مش واحد بدل التاني (يلغي «لأحمد أو للمفوَّض» القديمة).
//  2) أحمد أو صاحب الصلاحية يقدر يمدد مهلة التاجر (extendedUntil على
//     الكشف) — التمديد يحرّك موعد التأخر ويصفّر التصعيد فيتصعّد من
//     جديد لو عدّت المهلة الجديدة بلا دفع.
//  3) زر «تجميد النشاط» واضح عند أحمد/صاحب الصلاحية: عند الضغط التاجر
//     وفريقه قراءة فقط — يشوفوا التقارير والمنتجات، لا رفع حاجة ولا
//     خفض/تغيير سعر ولا استقبال طلبات ولا إشعارات خاصة بالنشاط؛
//     الحاجة الوحيدة: يدفعوا المستحقات ويتمتعوا بصلاحيات العميل العادي.
//  4) فك التجميد عند الدفع (سداد كل الكشوف المفتوحة) — أو يدويًا
//     بنفس الزر.
//
// الوحدة دي هي المصدر الواحد لحساب المهلة ولقرار كتم إشعار النشاط
// وقت التجميد، عشان كل الوحدات (people/catalog/commerce/...) تتفق.
import { BadRequestException } from '@nestjs/common';
import type { DataSource, EntityManager } from 'typeorm';
import { Vendor, VendorTeamMember } from './entities';
import { teamMembershipActive } from './rbac';

/** صلاحية «التواصل مع التاجر وفريقه لمطالبتهم بالعمولة» — نفس بوابة
 *  إدارة الاشتراكات/العمولات القائمة، فمن يملكها يملك التمديد
 *  والتجميد ويصله إشعار التأخر. المالك (*) دايمًا. */
export const COMMISSION_CONTACT_PERMISSION = 'subscriptions.manage';

/** مهلة التذكير بعد كشف العمولة الشهري قبل اعتبار التاجر متأخرًا
 *  (نفس أسبوع الحالة ج القائم — لم يتغير). */
export const COMMISSION_REMINDER_DAYS = 7;

/** رسالة رفض الكتابة وقت التجميد — واحدة في كل المسارات. */
export const ACTIVITY_FROZEN_MESSAGE_AR =
  'نشاطك مجمّد مؤقتًا لتأخر سداد العمولة — تقدر تشوف تقاريرك ومنتجاتك وتدفع المستحقات بس، وبعد السداد يرجع النشاط يشتغل على طول';

/** رسالة رفض استقبال طلب/حجز جديد لنشاط مجمّد (للعميل). */
export const ACTIVITY_FROZEN_CUSTOMER_MESSAGE_AR =
  'النشاط ده مجمّد مؤقتًا ومش بيستقبل طلبات دلوقتي';

/** أنواع إشعارات تفضل توصل للتاجر وفريقه وقت التجميد: العمولة
 *  والمستحقات والتجميد/فكه والتمديد بس — دي «يدفعوا المستحقات».
 *  أي إشعار نشاط تاني (طلب/حجز/توصيل/تقييم/إعلان...) يتكتم.
 *  فريق 13 جولة 1 (2026-12-12): القائمة كانت ناقصة أنواع مستحقات/
 *  حالة حساب حقيقية فاتكتمت عن المجمّد — تغيير الرسوم
 *  (vendor_fee_change) ووقف الشروط وموافقتها وتذكير/تعليق
 *  الاشتراك وتصعيد تأخر العمولة والتفعيل/التجربة/إعادة التفعيل
 *  وإشعار اعتماد/حذف النشاط (vendor) ودفع الاشتراك الأول
 *  (subscription_first_payment_due) وانتظار الشروط
 *  (vendor_terms_pending). كلها «يدفعوا المستحقات ويعرفوا حالة
 *  حسابهم»، مش إشعارات نشاط تشغيلية. */
export const FREEZE_ALLOWED_NOTIFICATION_TYPES = new Set([
  // Sections audit: a settlement is the owner's payout record for
  // the vendor's own money — a money/standing notice like dues.
  'settlement',
  'commission',
  'commission_monthly_due',
  'commission_due_reminder',
  'commission_extension',
  'commission_late_escalation',
  'activity_frozen',
  'activity_unfrozen',
  'subscription',
  'subscription_due_reminder',
  'subscription_suspended',
  'subscription_first_payment_due',
  'vendor',
  'vendor_terms',
  'vendor_terms_applied',
  'vendor_terms_paused',
  'vendor_terms_agreed',
  'vendor_terms_pending',
  'vendor_fee_change',
  'vendor_activated',
  'vendor_reactivated',
  'vendor_trial_started',
]);

/** إضافة أيام تقويمية ليوم YYYY-MM-DD (حساب UTC على اليوم نفسه —
 *  بلا انزلاق DST لأننا بنتعامل مع أيام لا لحظات). */
export function addDaysToDayStr(day: string, days: number): string {
  const [y, m, d] = day.split('-').map(Number);
  const t = Date.UTC(y, m - 1, d) + days * 86400000;
  return new Date(t).toISOString().slice(0, 10);
}

/** آخر يوم في مهلة كشف عمولة: المهلة الممدودة إن وُجدت، وإلا يوم
 *  إنشاء الكشف + أسبوع التذكير. اليوم ده نفسه لسه تذكير؛ التأخر
 *  يبدأ من اليوم اللي بعده (نفس حدّ الحالة ج: عمره > 7 أيام). */
export function commissionStatementDueOn(
  createdDay: string,
  extendedUntil?: string | null,
): string {
  if (extendedUntil && /^\d{4}-\d{2}-\d{2}$/.test(extendedUntil))
    return extendedUntil;
  return addDaysToDayStr(createdDay, COMMISSION_REMINDER_DAYS);
}

/** هل الكشف متأخر في يوم معين؟ (عدّى آخر يوم مهلة ولسه عليه متبقي) */
export function isCommissionStatementLate(
  today: string,
  createdDay: string,
  extendedUntil?: string | null,
): boolean {
  return today > commissionStatementDueOn(createdDay, extendedUntil);
}

/** حساب المهلة الجديدة عند التمديد: تاريخ صريح مستقبلي، أو أيام
 *  تُضاف لآخر مهلة قائمة (أو لليوم لو المهلة عدّت خلاص) — فالتمديد
 *  دايمًا بيقدّم الموعد لقدام ولا يرجّعه لورا. يرجع null لمدخل
 *  غير صالح (الخدمة تترجمه لرفض عربي). */
export function extendedDueOn(args: {
  today: string;
  currentDueOn: string;
  days?: unknown;
  until?: unknown;
}): string | null {
  if (typeof args.until === 'string' && args.until) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(args.until)) return null;
    // Subs-revenue adv 2026-12-22: shape alone accepted nonexistent
    // dates (2026-02-31) as a deadline — the late comparison then
    // fired on a day that never exists in the owner's panel.
    const [uy, um, ud] = args.until.split('-').map(Number);
    const udt = new Date(Date.UTC(uy, um - 1, ud));
    if (
      udt.getUTCFullYear() !== uy ||
      udt.getUTCMonth() !== um - 1 ||
      udt.getUTCDate() !== ud
    )
      return null;
    // تاريخ صريح لازم يكون بعد النهاردة وبعد المهلة الحالية.
    if (args.until <= args.today || args.until <= args.currentDueOn)
      return null;
    return args.until;
  }
  const days = Number(args.days);
  if (!Number.isInteger(days) || days < 1 || days > 90) return null;
  const base = args.currentDueOn > args.today ? args.currentDueOn : args.today;
  return addDaysToDayStr(base, days);
}

/** هل هذا الإشعار «خاص بالنشاط» فيتكتم عن التاجر وفريقه وقت
 *  التجميد؟ نعم لو يحمل vendorId ونوعه مش من أنواع المستحقات
 *  المسموحة والمستلم مش هو العميل صاحب الحدث (صلاحيات العميل
 *  العادي تفضل شغالة: إشعاراته كعميل توصله عادي). القرار النهائي
 *  يحتاج معرفة إن النشاط مجمّد فعلًا وإن المستلم صاحبه/فريقه —
 *  ده في shouldSuppressFrozenNotification تحت. */
function scalarIdText(value: unknown): string {
  return typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'bigint'
    ? String(value)
    : '';
}

export function isActivityNotificationForFreeze(
  userId: string,
  type: string,
  data: Record<string, unknown> | null | undefined,
): boolean {
  const vendorId = scalarIdText(data?.vendorId);
  if (!data || vendorId === '') return false;
  if (FREEZE_ALLOWED_NOTIFICATION_TYPES.has(type)) return false;
  const customerId = scalarIdText(data.customerId);
  if (customerId !== '' && customerId === userId) return false;
  return true;
}

/** قرار الكتم الكامل وقت التجميد: إشعار نشاط + النشاط مجمّد فعلًا +
 *  المستلم صاحب النشاط أو عضو فريق نشط فيه. أي فشل قراءة = لا كتم
 *  (الإشعار يوصل) — الكتم ميزة تجميد، مش بوابة أمان، وفشله ما
 *  يكسرش العملية اللي بتنادي notify أبدًا.
 *  R4-D440 (انحدار التجميد): اللي بينادي من داخل معاملة محتفظة
 *  باتصال pool (موافقة الشروط/التجربة/الرسوم) لازم يمرر مدير
 *  المعاملة نفسه مش الـDataSource — القراءة من الـpool وهي
 *  المعاملة محتفظة باتصالها تعيد احتجاز اتصالين لكل طلب، ودفعة
 *  12 موافقة لأنشطة مختلفة (pool max 10) تجمد ذاتيًا: العشرة
 *  المحتجَزون يستنوا اتصالًا ثانيًا والاتنين اللي في الطابور
 *  يموتوا بـconnectionTimeout ‏500. EntityManager وDataSource
 *  الاتنين عندهم getRepository، فالقراءة على نفس الاتصال. */
export async function shouldSuppressFrozenNotification(
  dsOrMgr: DataSource | EntityManager,
  userId: string,
  type: string,
  data: Record<string, unknown> | null | undefined,
): Promise<boolean> {
  try {
    if (!isActivityNotificationForFreeze(userId, type, data)) return false;
    const vendorId = scalarIdText(data?.vendorId);
    const v = await dsOrMgr
      .getRepository(Vendor)
      .findOne({ where: { id: vendorId } });
    if (!v || !v.activityFrozen) return false;
    if (v.ownerId === userId) return true;
    const teamRow = await dsOrMgr.getRepository(VendorTeamMember).findOne({
      where: { vendorId, userId },
    });
    return teamMembershipActive(teamRow);
  } catch {
    return false;
  }
}

/** هل النشاط مجمّد؟ (قراءة صف التاجر نفسه — الحارس في الخدمات
 *  يرمي الرفض العربي المناسب لسياقه). */
export function isActivityFrozen(
  vendor: { activityFrozen?: boolean | null } | null | undefined,
): boolean {
  return !!vendor?.activityFrozen;
}

/** بوابة التجميد الموحّدة لكل كتابات النشاط (إصلاح 2026-12-11):
 *  التاجر وفريقه قراءة فقط وقت التجميد — تقارير ومنتجات ودفع
 *  مستحقات وصلاحيات عميل عادي بس. كل مسار كتابة جانب-تاجر
 *  (طلب/حجز/سعر/بيانات دفع/فريق/وظيفة/توصيل...) يمر من هنا بعد
 *  إثبات أن الفاعل صاحب النشاط أو فريقه؛ `exempt` لمالك المنصة
 *  وموظف المنصة المخوّل والعميل في حقه — دول مش «التاجر وفريقه».
 *  الرفض 400 بنفس الرسالة العربية في كل المسارات. */
export function assertActivityNotFrozen(
  vendor: { activityFrozen?: boolean | null } | null | undefined,
  exempt = false,
): void {
  if (!exempt && isActivityFrozen(vendor)) {
    throw new BadRequestException(ACTIVITY_FROZEN_MESSAGE_AR);
  }
}
