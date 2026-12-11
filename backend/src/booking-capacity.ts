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
export function isStaleAwaitingBooking(b: { status: string; createdAt?: Date | string | null }): boolean {
  if (b.status !== 'awaiting_payment_confirmation') return false;
  if (!b.createdAt) return false;
  const t = b.createdAt instanceof Date ? b.createdAt.getTime() : Date.parse(String(b.createdAt));
  if (Number.isNaN(t)) return false;
  return Date.now() - t > BOOKING_HOLD_MS;
}

// سعة الحجوزات (أحمد 2026-12-09 — 3 تعديلات): «الملاعب فقط هي
// اللي ممنوع حجز مزدوج لنفس الوقت» — باقي الموارد سعتها من إعداد
// صاحب النشاط: أقصى عدد حجوزات متزامنة في كل نص ساعة / كل ساعة.
// الملاعب دايمًا 1 (الحظر)؛ غيرها null = 1.
export function resourceCapacity(r: BookableResource): { half: number; hour: number } {
  // الملعب: المنع الصلب (1 حجز بس في نفس الوقت — أحمد 2026-12-09
  // «الملاعب فقط هي اللي ممنوع حجز مزدوج لنفس الوقت»). التأجير:
  // عربية واحدة في اليوم (1/1) — الحجز بيوم كامل مش بالساعة.
  if (r.type === 'field' || r.type === 'rental') return { half: 1, hour: 1 };
  const half = r.maxBookingsPerHalfHour ?? 1;
  const hour = r.maxBookingsPerHour ?? 1;
  return { half: Math.max(1, half), hour: Math.max(1, hour) };
}

/** فحص السعة (أحمد 2026-12-09): الحجز الجديد مسموح لو في كل
 *  نص ساعة على الساعة وكل ساعة على الساعة اللي بيلمسها، عدد
 *  الحجوزات الحية المتداخلة أقل من السعة. `live` = حجوزات
 *  confirmed/awaiting لنفس المورد والتاريخ؛ المتأخرة المهملة
 *  (isStaleAwaitingBooking) مبتتحسبش. النوافذ محاذاة للساعة
 *  (نص الساعة :00/:30، والساعة :00) فالسعة محسوبة على الساعة
 *  مش على بداية الحجز. */
export function capacityAllows(
  live: Array<{ startTime: string; endTime?: string | null; hoursCount?: number | null; createdAt?: Date | string | null; status: string }>,
  startMin: number, endMin: number, capHalf: number, capHour: number,
): boolean {
  const countIn = (wStart: number, wEnd: number): number => {
    let n = 0;
    for (const ex of live) {
      if (isStaleAwaitingBooking(ex)) continue;
      const exS = minutesOf(ex.startTime);
      let exE = ex.endTime ? minutesOf(ex.endTime) : exS + (ex.hoursCount || 1) * 60;
      if (exE <= exS) exE += 1440;
      if (exS < wEnd && wStart < exE) n++;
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

/** تحقق سعة مورد (أحمد 2026-12-09): عدد صحيح 1–50؛ null يمسح
 *  للإفتراضي (1). الملاعب مبتقبلش غير 1 — أي قيمة تانية للملعب
 *  400. */
export function coerceBookingCapacity(v: unknown, fieldName: string): number | null {
  if (v === null || v === undefined) return null;
  const n = typeof v === 'number' ? v : (typeof v === 'string' && v.trim() !== '' ? Number(v.trim()) : NaN);
  if (!Number.isInteger(n) || n < 1 || n > 50) {
    throw new BadRequestException(`قيمة «${fieldName}» لازم تكون عددًا صحيحًا من 1 لـ50`);
  }
  return n;
}
