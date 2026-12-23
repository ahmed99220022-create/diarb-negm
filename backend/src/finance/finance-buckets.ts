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
//  - عمولة التاجر دخلٌ للمنصة لا مصروف (قرار أحمد 2026-12-08 23:09:
//    «طالعة من التاجر وداخلة عندي»): التاجر يستلم الإجمالي كاملًا
//    من العميل ويدين للمنصة بالنسبة. «المدفوع» مال التاجر لا إيراد
//    المنصة — إيراد المنصة = عمولة + اشتراك + إعلانات فقط، والربح
//    = الإيراد − تكاليف − عمولة موظفين (إحالة). المسترد مال تاجر
//    راجع للعميل فلا يُطرح من ربح المنصة؛ أثره في العمولة نفسها
//    (محسوبة على المحصّل الصافي، وسطر استرداد عبر فترتين عمولته
//    سالبة بعكس عمولة الجزء المسترد).

/** حُزم التقرير: مباع / معلّق / مسترد / ملغي. */
import {
  round2,
  commissionOf,
  sumMoney,
  subMoney,
  toPiasters,
  fromPiasters,
  parsePiastersStrict,
} from '../money';
import { orderCollectedAmount } from '../refund-rules';

export { round2, commissionOf };

export type FinanceBucket = 'sold' | 'pending' | 'refunded' | 'cancelled';

/** حالات الطلب المباعة (وصلت للتوريد أو اكتملت). */
export const SOLD_ORDER_STATUSES = [
  'confirmed',
  'preparing',
  'with_courier',
  'on_way',
  'delivered',
] as const;
/** حالات الحجز المباعة. */
export const SOLD_BOOKING_STATUSES = ['confirmed', 'completed'] as const;

export function isSoldOrderStatus(status: string | null | undefined): boolean {
  return (
    !!status && (SOLD_ORDER_STATUSES as readonly string[]).includes(status)
  );
}
// هل حالة الحجز هذه تُعد «مباعة» (مدفوعة ومؤكدة) في التقارير؟
export function isSoldBookingStatus(
  status: string | null | undefined,
): boolean {
  return (
    !!status && (SOLD_BOOKING_STATUSES as readonly string[]).includes(status)
  );
}

/** حزمة الطلب: الاسترداد المعتمد (مبلغ > 0) يغلب أي حالة؛ الملغي
 *  بلا استرداد حزمته 'cancelled' (لا يُحسب مباعًا ولا معلّقًا)؛
 *  المباع بحالته؛ وما عداه معلّق (جديد / بانتظار تأكيد الدفع). */
export function orderBucket(
  status: string,
  approvedRefundAmount: number,
): FinanceBucket {
  if (Number(approvedRefundAmount) > 0) return 'refunded';
  if (isSoldOrderStatus(status)) return 'sold';
  if (status === 'cancelled') return 'cancelled';
  return 'pending';
}

/** حزمة الحجز: نفس قاعدة الطلب، بحالات الحجز. */
export function bookingBucket(
  status: string,
  approvedRefundAmount: number,
): FinanceBucket {
  if (Number(approvedRefundAmount) > 0) return 'refunded';
  if (isSoldBookingStatus(status)) return 'sold';
  if (status === 'cancelled' || status === 'no_show') return 'cancelled';
  return 'pending';
}

/** هل طريقة الدفع مباشرة (أونلاين)؟ COD والاستلام النقدي ليسا كذلك. */
export function isDirectPaymentMethod(
  method: string | null | undefined,
): boolean {
  // ONLINE money for commission purposes = the five receipt methods
  // PLUS card_gateway (entities ONLINE_PAYMENT_METHODS; gap
  // 2026-12-17: card was missing here and in the admin dues SQL, so
  // a card-paid sold order/booking accrued 0 commission in every
  // report and dues statement while order-payment-policy already
  // treated card as direct). Card has no receipt flow, but the
  // money is collected online exactly like instapay.
  return [
    'vodafone_cash',
    'etisalat_cash',
    'orange_cash',
    'instapay',
    'bank_transfer',
    'card_gateway',
  ].includes(method ?? '');
}

/** هل طريقة الدفع نقدًا عند الاستلام؟ */
export function isCodPaymentMethod(method: string | null | undefined): boolean {
  return method === 'cash_on_delivery' || method === 'cash_on_site';
}

export type OrderMoneyException =
  | 'INVALID_AMOUNT_DUE_NOW'
  | 'INVALID_BALANCE_DUE'
  | 'BALANCE_DUE_ZERO_CONTRADICTION'
  | 'BALANCE_DUE_EXCEEDS_REMAINDER'
  | 'PARTIAL_SUM_MISMATCH_STALE_BALANCE'
  | 'REFUND_EXCEEDS_PAID'
  | 'INVALID_REFUND'
  | 'INVALID_TOTAL'
  | 'REFUND_WITH_UNKNOWN_PAID'
  | 'REFUNDED_WITHOUT_REFUND_AMOUNT'
  | 'DEPOSIT_REFUNDED_BALANCE_STILL_DUE';

/** decimal(10,2) ceiling in piasters — every order money column. */
const MAX_ORDER_MONEY_PIASTERS = 9_999_999_999n;

/** Strict money input for orderMoney: only a finite number or a plain
 *  numeric string within decimal(10,2), >= 0. Anything else present
 *  ('' / [] / true / NaN / Infinity / negative / above the column
 *  ceiling / a positive sub-piaster value that would round to 0) is
 *  corrupt — never coerced by Number() into invented money, and a
 *  sub-piaster deposit never masquerades as the untracked C/G zero.
 *  Absent (null/undefined) is distinct from corrupt. */
