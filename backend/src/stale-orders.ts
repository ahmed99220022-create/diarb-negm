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
//
// أحمد 2026-12-09 — «من غير ما يتنفذ ولا يتلغي»: المتأخر بلا تنفيذ
// وبلا إلغاء، صراحةً. الحارس أدناه يكتب الاستبعاد بالاسم
// (delivered/completed + cancelled/refunded) حتى لو كانت الحالتان
// المسموحتان تستبعدانهما ضمنًا — عشان مفيش حالة تنفيذ/إلغاء تفلت
// لو اتغيّر مسار الحالات. وثُبت من الكود: التسليم (completeDelivery
// + مسار التاجر «تم التسليم») يقلب حالة الطلب إلى delivered مهما
// كانت حالة الدفع — فطلب اتسلّم ولسه باقي عليه مبلغ في دفع بالتقسيم
// ميدخلش في المتأخر أبدًا. ولا توجد حالة طلب «pending» قبل التنفيذ
// (pending دي حالات إيصال/عرض جزئي مش طلب) — فالقايمة المسموحة
// كاملة: awaiting_payment_confirmation بس.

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
  /** Orders-extra P2-11: zero-total = unpriced Rx, nothing to pay. */
  total?: number | string | null;
  /** When the amount became payable (Rx pricing time); the stale
   *  clock starts there, not at creation. */
  payableSince?: Date | string | null;
};

/** هل هذا الطلب «متأخر بدون دفع» في لحظة معينة؟ */
export function isStaleOrderRow(
  row: StaleOrderRow,
  now: Date = new Date(),
): boolean {
  // أحمد 2026-12-09 — «من غير ما يتنفذ ولا يتلغي»: استبعاد صريح
  // للمنفَّذ (delivered/completed) والملغي/المسترد (cancelled/
  // refunded) بالاسم — حتى لو الحالتان المسموحتان أدناه تستبعدانهم
  // ضمنًا. 'completed'/'refunded' كحالة طلب لا تقعان اليوم في الكود
  // (الأولى للحجوزات، والتانية حالة دفع مش حالة طلب) لكن الحارس
  // يكتبهما دفاعًا عشان القاعدة تفضل صح لو ظهرتا.
  if (['delivered', 'completed'].includes(row.status)) return false;
  if (['cancelled', 'refunded'].includes(row.status)) return false;
  if (row.status !== 'awaiting_payment_confirmation') return false;
  if (row.paymentStatus !== 'awaiting_payment_confirmation') return false;
  // إيصال معلّق بانتظار تأكيد التاجر = دفع جارٍ، مش غياب دفع.
  if (row.receiptStatus === 'pending') return false;
  if (row.total !== undefined && row.total !== null && Number(row.total) <= 0)
    return false;
  const created = new Date(row.payableSince ?? row.createdAt).getTime();
  if (Number.isNaN(created)) return false;
  return now.getTime() - created >= STALE_ORDER_HOURS * 3600 * 1000;
}

/** هل حان تذكير جديد لهذا الطلب؟ أول تذكير عند أول اكتشاف للتأخر،
 *  وبعده تذكير كل 6 ساعات لحد ما يتحل (إلغاء أو دفع أو اكتمال) —
//  والتذكير يقف فور الحل لأن الطلب يخرج من قاعدة «متأخر» أصلًا. */
export function staleReminderDue(
  row: StaleOrderRow,
  now: Date = new Date(),
): boolean {
  if (!isStaleOrderRow(row, now)) return false;
  if (!row.staleRemindedAt) return true;
  const last = new Date(row.staleRemindedAt).getTime();
  if (Number.isNaN(last)) return true;
  return now.getTime() - last >= STALE_ORDER_REMINDER_HOURS * 3600 * 1000;
}
