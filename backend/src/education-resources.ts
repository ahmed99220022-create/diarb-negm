// قواعد الموارد القابلة للحجز (تعليم/ملاعب/قاعات/طاولات/خروجات) —
// دوال نقية بلا DB، تُختبر وحدويًا وتشاركها مسارات الإنشاء/التعديل/
// الحجز/إعادة الجدولة في commerce.module.ts. أُضيفت في إصلاح الفحص
// العدائي الإضافي 2026-12-21 (تعليم/موارد).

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

/** خريطة قسم↔نوع مورد: تاجر مطعم لا ينشئ درسًا، وتاجر تعليم لا
 *  ينشئ ملعبًا/قاعة. قسم مخصص (slug غير معروف للمنصة) يقبل الأنواع
 *  العامة عدا الطبيب/التأجير (لهما بوابات خاصة). */
const TYPES_BY_SLUG: Record<string, ResourceType[]> = {
  sports: ['field', 'table'],
  restaurants: ['table'],
  doctors: ['doctor'],
  education: ['lesson'],
  events: ['hall', 'table'],
  outings: ['outings', 'table'],
  cars: ['rental'],
  'home-services': ['table', 'salon'],
  shops: ['table', 'salon'],
  transport: ['table'],
  fashion: [],
  mobiles: [],
  pharmacies: [],
  supermarkets: [],
  'real-estate': [],
  jobs: [],
  government: [],
  classifieds: [],
  news: [],
};

export function resourceTypeAllowedInCategory(
  slug: string | null | undefined,
  type: string | null | undefined,
): boolean {
  if (!type || !(RESOURCE_TYPES as readonly string[]).includes(type))
    return false;
  if (!slug) return false;
  const allowed = TYPES_BY_SLUG[slug];
  if (!allowed)
    return ['field', 'table', 'hall', 'lesson', 'outings'].includes(type);
  return allowed.includes(type as ResourceType);
}

export function allowedResourceTypesAr(
  slug: string | null | undefined,
): string {
  const labels: Record<string, string> = {
    field: 'ملعب',
    table: 'طاولة',
    doctor: 'طبيب',
    hall: 'قاعة',
    lesson: 'درس',
    outings: 'مكان خروجات',
    rental: 'تأجير سيارة',
    salon: 'صالون',
  };
  const allowed = slug ? TYPES_BY_SLUG[slug] : undefined;
  if (!allowed) return 'ملعب/طاولة/قاعة/درس/مكان خروجات';
  if (!allowed.length) return 'لا موارد قابلة للحجز في هذا القسم';
  return allowed.map((t) => labels[t]).join('/');
}

/** مبلغ بكسور أكثر من قرشين (0.004) كان يجتاز «أكبر من صفر» ثم
 *  يُقرَّب في decimal(10,2) إلى 0.00 = حجز مجاني. */
export function moneyHasValidScale(v: unknown): boolean {
  if (typeof v !== 'number' || !Number.isFinite(v)) return false;
  return Math.abs(v * 100 - Math.round(v * 100)) < 1e-9;
}

/** تطبيع فترات معطلة: أرقام ساعات (9) أو "9:00"/"09:00" كلها
 *  تصبح "09:00"؛ أي قيمة أخرى null (رفض عند الكتابة). الفترة
 *  المعطلة هي ساعة كاملة [HH:00, HH+1:00) — الدقائق غير الصفر
 *  مرفوضة حتى لا تُخزَّن فترة لا يطابقها أي فحص. */
export function normalizeDisabledSlot(x: unknown): string | null {
  if (typeof x === 'number') {
    return Number.isInteger(x) && x >= 0 && x <= 23
      ? `${String(x).padStart(2, '0')}:00`
      : null;
  }
  if (typeof x === 'string') {
    const m = x.trim().match(/^(\d{1,2}):(\d{2})$/);
    if (!m) return null;
    const h = Number(m[1]);
    if (h > 23 || m[2] !== '00') return null;
    return `${String(h).padStart(2, '0')}:00`;
  }
  return null;
}

