// التقارير المالية (جولة إصلاح تدقيق الأدوار 2026-12-07، S1 / F7 / F8 / F11).
// الدوال النقية هنا فقط — بلا Nest وبلا قاعدة بيانات — حتى يغطيها
// الـ unit spec دون تشغيل أي شيء (نفس نمط role-permissions.ts).
// القواعد مأخوذة من العقد FINANCE_API_CONTRACT.md ومن الكود نفسه:
//  - الطلبات ذات الدفع عند الاستلام (COD) لا يتحول paymentStatus فيها
//    إلى 'paid' أبدًا — يبقى 'pending_cod' حتى بعد التوصيل (لا يوجد
//    في commerce.module.ts أي انتقال pending_cod → paid)؛ فالدفع
//    النقدي يُحتسب مدفوعًا عندما يصبح الطلب 'delivered' فقط.
//  - الحجوزات لا تحمل عمولة أبدًا (نموذج الإيراد للحجوزات اشتراك فقط).
//  - العمولة تُحتسب على الطلبات الأونلاين المباعة فقط (حالة مباعة +
//    طريقة دفع مباشرة)، لا على الحجوزات ولا على COD.

/** حُزم التقرير: مباع / معلّق / مسترد / ملغي. */
export type FinanceBucket = 'sold' | 'pending' | 'refunded' | 'cancelled';

/** حالات الطلب المباعة (وصلت للتوريد أو اكتملت). */
export const SOLD_ORDER_STATUSES = ['confirmed', 'preparing', 'with_courier', 'on_way', 'delivered'] as const;
/** حالات الحجز المباعة. */
export const SOLD_BOOKING_STATUSES = ['confirmed', 'completed'] as const;

export function isSoldOrderStatus(status: string | null | undefined): boolean {
  return !!status && (SOLD_ORDER_STATUSES as readonly string[]).includes(status);
}
// هل حالة الحجز هذه تُعد «مباعة» (مدفوعة ومؤكدة) في التقارير؟
export function isSoldBookingStatus(status: string | null | undefined): boolean {
  return !!status && (SOLD_BOOKING_STATUSES as readonly string[]).includes(status);
}

/** حزمة الطلب: الاسترداد المعتمد (مبلغ > 0) يغلب أي حالة؛ الملغي
 *  بلا استرداد حزمته 'cancelled' (لا يُحسب مباعًا ولا معلّقًا)؛
 *  المباع بحالته؛ وما عداه معلّق (جديد / بانتظار تأكيد الدفع). */
export function orderBucket(status: string, approvedRefundAmount: number): FinanceBucket {
  if (Number(approvedRefundAmount) > 0) return 'refunded';
  if (isSoldOrderStatus(status)) return 'sold';
  if (status === 'cancelled') return 'cancelled';
  return 'pending';
}

/** حزمة الحجز: نفس قاعدة الطلب، بحالات الحجز. */
export function bookingBucket(status: string, approvedRefundAmount: number): FinanceBucket {
  if (Number(approvedRefundAmount) > 0) return 'refunded';
  if (isSoldBookingStatus(status)) return 'sold';
  if (status === 'cancelled' || status === 'no_show') return 'cancelled';
  return 'pending';
}

/** هل طريقة الدفع مباشرة (أونلاين)؟ COD والاستلام النقدي ليسا كذلك. */
export function isDirectPaymentMethod(method: string | null | undefined): boolean {
  return ['vodafone_cash', 'etisalat_cash', 'orange_cash', 'instapay', 'bank_transfer'].includes(method ?? '');
}

/** هل طريقة الدفع نقدًا عند الاستلام؟ */
export function isCodPaymentMethod(method: string | null | undefined): boolean {
  return method === 'cash_on_delivery' || method === 'cash_on_site';
}

/** أرقام المال لسطر طلب واحد (كلها جنيه، رقمين عشريين كحد أقصى).
 *  - paid: مال التاجر المؤكد استلامه فقط — paymentStatus 'paid' يعطي
 *    total؛ وCOD المدفوع نقدًا عند التسليم يعطي total عندما يصبح
 *    الطلب delivered (paymentStatus يبقى 'pending_cod' — انظر أعلاه).
 *    رسم التوصيل النقدي ليس مال تاجر: لا يدخل paid أبدًا، بل يظهر
 *    في سطر التوصيل نفسه (أجرة المندوب).
 *  - supplied: قيمة ما وُرّد فعلًا — subtotal عندما وصل الطلب إلى
 *    حالة مباعة (حتى لو استُرد لاحقًا)، وإلا صفر.
 *  - hold: ما ينتظر تأكيد الدفع — إيصال مُقدَّم أو بانتظار التأكيد
 *    أو COD لم يُوصَّل بعد؛ الملغي صفر.
 *  - refunded: مبلغ الاسترداد المعتمد للسطر.
 *  - commission: نسبة العمولة الفعالة من total، للطلبات المباعة
 *    الأونلاين فقط (طريقة مباشرة + نموذج يسمح بالعمولة).
 *  - gross: إجمالي السطر (بضاعة + رسم توصيل حيث ينطبق). */
