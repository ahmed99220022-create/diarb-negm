// سعة الحجوزات + مهلة الحجز — دوال نقية بلا اعتماديات تشغيلية
// (أحمد 2026-12-09 — 3 تعديلات): الملاعب سعة 1 (منع الحجز المزدوج
// للملاعب بس)؛ باقي الموارد سعتها من إعداد صاحب النشاط. الملف ده
// منفصل عمدًا عن commerce.module.ts عشان اختبارات الوحدة تقدر
// تستورده من غير سلسلة TypeORM/NestJS كاملة.
import { BadRequestException } from '@nestjs/common';
import type { BookableResource } from './entities';

/** R35 fix (S1-D2) — "HH:MM" -> minutes since midnight, for interval
 *  overlap maths (string comparison breaks when an end time wraps past
 *  midnight, e.g. 22:00 + 2h = "00:00"). */
export function minutesOf(t: string): number {
  const [h, m] = String(t).split(':').map(Number);
  return (Number.isFinite(h) ? h : 0) * 60 + (Number.isFinite(m) ? m : 0);
}

/** R35 fix (Fields D6 / D-19) — an unpaid booking holds its slot for
 *  24h only. ONE place owns the 24h rule: the clash check and the
 *  availability list both ignore a stale awaiting booking (the daily
 *  scheduler, F-Subs, cancels such rows for real; until it runs, the
 *  slot is already free here). */
export const BOOKING_HOLD_MS = 24 * 3600 * 1000;

/** سياسة دفع الحجوزات للتاجر (Ahmed 2026-12-08 20:24 + 20:26 + 20:29)
 *  — تلغي قاعدة «ملعب/دكتور = كامل بس» الصلبة من فرع
 *  fix-field-booking-fullpay (الفرع ده اتلغى واستُبدل بفرع
 *  fix-vendor-payment-policy): التاجر هو اللي يحدد من 4 اختيارات
 *  (online_full / cash_full / split_cash / split_online — انظر
 *  Vendor.paymentMode في entities.ts). الوضع الافتراضي لتاجر لسه
 *  محددش: كله أونلاين. stagedReceiptExpectation وstageConfirmedReceipt
 *  بيقروا الوضع من التاجر (أو من لقطة الحجز)، مش من نوع المورد. */
export const PENDING_RECEIPT_HOLD_MS = 72 * 3600 * 1000;
export function isStaleAwaitingBooking(
  b: {
    status: string;
    createdAt?: Date | string | null;
    receiptStatus?: string | null;
    paymentStatus?: string | null;
    date?: string | null;
    startTime?: string | null;
    receiptSubmittedAt?: Date | string | null;
  },
  nowMs: number = Date.now(),
): boolean {
  if (b.status !== 'awaiting_payment_confirmation') return false;
  const now = nowMs;
  // Bookings-extra P2-2: the hold also ends at the appointment
  // itself — a booking made an hour before its slot must not block
  // that slot for 24h after creation (i.e. past the appointment).
  if (b.date && b.startTime) {
    const [y, mo, d] = String(b.date).slice(0, 10).split('-').map(Number);
    const [h, mi] = String(b.startTime).split(':').map(Number);
    if ([y, mo, d, h, mi].every(Number.isFinite)) {
      const appt = new Date(y, mo - 1, d, h, mi).getTime();
      if (appt <= now) return true;
    }
  }
  const createdT = b.createdAt
    ? b.createdAt instanceof Date
      ? b.createdAt.getTime()
      : Date.parse(String(b.createdAt))
    : NaN;
  if (
    b.receiptStatus === 'pending' ||
    b.paymentStatus === 'receipt_submitted'
  ) {
    // Strictest union: 72h from creation (education P1-8) AND 7 days
    // from receipt submission (bookings-extra P2-2) — whichever lapses
    // first frees the slot; late confirmation re-proves it free.
    if (!Number.isNaN(createdT) && now - createdT > PENDING_RECEIPT_HOLD_MS)
      return true;
    const sub = b.receiptSubmittedAt ?? b.createdAt;
    if (!sub) return false;
    const t = sub instanceof Date ? sub.getTime() : Date.parse(String(sub));
    if (Number.isNaN(t)) return false;
    return now - t > 7 * 86400000;
  }
  if (!b.createdAt || Number.isNaN(createdT)) return false;
  const t = createdT;
  // Hold deadline: 24h, but never past (appointment start - 1h) when
  // that is sooner; at least 30min of hold always.
  let deadline = t + BOOKING_HOLD_MS;
  if (b.date && b.startTime) {
    const appt = Date.parse(`${String(b.date).slice(0, 10)}T${b.startTime}:00`);
    if (!Number.isNaN(appt)) {
      deadline = Math.min(deadline, Math.max(t + 30 * 60000, appt - 3600000));
    }
  }
  return nowMs > deadline;
}

