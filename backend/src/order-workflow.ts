// تسلسل حالات الطلب (تدقيق الأدوار/الطلبات/الحجوزات 2026-12-14):
// PATCH /orders/:id/status كان يقبل أي حالة معروفة من أي حالة —
// رجوع للخلف (on_way→preparing، confirmed→new)، وتخطي التأكيد
// (new→delivered بلا مهمة توصيل ولا أجرة مندوب)، وawaiting→new
// يهرب من بوابة الإيصال. باقي المسارات عندها خرائط انتقال صريحة
// (viewing، service-requests، مراحل المندوب) — دي خريطة الطلب.
// Pure helpers — no imports (unit suite cannot import Nest/TypeORM).
//
// Forward skips the product pins stay legal: confirmed→delivered
// (pickup / vendor hand-over, finish-notifs) and confirmed→
// with_courier (w1-audit, courier already accepted). Cancellation
// keeps its existing stricter guards in the service (no cancel
// after preparing starts, reason for paid, refund creation).
export const ORDER_TRANSITIONS: Readonly<Record<string, readonly string[]>> = {
  // Online order: only receipt confirmation (→confirmed, receipt
  // gate in the service) or cancellation. Never →new (escapes the
  // payment gate) and never straight to preparing/delivered.
  awaiting_payment_confirmation: [
    'awaiting_payment_confirmation',
    'confirmed',
    'cancelled',
  ],
  // COD / cash-on-site awaiting vendor acceptance. →preparing is
  // the one-step accept-and-prepare (creates the delivery job);
  // →delivered/with_courier/on_way must pass confirmation first.
  new: ['new', 'confirmed', 'preparing', 'cancelled'],
  confirmed: [
    'confirmed',
    'preparing',
    'with_courier',
    'on_way',
    'delivered',
    'cancelled',
  ],
  preparing: ['preparing', 'with_courier', 'on_way', 'delivered'],
  with_courier: ['with_courier', 'on_way', 'delivered'],
  on_way: ['on_way', 'delivered'],
  delivered: ['delivered'],
  cancelled: ['cancelled'],
};

export function orderTransitionAllowed(from: string, to: string): boolean {
  return (ORDER_TRANSITIONS[from] ?? []).includes(to);
}

/** «مع مسؤول التوصيل» / «في الطريق» عبر PATCH لازم مندوب حقيقي
 *  قبل المهمة — الواجهة كانت تحرس ده لوحدها (QA-fix C06) والخادم
 *  يقبل طلب استلام أو مهمة لسه في المجمّع. on_way أشد: المندوب
 *  استلم فعلًا (picked_up) أو على الطريق. */
export function courierStageAllowsOrderStatus(
  delivery:
    { status?: string | null; courierId?: string | null } | null | undefined,
  target: string,
): boolean {
  if (target !== 'with_courier' && target !== 'on_way') return true;
  if (!delivery?.courierId) return false;
  if (target === 'with_courier') {
    return ['accepted', 'picked_up', 'on_way'].includes(delivery.status ?? '');
  }
  return ['picked_up', 'on_way'].includes(delivery.status ?? '');
}

/** تسليم مهمة مجموعة يقلب أعضاءها الأحياء بس — عضو ملغي (استرداد
 *  كامل/حذف ترك معرّفه في groupOrderIds) أو لسه مستني دفع ما
 *  يرجعش «تم التسليم» ويمسح إلغاءه واسترداده من التقارير. */
export function groupOrderDeliveredEligible(status: string): boolean {
  return ['confirmed', 'preparing', 'with_courier', 'on_way'].includes(status);
}
