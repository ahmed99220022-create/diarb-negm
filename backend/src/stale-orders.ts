// الطلبات المتأخرة بدون دفع (Ahmed 2026-12-09 09:58 — «الطلب اللي
// يتعمل بدون دفع ويفضل يوم كامل بعد موعده اللي مفروض يتم فيه من غير
// ما حد يلغيه لازم ييجي به إشعار ... كل 6 ساعات ... ولو الطلب مش مهم
// للتاجر ولا للعميل فأنا أقدر أدي موظف صلاحية إنه يلغيه»).
//
// دوال نقية بلا استيرادات، عشان وحدة jest تغطيها (نفس قاعدة
// delivery-math.ts / refund-rules.ts: وحدة jest لا تستورد
// ‎@nestjs/typeorm v11، ESM-only).
//
// تعريف «متأخر» (قرار افتراضي موثق — لا يوجد على الطلب اليوم موعد
// تنفيذ/تسليم مجدول، فالموعد = لحظة إنشاء الطلب: الطلب العادي متوقع
// أن يُدفع/يُؤكَّد فورًا، وبعد يوم كامل بلا دفع ولا إلغاء يُعدّ
// متأخرًا. نفس شكل قاعدة انتهاء الحجوزات غير المدفوعة بعد 24 ساعة
// (expireStaleAwaitingBookings): الحالة + حالة الدفع بانتظار التأكيد،
// وإيصال غير معلّق، والإنشاء أقدم من 24 ساعة. طلبات الدفع عند
// الاستلام (pending_cod) مستثناة تلقائيًا — الدفع عند التسليم هو
// طبيعتها، مش تأخر. إيصال مرفوض يُعاد للمتأخر (العميل لسه مدفعش)،
// أما إيصال معلّق بانتظار التاجر فتصعيد الساعة (S4) هو اللي يتابعه،
// مش التذكير ده.)

/** ساعات الانتظار قبل أن يُعدّ الطلب متأخرًا (يوم كامل). */
export const STALE_ORDER_HOURS = 24;
/** الفاصل بين تذكير وآخر لنفس الطلب المتأخر. */
export const STALE_ORDER_REMINDER_HOURS = 6;

export type StaleOrderRow = {
  status: string;
  paymentStatus: string;
  receiptStatus?: string | null;
  createdAt: Date | string;
  staleRemindedAt?: Date | string | null;
};

/** هل هذا الطلب «متأخر بدون دفع» في لحظة معينة؟ */
export function isStaleOrderRow(row: StaleOrderRow, now: Date = new Date()): boolean {
  if (row.status !== 'awaiting_payment_confirmation') return false;
  if (row.paymentStatus !== 'awaiting_payment_confirmation') return false;
  // إيصال معلّق بانتظار تأكيد التاجر = دفع جارٍ، مش غياب دفع.
  if (row.receiptStatus === 'pending') return false;
  const created = new Date(row.createdAt).getTime();
  if (Number.isNaN(created)) return false;
  return now.getTime() - created >= STALE_ORDER_HOURS * 3600 * 1000;
}

/** هل حان تذكير جديد لهذا الطلب؟ أول تذكير عند أول اكتشاف للتأخر،
 *  وبعده تذكير كل 6 ساعات لحد ما يتحل (إلغاء أو دفع أو اكتمال) —
//  والتذكير يقف فور الحل لأن الطلب يخرج من قاعدة «متأخر» أصلًا. */
export function staleReminderDue(row: StaleOrderRow, now: Date = new Date()): boolean {
  if (!isStaleOrderRow(row, now)) return false;
  if (!row.staleRemindedAt) return true;
  const last = new Date(row.staleRemindedAt).getTime();
  if (Number.isNaN(last)) return true;
  return now.getTime() - last >= STALE_ORDER_REMINDER_HOURS * 3600 * 1000;
}