// سعة الحجوزات (أحمد 2026-12-09 — 3 تعديلات): «الملاعب فقط هي
// اللي ممنوع حجز مزدوج لنفس الوقت» — باقي الموارد سعتها من إعداد
// صاحب النشاط: أقصى عدد حجوزات متزامنة في كل نص ساعة / كل ساعة.
// الملاعب دايمًا 1 (الحظر)؛ غيرها null = 1.
export function resourceCapacity(r: BookableResource): {
  half: number;
  hour: number;
} {
  // الملعب: المنع الصلب (1 حجز بس في نفس الوقت — أحمد 2026-12-09
  // «الملاعب فقط هي اللي ممنوع حجز مزدوج لنفس الوقت»). التأجير:
  // عربية واحدة في اليوم (1/1) — الحجز بيوم كامل مش بالساعة.
  if (r.type === 'field' || r.type === 'rental') return { half: 1, hour: 1 };
  const half = Math.max(1, r.maxBookingsPerHalfHour ?? 1);
  // Contradictory pair (half > hour): effective hour is raised to
  // half — every half-hour booking counts in its hour, so the
  // smaller hour cap silently negated the owner's half setting.
  const hour = Math.max(1, r.maxBookingsPerHour ?? 1, half);
  return { half, hour };
}

/** ADV7 P2-8: payment-hold deadline (epoch ms) for an unpaid
 *  awaiting booking with NO receipt pending — same formula
 *  isStaleAwaitingBooking enforces (24h, capped at appointment-1h,
 *  at least 30min). Null when no payment reminder applies. */
export function awaitingBookingDeadlineMs(b: {
  status: string;
  createdAt?: Date | string | null;
  receiptStatus?: string | null;
  paymentStatus?: string | null;
  date?: string | null;
  startTime?: string | null;
}): number | null {
  if (b.status !== 'awaiting_payment_confirmation') return null;
  if (b.receiptStatus === 'pending' || b.paymentStatus === 'receipt_submitted')
    return null;
  const t = b.createdAt
    ? b.createdAt instanceof Date
      ? b.createdAt.getTime()
      : Date.parse(String(b.createdAt))
    : NaN;
  if (Number.isNaN(t)) return null;
  let deadline = t + BOOKING_HOLD_MS;
  if (b.date && b.startTime) {
    const appt = Date.parse(`${String(b.date).slice(0, 10)}T${b.startTime}:00`);
    if (!Number.isNaN(appt))
      deadline = Math.min(deadline, Math.max(t + 30 * 60000, appt - 3600000));
  }
  return deadline;
}

/** فحص السعة (أحمد 2026-12-09): الحجز الجديد مسموح لو في كل
 *  نص ساعة على الساعة وكل ساعة على الساعة اللي بيلمسها، عدد
 *  الحجوزات الحية المتداخلة أقل من السعة. `live` = حجوزات
 *  confirmed/awaiting لنفس المورد والتاريخ؛ المتأخرة المهملة
 *  (isStaleAwaitingBooking) مبتتحسبش. النوافذ محاذاة للساعة
 *  (نص الساعة :00/:30، والساعة :00) فالسعة محسوبة على الساعة
 *  مش على بداية الحجز. */
/** فترة حجز بالدقائق من منتصف ليل تاريخه، مع إزاحة يوم
 *  (dayOffset -1/0/+1) عشان حجز عابر منتصف الليل (23:00 ساعتين)
 *  يتشاف في اليوم اللي بعده والعكس. نهاية <= بداية = اليوم التالي. */