function strictOrderMoney(v: unknown): {
  state: 'absent' | 'valid' | 'invalid';
  value: number;
} {
  if (v == null) return { state: 'absent', value: 0 };
  if (typeof v !== 'number' && typeof v !== 'string')
    return { state: 'invalid', value: 0 };
  const p = parsePiastersStrict(v);
  if (p === null || p < 0n || p > MAX_ORDER_MONEY_PIASTERS)
    return { state: 'invalid', value: 0 };
  if (p === 0n && /[1-9\u0661-\u0669]/.test(String(v)))
    return { state: 'invalid', value: 0 };
  return { state: 'valid', value: fromPiasters(p) };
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
 *  - commission: نسبة العمولة الفعالة من المحصّل الصافي
 *    (paid − refunded)، للطلبات المباعة الأونلاين فقط (طريقة
 *    مباشرة + نموذج يسمح بالعمولة) — audit-decisions-6: العمولة
 *    تتراكم مع كل دفعة محصّلة، فطلب مباع بلا تحصيل عمولته صفر.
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
  /** لقطة سياسة الدفع الجزئي: قبل التسليم المحصّل هو العربون
   *  (amountDueNow) والباقي (balanceDue) معلّق — لا الإجمالي كله
   *  مدفوعًا ولا عمولة عليه (تدقيق فلوس 2026-12-15). */
  paymentModeSnapshot?: string | null;
  amountDueNow?: number | string | null;
  balanceDue?: number | string | null;
  /** Money-adversarial-3 P1-5: split_online balance actually
   *  collected online (timestamp of the balance receipt/card
   *  settle). Delivered alone does not collect it. */
  balancePaidAt?: Date | string | null;
}

export interface LineMoney {
  paid: number;
  supplied: number;
  hold: number;
  refunded: number;
  commission: number;
  gross: number;
  /** سياسة دفع التاجر (Ahmed 2026-12-08 20:26/20:29/20:30) — تقسيمة
   *  المدفوع/المعلّق حسب طريقة التحصيل، فكل تقرير (مالك/تاجر/عميل/
   *  مندوب/موظف) يوري «مدفوع أونلاين / مدفوع كاش / معلّق أونلاين /
   *  معلّق كاش» والإجماليات تتصالح: paid = paidOnline + paidCash،
   *  hold = holdOnline + holdCash. */
  paidOnline?: number;
  paidCash?: number;
  holdOnline?: number;
  holdCash?: number;
  /** orderMoney tracked-deposit additions (all additive): hold whose
   *  balance method is not proven by a split snapshot — never
   *  invented as online/cash. holdOnline+holdCash+holdUnknownMethod
   *  = hold for every orderMoney row. */
  holdUnknownMethod?: number;
  /** Tracked deposit above the (shrunken/zero) total, still owed to
   *  the customer after any refund allocated to it first. Its
   *  destination (refund vs wallet credit) is Ahmed/Hassan's open
   *  decision — shown here, not directed. */
  depositSurplusLiability?: number;
  /** total - paid - hold in tracked scope: money with no bucket,
   *  shown instead of hidden or invented as a receivable. */
  unbucketedBalance?: number;
  /** Refund above the tracked paid amount (after surplus). */
  excessRefund?: number;
  /** false only when a present amountDueNow is corrupt, so the paid
   *  amount is genuinely unknown (paid/netSales/commission = 0). */
  paidKnown?: boolean;
  exceptions?: OrderMoneyException[];
  /** صافي مبيعات السطر = مدفوع − مسترد (رصيد مبيعات التاجر لهذا
   *  السطر؛ قد يكون سالبًا لو زادت المرتجعات عن المبيعات في الفترة). */
  netSales: number;
}

// التقريب العشري الموحّد (R2-D102) في ../money.ts: النصف لأعلى
// بعيدًا عن الصفر = ROUND(numeric,2) في PostgreSQL، والعمولة
// تُقرَّب لكل سطر ثم تُجمع — 10.05 × 10% = 1.01 في كل سطح.

