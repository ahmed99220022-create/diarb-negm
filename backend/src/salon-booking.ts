// صالونات/حلاقة/تجميل + حجوزات مواعيد غير طبية (فحص عدائي إضافي
// 2026-12-21): قرار منتج محافظ — نوع مورد `salon` صريح داخل قسمين
// قائمين (الخدمات المنزلية/المحلات) بلا قسم جديد يكسر الـ19، وحجز
// خدمة بسعة/تعارض عام لكل الأقسام. دوال نقية بلا اعتماديات تشغيلية
// (نفس أسلوب booking-capacity.ts) عشان اختبارات الوحدة تستوردها
// مباشرة؛ CommerceService يملك قراءات القاعدة ورسائل HTTP.

/** كل أنواع الموارد القابلة للحجز — قائمة بيضاء مغلقة (P0-3):
 *  أي نوع خارجها (نص حر/انتحال) مرفوض عند الإنشاء وعند الحجز. */
export const RESOURCE_TYPES = [
  'field',
  'table',
  'doctor',
  'hall',
  'lesson',
  'outings',
  'rental',
  'salon',
] as const;
export type ResourceType = (typeof RESOURCE_TYPES)[number];

export function isResourceType(v: unknown): v is ResourceType {
  return (
    typeof v === 'string' && (RESOURCE_TYPES as readonly string[]).includes(v)
  );
}

/** ربط النوع بقسمه (P0-3): الطبيب لقسم الأطباء بس، الملعب للرياضة،
 *  الطاولة للمطاعم، القاعة للمناسبات، الدرس للتعليم، الخروجات
 *  لقسمها، التأجير لسيارات التأجير، والصالون (كرسي/حلاق/أخصائية)
 *  للخدمات المنزلية أو المحلات — القسمان اللي الصالون بيشتغل فيهم
 *  فعلًا من غير قسم جديد. */
export const RESOURCE_TYPE_CATEGORIES: Record<ResourceType, string[]> = {
  field: ['sports'],
  table: ['restaurants'],
  doctor: ['doctors'],
  hall: ['events'],
  lesson: ['education'],
  outings: ['outings'],
  rental: ['cars'],
  salon: ['home-services', 'shops'],
};

export function resourceTypeAllowedInCategory(
  type: unknown,
  slug: string | null | undefined,
  carsKind?: string | null,
): boolean {
  if (!isResourceType(type) || !slug) return false;
  if (type === 'rental') return slug === 'cars' && carsKind === 'rental';
  return RESOURCE_TYPE_CATEGORIES[type].includes(slug);
}

/** أفق الحجز المستقبلي (P0-5): الصالون وحجز الخدمة 90 يومًا، وباقي
 *  الموارد سنة (القاعة تُحجز لفرح بعد شهور فعلًا) — لا حجز لسنة 2100
 *  في أي مسار. */
export const SALON_BOOKING_HORIZON_DAYS = 90;
export const RESOURCE_BOOKING_HORIZON_DAYS = 365;

/** أقصى حجوزات حية مستقبلية للعميل الواحد عند نفس النشاط (P0-5):
 *  منافس ما يقدرش يحتكر كل سبت عند حلاق كاش. */
export const MAX_LIVE_BOOKINGS_PER_CUSTOMER_VENDOR = 10;

/** عدم حضور متكرر (P0-5): 3 مرات في 90 يومًا عند نفس النشاط توقف
 *  الحجز الكاش عنده (الدفع المقدم يفضل متاحًا حسب سياسة التاجر). */
export const NO_SHOW_CASH_BLOCK_COUNT = 3;

/** ADV6 P2-22: general-waitlist offer hold — the first matching
 *  waiter gets the freed seat RESERVED for this window (status
 *  'notified' + notifiedAt); capacity checks count it as occupied
 *  for everyone else, and the sweep expires + escalates to the
 *  next waiter when the window lapses without a booking. */
export const WAITLIST_HOLD_MINUTES = 30;