export function normalizeDisabledSlots(
  raw: unknown,
): { ok: true; slots: string[] } | { ok: false } {
  if (raw === null || raw === undefined) return { ok: true, slots: [] };
  if (!Array.isArray(raw) || raw.length > 48) return { ok: false };
  const out: string[] = [];
  for (const x of raw) {
    const n = normalizeDisabledSlot(x);
    if (!n) return { ok: false };
    if (!out.includes(n)) out.push(n);
  }
  return { ok: true, slots: out.sort() };
}

/** هل يتداخل [startMin,endMin) مع أي ساعة معطلة؟ (فحص الفترة كلها
 *  لا بدايتها فقط — نقل 3 ساعات إلى 17:00 مع تعطيل 18:00 مرفوض). */
export function disabledSlotOverlaps(
  slots: Array<string | number> | null | undefined,
  startMin: number,
  endMin: number,
): boolean {
  if (!slots?.length) return false;
  for (const x of slots) {
    const n = normalizeDisabledSlot(x);
    if (!n) continue;
    const h = Number(n.slice(0, 2)) * 60;
    // ساعة معطلة في اليوم التالي لعبور منتصف الليل تُفحص بإزاحة.
    for (const off of [0, 1440]) {
      if (startMin < h + off + 60 && h + off < endMin) return true;
    }
  }
  return false;
}

/** سعة متناقضة: نص ساعة أكبر من ساعة (50/1) أو العكس الفعّال هو
 *  الأصغر بلا تنبيه. القاعدة: capHalf <= capHour دائمًا (كل حجز في
 *  نص ساعة يعدّ في ساعته). null = الافتراضي 1. */
export function capacityPairConsistent(
  half: number | null | undefined,
  hour: number | null | undefined,
): boolean {
  const h = half ?? 1;
  const hr = hour ?? 1;
  return h <= hr;
}

/** أفق حجز مستقبلي معقول + مهلة دنيا قبل البدء. */
export const BOOKING_HORIZON_DAYS = 365;
export const BOOKING_MIN_LEAD_MINUTES = 30;
export const MAX_AWAITING_BOOKINGS_PER_USER = 5;

export function bookingHorizonError(
  date: string,
  today: string,
): string | null {
  const t = Date.parse(`${today}T12:00:00Z`);
  const d = Date.parse(`${date}T12:00:00Z`);
  if (Number.isNaN(t) || Number.isNaN(d)) return null;
  if (d - t > BOOKING_HORIZON_DAYS * 86400000)
    return `الحجز متاح حتى ${BOOKING_HORIZON_DAYS} يومًا قدام بس — اختر تاريخًا أقرب`;
  return null;
}

export function bookingLeadError(
  date: string,
  startTime: string,
  today: string,
  nowMinutes: number,
): string | null {
  if (date !== today) return null;
  const [h, m] = startTime.split(':').map(Number);
  if (h * 60 + m - nowMinutes < BOOKING_MIN_LEAD_MINUTES)
    return `الحجز لازم يكون قبل الموعد بـ${BOOKING_MIN_LEAD_MINUTES} دقيقة على الأقل — اختر وقتًا أبعد شوية`;
  return null;
}

/** محاذاة شبكة: بدايات حجوزات الموارد على الساعة الكاملة (الشبكة
 *  المعروضة ساعية، والتسعير الليلي/فترة القاعة بالساعة) — بداية
 *  17:59 كانت تُسعَّر نهاريًا وهي ليلية أغلبها وتكسر الإغلاق. */
export function startOnHourGrid(startTime: string): boolean {
  return /^\d{2}:00$/.test(startTime);
}

/** سقف ساعات لكل نوع: درس/طاولة/خروجات/ملعب 3، طبيب فترة واحدة،
 *  قاعة/تأجير فترة/يوم (يُفرض 1 في الخدمة). */
export function maxHoursForType(type: string | null | undefined): number {
  if (type === 'doctor' || type === 'hall' || type === 'rental') return 1;
  return 3;
}