// مال سطر طلب واحد: مدفوع/مورّد/معلّق/مسترد + عمولته — من حالته وطريقة دفعه.
// تصحيح المرتجع السالب (2026-12-08 — رصيد التاجر = مبيعاته): paid هو
// المال المستلم فعلًا (الإجمالي وقت الدفع) حتى للسطر المسترد —
// المرتجع يُخصم من المبيعات مرة واحدة عبر عمود refunded، لا مرتين
// (قبل هذا الإصلاح كان السطر المسترد يعطي paid=0 مع refunded=المبلغ،
// فينزل صافي مبيعاته إلى سالب المبلغ بدل صفر). صافي المبيعات
// netSales = paid − refunded.
export function orderMoney(o: OrderMoneyInput): LineMoney {
  const exceptions: OrderMoneyException[] = [];
  // F5: a corrupt total/subtotal/paidTotal (negative, NaN, Infinity,
  // above decimal(10,2)) never leaks negative/NaN money — it is
  // zeroed and flagged. App write paths cannot store these (decimal
  // (10,2) NOT NULL + CHECK >= 0); this is the pure-function guard.
  const totalP = strictOrderMoney(o.total);
  const subtotalP = strictOrderMoney(o.subtotal);
  const paidTotalP =
    o.paidTotal == null ? null : strictOrderMoney(o.paidTotal);
  if (
    totalP.state === 'invalid' ||
    subtotalP.state === 'invalid' ||
    paidTotalP?.state === 'invalid'
  )
    exceptions.push('INVALID_TOTAL');
  const total = totalP.state === 'valid' ? totalP.value : 0;
  const subtotal = subtotalP.state === 'valid' ? subtotalP.value : 0;
  const feeP = strictOrderMoney(o.cashOnDeliveryFee);
  const fee = feeP.state === 'valid' ? feeP.value : 0;
  // F1/F5/F6: a corrupt refund ('' / NaN / Infinity / negative /
  // above the column ceiling) is flagged and treated as 0 — it never
  // silently vanishes into netSales nor leaks a non-finite excess.
  const refundP = strictOrderMoney(o.approvedRefundAmount);
  if (refundP.state === 'invalid') exceptions.push('INVALID_REFUND');
  const refunded = refundP.state === 'valid' ? refundP.value : 0;
  if (o.paymentStatus === 'refunded' && refundP.state === 'valid' && refunded === 0)
    exceptions.push('REFUNDED_WITHOUT_REFUND_AMOUNT');
  const sold = isSoldOrderStatus(o.status);
  const cod = isCodPaymentMethod(o.paymentMethod);
  const grossReceived =
    paidTotalP == null
      ? total
      : paidTotalP.state === 'valid'
        ? paidTotalP.value
        : 0;
  const split =
    o.paymentModeSnapshot === 'split_cash' ||
    o.paymentModeSnapshot === 'split_online';
  // F1: present-but-corrupt amountDueNow (sub-piaster, '', [], true,
  // NaN, Infinity, negative, above ceiling) is corruption, not the
  // untracked-deposit C/G case. amountDueNow = 0 / null stays C/G
  // byte-identical to legacy pending Ahmed/Hassan's decision.
  const dueP = strictOrderMoney(o.amountDueNow);
  const dueInvalid = dueP.state === 'invalid';
  const dueNowTracked = dueP.state === 'valid' ? dueP.value : 0;
  const balP = strictOrderMoney(o.balanceDue);
  // Tracked-deposit scope: partially_paid before delivery, or
  // refunded before delivery in ANY order status (F4: approveRefund
  // and card full-refund mark 'refunded' without cancelling, so
  // refunded+confirmed is reachable and must not phantom-net).
  // Delivered rows stay legacy (balance-collection policy open);
  // corruption there is still flagged below.
  const trackedDepositState =
    o.status !== 'delivered' &&
    (o.paymentStatus === 'partially_paid' ||
      o.paymentStatus === 'refunded');
  const holdBuckets = (hold: number) => ({
    holdOnline: o.paymentModeSnapshot === 'split_online' ? hold : 0,
    holdCash: o.paymentModeSnapshot === 'split_cash' ? hold : 0,
    holdUnknownMethod: split ? 0 : hold,
  });
  if (trackedDepositState && dueInvalid) {
    exceptions.push('INVALID_AMOUNT_DUE_NOW');
    if (balP.state === 'invalid') exceptions.push('INVALID_BALANCE_DUE');
    // F3: a stale balance above the total is flagged, and the hold
    // is capped — no receivable is invented beyond the total.
    if (balP.state === 'valid' && balP.value > total)
      exceptions.push('BALANCE_DUE_EXCEEDS_REMAINDER');
    if (refunded > 0) exceptions.push('REFUND_WITH_UNKNOWN_PAID');
    const hold =
      o.status === 'cancelled' || balP.state !== 'valid'
        ? 0
        : round2(Math.min(balP.value, total));
    return {
      paid: 0,
      supplied: sold ? subtotal : 0,
      hold,
      refunded,
      commission: 0,
      gross: round2(total + fee),
      paidOnline: 0,
      paidCash: 0,
      ...holdBuckets(hold),
      depositSurplusLiability: 0,
      // F2: a cancelled order has no unbucketed balance — the total
      // is not phantom "missing money"; the refund stays visible in
      // `refunded` + REFUND_WITH_UNKNOWN_PAID above.
      unbucketedBalance:
        o.status === 'cancelled' ? 0 : round2(Math.max(0, total - hold)),
      excessRefund: 0,
      paidKnown: false,
      exceptions,
      netSales: 0,
    };
  }
  if (dueInvalid && (o.paymentStatus === 'partially_paid' || o.paymentStatus === 'refunded'))
    exceptions.push('INVALID_AMOUNT_DUE_NOW');
  const partialConfirmed = trackedDepositState && dueNowTracked > 0;
  // المحصّل فعلًا (orderCollectedAmount هو القانوني، ونفس SQL
  // التقارير): جزئي قبل التسليم = العربون فقط، وcash_full قبل
  // التسليم = صفر (الكاش عند التسليم لسه ما اتحصّلش — كان هنا
  // يُحسب مدفوعًا بالإجمالي فيختلف عن SQL headline)، وأي لقطة
  // وضع دفع تُقيّد المحصّل بـamountDueNow. بلا لقطة: المستلم
  // الأصلي كما كان. Tracked deposit (incl. snapshot=null / online_full
  // / cash_full with a tracked due) caps at the deposit — the balance
  // is hold/unbucketed, never paid. Sanitized inputs only, so a
  // corrupt due/balance/total cannot be coerced inside the helper.
  const collectedCap = partialConfirmed
    ? Math.min(grossReceived, dueNowTracked)
    : o.paymentModeSnapshot != null
      ? orderCollectedAmount({
          ...o,
          total,
          amountDueNow: dueNowTracked,
          balanceDue: balP.state === 'valid' ? balP.value : 0,
        })
      : grossReceived;
  const paid =
    o.paymentStatus === 'paid' ||
    o.paymentStatus === 'partially_paid' ||
    o.paymentStatus === 'refunded'
      ? Math.min(grossReceived, collectedCap)
      : cod && o.status === 'delivered'
        ? total
        : 0;
  const supplied = sold ? subtotal : 0;
  // Amendment 4 + F5: tracked deposit above a shrunken/zero total is
  // a liability owed to the customer. A refund returns the surplus
  // first, then the sales portion; refund beyond both is
  // excessRefund + exception, and netSales floors at 0. All inputs
  // are strict-parsed above, so no NaN/Infinity can appear here.
  const surplusGross = partialConfirmed
    ? round2(Math.max(0, dueNowTracked - total))
    : 0;
  const refundToSurplus = Math.min(refunded, surplusGross);
  const depositSurplusLiability = round2(surplusGross - refundToSurplus);
  const salesPaid = Math.min(paid, total);
  const netSalesRaw = round2(salesPaid - (refunded - refundToSurplus));
  const excessRefund = partialConfirmed
    ? round2(Math.max(0, -netSalesRaw))
    : 0;
  if (excessRefund > 0) exceptions.push('REFUND_EXCEEDS_PAID');
  const netSales = partialConfirmed
    ? round2(Math.max(0, netSalesRaw))
    : round2(paid - refunded);
  // Amendment 3b: in tracked scope balanceDue is evidence, not
  // truth. Corrupt/stale values surface as exceptions +
  // unbucketedBalance; nothing is invented (a zero balanceDue may be
  // a waiver) and nothing silently disappears.
  let trackedHold: number | null = null;
  let unbucketedBalance = 0;
  if (
    partialConfirmed &&
    o.status !== 'cancelled' &&
    o.paymentStatus !== 'refunded'
  ) {
    const remainder = round2(Math.max(0, total - salesPaid));
    if (balP.state === 'absent') {
      trackedHold = remainder;
    } else if (balP.state === 'invalid') {
      exceptions.push('INVALID_BALANCE_DUE');
      trackedHold = 0;
    } else if (balP.value === 0 && remainder > 0) {
      exceptions.push('BALANCE_DUE_ZERO_CONTRADICTION');
      trackedHold = 0;
    } else if (balP.value > remainder) {
      exceptions.push('BALANCE_DUE_EXCEEDS_REMAINDER');
      trackedHold = remainder;
    } else {
      trackedHold = balP.value;
      if (trackedHold < remainder)
        exceptions.push('PARTIAL_SUM_MISMATCH_STALE_BALANCE');
    }
    unbucketedBalance = round2(
      Math.max(0, total - salesPaid - trackedHold),
    );
    // F6: the whole deposit was refunded while the order lives and
    // a balance is still shown due — flag the contradiction; the
    // hold itself stays visible, not silently dropped.
    if (paid > 0 && refunded >= paid && trackedHold > 0)
      exceptions.push('DEPOSIT_REFUNDED_BALANCE_STILL_DUE');
  }
  const legacySplitBalance =
    split &&
    (o.status !== 'delivered' ||
      (o.paymentModeSnapshot === 'split_online' &&
        !o.balancePaidAt &&
        o.paymentStatus !== 'paid')) &&
    (o.paymentStatus === 'paid' ||
      o.paymentStatus === 'partially_paid' ||
      o.paymentStatus === 'refunded')
      ? Math.min(
          Math.max(0, round2(total - paid)),
          balP.state === 'absent'
            ? Math.max(0, round2(total - paid))
            : balP.state === 'valid'
              ? balP.value
              : 0,
        )
      : 0;
  if (
    trackedHold == null &&
    balP.state === 'invalid' &&
    split &&
    o.status !== 'cancelled' &&
    o.paymentStatus !== 'refunded' &&
    (o.paymentStatus === 'paid' || o.paymentStatus === 'partially_paid')
  )
    exceptions.push('INVALID_BALANCE_DUE');
  const splitBalance = trackedHold ?? legacySplitBalance;
  const hold =
    o.status === 'cancelled'
      ? 0
      : trackedHold != null
        ? trackedHold
        : splitBalance > 0
          ? splitBalance
          : o.paymentStatus === 'receipt_submitted' ||
              o.paymentStatus === 'awaiting_payment_confirmation'
            ? total
            : cod && o.status !== 'delivered'
              ? total
              : 0;
  // تقسيمة الطلبات: الكاش أونلاين/كاش حسب طريقة الدفع (COD = كاش).
  // جزئي مسلَّم: العربون أونلاين والباقي حسب وسيلته (كاش/أونلاين).
  const splitDeposit = split ? Math.min(paid, dueNowTracked) : 0;
  const paidOnline = split
    ? o.status === 'delivered' &&
      o.paymentModeSnapshot === 'split_online' &&
      (!!o.balancePaidAt || o.paymentStatus === 'paid')
      ? paid
      : splitDeposit
    : paid > 0 && !cod
      ? paid
      : 0;
  const paidCash = split
    ? round2(paid - paidOnline)
    : paid > 0 && cod
      ? paid
      : 0;
  // Amendment 1 (tracked scope): holdOnline is proven only by
  // split_online, holdCash only by split_cash; any other snapshot
  // (null / online_full / cash_full) lands in holdUnknownMethod.
  // Legacy hold paths keep their existing online/cash split.
  const buckets =
    trackedHold != null
      ? holdBuckets(hold)
      : {
          holdOnline:
            splitBalance > 0
              ? o.paymentModeSnapshot === 'split_online'
                ? hold
                : 0
              : split && hold > 0
                ? o.paymentModeSnapshot === 'split_online'
                  ? hold
                  : Math.min(hold, dueNowTracked)
                : hold > 0 && !cod
                  ? hold
                  : 0,
          holdCash: 0,
          holdUnknownMethod: 0,
        };
  if (trackedHold == null)
    buckets.holdCash =
      split && hold > 0
        ? round2(hold - buckets.holdOnline)
        : hold > 0 && cod
          ? hold
          : 0;
  // قرار منتج 2 (Subs F2): عمولة الدفع عند الاستلام تستحق عند
  // التسليم لا عند الإنشاء — طلب COD ملغي لا عمولة عليه، والمسلَّم
  // عمولته كالمدفوع أونلاين تمامًا (نفس النسبة وعلى الإجمالي).
  // audit-decisions-6 (قاعدة أحمد: العمولة تتراكم مع كل دفعة
  // محصّلة): أساس العمولة هو المحصّل الصافي (paid − refunded) مش
  // الإجمالي — طلب مباع لسه ما اتدفعش (paid=0) عمولته صفر،
  // والمدفوع كاملًا عمولته زي قبل بالظبط (paid=total). In tracked
  // scope the base is netSales, so a deposit surplus still owed to
  // the customer never accrues commission.
  const collected = partialConfirmed
    ? Math.max(0, netSalesRaw)
    : Math.max(0, round2(paid - refunded));
  const commission =
    sold &&
    o.commissionAccrues &&
    (!cod ? isDirectPaymentMethod(o.paymentMethod) : o.status === 'delivered')
      ? commissionOf(collected, Number(o.commissionRate || 0))
      : 0;
  return {
    paid,
    supplied,
    hold,
    refunded,
    commission,
    gross: round2(total + fee),
    paidOnline,
    paidCash,
    holdOnline: buckets.holdOnline,
    holdCash: buckets.holdCash,
    holdUnknownMethod: buckets.holdUnknownMethod,
    depositSurplusLiability,
    unbucketedBalance,
    excessRefund,
    paidKnown: true,
    exceptions,
    netSales,
  };
}

