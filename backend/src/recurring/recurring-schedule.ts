// الطلب الدوري المتكرر — «اشتراك الطلب الأسبوعي» (فكرة 4 من القسم (ب)
// في better-features-PROPOSAL.md، شريحة 6 — فرع feat-bf-recurring-order).
// دوال نقية بلا استيرادات Nest، حتى يستطيع jest الوحداتي استيرادها
// مباشرة (نفس نمط booking-contact.ts و ordering-features.ts في فرع
// fix-f32-feat-ordering: فـ commerce.module.ts يسحب @nestjs/typeorm
// وهو ESM فقط تحت إعداد jest هنا ولا يُستورد من spec وحداتي).
//
// القواعد المثبتة هنا:
//  - المواعيد بتوقيت القاهرة دائمًا (Africa/Cairo) — «كل خميس الساعة
//    10» تعني 10:00 بتوقيت القاهرة، لا UTC.
//  - مهلة تأكيد المسودة 12 ساعة (RECURRING_DRAFT_CONFIRM_HOURS):
//    لو العميل ما أكدش خلالها المسودة تنتهي ولا يتنفذ أي حاجة.
//  - لا خصم تلقائي أبدًا: المسودة ليست طلبًا ولا دفعًا — التأكيد
//    الصريح في كل مرة هو وحده ما ينشئ الطلب (عبر createOrder).

/** توقيت القاهرة — كل مواعيد الاشتراك الدوري به. */
export const RECURRING_TZ = 'Africa/Cairo';

/** مهلة تأكيد المسودة بالساعات: بعدها تنتهي المسودة ولا يتنفذ شيء. */
export const RECURRING_DRAFT_CONFIRM_HOURS = 12;

/** أسماء أيام الأسبوع بالعربية (0 = الأحد … 6 = السبت، مثل JS getDay). */
export const WEEKDAY_AR = [
  'الأحد',
  'الاثنين',
  'الثلاثاء',
  'الأربعاء',
  'الخميس',
  'الجمعة',
  'السبت',
];

/** طبّع «HH:MM» («9:00» ← «09:00») أو null عندما لا يكون وقتًا صحيحًا. */
export function normalizeHHMM(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const m = v.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
}

export type CheckResult<T> =
  { ok: true; value: T } | { ok: false; message: string };

/** أجزاء لحظة ما بتوقيت القاهرة: التاريخ، يوم الأسبوع، والوقت. */
export function cairoParts(d: Date): {
  date: string;
  weekday: number;
  hhmm: string;
} {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: RECURRING_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    weekday: 'short',
  });
  const parts = new Map(fmt.formatToParts(d).map((p) => [p.type, p.value]));
  const wd = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(
    parts.get('weekday') ?? '',
  );
  return {
    date: `${parts.get('year')}-${parts.get('month')}-${parts.get('day')}`,
    weekday: wd < 0 ? new Date(d).getUTCDay() : wd,
    hhmm: `${parts.get('hour') === '24' ? '00' : parts.get('hour')}:${parts.get('minute')}`,
  };
}

/** إزاحة القاهرة عن UTC (بالدقائق) عند لحظة معينة — تتعامل مع التوقيت
 *  الصيفي (+3) والشتوي (+2) من غير جدول ثابت. */
function cairoOffsetMinutesAt(instant: Date): number {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: RECURRING_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  const p = new Map(fmt.formatToParts(instant).map((x) => [x.type, x.value]));
  const asUTC = Date.UTC(
    Number(p.get('year')),
    Number(p.get('month')) - 1,
    Number(p.get('day')),
    Number(p.get('hour')) === 24 ? 0 : Number(p.get('hour')),
    Number(p.get('minute')),
    Number(p.get('second')),
  );
  return Math.round((asUTC - instant.getTime()) / 60000);
}

/** حوّل وقت حائطي بتوقيت القاهرة (سنة/شهر/يوم/ساعة/دقيقة) إلى لحظة UTC.
 *  تخمين أولي ثم تصحيح بالإزاحة الفعلية (مرتان تكفيان حتى عند حدود
 *  التوقيت الصيفي). */
export function cairoWallToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
): Date {
  const guess = new Date(Date.UTC(year, month - 1, day, hour, minute));
  const off1 = cairoOffsetMinutesAt(guess);
  const once = new Date(guess.getTime() - off1 * 60000);
  const off2 = cairoOffsetMinutesAt(once);
  if (off2 === off1) return once;
  return new Date(guess.getTime() - off2 * 60000);
}

/** موعد التنفيذ الأسبوعي الجاي: أول وقوع لـ (dayOfWeek, timeOfDay)
 *  بتوقيت القاهرة بعد `now` حصرًا — لو وقت النهارده لسه مجاش يبقى
 *  النهارده، ولو عدى (أو دلوقتي بالظبط) يبقى الأسبوع الجاي. */
export function nextWeeklyRun(
  dayOfWeek: number,
  timeOfDay: string,
  now: Date = new Date(),
): Date {
  const hhmm = normalizeHHMM(timeOfDay);
  if (
    hhmm === null ||
    !Number.isInteger(dayOfWeek) ||
    dayOfWeek < 0 ||
    dayOfWeek > 6
  ) {
    throw new Error('nextWeeklyRun needs a weekday 0-6 and an HH:MM time');
  }
  const { date, weekday, hhmm: nowHhmm } = cairoParts(now);
  let daysAhead = (dayOfWeek - weekday + 7) % 7;
  if (daysAhead === 0 && hhmm <= nowHhmm) daysAhead = 7;
  const [y, m, d] = date.split('-').map(Number);
  const target = new Date(Date.UTC(y, m - 1, d + daysAhead));
  const [hh, mm] = hhmm.split(':').map(Number);
  return cairoWallToUtc(
    target.getUTCFullYear(),
    target.getUTCMonth() + 1,
    target.getUTCDate(),
    hh,
    mm,
  );
}

