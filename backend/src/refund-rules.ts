// Diarb Negm — refund rules engine (fix round 14, 2026-11-29, notes 7/15/18).
//
// Dependency-free on purpose: the jest unit suite (rootDir src, ts-jest
// CJS) cannot import @nestjs/typeorm v11 (ESM-only), so anything the unit
// tests must cover lives here with NO imports at all. CommerceService
// imports these helpers; the HTTP behaviour is covered by test-e2e.py.
//
// Rules — all server-enforced, decided by Ahmed:
// - Bookings, GENERAL (doctor / table / hall / service / lesson):
//   cancel MORE than 24h before the appointment = FULL refund;
//   24h or less = NO refund at all (note 7 decision, 20:21:
//   «لا استرداد اقل من 24 ساعة» — the partial-refund proposal was
//   rejected; it is full or nothing).
// - FIELDS (ملاعب) only (note 15, 20:37 — three bands):
//   >48h = 100%; >24h and <=48h = 50%; <=24h = 0.
//   Boundaries are strict on the upper side: exactly 48h is NOT "more
//   than 48h", so it falls in the 50% band; exactly 24h is NOT "more
//   than 24h", so it is 0. («قبل أكتر من» means strictly more.)
// - Product orders: FULL refund while the order is still being
//   prepared (before dispatch: awaiting / new / confirmed /
//   preparing). After dispatch or delivery: NO money refund, EXCEPT a
//   defective product, which is a REPLACEMENT (amount 0, no money
//   moves — the remedy is a new item, not cash).
//   The refundable amount is what the customer actually PAID ONLINE
//   (order total) PLUS the delivery fee ONLY when the fee was part of
//   that online payment. Since fix round 14 (note 31) the delivery fee
//   is CASH on delivery — never inside the online total — so for
//   new-shape orders the fee is simply never paid and there is nothing
//   to refund of it; for legacy orders (total = subtotal + fee, e.g.
//   note 18's DN-MX22B4JM-BM0R: 327 = 312 + 15) the fee WAS paid
//   online and IS refunded. `deliveryFeePaidOnline` carries that
//   distinction (0 for new-shape orders).
// - Vendor-refused PAID order (note 8, wording corrected by Ahmed
//   20:22 to «الطلب الذي يرفضه صاحب النشاط»): FULL refund INCLUDING
//   the delivery fee (when it was paid online — see above), after
//   admin review/approval.
// - Nothing paid = nothing refundable (rule 'not_paid', amount 0).
// - A direct admin refund (POST /orders/:id/refund) is recorded with
//   rule 'admin_direct' — the amount is the admin's, not the engine's.
//
// Money is rounded to 2 decimals (EGP). Percentages are applied to the
// PAID amount: for bookings that is totalPrice (for a table booking the
// totalPrice IS the deposit); for orders the paid amount is the online
// order total (see the note above about the delivery fee).

export type RefundRuleKey =
  | 'booking_full_24h'
  | 'booking_none_24h'
  | 'field_full_48h'
  | 'field_half_48_24h'
  | 'field_none_24h'
  | 'order_preparing_full'
  | 'order_dispatched_none'
  | 'defective_replacement'
  | 'vendor_refused_full'
  | 'not_paid'
  | 'admin_direct';

export interface RefundComputation {
  /** Refundable amount in EGP (2 decimals). 0 = no money moves. */
  amount: number;
  rule: RefundRuleKey;
  ruleLabelAr: string;
  /** True when the amount includes the delivery fee. */
  deliveryFeeIncluded: boolean;
  /** For bookings: whole hours left until the appointment (null when
   *  there is no appointment, e.g. product orders). */
  hoursUntilAppointment: number | null;
}