/** أرقام المال لسطر حجز واحد.
 *  - paid: paymentStatus 'paid' يعطي paidAmount إن وُجد (دفعات
 *    الحجز المرحلية) وإلا totalPrice؛ و'partially_paid' يعطي
 *    paidAmount. إعلان العميل عن التحويل وحده لا يُحتسب مدفوعًا
 *    (mark-paid يترك paymentStatus 'receipt_submitted' — انظر R35).
 *  - supplied: totalPrice عندما وصل الحجز إلى حالة مباعة.
 *  - hold: الباقي المنتظر (totalPrice − paidAmount) أثناء
 *    partially_paid (عربون قاعة اتأكد والباقي لسه — والطاولة
 *    جزئي بالتصميم) أو receipt_submitted /
 *    awaiting_payment_confirmation؛ الملغي صفر.
 *    قرار أحمد 2026-12-08: الملعب والكشف دفع كامل بس، فـ
 *    partially_paid مينفعش يطلع منهم أصلًا — السطر ده للقاعات
 *    والطاولات بس.
 *  - commission: صفر لكل الحجوزات ما عدا تأجير السيارات (أحمد
 *  2026-12-09 — باشتراك وعمولة): عمولته من لقطة الحجز (النسبة
 *  الفعالة + هل تستحق)، بنفس قاعدة الطلبات — أونلاين عند البيع،
 *  وكاش عند الإتمام ('completed') — وعلى المحصّل الصافي
 *  (paid − refunded) مش الإجمالي (audit-decisions-6). باقي الحجوزات اشتراك فقط. */