/** نهاية مهلة تأكيد مسودة أُنشئت في `createdAt` (الإنشاء + 12 ساعة). */
export function draftExpiresAt(createdAt: Date = new Date()): Date {
  return new Date(
    createdAt.getTime() + RECURRING_DRAFT_CONFIRM_HOURS * 60 * 60 * 1000,
  );
}

/** هل المسودة منتهية المهلة عند `now`؟ */
export function isDraftExpired(
  expiresAt: Date | string,
  now: Date = new Date(),
): boolean {
  return new Date(expiresAt).getTime() <= now.getTime();
}

export type RecurringItemInput = {
  productId: unknown;
  quantity: unknown;
  size?: unknown;
};

/** فحص نقي لمدخلات إنشاء الاشتراك (الشكل فقط — وجود المنتجات والتاجر
 *  يتحقق منه في الخدمة ضد قاعدة البيانات). */
export function checkRecurringInput(input: {
  name: unknown;
  vendorId: unknown;
  items: unknown;
  dayOfWeek: unknown;
  timeOfDay: unknown;
  addressId?: unknown;
  deliveryType?: unknown;
  paymentMethod?: unknown;
}): CheckResult<{
  name: string;
  vendorId: string;
  items: { productId: string; quantity: number; size?: string | null }[];
  dayOfWeek: number;
  timeOfDay: string;
  addressId: string | null;
  deliveryType: 'delivery' | 'pickup';
  paymentMethod: string | null;
}> {
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name) return { ok: false, message: 'اسم الاشتراك الدوري مطلوب' };
  if (name.length > 60)
    return { ok: false, message: 'اسم الاشتراك الدوري أقصاه 60 حرفًا' };
  if (typeof input.vendorId !== 'string' || !input.vendorId.trim()) {
    return { ok: false, message: 'التاجر مطلوب' };
  }
  if (!Array.isArray(input.items) || input.items.length === 0) {
    return { ok: false, message: 'السلة فارغة — أضف صنفًا واحدًا على الأقل' };
  }
  if (input.items.length > 50)
    return { ok: false, message: 'السلة أقصاها 50 صنفًا' };
  const items: { productId: string; quantity: number; size?: string | null }[] =
    [];
  const seen = new Set<string>();
  for (const raw of input.items as RecurringItemInput[]) {
    if (!raw || typeof raw !== 'object')
      return { ok: false, message: 'بند غير صحيح في السلة' };
    const productId =
      typeof raw.productId === 'string' ? raw.productId.trim() : '';
    if (!productId)
      return { ok: false, message: 'كل بند في السلة لازم يحدد المنتج' };
    if (seen.has(productId))
      return {
        ok: false,
        message: 'المنتج مكرر في السلة — اجمع الكمية في بند واحد',
      };
    seen.add(productId);
    const quantity = raw.quantity;
    if (
      !Number.isInteger(quantity) ||
      (quantity as number) < 1 ||
      (quantity as number) > 99
    ) {
      return { ok: false, message: 'الكمية لازم تكون رقمًا صحيحًا بين 1 و 99' };
    }
    const size =
      typeof raw.size === 'string' && raw.size.trim() ? raw.size.trim() : null;
    items.push({ productId, quantity: quantity as number, size });
  }
  if (
    !Number.isInteger(input.dayOfWeek) ||
    (input.dayOfWeek as number) < 0 ||
    (input.dayOfWeek as number) > 6
  ) {
    return {
      ok: false,
      message: 'يوم الأسبوع لازم يكون رقمًا بين 0 (الأحد) و 6 (السبت)',
    };
  }
  const timeOfDay = normalizeHHMM(input.timeOfDay);
  if (!timeOfDay)
    return {
      ok: false,
      message: 'وقت التنفيذ لازم يكون بصيغة HH:MM (مثلاً 10:00)',
    };
  const deliveryType =
    input.deliveryType === undefined || input.deliveryType === null
      ? 'delivery'
      : input.deliveryType;
  if (deliveryType !== 'delivery' && deliveryType !== 'pickup') {
    return { ok: false, message: 'نوع التوصيل لازم يكون delivery أو pickup' };
  }
  if (
    deliveryType === 'delivery' &&
    (typeof input.addressId !== 'string' || !input.addressId.trim())
  ) {
    return {
      ok: false,
      message: 'التوصيل يحتاج عنوانًا — اختر عنوانًا من عناوينك',
    };
  }
  const addressId =
    typeof input.addressId === 'string' && input.addressId.trim()
      ? input.addressId.trim()
      : null;
  const paymentMethod =
    typeof input.paymentMethod === 'string' && input.paymentMethod.trim()
      ? input.paymentMethod.trim()
      : null;
  return {
    ok: true,
    value: {
      name,
      vendorId: input.vendorId.trim(),
      items,
      dayOfWeek: input.dayOfWeek as number,
      timeOfDay,
      addressId,
      deliveryType: deliveryType,
      paymentMethod,
    },
  };
}
