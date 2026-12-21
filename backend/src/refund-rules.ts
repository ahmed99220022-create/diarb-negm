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
//   HALL EXCEPTION (R35-HALLS, D-18): the hall DEPOSIT portion follows
//   the hall's displayed depositRefundPolicy bands (>7d full, >3d 50%,
//   else 0); only any BALANCE paid follows this general 24h rule.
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
  | 'outings_full_48h'
  | 'outings_half_48_24h'
  | 'outings_none_24h'
  | 'hall_full_7d'
  | 'hall_deposit_half_3d'
  | 'hall_balance_only'
  | 'hall_none'
  | 'order_preparing_full'
  | 'order_dispatched_none'
  | 'defective_replacement'
  | 'vendor_refused_full'
  | 'partial_items_unavailable'
  | 'not_paid'
  | 'admin_direct'
  | 'emergency_vendor_full'
  | 'vendor_cancel_full';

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
  // أماكن الألعاب (2026-12-09): نفس نطاقات الملعب 48/24 — حجز بالساعة
  // يُلغى قبل الموعد بفترة كافية يرجع كاملًا، وقبلها بيوم يرجع نصه.
  outings_full_48h:
    'إلغاء مكان الألعاب قبل أكثر من 48 ساعة — استرداد كامل (100%)',
  outings_half_48_24h:
    'إلغاء مكان الألعاب قبل 48 ساعة وأكثر من 24 ساعة — استرداد 50%',
  outings_none_24h: 'إلغاء مكان الألعاب قبل 24 ساعة أو أقل — لا يوجد استرداد',
  // R35-HALLS (D-18): hall deposit bands — the DEPOSIT follows the
  // hall's displayed depositRefundPolicy (7d full / 3d 50% / after 0);
  // any BALANCE paid follows the general 24h rule. The four keys cover
  // every band combination of the two portions.
  hall_full_7d:
    'إلغاء القاعة قبل أكثر من 7 أيام — استرداد كامل للعربون وأي مبلغ مدفوع',
  hall_deposit_half_3d:
    'إلغاء القاعة قبل أكثر من 3 أيام — استرداد 50% من العربون + باقي المبلغ المدفوع كاملًا',
  hall_balance_only:
    'إلغاء القاعة قبل أكثر من 24 ساعة — لا يُسترد العربون، ويُسترد باقي المبلغ المدفوع كاملًا',
  hall_none: 'إلغاء القاعة قبل 24 ساعة أو أقل — لا يوجد استرداد',
  order_preparing_full:
    'الطلب ما زال قيد التجهيز (قبل الشحن) — استرداد كامل، شامل رسوم التوصيل إن كانت مدفوعة أونلاين فقط',
  order_dispatched_none:
    'الطلب بعد الشحن/التوصيل — لا يوجد استرداد إلا للمنتج المعيوب (استبدال)',
  defective_replacement: 'منتج معيوب بعد الاستلام — استبدال بدون استرداد نقدي',
  vendor_refused_full:
    'الطلب الذي يرفضه صاحب النشاط بعد دفع ثمنه يُسترد كامل مبلغه، شاملًا رسوم التوصيل إن كانت مدفوعة أونلاين فقط، وذلك بعد مراجعة الإدارة واعتماد طلب الاسترداد',
  partial_items_unavailable: 'أصناف غير متوفرة — استرداد جزئي لقيمتها',
  not_paid: 'لم يتم دفع أي مبلغ — لا يوجد ما يُسترد',
  admin_direct: 'استرداد مباشر معتمد من الإدارة',
  emergency_vendor_full: 'استرداد كامل — ظرف طارئ عند مقدم الخدمة',
  vendor_cancel_full:
    'ألغى النشاط الحجز — استرداد كامل للمدفوع مهما قرب الموعد',
};

/** The published refund policy (what GET /refunds/policy returns and
 *  what the app shows before payment). The vendor-refused wording is
 *  Ahmed's corrected text (note 8): «صاحب النشاط», not «النشاط». */