export interface BookingMoneyInput {
  status: string;
  paymentStatus: string;
  totalPrice: number;
  paidAmount: number;
  approvedRefundAmount: number;
  /** سياسة دفع التاجر — تقسيمة المدفوع/المعلّق حسب طريقة التحصيل
   *  (Ahmed 2026-12-08 20:26/20:29/20:30). اختياري: غيابه = سلوك
   *  قديم (كل المدفوع أونلاين). */
  paymentMethod?: string | null;
  /** طريقة تحصيل الباقي: 'cash_on_delivery' = كاش عند الحضور،
   *  'online' = أونلاين عند الحضور، null = كامل أونلاين/قديم. */
  balanceMethod?: string | null;
  /** المبالغ المتتبعة وقت الكتابة (من stageConfirmedReceipt /
   *  confirmCashBooking) — مصدر التقسيمة الأول. */
  paidOnlineAmount?: number | null;
  paidCashAmount?: number | null;
  /** Wallet-extra P2-4: refund-wallet portion of paidAmount —
   *  vendor-held money, counted with online (never cash). */
  walletCreditApplied?: number | null;
  /** طريقة تحصيل الباقي الفعلية بعد دفعه (للمدفوع الكامل). */
  balancePaidMethod?: string | null;
  /** العربون الفعلي للحجز (لقطة التاجر أو عربون مورد القاعة) —
   *  لتقسيم المعلّق قبل دفع العربون: العربون أونلاين والباقي كاش. */
  depositAmount?: number | null;
  /** لقطة شروط عمولة التاجر وقت الحجز (أحمد 2026-12-09 — تأجير
   *  السيارات باشتراك وعمولة): النسبة الفعالة + هل تستحق. غيابهما
   *  = 0/لا تستحق (سلوك قديم: كل الحجوزات بلا عمولة). */
  commissionRate?: number | null;
  commissionAccrues?: boolean | null;
}