export function bookingInterval(
  b: { startTime: string; endTime?: string | null; hoursCount?: number | null },
  dayOffset = 0,
): { startMin: number; endMin: number } {
  const s = minutesOf(b.startTime);
  let e = b.endTime ? minutesOf(b.endTime) : s + (b.hoursCount || 1) * 60;
  if (e <= s) e += 1440;
  return { startMin: s + dayOffset * 1440, endMin: e + dayOffset * 1440 };
}

/** تاريخ YYYY-MM-DD مزاحًا أيامًا (UTC — بلا انزلاق منطقة زمنية). */
export function shiftDateStr(date: string, days: number): string {
  const [y, m, d] = String(date).split('-').map(Number);
  const t = new Date(Date.UTC(y, (m || 1) - 1, d || 1) + days * 86400000);
  return t.toISOString().slice(0, 10);
}

export function capacityAllows(
  live: Array<{
    startTime: string;
    endTime?: string | null;
    hoursCount?: number | null;
    createdAt?: Date | string | null;
    status: string;
    receiptStatus?: string | null;
    paymentStatus?: string | null;
    startMin?: number;
    endMin?: number;
  }>,
  startMin: number,
  endMin: number,
  capHalf: number,
  capHour: number,
): boolean {
  const countIn = (wStart: number, wEnd: number): number => {
    let n = 0;
    for (const ex of live) {
      if (isStaleAwaitingBooking(ex)) continue;
      const iv =
        ex.startMin != null && ex.endMin != null
          ? { startMin: ex.startMin, endMin: ex.endMin }
          : bookingInterval(ex);
      if (iv.startMin < wEnd && wStart < iv.endMin) n++;
    }
    return n;
  };
  for (let w = Math.floor(startMin / 30) * 30; w < endMin; w += 30) {
    if (countIn(w, w + 30) >= capHalf) return false;
  }
  for (let w = Math.floor(startMin / 60) * 60; w < endMin; w += 60) {
    if (countIn(w, w + 60) >= capHour) return false;
  }
  return true;
}

/** فترة القاعة (نهاري/ليلي من nightFromHour): حجز حي واحد بس في
 *  الفترة في اليوم. الحجز البايت (>24h بلا دفع) لا يحجز الفترة —
 *  نفس قاعدة isStaleAwaitingBooking في فحص الملعب والسعة (كان فحص
 *  القاعة وحده يعدّ البايت فيقفل الفترة لحد ما المجدول يلغيه).
 *  يُستدعى تحت القفل الاستشاري (booking:<resource>:<date>) في
 *  الإنشاء وإعادة الجدولة، وإلا حجزين متزامنين في نفس الفترة
 *  بأوقات مختلفة يعدّوا مع بعض (فحص السعة بالساعة لا يراهما). */
export function hallPeriodClash(
  live: Array<{
    id?: string;
    startTime: string;
    status: string;
    createdAt?: Date | string | null;
    receiptStatus?: string | null;
    paymentStatus?: string | null;
  }>,
  startTime: string,
  nightFromHour?: number | null,
  excludeId?: string,
): boolean {
  const periodOf = (t: string) =>
    Number(String(t).split(':')[0]) >= (nightFromHour ?? 18) ? 'night' : 'day';
  const period = periodOf(startTime);
  return live.some(
    (b) =>
      b.id !== excludeId &&
      !isStaleAwaitingBooking(b) &&
      periodOf(b.startTime) === period,
  );
}

/** تحقق سعة مورد (أحمد 2026-12-09): عدد صحيح 1–50؛ null يمسح
 *  للإفتراضي (1). الملاعب مبتقبلش غير 1 — أي قيمة تانية للملعب
 *  400. */
export function coerceBookingCapacity(
  v: unknown,
  fieldName: string,
): number | null {
  if (v === null || v === undefined) return null;
  const n =
    typeof v === 'number'
      ? v
      : typeof v === 'string' && v.trim() !== ''
        ? Number(v.trim())
        : NaN;
  if (!Number.isInteger(n) || n < 1 || n > 50) {
    throw new BadRequestException(
      `قيمة «${fieldName}» لازم تكون عددًا صحيحًا من 1 لـ50`,
    );
  }
  return n;
}