export const REFUND_RULE_LABELS: Record<RefundRuleKey, string> = {
  booking_full_24h: 'الإلغاء قبل أكثر من 24 ساعة من الموعد — استرداد كامل',
  booking_none_24h: 'الإلغاء قبل 24 ساعة أو أقل من الموعد — لا يوجد استرداد',
  field_full_48h: 'إلغاء الملعب قبل أكثر من 48 ساعة — استرداد كامل (100%)',
  field_half_48_24h: 'إلغاء الملعب قبل 48 ساعة وأكثر من 24 ساعة — استرداد 50%',
  field_none_24h: 'إلغاء الملعب قبل 24 ساعة أو أقل — لا يوجد استرداد',
  order_preparing_full: 'الطلب ما زال قيد التجهيز (قبل الشحن) — استرداد كامل شامل رسوم التوصيل',
  order_dispatched_none: 'الطلب بعد الشحن/التوصيل — لا يوجد استرداد إلا للمنتج المعيوب (استبدال)',
  defective_replacement: 'منتج معيوب بعد الاستلام — استبدال بدون استرداد نقدي',
  vendor_refused_full: 'الطلب الذي يرفضه صاحب النشاط بعد دفع ثمنه يُسترد كامل مبلغه شاملًا رسوم التوصيل، وذلك بعد مراجعة الإدارة واعتماد طلب الاسترداد',
  not_paid: 'لم يتم دفع أي مبلغ — لا يوجد ما يُسترد',
  admin_direct: 'استرداد مباشر معتمد من الإدارة',
};

/** The published refund policy (what GET /refunds/policy returns and
 *  what the app shows before payment). The vendor-refused wording is
 *  Ahmed's corrected text (note 8): «صاحب النشاط», not «النشاط». */
export const REFUND_POLICY = [
  {
    scope: 'bookings_general',
    titleAr: 'الحجوزات (دكتور، طاولة، قاعة، خدمة)',
    ruleAr: 'الإلغاء قبل أكثر من 24 ساعة من الموعد = استرداد كامل؛ الإلغاء قبل 24 ساعة أو أقل = لا يوجد استرداد.',
  },
  {
    scope: 'bookings_field',
    titleAr: 'حجوزات الملاعب',
    ruleAr: 'الإلغاء قبل أكثر من 48 ساعة = استرداد كامل (100%)؛ قبل 48 ساعة وأكثر من 24 ساعة = استرداد 50%؛ قبل 24 ساعة أو أقل = لا يوجد استرداد.',
  },
  {
    scope: 'orders_preparing',
    titleAr: 'طلبات المنتجات — قبل الشحن',
    ruleAr: 'استرداد كامل شامل رسوم التوصيل طالما الطلب ما زال قيد التجهيز (قبل الشحن).',
  },
  {
    scope: 'orders_dispatched',
    titleAr: 'طلبات المنتجات — بعد الشحن/الاستلام',
    ruleAr: 'لا يوجد استرداد بعد الشحن أو الاستلام، إلا لو المنتج معيوب (استبدال).',
  },
  {
    scope: 'orders_vendor_refused',
    titleAr: 'رفض صاحب النشاط للطلب',
    ruleAr: 'الطلب الذي يرفضه صاحب النشاط بعد دفع ثمنه يُسترد كامل مبلغه شاملًا رسوم التوصيل، وذلك بعد مراجعة الإدارة واعتماد طلب الاسترداد.',
  },
  {
    scope: 'cash_payout',
    titleAr: 'الاسترداد النقدي',
    ruleAr: 'صاحب النشاط يسلّم المبلغ نقدًا للعميل ويرفق صورة (العميل وهو يستلم الفلوس أو إيصال الدفع)، ولا يكتمل الاسترداد إلا بعد موافقة الإدارة على الإثبات.',
  },
];