// مال سطر حجز واحد: مدفوع/مورّد/معلّق/مسترد — الحجوزات اشتراك فقط
// بلا عمولة، ما عدا تأجير السيارات (أحمد 2026-12-09 — باشتراك وعمولة).
// نفس تصحيح المرتجع السالب: paid هو المال المستلم فعلًا (paidAmount)
// حتى للحجز المسترد — المرتجع يُخصم مرة واحدة عبر refunded.
export function bookingMoney(b: BookingMoneyInput): LineMoney {
  const total = round2(b.totalPrice);
  const paidSoFar = Math.max(0, round2(b.paidAmount));
  const refunded = Math.max(0, round2(b.approvedRefundAmount));
  const sold = isSoldBookingStatus(b.status);
  // إيصال الباقي المقدَّم (receipt_submitted/awaiting) لا يصفّر
  // العربون المحصّل فعلًا: paid يبقى paidAmount حتى يُؤكَّد الباقي
  // (كان يصفر فيختفي العربون من المدفوع والمستحقات معًا).
  const paid =
    b.paymentStatus === 'paid' || b.paymentStatus === 'refunded'
      ? paidSoFar > 0
        ? paidSoFar
        : total
      : b.paymentStatus === 'partially_paid' ||
          b.paymentStatus === 'receipt_submitted' ||
          b.paymentStatus === 'awaiting_payment_confirmation'
        ? paidSoFar
        : 0;
  const supplied = sold ? total : 0;
  // المعلّق = الباقي المنتظر (الإجمالي − المدفوع): للحجز الجزئي
  // (عربون قاعة اتأكد والباقي لسه) وللإيصال المقدَّم/بانتظار التأكيد.
  // الملغي/no-show صفر. اسم الاختبار «holds the rest» هو السلوك
  // المقصود — القيمة كانت صفر غلط (2026-12-08).
  const hold =
    b.status === 'cancelled' || b.status === 'no_show'
      ? 0
      : b.paymentStatus === 'partially_paid' ||
          b.paymentStatus === 'receipt_submitted' ||
          b.paymentStatus === 'awaiting_payment_confirmation' ||
          b.paymentStatus === 'pending_cod'
        ? // Overpaid legacy row (paidAmount > total): hold is 0, never negative.
          Math.max(0, round2(total - paidSoFar))
        : 0;
  // تقسيمة المدفوع/المعلّق حسب طريقة التحصيل: المصدر الأول
  // المبالغ المتتبعة وقت الكتابة (paidOnlineAmount/paidCashAmount)
  // — مجموعها يساوي paid دايمًا. البديل لصفوف قديمة بلا تتبع:
  // طريقة الدفع (كاش = كاش، غيره = أونلاين).
  const trackedOnline = round2(b.paidOnlineAmount ?? 0);
  const trackedCash = round2(b.paidCashAmount ?? 0);
  const cod = isCodPaymentMethod(b.paymentMethod);
  let paidOnline: number;
  let paidCash: number;
  const walletPaid = Math.min(
    paid,
    Math.max(0, round2(b.walletCreditApplied ?? 0)),
  );
  if (trackedOnline + trackedCash + walletPaid > 0) {
    paidOnline = Math.min(paid, Math.max(0, trackedOnline) + walletPaid);
    paidCash = round2(paid - paidOnline);
  } else if (cod) {
    paidOnline = 0;
    paidCash = paid;
  } else {
    paidOnline = paid;
    paidCash = 0;
  }
  // المعلّق: كله-كاش (pending_cod) → كاش كله. باقي كاش: لو العربون
  // لسه مدفعش، الجزء الأونلاين من المعلّق هو العربون بس والباقي
  // كاش؛ ولو العربون اتدفع (partially_paid) فالمعلّق كله باقي
  // كاش. غيره (عربون/باقي أونلاين، إيصال بانتظار التأكيد) أونلاين.
  let holdOnline: number;
  let holdCash: number;
  if (cod) {
    holdOnline = 0;
    holdCash = hold;
  } else if (b.balanceMethod === 'cash_on_delivery') {
    const depDue =
      b.paymentStatus === 'partially_paid'
        ? 0
        : Math.max(0, round2(b.depositAmount ?? 0));
    holdOnline = Math.min(depDue, hold);
    holdCash = round2(hold - holdOnline);
  } else {
    holdOnline = hold;
    holdCash = 0;
  }
  // قرار منتج 2 (Subs F2) مطبق على الحجوزات زي الطلبات (أحمد
  // 2026-12-09 — تأجير السيارات باشتراك وعمولة): عمولة الكاش
  // تستحق عند الإتمام ('completed') لا عند الإنشاء — حجز كاش
  // ملغي/لسه متنفذش لا عمولة عليه؛ والأونلاين عمولته كالطلبات
  // الأونلاين (مباع + طريقة مباشرة). باقي الحجوزات (ملاعب/
  // قاعات/دروس/...) اشتراك فقط بلا عمولة — لقطتها 0/لا تستحق.
  // audit-decisions-6 (قاعدة أحمد: العمولة تتراكم مع كل دفعة
  // محصّلة): أساس العمولة هو المحصّل الصافي مش الإجمالي — حجز
  // مؤكد بعربون بس (partially_paid) عمولته على العربون المحصّل
  // بس، والمدفوع كاملًا عمولته زي قبل بالظبط. الأساس هو
  // paidAmount المتتبع (لا `paid` أعلاه: أثناء انتظار تأكيد إيصال
  // الباقي — receipt_submitted — يرجع `paid` صفرًا رغم أن العربون
  // محصّل فعلًا، فالعمولة على العربون كانت ستختفي وتعود؛ أما
  // paidAmount فيبقى العربون حتى يُؤكَّد الباقي). صف قديم بلا
  // تتبع (paidAmount=0) وحالته paid/refunded يعود للإجمالي كما
  // يفعل `paid`. ناقص المسترد: عمولة الجزء المرتجع لا تستحق.
  const paidForCommission =
    paidSoFar > 0
      ? paidSoFar
      : b.paymentStatus === 'paid' || b.paymentStatus === 'refunded'
        ? total
        : 0;
  const collected = Math.max(0, round2(paidForCommission - refunded));
  const commission =
    sold &&
    (b.commissionAccrues ?? false) &&
    (!cod ? isDirectPaymentMethod(b.paymentMethod) : b.status === 'completed')
      ? commissionOf(collected, Number(b.commissionRate || 0))
      : 0;
  return {
    paid,
    supplied,
    hold,
    refunded,
    commission,
    gross: total,
    paidOnline,
    paidCash,
    holdOnline,
    holdCash,
    netSales: round2(paid - refunded),
  };
}

/** إجماليات التقرير من السطور + مبالغ الاشتراكات والإعلانات والتكاليف.
 *  صيغة الربح: commission + subscription + adRevenue − costs
 *  − employeeCommission. «المدفوع» مال التاجر (العميل دفعه للتاجر)
 *  فلا يدخل إيراد المنصة أصلًا — كان يُحسب إيرادًا فيتضخم الربح
 *  بمال التجار. والمسترد مال تاجر راجع للعميل فلا يُطرح؛ أثره
 *  في عمولة السطر (على المحصّل الصافي). عمولة الموظفين (إحالة —
 *  Ahmed 2026-12-08 19:01) هي المصروف الوحيد للعمولات: المتراكمة
 *  في الفترة على طلبات/حجوزات التجار اللي جابهم الموظف (تُحسب من
 *  computeEmployeeCommission في تقرير العمولات وتُمرَّر هنا)،
 *  وتُطرح في الربح. */