export const REFUND_POLICY = [
  {
    scope: 'bookings_general',
    titleAr: 'الحجوزات (دكتور، طاولة، قاعة، خدمة)',
    ruleAr:
      'الإلغاء قبل أكثر من 24 ساعة من الموعد = استرداد كامل؛ الإلغاء قبل 24 ساعة أو أقل = لا يوجد استرداد.',
  },
  {
    scope: 'bookings_field',
    titleAr: 'حجوزات الملاعب',
    ruleAr:
      'الإلغاء قبل أكثر من 48 ساعة = استرداد كامل (100%)؛ قبل 48 ساعة وأكثر من 24 ساعة = استرداد 50%؛ قبل 24 ساعة أو أقل = لا يوجد استرداد.',
  },
  {
    scope: 'bookings_outings',
    titleAr: 'حجوزات أماكن الألعاب',
    ruleAr:
      'الإلغاء قبل أكثر من 48 ساعة = استرداد كامل (100%)؛ قبل 48 ساعة وأكثر من 24 ساعة = استرداد 50%؛ قبل 24 ساعة أو أقل = لا يوجد استرداد.',
  },
  {
    // R35-HALLS (D-18): the hall deposit bands, worded to match the
    // seeded depositRefundPolicy text shown before payment.
    scope: 'bookings_hall',
    titleAr: 'حجوزات القاعات — العربون',
    ruleAr:
      'عربون حجز القاعة يُسترد كاملًا عند الإلغاء قبل 7 أيام، ويُسترد 50% عند الإلغاء قبل 3 أيام، ولا يُسترد عند الإلغاء بعد ذلك؛ وأي مبلغ آخر مدفوع من إجمالي الحجز يتبع قاعدة الـ24 ساعة (استرداد كامل قبل أكثر من 24 ساعة، ولا استرداد بعد ذلك).',
  },
  {
    scope: 'orders_preparing',
    titleAr: 'طلبات المنتجات — قبل الشحن',
    ruleAr:
      'استرداد كامل طالما الطلب ما زال قيد التجهيز (قبل الشحن) — شامل رسوم التوصيل إن كانت مدفوعة أونلاين فقط؛ رسوم التوصيل تُدفع كاش عند الاستلام ولا تُسترد.',
  },
  {
    scope: 'orders_dispatched',
    titleAr: 'طلبات المنتجات — بعد الشحن/الاستلام',
    ruleAr:
      'لا يوجد استرداد بعد الشحن أو الاستلام، إلا لو المنتج معيوب (استبدال).',
  },
  {
    scope: 'orders_vendor_refused',
    titleAr: 'رفض صاحب النشاط للطلب',
    ruleAr:
      'الطلب الذي يرفضه صاحب النشاط بعد دفع ثمنه يُسترد كامل مبلغه، شاملًا رسوم التوصيل إن كانت مدفوعة أونلاين فقط؛ المبلغ ينزل فورًا في محفظة العميل (دين على صاحب النشاط)، ويدفعها صاحب النشاط للعميل بنفس وسيلة الدفع الأصلية ويُرفق رقم الإيصال أو صورته، ويؤكد العميل الاستلام فيصفر الرصيد.',
  },
  {
    scope: 'cash_payout',
    titleAr: 'الاسترداد النقدي',
    ruleAr:
      'صاحب النشاط يسلّم المبلغ نقدًا للعميل ويرفق صورة (العميل وهو يستلم الفلوس أو إيصال الدفع)، ولا يكتمل الاسترداد إلا بعد موافقة الإدارة على الإثبات.',
  },
];

// التقريب العشري الموحّد (R2-D102) — نسخة واحدة في money.ts
// (نقي بلا استيرادات بدوره): النصف لأعلى بعيدًا عن الصفر كما
// في SQL، فلا يختلف مبلغ استرداد بقرش بين سطح وسطح.
export { round2 } from './money';
import { round2, commissionOf, percentOf } from './money';

/** Hours from `now` until the appointment. Null when the appointment
 *  cannot be parsed (caller treats it as 0 — no refund — never as full). */
// كم ساعة حتى موعد ما (سالب إن فات الموعد)؛ null بلا موعد.
export function hoursUntil(
  appointmentAt: string | Date | null | undefined,
  now: Date = new Date(),
): number | null {
  if (!appointmentAt) return null;
  const t =
    appointmentAt instanceof Date
      ? appointmentAt.getTime()
      : Date.parse(String(appointmentAt));
  if (Number.isNaN(t)) return null;
  return (t - now.getTime()) / 3600000;
}