export interface OrderMoneyInput {
  status: string;
  paymentMethod: string | null | undefined;
  paymentStatus: string;
  /** total = مال التاجر فقط (بدون رسم التوصيل — انظر entities.ts). */
  total: number;
  /** subtotal = قيمة البضاعة فقط (بدون رسم التوصيل). */
  subtotal: number;
  cashOnDeliveryFee: number;
  /** مبلغ الاسترداد المعتمد للطلب (0 إن لم يوجد). */
  approvedRefundAmount: number;
  /** النسبة الفعالة للنشاط (0 لنشاط الاشتراك فقط) + هل النموذج يسمح بالعمولة. */
  commissionRate: number;
  commissionAccrues: boolean;
  /** المال المستلم فعلًا (الإجمالي وقت الدفع) — للاسترداد الجزئي:
   *  الإجمالي الأصلي قبل تقليل الطلب، فيبقى paid هو ما استلمه
   *  التاجر فعلًا ويُخصم المرتجع منه مرة واحدة فقط (لا مرتين). */
  paidTotal?: number;
}

export interface LineMoney {
  paid: number;
  supplied: number;
  hold: number;
  refunded: number;
  commission: number;
  gross: number;
  /** صافي مبيعات السطر = مدفوع − مسترد (رصيد مبيعات التاجر لهذا
   *  السطر؛ قد يكون سالبًا لو زادت المرتجعات عن المبيعات في الفترة). */
  netSales: number;
}

// تقريب مبلغ لجنيهين عشريين — كل أموال التقارير تمر من هنا حتى لا تختلف الإجماليات بالقروش.
export function round2(n: number): number {
  return Math.round((Number(n) || 0) * 100) / 100;
}

// مال سطر طلب واحد: مدفوع/مورّد/معلّق/مسترد + عمولته — من حالته وطريقة دفعه.
// تصحيح المرتجع السالب (2026-12-08 — رصيد التاجر = مبيعاته): paid هو
// المال المستلم فعلًا (الإجمالي وقت الدفع) حتى للسطر المسترد —
// المرتجع يُخصم من المبيعات مرة واحدة عبر عمود refunded، لا مرتين
// (قبل هذا الإصلاح كان السطر المسترد يعطي paid=0 مع refunded=المبلغ،
// فينزل صافي مبيعاته إلى سالب المبلغ بدل صفر). صافي المبيعات
// netSales = paid − refunded.
export function orderMoney(o: OrderMoneyInput): LineMoney {
  const total = round2(o.total);
  const subtotal = round2(o.subtotal);
  const fee = round2(o.cashOnDeliveryFee);
  const refunded = round2(o.approvedRefundAmount);
  const sold = isSoldOrderStatus(o.status);
  const cod = isCodPaymentMethod(o.paymentMethod);
  const grossReceived = round2(o.paidTotal ?? total);
  const paid = o.paymentStatus === 'paid' || o.paymentStatus === 'refunded'
    ? grossReceived
    : cod && o.status === 'delivered'
      ? total
      : 0;
  const supplied = sold ? subtotal : 0;
  const hold = o.status === 'cancelled'
    ? 0
    : o.paymentStatus === 'receipt_submitted' || o.paymentStatus === 'awaiting_payment_confirmation'
      ? total
      : cod && o.status !== 'delivered'
        ? total
        : 0;
  const commission = sold && !cod && isDirectPaymentMethod(o.paymentMethod) && o.commissionAccrues
    ? round2((total * Number(o.commissionRate || 0)) / 100)
    : 0;
  return { paid, supplied, hold, refunded, commission, gross: round2(total + fee), netSales: round2(paid - refunded) };
}