export interface FinanceTotalsInput {
  lines: LineMoney[];
  subscription: number;
  adRevenue: number;
  costs: number;
  /** عمولات مسددة للمالك في الفترة — رقم إخباري فقط، لا يدخل في
   *  معادلة الربح (المعادلة تحسب العمولة المتراكمة لا المسددة).
   *  (مقارنة الفترات، شريحة 2 من 8، 2026-12-08 — من ملحق العقد:
   *  فصل العمولة المسددة عن الاشتراك.) */
  commissionSettled?: number;
  /** عمولة الموظفين (إحالة) المتراكمة في الفترة — مصروف يُطرح في
   *  الربح (الوحيدة من العمولات التي تُطرح؛ عمولة التجار دخل). */
  employeeCommission?: number;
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
  /** عمولات مسددة للمالك في الفترة (إخباري — خارج معادلة الربح). */
  commissionSettled: number;
  /** عمولة الموظفين (إحالة) المتراكمة في الفترة — مصروف في الربح. */
  employeeCommission: number;
  subscription: number;
  adRevenue: number;
  /** إيراد المنصة = عمولة + اشتراك + إعلانات فقط (بلا مال التاجر). */
  platformRevenue: number;
  costs: number;
  profit: number;
  profitFormula: string;
  /** تقسيمة المدفوع/المعلّق حسب طريقة التحصيل (Ahmed 2026-12-08
   *  20:26/20:29/20:30) — بتتصالح: paid = paidOnline + paidCash،
   *  hold = holdOnline + holdCash. سطور قديمة بلا تقسيمة بتتجمّع
   *  بـ ?? 0 (كلها أونلاين أصلًا في bookingMoney/orderMoney). */
  paidOnline: number;
  paidCash: number;
  holdOnline: number;
  holdCash: number;
  /** Tracked-deposit hold with no proven balance method (additive):
   *  hold = holdOnline + holdCash + holdUnknownMethod. */
  holdUnknownMethod: number;
  /** Tracked deposit above the total, still owed to customers
   *  (additive; destination is Ahmed/Hassan's open decision). */
  depositSurplusLiability: number;
  /** Tracked-scope money with no bucket (additive, shown not hidden). */
  unbucketedBalance: number;
  /** Refund above tracked paid (additive). */
  excessRefund: number;
  /** Lines whose paid amount is genuinely unknown (corrupt due). */
  paidUnknownCount: number;
  /** Total OrderMoney exception flags across lines. */
  moneyExceptionCount: number;
}

export const PROFIT_FORMULA =
  'commission + subscription + adRevenue - costs - employeeCommission';

// إجماليات الفترة: إيراد المنصة (عمولة + اشتراك + إعلانات) − تكاليف
// − عمولة موظفين = الربح. المدفوع/المسترد أموال تجار — عرض وتصالح
// فقط، لا إيراد ولا مصروف منصة.
export function computeTotals(
  input: FinanceTotalsInput & { buckets: FinanceBucket[] },
): FinanceTotals {
  // جمع exact بالقروش (ultimate-money): مجموع آلاف السطور لا ينزلق.
  const sum = (pick: (l: LineMoney) => number) =>
    sumMoney(input.lines.map(pick));
  const soldCount = input.buckets.filter((b) => b === 'sold').length;
  const pendingCount = input.buckets.filter((b) => b === 'pending').length;
  const refundedCount = input.buckets.filter((b) => b === 'refunded').length;
  const paid = sum((l) => l.paid);
  const subscription = round2(input.subscription);
  const adRevenue = round2(input.adRevenue);
  const commission = sum((l) => l.commission);
  const commissionSettled = round2(input.commissionSettled ?? 0);
  const refunded = sum((l) => l.refunded);
  const costs = round2(input.costs);
  const employeeCommission = round2(input.employeeCommission ?? 0);
  return {
    count: input.lines.length,
    soldCount,
    pendingCount,
    refundedCount,
    paid,
    supplied: sum((l) => l.supplied),
    hold: sum((l) => l.hold),
    refunded,
    gross: sum((l) => l.gross),
    netSales: sum((l) => l.netSales),
    commission,
    commissionSettled,
    employeeCommission,
    subscription,
    adRevenue,
    platformRevenue: sumMoney([commission, subscription, adRevenue]),
    costs,
    profit: subMoney(
      sumMoney([commission, subscription, adRevenue]),
      sumMoney([costs, employeeCommission]),
    ),
    profitFormula: PROFIT_FORMULA,
    paidOnline: sum((l) => l.paidOnline ?? 0),
    paidCash: sum((l) => l.paidCash ?? 0),
    holdOnline: sum((l) => l.holdOnline ?? 0),
    holdCash: sum((l) => l.holdCash ?? 0),
    holdUnknownMethod: sum((l) => l.holdUnknownMethod ?? 0),
    depositSurplusLiability: sum((l) => l.depositSurplusLiability ?? 0),
    unbucketedBalance: sum((l) => l.unbucketedBalance ?? 0),
    excessRefund: sum((l) => l.excessRefund ?? 0),
    paidUnknownCount: input.lines.filter((l) => l.paidKnown === false)
      .length,
    moneyExceptionCount: input.lines.reduce(
      (s, l) => s + (l.exceptions?.length ?? 0),
      0,
    ),
  };
}