/** F32-bookings — the appointment instant for a booking's Cairo wall
 *  time (date YYYY-MM-DD + startTime HH:MM). Booking times ARE Cairo
 *  wall time (the app pins TZ=Africa/Cairo in main.ts), but the naive
 *  ISO string `${date}T${startTime}:00` parses as UTC, so hoursUntil
 *  used to read 2h too long in winter (3h in summer) and flipped
 *  refunds across the 24h/48h bands: a booking truly 22h away read as
 *  24h+ and refunded in full when the rule says 0, and a field booking
 *  truly 47h away read as 49h and refunded 100% instead of 50%.
 *  This helper resolves the wall time in Africa/Cairo via Intl
 *  (DST-correct, independent of the process TZ) so the refund is
 *  priced by TRUE time-to-booking. Callers must pass its result —
 *  never the naive ISO string — into hoursUntil/computeBookingRefund. */
const CAIRO_FMT = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Africa/Cairo',
  hour12: false,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});
function cairoOffsetMs(t: number): number {
  const parts = CAIRO_FMT.formatToParts(new Date(t));
  const get = (type: string): number =>
    Number(parts.find((p) => p.type === type)?.value ?? 0);
  let hour = get('hour');
  if (hour === 24) hour = 0; // Intl midnight quirk with hour12:false
  const asUtc = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    hour,
    get('minute'),
    get('second'),
  );
  return asUtc - t;
}
export function cairoAppointmentInstant(date: string, startTime: string): Date {
  const [y, m, d] = String(date).split('-').map(Number);
  const [hh, mm] = String(startTime).split(':').map(Number);
  if (!y || !m || !d || Number.isNaN(hh) || Number.isNaN(mm))
    return new Date(NaN);
  const wallAsUtc = Date.UTC(y, m - 1, d, hh || 0, mm || 0);
  // Offset at the wall time, then re-check at the resolved instant
  // (DST transitions move the offset; two passes converge).
  let t = wallAsUtc - cairoOffsetMs(wallAsUtc);
  t = wallAsUtc - cairoOffsetMs(t);
  return new Date(t);
}

export interface ComputeBookingRefundInput {
  /** Paid amount (booking totalPrice; for tables the deposit). */
  paidAmount: number;
  /** Resource type: 'field' and 'outings' get the 48h/50% bands;
   *  anything else (doctor/table/hall/lesson/service) gets the
   *  general 24h rule. */
  resourceType?: string | null;
  appointmentAt: string | Date | null | undefined;
  now?: Date;
  /** R35-HALLS (D-18): hall staged-deposit split of the paid amount.
   *  When present (and resourceType is 'hall'), the DEPOSIT portion
   *  follows the 7d/3d bands and the BALANCE portion follows the
   *  general 24h rule. Absent (legacy rows) a hall falls back to the
   *  general 24h rule on the whole paid amount. */
  hallDeposit?: { depositPaid: number; balancePaid: number } | null;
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
  /** إلغاء من التاجر/فريقه/المالك (P0-4، 2026-12-21): العميل لم
   *  يخطئ فلا تسري نطاقات الوقت — استرداد كامل للمدفوع المؤكد
   *  مهما قرب الموعد (صالون يلغي حجز عروسة صباح يومها لا يحتفظ
   *  بالمبلغ). إلغاء العميل نفسه يفضل على النطاقات. */
  vendorCaused?: boolean;
}

/** R35 (S12/T-D3, D-08) — the owner-editable refund bands. Stored in
 *  app_config `refund_policy` ({bands}) and loaded by CommerceService;
 *  the defaults below are the spec/note-7+15 values (fields >48h 100%,
 *  24–48h 50%, ≤24h 0; everything else >24h 100%, ≤24h 0). The pure
 *  computation keeps working with no argument (unit tests, defaults). */
export interface RefundBands {
  fieldFullHours: number;
  fieldHalfHours: number;
  fieldHalfPercent: number;
  generalFullHours: number;
}
export const DEFAULT_REFUND_BANDS: RefundBands = {
  fieldFullHours: 48,
  fieldHalfHours: 24,
  fieldHalfPercent: 50,
  generalFullHours: 24,
};