export function round2(n: number): number {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

/** Hours from `now` until the appointment. Null when the appointment
 *  cannot be parsed (caller treats it as 0 — no refund — never as full). */
export function hoursUntil(appointmentAt: string | Date | null | undefined, now: Date = new Date()): number | null {
  if (!appointmentAt) return null;
  const t = appointmentAt instanceof Date ? appointmentAt.getTime() : Date.parse(String(appointmentAt));
  if (Number.isNaN(t)) return null;
  return (t - now.getTime()) / 3600000;
}

export interface ComputeBookingRefundInput {
  /** Paid amount (booking totalPrice; for tables the deposit). */
  paidAmount: number;
  /** Resource type: 'field' gets the 48h/50% bands; anything else
   *  (doctor/table/hall/lesson/service) gets the general 24h rule. */
  resourceType?: string | null;
  appointmentAt: string | Date | null | undefined;
  now?: Date;
  /** R35 (D-18, hall deposit bands) — when a hall booking was paid in
   *  parts, the DEPOSIT portion refunds on the hall's displayed
   *  deposit bands (full before `fullBeforeHours`, half before
   *  `halfBeforeHours`, none after) while any BALANCE paid follows
   *  the general 24h rule. `depositAmount` is the deposit part of
   *  `paidAmount`. CommerceService fills these from the booking's
   *  `depositPaid` + `parseHallDepositBands(resource.depositRefundPolicy)`
   *  (bookingRefundComputation); without them a hall uses the general
   *  rule for the whole amount, as before. */
  depositAmount?: number;
  depositBands?: { fullBeforeHours: number; halfBeforeHours: number };
}

/** R35 (D-18) — read a hall's displayed deposit bands out of its
 *  `depositRefundPolicy` text («يُسترد كاملًا عند الإلغاء قبل 7 أيام،
 *  ويُسترد 50% عند الإلغاء قبل 3 أيام» → {168, 72}). The first
 *  «قبل N أيام» is the full-refund boundary, the second the half
 *  boundary. Anything unparseable (or a half boundary that is not
 *  below the full one) falls back to the seed's 7d/3d bands — the
 *  bands the hall page has always displayed. */
export function parseHallDepositBands(policy?: string | null): { fullBeforeHours: number; halfBeforeHours: number } {
  const fallback = { fullBeforeHours: 7 * 24, halfBeforeHours: 3 * 24 };
  if (!policy) return fallback;
  const days: number[] = [];
  const re = /قبل\s+(\d+)\s*أيام/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(policy)) !== null) days.push(Number(m[1]));
  if (days.length < 2) return fallback;
  const full = days[0] * 24;
  const half = days[1] * 24;
  if (!(full > 0 && half > 0 && half < full)) return fallback;
  return { fullBeforeHours: full, halfBeforeHours: half };
}

export function computeBookingRefund(input: ComputeBookingRefundInput): RefundComputation {  const paid = round2(input.paidAmount);
  const hours = hoursUntil(input.appointmentAt, input.now);
  const h = hours ?? 0;
  if (input.resourceType === 'field') {
    if (h > 48) {
      return { amount: paid, rule: 'field_full_48h', ruleLabelAr: REFUND_RULE_LABELS.field_full_48h, deliveryFeeIncluded: false, hoursUntilAppointment: hours };
    }
    if (h > 24) {
      return { amount: round2(paid * 0.5), rule: 'field_half_48_24h', ruleLabelAr: REFUND_RULE_LABELS.field_half_48_24h, deliveryFeeIncluded: false, hoursUntilAppointment: hours };
    }
    return { amount: 0, rule: 'field_none_24h', ruleLabelAr: REFUND_RULE_LABELS.field_none_24h, deliveryFeeIncluded: false, hoursUntilAppointment: hours };
  }
  if (input.resourceType === 'hall' && input.depositBands && (input.depositAmount ?? 0) > 0) {
    // D-18: deposit portion on the hall's displayed bands; the
    // balance (paid - deposit) on the general 24h rule.
    const dep = round2(Math.min(input.depositAmount!, paid));
    const bal = round2(paid - dep);
    const bands = input.depositBands;
    const depAmt = h > bands.fullBeforeHours ? dep
      : h > bands.halfBeforeHours ? round2(dep * 0.5) : 0;
    const balAmt = h > 24 ? bal : 0;
    const amt = round2(depAmt + balAmt);
    if (amt >= paid) {
      return { amount: amt, rule: 'booking_full_24h', ruleLabelAr: REFUND_RULE_LABELS.booking_full_24h, deliveryFeeIncluded: false, hoursUntilAppointment: hours };
    }
    if (amt <= 0) {
      return { amount: 0, rule: 'booking_none_24h', ruleLabelAr: REFUND_RULE_LABELS.booking_none_24h, deliveryFeeIncluded: false, hoursUntilAppointment: hours };
    }
    return { amount: amt, rule: 'field_half_48_24h', ruleLabelAr: 'استرداد جزئي وفق سياسة عربون القاعة', deliveryFeeIncluded: false, hoursUntilAppointment: hours };
  }
  if (h > 24) {
    return { amount: paid, rule: 'booking_full_24h', ruleLabelAr: REFUND_RULE_LABELS.booking_full_24h, deliveryFeeIncluded: false, hoursUntilAppointment: hours };
  }
  return { amount: 0, rule: 'booking_none_24h', ruleLabelAr: REFUND_RULE_LABELS.booking_none_24h, deliveryFeeIncluded: false, hoursUntilAppointment: hours };
}