/** أجزاء الدفع لحجز واحد — لعمولة الموظف المتراكمة مع كل دفعة
 *  (Ahmed 2026-12-08 20:31): العمولة بتنزل على قد اللي اتدفع
 *  فعلًا، وكل دفعة بتاخد عمولتها وقتها. الحجز بيتفكك لجزأين:
 *  - الجزء الأول (العربون/الدفعة الأونلاين الأولى): المبلغ
 *    الأونلاين المتتبع، بتاريخ paidAt (أول تأكيد دفع).
 *  - الباقي: المبلغ المتبقي (paidAmount − الجزء الأول)، بتاريخ
 *    balancePaidAt إن وُجد (دفع الباقي عند الحضور)، وإلا paidAt.
 *  حجز مدفوع كاملًا دفعة واحدة → جزء واحد بالإجمالي. حجز بلا
 *  دفعات → ولا جزء. معدل ثابت ⇒ مجموع عمولة الجزأين = عمولة
 *  الإجمالي. الصفوف القديمة بلا تتبع: الجزء الأول = paidAmount
 *  كاملًا بتاريخ paidAt (سلوك فرع الإحالة الأصلي). */
export interface BookingPaymentPart {
  amount: number;
  at: Date | null;
}
export function bookingPaymentParts(b: {
  paidAmount?: number | null;
  paidOnlineAmount?: number | null;
  paidCashAmount?: number | null;
  walletCreditApplied?: number | null;
  paidAt?: Date | null;
  balancePaidAt?: Date | null;
}): BookingPaymentPart[] {
  const totalPaid = round2(b.paidAmount ?? 0);
  if (totalPaid <= 0) return [];
  const online = Math.min(
    totalPaid,
    Math.max(0, round2(b.paidOnlineAmount ?? 0)) +
      Math.max(0, round2(b.walletCreditApplied ?? 0)),
  );
  const cash = round2(b.paidCashAmount ?? 0);
  if (online + cash <= 0) {
    // صف قديم بلا تتبع: دفعة واحدة بالإجمالي المدفوع.
    return [{ amount: totalPaid, at: b.paidAt ?? null }];
  }
  const parts: BookingPaymentPart[] = [];
  if (online > 0) parts.push({ amount: online, at: b.paidAt ?? null });
  // الباقي (كاش عند الحضور أو أونلاين عند الحضور): بتاريخ دفعه
  // الفعلي balancePaidAt؛ وكله-كاش دفعة واحدة بيوصل هنا برضه
  // (online = 0 فالباقي = الإجمالي).
  const rest = subMoney(totalPaid, online);
  if (rest > 0) {
    parts.push({ amount: rest, at: b.balancePaidAt ?? b.paidAt ?? null });
  }
  return parts;
}

/** Phase4 money — توزيع إجمالي طلب مدفوع على أصنافه بقروش صحيحة
 *  (largest remainder بعقلانية exact، بلا float): مجموع الموزَّع =
 *  min(إجمالي الطلب، مجموع الأصناف) بالقرش دائمًا، فجدول
 *  byProduct يتصالح مع سطر الطلب حتى مع كوبون يقلّل الإجمالي عن
 *  مجموع الأصناف أو إجمالي قديم شامل رسم توصيل يفوقه. التوزيع
 *  السابق بـ float (netFactor × item × 100) كان ممكنًا أن يترك
 *  باقيًا لا يوزَّع كله أو يختلف قرشًا عن الإجمالي. */
export function allocateProductAmounts(
  itemTotals: number[],
  orderTotal: number,
): number[] {
  const itemsP = itemTotals.map((t) => {
    const p = toPiasters(t);
    return p > 0n ? p : 0n;
  });
  const sumP = itemsP.reduce((a, b) => a + b, 0n);
  if (sumP <= 0n) return itemsP.map(() => 0);
  const totalP = toPiasters(orderTotal);
  const targetP = totalP < 0n ? 0n : totalP > sumP ? sumP : totalP;
  const floors = itemsP.map((p) => (targetP * p) / sumP);
  const remainders = itemsP.map((p, i) => ({ i, rem: (targetP * p) % sumP }));
  let leftover = targetP - floors.reduce((a, b) => a + b, 0n);
  remainders.sort((a, b) =>
    a.rem === b.rem ? a.i - b.i : a.rem > b.rem ? -1 : 1,
  );
  const allocated = [...floors];
  for (const { i } of remainders) {
    if (leftover <= 0n) break;
    allocated[i] += 1n;
    leftover -= 1n;
  }
  return allocated.map((p) => fromPiasters(p));
}

/** Money-adversarial-4 P2-6: was this order EVER sold (commission
 *  actually accrued)? A cancelled/refunded order that never
 *  reached a sold status accrued no commission, so a cross-period
 *  reversal for it invents negative commission. Status history
 *  is the truth when present; legacy rows without history fall
 *  back to a confirmed receipt (confirmation is what moves an
 *  order to confirmed). */
export function orderEverSold(
  o: {
    status?: string | null;
    receiptConfirmedAt?: Date | string | null;
    receiptStatus?: string | null;
  },
  historyStatuses?: string[] | null,
): boolean {
  if (isSoldOrderStatus(o.status)) return true;
  if (historyStatuses && historyStatuses.length)
    return historyStatuses.some((st) => isSoldOrderStatus(st));
  return !!o.receiptConfirmedAt || o.receiptStatus === 'confirmed';
}

/** Booking twin: confirmed/completed is sold; a cancelled booking
 *  was sold only if its receipt was confirmed (deposit/balance
 *  confirmed money), never on a pending receipt. */
export function bookingEverSold(b: {
  status?: string | null;
  receiptConfirmedAt?: Date | string | null;
  receiptStatus?: string | null;
}): boolean {
  if (isSoldBookingStatus(b.status)) return true;
  return !!b.receiptConfirmedAt || b.receiptStatus === 'confirmed';
}
