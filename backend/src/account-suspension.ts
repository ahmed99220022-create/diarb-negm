// R4-D421 — تعليق/حظر حساب مستخدم كان صامتًا: الحالة تتغير
// والتدقيق يتكتب من غير أي إشعار لصاحب الحساب. الحسم: إشعار
// عربي عام داخل التطبيق (سجل/جرس يفضل ظاهر عند عودة الحساب).
// كشف السبب/المدة/طريق الاعتراض قرار أحمد — النص هنا عام فقط
// («تواصل مع الدعم») ولا يمرّر أي بيانات داخلية. دوال نقية
// بلا imports عشان اختبارات الوحدة تغطيها (نفس قاعدة
// vendor-activation.ts).

export interface SuspensionNotice {
  actionKind: 'account_suspended' | 'account_banned';
  titleAr: string;
  bodyAr: string;
}

/** إشعار الانتقال لحالة غير نشطة — null لو مفيش انتقال فعلي
 *  (تعليق مكرر بنفس الحالة) أو الانتقال لنشط (فك التعليق لا
 *  يولّد نسخة تعليق). الانتقال بين موقوف ومحظور تغيير فعلي
 *  يستحق إشعاره العام الخاص به. */
export function suspensionNoticeFor(
  from: string | null | undefined,
  to: string | null | undefined,
): SuspensionNotice | null {
  if (!to || from === to) return null;
  if (to === 'suspended') {
    return {
      actionKind: 'account_suspended',
      titleAr: 'تم تعليق حسابك',
      bodyAr: 'تم تعليق حسابك — تواصل مع الدعم لو محتاج مساعدة.',
    };
  }
  if (to === 'banned') {
    return {
      actionKind: 'account_banned',
      titleAr: 'تم حظر حسابك',
      bodyAr: 'تم حظر حسابك — تواصل مع الدعم لو محتاج مساعدة.',
    };
  }
  return null;
}

/** رسالة رفض الدخول لحساب غير نشط: عربية عامة بنفس مستوى
 *  الكشف القائم (الحالة نفسها كانت بتظهر خامًا بالإنجليزية
 *  «حالة الحساب: suspended») — بلا سبب ولا مدة ولا طريق
 *  اعتراض مخترع. */
export function accountStatusLoginMessageAr(
  status: string | null | undefined,
): string {
  if (status === 'suspended')
    return 'حسابك موقوف حاليًا — تواصل مع الدعم لو محتاج مساعدة';
  if (status === 'banned')
    return 'حسابك محظور حاليًا — تواصل مع الدعم لو محتاج مساعدة';
  return 'حسابك غير نشط حاليًا — تواصل مع الدعم لو محتاج مساعدة';
}