export function waitlistHoldActive(
  notifiedAt: Date | string | null | undefined,
  nowMs: number,
): boolean {
  if (!notifiedAt) return false;
  const t = new Date(notifiedAt).getTime();
  return (
    Number.isFinite(t) &&
    nowMs - t < WAITLIST_HOLD_MINUTES * 60000 &&
    t - nowMs < WAITLIST_HOLD_MINUTES * 60000
  );
}

/** ADV6 P2-22: true interval overlap (the old |diff| < max(duration)
 *  notified waiters whose slot never overlapped the freed one). */
export function intervalsOverlapMin(
  aStart: number,
  aDuration: number,
  bStart: number,
  bDuration: number,
): boolean {
  return aStart < bStart + bDuration && bStart < aStart + aDuration;
}

/** ADV6 P1-8: a course package is ONE intent of N sessions — the
 *  per-vendor / per-user live caps rise to the package size for
 *  that intent (never above it), so an 11-12 session package is
 *  bookable while ordinary squatting caps stay put. The package
 *  preflight still refuses when existing live bookings + the
 *  package would exceed this limit, before creating anything. */
export function packageCapLimit(base: number, sessions: number): number {
  return Math.max(base, Math.floor(sessions) || 1);
}
export const NO_SHOW_WINDOW_DAYS = 90;

/** أيام بين تاريخين YYYY-MM-DD (UTC — بلا انزلاق منطقة زمنية). */
export function daysBetweenDates(from: string, to: string): number {
  const ms = (d: string) => {
    const [y, m, day] = String(d).split('-').map(Number);
    return Date.UTC(y, (m || 1) - 1, day || 1);
  };
  return Math.round((ms(to) - ms(from)) / 86400000);
}

export function bookingBeyondHorizon(
  date: string,
  today: string,
  horizonDays: number,
): boolean {
  return daysBetweenDates(today, date) > horizonDays;
}

/** مدة خدمة/صالون بالدقائق (P1-2): 15–480 دقيقة بخطوات 15.
 *  null/غياب = الافتراضي 60. قيمة غلط = null (المستدعي يرفض 400). */
export function coerceServiceDurationMinutes(
  v: unknown,
  fallback = 60,
): number | null {
  if (v === null || v === undefined) return fallback;
  const n =
    typeof v === 'number'
      ? v
      : typeof v === 'string' && v.trim() !== ''
        ? Number(v.trim())
        : NaN;
  if (!Number.isInteger(n) || n < 15 || n > 480 || n % 15 !== 0) return null;
  return n;
}

/** محاذاة بداية الموعد (P1-8): الصالون/الخدمة على شبكة 15 دقيقة،
 *  والمورد اللي عنده slotMinutes على شبكته من بداية دوامه — حجز
 *  10:29 ما يقتلش فترتين. */
export function startAlignedToGrid(
  startMin: number,
  gridMinutes: number,
  anchorMin = 0,
): boolean {
  const grid = Math.max(5, Math.min(240, Math.round(gridMinutes) || 15));
  return (((startMin - anchorMin) % grid) + grid) % grid === 0;
}

/** نافذة دوام قد تعبر منتصف الليل (P1-9): 16:00–01:00 نهاية غير
 *  ملفوفة 1500. نهاية = بداية مرفوضة (مش 24 ساعة ضمنية). */
export function workingWindowMinutes(
  fromMin: number,
  toMin: number,
): { fromMin: number; toMin: number } | null {
  if (!Number.isFinite(fromMin) || !Number.isFinite(toMin) || fromMin === toMin)
    return null;
  return { fromMin, toMin: toMin <= fromMin ? toMin + 1440 : toMin };
}

/** هل فترة [startMin, startMin+duration) جوه نافذة دوام (قد تكون
 *  عابرة منتصف الليل)؟ بداية بعد منتصف الليل (00:30) تخص دوام
 *  اليوم السابق فيُجرَّب إزاحتها +1440 كمان. */
export function intervalInsideWorkingWindow(
  startMin: number,
  durationMins: number,
  fromMin: number,
  toMin: number,
): boolean {
  const w = workingWindowMinutes(fromMin, toMin);
  if (!w) return false;
  for (const s of [startMin, startMin + 1440]) {
    if (s >= w.fromMin && s + durationMins <= w.toMin) return true;
  }
  return false;
}