/** R35 (D-18) — read a hall's displayed deposit bands out of its
 *  `depositRefundPolicy` text («يُسترد كاملًا عند الإلغاء قبل 7 أيام،
 *  ويُسترد 50% عند الإلغاء قبل 3 أيام» → {168, 72}). The first
 *  «قبل N أيام» is the full-refund boundary, the second the half
 *  boundary. Anything unparseable (or a half boundary that is not
 *  below the full one) falls back to the seed's 7d/3d bands — the
 *  bands the hall page has always displayed. */
// اقرأ نطاقي عربون القاعة من سياستها: استرداد كامل قبل X ساعة، ونصف قبل Y ساعة.
export function parseHallDepositBands(policy?: string | null): {
  fullBeforeHours: number;
  halfBeforeHours: number;
} {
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

// احسب استرداد حجز (ملعب/قاعة/طبيب...): كامل أو نصف أو صفر حسب المدة المتبقية وسياسة العربون.
export function computeBookingRefund(
  input: ComputeBookingRefundInput,
  bands: RefundBands = DEFAULT_REFUND_BANDS,
): RefundComputation {
  // Refunds only of amounts actually paid (priorities audit
  // 2026-12-15): a negative/NaN paid amount can never price a
  // negative refund (wallet debit by the back door), and the hall
  // deposit/balance split is clamped inside the paid amount so an
  // inconsistent depositPaid > paidAmount cannot refund more than
  // was collected.
  const paid = Math.max(0, round2(input.paidAmount));
  const hours = hoursUntil(input.appointmentAt, input.now);
  const h = hours ?? 0;
  if (input.vendorCaused && paid > 0) {
    return {
      amount: paid,
      rule: 'vendor_cancel_full',
      ruleLabelAr: REFUND_RULE_LABELS.vendor_cancel_full,
      deliveryFeeIncluded: false,
      hoursUntilAppointment: hours,
    };
  }
  if (input.resourceType === 'field' || input.resourceType === 'outings') {
    // أماكن الألعاب (2026-12-09): نفس نطاقات الملعب 48/24 — القواعد
    // بمفاتيح/تسميات خاصة بها (outings_*) عشان تظهر في التقارير.
    const prefix = input.resourceType === 'outings' ? 'outings' : 'field';
    const fullRule = `${prefix}_full_48h` as RefundRuleKey;
    const halfRule = `${prefix}_half_48_24h` as RefundRuleKey;
    const noneRule = `${prefix}_none_24h` as RefundRuleKey;
    if (h > bands.fieldFullHours) {
      return {
        amount: paid,
        rule: fullRule,
        ruleLabelAr: REFUND_RULE_LABELS[fullRule],
        deliveryFeeIncluded: false,
        hoursUntilAppointment: hours,
      };
    }
    if (h > bands.fieldHalfHours) {
      return {
        amount: commissionOf(paid, bands.fieldHalfPercent),
        rule: halfRule,
        ruleLabelAr: REFUND_RULE_LABELS[halfRule],
        deliveryFeeIncluded: false,
        hoursUntilAppointment: hours,
      };
    }
    return {
      amount: 0,
      rule: noneRule,
      ruleLabelAr: REFUND_RULE_LABELS[noneRule],
      deliveryFeeIncluded: false,
      hoursUntilAppointment: hours,
    };
  }
  if (
    (input.resourceType === 'hall' || input.resourceType === 'salon') &&
    (input.hallDeposit || (input.depositAmount ?? 0) > 0)
  ) {
    // R35-HALLS + R35-Booking (D-18): deposit portion on the hall's
    // displayed bands (from parseHallDepositBands when the caller
    // passes depositBands, else the seed 7d/3d defaults) and the
    // balance under the general rule (bands.generalFullHours,
    // owner-editable via the refund policy). Boundaries are strict on
    // the upper side, like the field bands: exactly 7d is NOT "more
    // than 7 days", so it falls in the 50% band; exactly 3d is 0.
    const dep = Math.min(
      paid,
      Math.max(
        0,
        round2(
          input.hallDeposit
            ? input.hallDeposit.depositPaid
            : Math.min(input.depositAmount ?? 0, paid),
        ),
      ),
    );
    const bal = Math.min(
      round2(paid - dep),
      Math.max(
        0,
        round2(input.hallDeposit ? input.hallDeposit.balancePaid : paid - dep),
      ),
    );
    const fullH = input.depositBands?.fullBeforeHours ?? 7 * 24;
    const halfH = input.depositBands?.halfBeforeHours ?? 3 * 24;
    const depRefund = h > fullH ? dep : h > halfH ? percentOf(dep, 50) : 0;
    const balRefund = h > bands.generalFullHours ? bal : 0;
    const amount = round2(depRefund + balRefund);
    const rule: RefundRuleKey =
      h > fullH
        ? 'hall_full_7d'
        : h > halfH
          ? 'hall_deposit_half_3d'
          : h > bands.generalFullHours
            ? 'hall_balance_only'
            : 'hall_none';
    return {
      amount,
      rule,
      ruleLabelAr: REFUND_RULE_LABELS[rule],
      deliveryFeeIncluded: false,
      hoursUntilAppointment: hours,
    };
  }
  if (h > bands.generalFullHours) {
    return {
      amount: paid,
      rule: 'booking_full_24h',
      ruleLabelAr: REFUND_RULE_LABELS.booking_full_24h,
      deliveryFeeIncluded: false,
      hoursUntilAppointment: hours,
    };
  }
  return {
    amount: 0,
    rule: 'booking_none_24h',
    ruleLabelAr: REFUND_RULE_LABELS.booking_none_24h,
    deliveryFeeIncluded: false,
    hoursUntilAppointment: hours,
  };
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

// احسب استرداد طلب منتجات: قيمة المنتجات + رسوم التوصيل إن شملتها القاعدة؛ صفر لطلب لم يُدفع.
export function computeOrderRefund(
  input: ComputeOrderRefundInput,
): RefundComputation {
  if (!input.paid) {
    return {
      amount: 0,
      rule: 'not_paid',
      ruleLabelAr: REFUND_RULE_LABELS.not_paid,
      deliveryFeeIncluded: false,
      hoursUntilAppointment: null,
    };
  }
  const paid = Math.max(0, round2(input.paidAmount));
  const feeOnline = Math.max(0, round2(input.deliveryFeePaidOnline ?? 0));
  /** Full refund = online amount + any delivery fee paid online. */
  const full = round2(paid + feeOnline);
  const feeIncluded = feeOnline > 0;
  if (input.vendorRefused) {
    return {
      amount: full,
      rule: 'vendor_refused_full',
      ruleLabelAr: REFUND_RULE_LABELS.vendor_refused_full,
      deliveryFeeIncluded: feeIncluded,
      hoursUntilAppointment: null,
    };
  }
  const dispatched =
    !!input.dispatched ||
    (input.orderStatus ? DISPATCHED_STATUSES.has(input.orderStatus) : false);
  if (dispatched) {
    if (input.defective) {
      return {
        amount: 0,
        rule: 'defective_replacement',
        ruleLabelAr: REFUND_RULE_LABELS.defective_replacement,
        deliveryFeeIncluded: false,
        hoursUntilAppointment: null,
      };
    }
    return {
      amount: 0,
      rule: 'order_dispatched_none',
      ruleLabelAr: REFUND_RULE_LABELS.order_dispatched_none,
      deliveryFeeIncluded: false,
      hoursUntilAppointment: null,
    };
  }
  // Not dispatched (preparing, confirmed, new, awaiting) — or an
  // already-cancelled order whose history shows no dispatch: full.
  return {
    amount: full,
    rule: 'order_preparing_full',
    ruleLabelAr: REFUND_RULE_LABELS.order_preparing_full,
    deliveryFeeIncluded: feeIncluded,
    hoursUntilAppointment: null,
  };
}

/** R3-D203 — هل مال الطلب محصّل فعلًا وقابل للاسترداد؟ المدفوع
 *  أونلاين ('paid')، أو COD مسلَّم: النقد اتحصّل عند الاستلام
 *  وpaymentStatus يبقى 'pending_cod' بالتصميم (لا انتقال لـ
 *  'paid') والعمولة تستحق عندها — فالاسترداد (جزئي/كلي، محفظة،
 *  عمولة على الصافي) يسري عليه كالأونلاين. COD غير مسلَّم لم
 *  يُحصَّل منه شيء: لا استرداد ولا عمولة قبل التحصيل. */
export function orderMoneyCollected(o: {
  status?: string | null;
  paymentStatus?: string | null;
}): boolean {
  // Split deposit confirmed = 'partially_paid': money IS collected.
  if (o.paymentStatus === 'paid' || o.paymentStatus === 'partially_paid')
    return true;
  return o.paymentStatus === 'pending_cod' && o.status === 'delivered';
}

/** Money-adversarial audit 2026-12-15 — المبلغ المحصّل فعلًا من طلب:
 *  طلب الدفع الجزئي (split_cash/split_online) يصير paymentStatus='partially_paid'
 *  بعد تأكيد إيصال العربون فقط، والباقي يُحصَّل عند التسليم — فقبل
 *  التسليم المحصّل هو العربون (amountDueNow، شاملًا رصيد المحفظة
 *  المطبَّق لأنه مال مستحق للعميل استُهلك)، وبعد التسليم الإجمالي
 *  كاملًا. الاسترداد والمحفظة والعمولة تُسقَّف بهذا الرقم أبدًا
 *  بالإجمالي: قبل الإصلاح كان إلغاء طلب جزئي (إجمالي 200، عربون 50)
 *  يسترد 200 في محفظة العميل — 150 لم تُدفع أصلًا. الطلبات القديمة
 *  بلا لقطة سياسة والكامل أونلاين وCOD المسلَّم: الإجمالي كما كان. */
export function orderCollectedAmount(o: {
  status?: string | null;
  paymentStatus?: string | null;
  paymentModeSnapshot?: string | null;
  amountDueNow?: number | string | null;
  balanceDue?: number | string | null;
  balancePaidAt?: Date | string | null;
  balanceMethod?: string | null;
  total?: number | string | null;
}): number {
  const total = Math.max(0, round2(Number(o.total ?? 0)));
  if (
    o.paymentStatus === 'paid' ||
    o.paymentStatus === 'partially_paid' ||
    o.paymentStatus === 'refunded'
  ) {
    if (o.status === 'delivered') {
      // Money-adversarial-3 P1-5: a delivered split_online order
      // whose balance was never paid online (no balancePaidAt and
      // paymentStatus still partially_paid/refunded-of-deposit)
      // collected the DEPOSIT only — delivery alone does not
      // collect an online balance (unlike split_cash cash at the
      // door). Counting it inflated the refund cap, commission
      // and paidByDay with money nobody paid.
      const balanceCollected =
        o.paymentModeSnapshot !== 'split_online' ||
        !!o.balancePaidAt ||
        o.paymentStatus === 'paid';
      if (!balanceCollected) {
        const dueNow = Math.max(0, round2(Number(o.amountDueNow ?? 0)));
        return dueNow > 0 ? dueNow : total;
      }
      // المسلَّم: العربون + الباقي المحصّل عند التسليم (balanceDue
      // بعد خصم القبول الجزئي) — قد يزيد عن الإجمالي الحالي
      // المخفَّض جزئيًا، ولا يقل عنه.
      return Math.max(
        total,
        round2(
          Math.max(0, round2(Number(o.amountDueNow ?? 0))) +
            Math.max(0, round2(Number(o.balanceDue ?? 0))),
        ),
      );
    }
    if (o.paymentModeSnapshot === 'cash_full') return 0;
    // amountDueNow لقطة المستحق أونلاين وقت الإنشاء: عربون الجزئي،
    // أو الإجمالي الأصلي للكامل أونلاين — لا يُقيَّد بالإجمالي
    // الحالي: قبول جزئي يقلّل الإجمالي بعد التحصيل، والمحصّل
    // التاريخي يبقى كما دُفع (والمسترد الجزئي يُخصم منه في حساب
    // الباقي، لا يُخفى بتقليل السقف مرتين). صف قديم بلا لقطة
    // (amountDueNow صفر وبلا وضع) يرجع للإجمالي كما كان.
    const dueNow = Math.max(0, round2(Number(o.amountDueNow ?? 0)));
    if (o.paymentModeSnapshot != null) return dueNow;
    if (dueNow > 0) return dueNow;
    return total;
  }
  if (o.paymentStatus === 'pending_cod' && o.status === 'delivered')
    return total;
  return 0;
}