export interface ComputeOrderRefundInput {
  /** True only when the order's paymentStatus is 'paid'. */
  paid: boolean;
  /** Paid ONLINE amount = order total (merchant money only since
   *  round 14 note 31; subtotal + fee for legacy orders). */
  paidAmount: number;
  /** Delivery fee that was part of the online payment (0 for
   *  new-shape orders — the fee is cash on delivery there; the
   *  legacy fee for pre-round-14 orders, where total included it). */
  deliveryFeePaidOnline?: number;
  /** Order status BEFORE the cancellation (awaiting_payment_confirmation
   *  | new | confirmed | preparing | on_way | delivered | cancelled). */
  orderStatus?: string | null;
  /** True when a delivery row already left the business (picked_up /
   *  on_way / delivered) — the dispatch signal when the status alone
   *  cannot tell (e.g. a refund request on an already-cancelled order). */
  dispatched?: boolean;
  /** Customer reports the delivered product is defective. */
  defective?: boolean;
  /** The business refused the paid order. */
  vendorRefused?: boolean;
}

const DISPATCHED_STATUSES = new Set(['on_way', 'delivered']);

export function computeOrderRefund(input: ComputeOrderRefundInput): RefundComputation {
  if (!input.paid) {
    return { amount: 0, rule: 'not_paid', ruleLabelAr: REFUND_RULE_LABELS.not_paid, deliveryFeeIncluded: false, hoursUntilAppointment: null };
  }
  const paid = round2(input.paidAmount);
  const feeOnline = round2(input.deliveryFeePaidOnline ?? 0);
  /** Full refund = online amount + any delivery fee paid online. */
  const full = round2(paid + feeOnline);
  const feeIncluded = feeOnline > 0;
  if (input.vendorRefused) {
    return { amount: full, rule: 'vendor_refused_full', ruleLabelAr: REFUND_RULE_LABELS.vendor_refused_full, deliveryFeeIncluded: feeIncluded, hoursUntilAppointment: null };
  }
  const dispatched = !!input.dispatched
    || (input.orderStatus ? DISPATCHED_STATUSES.has(input.orderStatus) : false);
  if (dispatched) {
    if (input.defective) {
      return { amount: 0, rule: 'defective_replacement', ruleLabelAr: REFUND_RULE_LABELS.defective_replacement, deliveryFeeIncluded: false, hoursUntilAppointment: null };
    }
    return { amount: 0, rule: 'order_dispatched_none', ruleLabelAr: REFUND_RULE_LABELS.order_dispatched_none, deliveryFeeIncluded: false, hoursUntilAppointment: null };
  }
  // Not dispatched (preparing, confirmed, new, awaiting) — or an
  // already-cancelled order whose history shows no dispatch: full.
  return { amount: full, rule: 'order_preparing_full', ruleLabelAr: REFUND_RULE_LABELS.order_preparing_full, deliveryFeeIncluded: feeIncluded, hoursUntilAppointment: null };
}