/** سعة حجز خدمة بلا مورد (P0-1): مجموع سعات موارد الصالون عند
 *  النشاط إن وُجدت (كل كرسي بسعته)، وإلا مخزون الخدمة المعلن
 *  (stock = عدد الفرق/الكراسي المتزامنة، الافتراضي 1). */
/** Stage5 audit P2 (salon pool semantics): a booking occupies the
 *  salon POOL only when it sits on one of the vendor's salon chairs
 *  or is an unassigned service booking (no resource, no typed
 *  resource snapshot — that is exactly how a no-chair salon service
 *  is stored). A typed no-resource booking (lesson) or a booking on
 *  another resource type (doctor/table/field) never closes chairs.
 *  The remaining ambiguity is deliberate and documented: an untyped
 *  no-resource service at a vendor who also has chairs is treated
 *  as salon work, because the row carries nothing that could
 *  distinguish it from one. */
export function isSalonPoolBooking(
  b: { resourceId?: string | null; resourceType?: string | null },
  salonIds: ReadonlySet<string> | readonly string[],
): boolean {
  const ids = salonIds instanceof Set ? salonIds : new Set(salonIds);
  if (b.resourceId) return ids.has(b.resourceId);
  return !b.resourceType || b.resourceType === 'salon';
}

/** Waitlist holds carry only a resourceId: a hold on a non-salon
 *  resource (doctor/table) is not a salon-pool seat; an unassigned
 *  hold is. */
export function isSalonPoolHold(
  h: { resourceId?: string | null },
  salonIds: ReadonlySet<string> | readonly string[],
): boolean {
  const ids = salonIds instanceof Set ? salonIds : new Set(salonIds);
  return !h.resourceId || ids.has(h.resourceId);
}

export function serviceBookingCapacity(input: {
  salonCaps?: Array<{ half: number; hour: number }>;
  productStock?: number | null;
}): { half: number; hour: number } {
  const caps = input.salonCaps ?? [];
  if (caps.length) {
    return {
      half: Math.max(
        1,
        caps.reduce((s, c) => s + Math.max(1, c.half), 0),
      ),
      hour: Math.max(
        1,
        caps.reduce((s, c) => s + Math.max(1, c.hour), 0),
      ),
    };
  }
  const stock =
    typeof input.productStock === 'number' &&
    Number.isFinite(input.productStock)
      ? Math.floor(input.productStock)
      : 1;
  const cap = Math.max(1, Math.min(50, stock));
  return { half: cap, hour: cap };
}

/** سعر صالون: pricePerUnit = سعر الفترة (slotMinutes، افتراضي 30)؛
 *  باقة 3 ساعات بسعر فتراتها لا 3×سعر ساعة وهمي (P1-2). */
export function salonTotalPrice(
  pricePerSlot: number,
  durationMins: number,
  slotMinutes: number,
): number {
  const slot = Math.max(5, Math.min(240, Math.round(slotMinutes) || 30));
  const slots = Math.max(1, Math.ceil(durationMins / slot));
  return Math.round(Number(pricePerSlot) * slots * 100) / 100;
}

/** إكمال حجز (P1-5): لا إكمال لموعد مستقبلي — سماح وصول مبكر
 *  60 دقيقة بس. */
export function bookingCompletableAt(
  appointmentStartMs: number,
  nowMs: number,
): boolean {
  return (
    Number.isFinite(appointmentStartMs) &&
    appointmentStartMs - 60 * 60000 <= nowMs
  );
}

/** إعادة جدولة العميل لنفسه (P1-4): قبل الموعد بـ4 ساعات على الأقل،
 *  وبعدها التاجر بس (عشان ما يتهربش من قاعدة الإلغاء <24 ساعة
 *  بنقل لا نهائي قبل الموعد بدقائق). */
export const CUSTOMER_RESCHEDULE_MIN_HOURS = 4;
export function customerMayReschedule(
  appointmentStartMs: number,
  nowMs: number,
): boolean {
  return (
    Number.isFinite(appointmentStartMs) &&
    appointmentStartMs - nowMs >= CUSTOMER_RESCHEDULE_MIN_HOURS * 3600000
  );
}