/** أرقام المال لسطر حجز واحد.
 *  - paid: paymentStatus 'paid' يعطي paidAmount إن وُجد (دفعات
 *    الحجز المرحلية) وإلا totalPrice؛ و'partially_paid' يعطي
 *    paidAmount. إعلان العميل عن التحويل وحده لا يُحتسب مدفوعًا
 *    (mark-paid يترك paymentStatus 'receipt_submitted' — انظر R35).
 *  - supplied: totalPrice عندما وصل الحجز إلى حالة مباعة.
 *  - hold: الباقي المنتظر (totalPrice − paidAmount) أثناء
 *    receipt_submitted / awaiting_payment_confirmation؛ الملغي صفر.
 *  - commission: صفر دائمًا — الحجوزات اشتراك فقط بلا عمولة. */
export interface BookingMoneyInput {
  status: string;
  paymentStatus: string;
  totalPrice: number;
  paidAmount: number;
  approvedRefundAmount: number;
}

// مال سطر حجز واحد: مدفوع/مورّد/معلّق/مسترد — الحجوزات اشتراك فقط بلا عمولة أبدًا.
// نفس تصحيح المرتجع السالب: paid هو المال المستلم فعلًا (paidAmount)
// حتى للحجز المسترد — المرتجع يُخصم مرة واحدة عبر refunded.
export function bookingMoney(b: BookingMoneyInput): LineMoney {
  const total = round2(b.totalPrice);
  const paidSoFar = round2(b.paidAmount);
  const refunded = round2(b.approvedRefundAmount);
  const sold = isSoldBookingStatus(b.status);
  const paid = b.paymentStatus === 'paid' || b.paymentStatus === 'refunded'
    ? (paidSoFar > 0 ? paidSoFar : total)
    : b.paymentStatus === 'partially_paid'
      ? paidSoFar
      : 0;
  const supplied = sold ? total : 0;
  const hold = b.status === 'cancelled' || b.status === 'no_show'
    ? 0
    : b.paymentStatus === 'receipt_submitted' || b.paymentStatus === 'awaiting_payment_confirmation'
      ? round2(total - paidSoFar)
      : 0;
  return { paid, supplied, hold, refunded, commission: 0, gross: total, netSales: round2(paid - refunded) };
}

/** إجماليات التقرير من السطور + مبالغ الاشتراكات والإعلانات والتكاليف.
 *  صيغة الربح (من العقد): paid + subscription + adRevenue − commission − refunded − costs. */
export interface FinanceTotalsInput {
  lines: LineMoney[];
  subscription: number;
  adRevenue: number;
  costs: number;
}

export interface FinanceTotals {
  count: number;
  soldCount: number;
  pendingCount: number;
  refundedCount: number;
  paid: number;
  supplied: number;
  hold: number;
  refunded: number;
  gross: number;
  /** صافي مبيعات الفترة = مدفوع − مسترد (رصيد المبيعات؛ قد يكون
   *  سالبًا لو زادت المرتجعات عن المبيعات في الفترة). */
  netSales: number;
  commission: number;
  subscription: number;
  adRevenue: number;
  costs: number;
  profit: number;
  profitFormula: string;
}

export const PROFIT_FORMULA = 'paid + subscription + adRevenue - commission - refunded - costs';

// إجماليات الفترة من السطور: مدفوع + اشتراكات + إعلانات − عمولة − مسترد − تكاليف = الربح.
export function computeTotals(input: FinanceTotalsInput & { buckets: FinanceBucket[] }): FinanceTotals {
  const sum = (pick: (l: LineMoney) => number) =>
    round2(input.lines.reduce((s, l) => s + pick(l), 0));
  const soldCount = input.buckets.filter((b) => b === 'sold').length;
  const pendingCount = input.buckets.filter((b) => b === 'pending').length;
  const refundedCount = input.buckets.filter((b) => b === 'refunded').length;
  const paid = sum((l) => l.paid);
  const subscription = round2(input.subscription);
  const adRevenue = round2(input.adRevenue);
  const commission = sum((l) => l.commission);
  const refunded = sum((l) => l.refunded);
  const costs = round2(input.costs);
  return {
    count: input.lines.length,
    soldCount, pendingCount, refundedCount,
    paid,
    supplied: sum((l) => l.supplied),
    hold: sum((l) => l.hold),
    refunded,
    gross: sum((l) => l.gross),
    netSales: sum((l) => l.netSales),
    commission,
    subscription,
    adRevenue,
    costs,
    profit: round2(paid + subscription + adRevenue - commission - refunded - costs),
    profitFormula: PROFIT_FORMULA,
  };
}
