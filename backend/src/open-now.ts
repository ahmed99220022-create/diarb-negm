// «فاتح دلوقتي» (better-features فكرة 5) — دوال نقية بلا Nest وبلا DB،
// تُختبر مباشرة (open-now.spec.ts) ويشاركها الكتالوج (قائمة التجار +
// شارة الفاتح/المغلق) ولوحة التاجر (حفظ مواعيد العمل والإجازة).
//
// الحد الأدنى من ميزة «مغلق/إجازة + مواعيد عمل» (فرع fix-f32-feat-
// vendorops غير المدموج): نفس أسماء الحقول ونفس دلالاتها حرفيًا
// (workingDays / workingHours / closedFrom / closedUntil /
// closedReason) ونفس اسم الدالة vendorClosedStatus، عشان لما فرع
// vendorops يندمج يبقى الدمج إزالة تكرار مش توحيد تصميمين. اللي مش
// هنا عمدًا: وقت التجهيز (defaultPrepMinutes) وتنبيه المخزون والطلبات
// المجدولة — دي بتاعة vendorops، مش بتاعة الشريحة دي.
//
// كل حسابات الساعة بتوقيت مصر (Africa/Cairo): أيام/ساعات العمل
// وتواريخ الإجازة محلية للقاهرة، مش UTC بتاع السيرفر. نطاق الإجازة
// شامل الطرفين (من يوم البداية لحد يوم النهاية). تاجر مظبطش حاجة
// خالص يبقى فاتح على طول — ده سلوك النهاردة لكل التجار الموجودين.
export interface VendorClosedSettings {
  /** أرقام أيام العمل: 0 = الأحد … 6 = السبت (JS getDay).
   *  null/undefined = كل يوم (بلا قيد). */
  workingDays?: number[] | null;
  /** ساعات العمل {from: "HH:MM", to: "HH:MM"} بتوقيت القاهرة.
   *  null/undefined = بلا قيد ساعات. */
  workingHours?: { from: string; to: string } | null;
  /** نطاق الإجازة YYYY-MM-DD شامل الطرفين.
   *  الاتنين null = مفيش إجازة. واحد من غير التاني غير صالح. */
  closedFrom?: string | null;
  closedUntil?: string | null;
  /** سبب حر يظهر للعميل والمحل في إجازة. */
  closedReason?: string | null;
}

export type VendorClosedReason = 'vacation' | 'day_off' | 'outside_hours';
export interface VendorClosedStatus {
  closed: boolean;
  reason: VendorClosedReason | null;
  /** لحظة إعادة الفتح (بتوقيت القاهرة)، null والمحل فاتح. */
  reopensAt: Date | null;
  /** رسالة عربية للعميل، null والمحل فاتح. */
  messageAr: string | null;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function isValidDateStr(s: string): boolean {
  if (!DATE_RE.test(s)) return false;
  const d = new Date(`${s}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function hhmmToMinutes(t: string): number {
  const [h, m] = t.split(':').map(Number);
  return h * 60 + m;
}

/** PHASE7-PERF: Intl.DateTimeFormat construction is ~150µs and
 *  cairoParts runs once per vendor on every list render (100× per
 *  GET /vendors) — CPU profile on f1cac0e put cairoParts at 34.7%
 *  of all API CPU under auth-vendors load. Formatters are stateless
 *  and reusable, so hoist them to module scope (same precedent as
 *  calendar.ts cairoPartsFmt / refund-rules.ts CAIRO_FMT). Output is
 *  byte-identical: same locales, options and time zone. */
const CAIRO_DATE_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Africa/Cairo',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
const CAIRO_TIME_FMT = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Africa/Cairo',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
const CAIRO_AR_DATE_FMT = new Intl.DateTimeFormat('ar-EG', {
  timeZone: 'Africa/Cairo',
  weekday: 'long',
  day: 'numeric',
  month: 'long',
});
const CAIRO_AR_TIME_FMT = new Intl.DateTimeFormat('ar-EG', {
  timeZone: 'Africa/Cairo',
  hour: '2-digit',
  minute: '2-digit',
});

/** أجزاء لحظة ما بتوقيت القاهرة (Intl، فقواعد التوقيت الصيفي من
 *  المنصة مش من إزاحة مكتوبة بالإيد). */
export function cairoParts(d: Date): {
  date: string;
  weekday: number;
  minutes: number;
} {
  const parts = CAIRO_DATE_FMT.formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  const date = `${get('year')}-${get('month')}-${get('day')}`;
  const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
  const [hh, mm] = CAIRO_TIME_FMT.format(d).split(':').map(Number);
  return { date, weekday, minutes: hh * 60 + mm };
}

/** YYYY-MM-DD زائد n يوم (حساب على ظهر UTC، بلا إزاحة DST). */
export function addDays(dateStr: string, n: number): string {
  const d = new Date(`${dateStr}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** تاريخ+وقت القاهرة كعبارة عربية، مثال «يوم الأحد 13 ديسمبر،
 *  الساعة 10:00 ص» — سطر إعادة الفتح جوه رسالة الإغلاق. */
export function formatCairoAr(d: Date): string {
  const date = CAIRO_AR_DATE_FMT.format(d);
  const time = CAIRO_AR_TIME_FMT.format(d);
  return `يوم ${date}، الساعة ${time}`;
}

/** لحظة القاهرة لتاريخ + "HH:MM" — بتتبنى بالإزاحة من ظهر UTC وبعدين
 *  تتصحح: القاهرة UTC+2/+3، فظهر UTC هو دايمًا نفس تاريخ القاهرة،
 *  ووقت الحائط بيتظبط بإزاحة المنطقة المقروءة من Intl. */
function cairoDateTime(dateStr: string, hhmm: string): Date {
  const [hh, mm] = hhmm.split(':').map(Number);
  let guess = new Date(
    Date.UTC(
      Number(dateStr.slice(0, 4)),
      Number(dateStr.slice(5, 7)) - 1,
      Number(dateStr.slice(8, 10)),
      hh,
      mm,
      0,
      0,
    ),
  );
  for (let i = 0; i < 2; i++) {
    const parts = cairoParts(guess);
    const offsetMin =
      hh * 60 +
      mm -
      parts.minutes +
      (parts.date === dateStr ? 0 : parts.date < dateStr ? 24 * 60 : -24 * 60);
    if (offsetMin === 0) break;
    guess = new Date(guess.getTime() + offsetMin * 60000);
  }
  return guess;
}

function isWorkingDay(v: VendorClosedSettings, dateStr: string): boolean {
  const days = v.workingDays;
  if (!days || !days.length) return true;
  return days.includes(new Date(`${dateStr}T12:00:00Z`).getUTCDay());
}

function isOnVacation(v: VendorClosedSettings, dateStr: string): boolean {
  if (!v.closedFrom || !v.closedUntil) return false;
  return dateStr >= v.closedFrom && dateStr <= v.closedUntil;
}

/** أقرب لحظة فتح عند/بعد `fromDate` (تاريخ قاهرة)، بمسح 14 يوم
 *  قدّام: أول يوم شغل مش إجازة على ساعة الفتح (workingHours.from،
 *  أو 00:00 لما مفيش ساعات متظبطة). */
function nextOpenAt(v: VendorClosedSettings, fromDate: string): Date | null {
  const openAt = v.workingHours?.from ?? '00:00';
  for (let i = 0; i < 14; i++) {
    const d = addDays(fromDate, i);
    if (isOnVacation(v, d)) continue;
    if (!isWorkingDay(v, d)) continue;
    return cairoDateTime(d, openAt);
  }
  return null;
}

/** التاجر مقفول في اللحظة دي؟ وامتى يفتح تاني؟ الترتيب: نطاق
 *  الإجازة، بعدين يوم العمل، بعدين ساعات العمل. إعداد مش متظبط
 *  عمره ما يقفل المحل (تاجر مظبطش حاجة فاتح على طول — سلوك
 *  النهاردة لكل التجار الموجودين). */
export function vendorClosedStatus(
  v: VendorClosedSettings,
  now: Date,
): VendorClosedStatus {
  const open: VendorClosedStatus = {
    closed: false,
    reason: null,
    reopensAt: null,
    messageAr: null,
  };
  const { date, minutes } = cairoParts(now);
  const wh = v.workingHours ?? null;
  const openMin = wh ? hhmmToMinutes(wh.from) : null;
  const closeMin = wh ? hhmmToMinutes(wh.to) : null;
  // Food-extra F-16: small hours inside an overnight window belong
  // to yesterday's working day / vacation range.
  const effDate =
    openMin !== null &&
    closeMin !== null &&
    openMin > closeMin &&
    minutes < closeMin
      ? addDays(date, -1)
      : date;
  const weekday = new Date(`${effDate}T12:00:00Z`).getUTCDay();

  const closed = (
    reason: VendorClosedReason,
    reopensAt: Date | null,
    extra: string,
  ): VendorClosedStatus => {
    const reopenTxt = reopensAt
      ? ` — يفتح مجددًا ${formatCairoAr(reopensAt)}`
      : '';
    return {
      closed: true,
      reason,
      reopensAt,
      messageAr: `المحل مغلق حاليًا${extra}${reopenTxt}`,
    };
  };

  // دوام عابر منتصف الليل (16:00–01:00): بعد منتصف الليل وقبل
  // الإغلاق المحل مفتوح لو أمس كان يوم عمل ومش إجازة (P1-9).
  if (
    wh &&
    openMin !== null &&
    closeMin !== null &&
    closeMin <= openMin &&
    minutes < closeMin
  ) {
    const yesterday = addDays(date, -1);
    const yWeekday = new Date(`${yesterday}T12:00:00Z`).getUTCDay();
    if (
      !isOnVacation(v, yesterday) &&
      (!v.workingDays?.length || v.workingDays.includes(yWeekday))
    )
      return open;
  }
  // 1 — إجازة (نطاق شامل الطرفين).
  if (isOnVacation(v, effDate)) {
    const reason = v.closedReason?.trim() ? ` (${v.closedReason.trim()})` : '';
    const reopen = nextOpenAt(v, addDays(v.closedUntil!, 1));
    // formatCairoAr بيبدأ بـ «يوم …» — هنا بناخد نص التاريخ بس.
    const untilDay = formatCairoAr(
      cairoDateTime(v.closedUntil!, wh?.to ?? '23:59'),
    ).split('،')[0];
    return closed('vacation', reopen, ` — في إجازة حتى ${untilDay}${reason}`);
  }
  // 2 — مش يوم شغل.
  if (v.workingDays?.length && !v.workingDays.includes(weekday)) {
    return closed(
      'day_off',
      nextOpenAt(v, addDays(date, 1)),
      ' — اليوم ليس من أيام العمل',
    );
  }
  // 3 — برّه ساعات العمل.
  if (wh && openMin !== null && closeMin !== null) {
    // Food-extra F-16: overnight window (from > to, e.g. 12:00-01:00):
    // open from `from` through midnight until `to`. The small-hours
    // part belongs to YESTERDAY's working day/vacation, already
    // checked above against today — recheck yesterday for it.
    if (openMin > closeMin) {
      if (minutes >= openMin || minutes < closeMin) return open;
      return closed(
        'outside_hours',
        cairoDateTime(date, wh.from),
        ` — يفتح اليوم الساعة ${wh.from}`,
      );
    }
    if (minutes < openMin) {
      return closed(
        'outside_hours',
        cairoDateTime(date, wh.from),
        ` — يفتح اليوم الساعة ${wh.from}`,
      );
    }
    if (minutes >= closeMin) {
      return closed(
        'outside_hours',
        nextOpenAt(v, addDays(date, 1)),
        ' — انتهت ساعات العمل اليوم',
      );
    }
  }
  return open;
}

/** هل التاجر فاتح في اللحظة دي؟ اختصار فوق vendorClosedStatus
 *  للفلتر (GET /vendors?openNow=1) وشريحة الفرونت. */
export function isOpenNow(v: VendorClosedSettings, now: Date): boolean {
  return !vendorClosedStatus(v, now).closed;
}

// ---------------------------------------------------------------------------
// التحقق (بيرمي Error برسالة عربية؛ الخدمة بتحولها لـ 400). مشترك بين
// PATCH ملف التاجر ومسار إنشاء التاجر.
// ---------------------------------------------------------------------------

/** تطبيع + تحقق من جسم PATCH مواعيد العمل/الإجازة. المفاتيح الغايبة
 *  بتفضل `undefined` (تتساب زي ما هي)؛ null الصريح بيمسح الحقل. */
export function validateVendorClosedInput(b: {
  workingDays?: unknown;
  workingHours?: unknown;
  closedFrom?: unknown;
  closedUntil?: unknown;
  closedReason?: unknown;
}): {
  workingDays?: number[] | null;
  workingHours?: { from: string; to: string } | null;
  closedFrom?: string | null;
  closedUntil?: string | null;
  closedReason?: string | null;
} {
  const out: ReturnType<typeof validateVendorClosedInput> = {};
  if (b.workingDays !== undefined) {
    if (b.workingDays === null) {
      out.workingDays = null;
    } else {
      if (!Array.isArray(b.workingDays))
        throw new Error(
          'أيام العمل يجب أن تكون قائمة بأرقام الأيام (0 = الأحد … 6 = السبت)',
        );
      const days = [...new Set(b.workingDays.map((d) => Number(d)))];
      if (days.some((d) => !Number.isInteger(d) || d < 0 || d > 6))
        throw new Error(
          'أيام العمل يجب أن تكون أرقامًا من 0 (الأحد) إلى 6 (السبت)',
        );
      if (!days.length)
        throw new Error('اختر يوم عمل واحدًا على الأقل أو امسح القائمة كلها');
      out.workingDays = days.sort((x, y) => x - y);
    }
  }
  if (b.workingHours !== undefined) {
    if (b.workingHours === null) {
      out.workingHours = null;
    } else {
      const wh = b.workingHours as { from?: unknown; to?: unknown };
      if (!wh || typeof wh !== 'object')
        throw new Error('ساعات العمل يجب أن تكون {from: "HH:MM", to: "HH:MM"}');
      const from = typeof wh.from === 'string' ? wh.from.trim() : '';
      const to = typeof wh.to === 'string' ? wh.to.trim() : '';
      // Food-extra F-16: overnight hours are real (cafe 12:00-01:00):
      // from > to means "closes after midnight", only from == to is
      // meaningless.
      if (!HHMM_RE.test(from) || !HHMM_RE.test(to) || from === to) {
        throw new Error(
          'ساعات العمل يجب أن تكون بصيغة HH:MM وساعة البدء مختلفة عن ساعة الإغلاق (الإغلاق بعد منتصف الليل مسموح، مثال: من 12:00 إلى 01:00)',
        );
      }
      out.workingHours = { from, to };
    }
  }
  let from: string | null | undefined;
  let until: string | null | undefined;
  if (b.closedFrom !== undefined) {
    if (b.closedFrom === null) {
      out.closedFrom = null;
      from = null;
    } else {
      if (
        typeof b.closedFrom !== 'string' ||
        !isValidDateStr(b.closedFrom.trim())
      )
        throw new Error('تاريخ بداية الإجازة يجب أن يكون بصيغة YYYY-MM-DD');
      out.closedFrom = b.closedFrom.trim();
      from = out.closedFrom;
    }
  }
  if (b.closedUntil !== undefined) {
    if (b.closedUntil === null) {
      out.closedUntil = null;
      until = null;
    } else {
      if (
        typeof b.closedUntil !== 'string' ||
        !isValidDateStr(b.closedUntil.trim())
      )
        throw new Error('تاريخ نهاية الإجازة يجب أن يكون بصيغة YYYY-MM-DD');
      out.closedUntil = b.closedUntil.trim();
      until = out.closedUntil;
    }
  }
  // نطاق نصه ممسوح (طرف null والتاني متظبط) غير صالح لما المفتاحين
  // اتبعتوا مع بعض؛ مفتاح واحد لوحده بيحتفظ بالطرف التاني المخزّن
  // (الخدمة بتدمج قبل التحقق — شوف assertWholeVacationRange).
  if (
    from !== undefined &&
    until !== undefined &&
    (from === null) !== (until === null)
  ) {
    throw new Error('حدّد تاريخي بداية الإجازة ونهايتها معًا، أو امسحهما معًا');
  }
  if (from && until && from > until)
    throw new Error('تاريخ بداية الإجازة يجب ألا يكون بعد تاريخ نهايتها');
  if (b.closedReason !== undefined) {
    if (b.closedReason === null) {
      out.closedReason = null;
    } else {
      if (typeof b.closedReason !== 'string')
        throw new Error('سبب الإجازة يجب أن يكون نصًا');
      out.closedReason = b.closedReason.trim().slice(0, 200) || null;
    }
  }
  return out;
}

/** نطاق الإجازة بعد دمج الـ PATCH (القيم المخزنة + الباتش) لازم
 *  يبقى كامل: الطرفين متظبطين أو الطرفين ممسوحين. */
export function assertWholeVacationRange(
  closedFrom: string | null | undefined,
  closedUntil: string | null | undefined,
): void {
  if ((closedFrom == null) !== (closedUntil == null)) {
    throw new Error('حدّد تاريخي بداية الإجازة ونهايتها معًا، أو امسحهما معًا');
  }
  if (closedFrom && closedUntil && closedFrom > closedUntil) {
    throw new Error('تاريخ بداية الإجازة يجب ألا يكون بعد تاريخ نهايتها');
  }
}

const WEEKDAY_AR_OPEN_NOW = [
  'الأحد',
  'الاثنين',
  'الثلاثاء',
  'الأربعاء',
  'الخميس',
  'الجمعة',
  'السبت',
];

/** هل التاجر مقفول في يوم معين (إجازة أو مش يوم شغل)؟ — لفحص
 *  التوافر باليوم (availability) وقايمة المواعيد المتأثرة بإغلاق
 *  طارئ. الساعات مش هنا: اليوم نفسه مفتوح أو مقفول. */
export function vendorClosedOnDate(
  v: VendorClosedSettings,
  dateStr: string,
): { closed: boolean; reasonAr: string | null } {
  if (!isValidDateStr(dateStr))
    return { closed: true, reasonAr: 'التاريخ غير صحيح' };
  if (isOnVacation(v, dateStr)) {
    return { closed: true, reasonAr: `المحل في إجازة حتى يوم ${dateStr}` };
  }
  if (!isWorkingDay(v, dateStr)) {
    return {
      closed: true,
      reasonAr: `المحل لا يعمل يوم ${WEEKDAY_AR_OPEN_NOW[new Date(`${dateStr}T12:00:00Z`).getUTCDay()]}`,
    };
  }
  return { closed: false, reasonAr: null };
}

/** هل موعد (تاريخ + بداية [+ نهاية]) جوه مواعيد عمل التاجر؟ —
 *  إعادة جدولة مواعيد العملاء عند إجازة طارئة (Ahmed 2026-12-09):
 *  الموعد الجديد لازم يبقى برّه أي إجازة، وفي يوم شغل، وجوه ساعات
 *  العمل (لما تكون متظبطة). endTime اختياري: لو مش مبعوت بيتحسب
 *  ساعة واحدة من البداية. بلا أي قيد متظبط (تاجر مظبطش حاجة) كل
 *  موعد متاح — نفس سلوك «فاتح على طول». */
export function vendorSlotAvailable(
  v: VendorClosedSettings,
  dateStr: string,
  startTime: string,
  endTime?: string,
): { ok: boolean; reasonAr: string | null } {
  if (!isValidDateStr(dateStr))
    return { ok: false, reasonAr: 'التاريخ غير صحيح — لازم YYYY-MM-DD' };
  if (!HHMM_RE.test(startTime))
    return { ok: false, reasonAr: 'وقت البداية غير صحيح — لازم HH:MM' };
  const end =
    endTime && HHMM_RE.test(endTime) ? endTime : addMinutes(startTime, 60);
  const sMin0 = hhmmToMinutes(startTime);
  // Food-extra F-08: UNWRAPPED duration — 23:00 + 2h ends 01:00 and
  // the old wrapped compare (60 > close) let it slip past closing.
  let durationMin = hhmmToMinutes(end) - sMin0;
  if (durationMin <= 0) durationMin += 1440;
  const wh0 = v.workingHours ?? null;
  // Food-extra F-16: a small-hours start inside an overnight window
  // belongs to the previous working day.
  const overnight = !!wh0 && hhmmToMinutes(wh0.from) > hhmmToMinutes(wh0.to);
  const effectiveDate =
    overnight && sMin0 < hhmmToMinutes(wh0.to) ? addDays(dateStr, -1) : dateStr;
  const day = vendorClosedOnDate(v, effectiveDate);
  if (day.closed) return { ok: false, reasonAr: day.reasonAr };
  const sMin = sMin0;
  let eMin = hhmmToMinutes(end);
  if (eMin <= sMin) eMin += 1440;
  if (eMin > 1440) {
    const next = vendorClosedOnDate(v, addDays(effectiveDate, 1));
    if (next.closed) return { ok: false, reasonAr: next.reasonAr };
  }
  const wh = wh0;
  if (wh) {
    if (!slotWithinWorkingHours(wh, sMin0, durationMin)) {
      return {
        ok: false,
        reasonAr: `خارج مواعيد عمل المحل (${wh.from}–${wh.to})`,
      };
    }
  }
  return { ok: true, reasonAr: null };
}

/** Food-extra F-08/F-16: is [startMin, startMin+durationMin) inside
 *  the working window? Overnight windows (from > to) wrap past
 *  midnight; the slot end is compared UNWRAPPED, so 23:00+2h against
 *  a 23:59 close is refused instead of wrapping to 01:00 and passing. */
export function slotWithinWorkingHours(
  wh: { from: string; to: string },
  startMin: number,
  durationMin: number,
): boolean {
  if (!HHMM_RE.test(wh.from) || !HHMM_RE.test(wh.to)) return false;
  const fromMin = hhmmToMinutes(wh.from);
  const toMin = hhmmToMinutes(wh.to);
  if (fromMin === toMin) return false;
  const windowLen = toMin > fromMin ? toMin - fromMin : toMin + 1440 - fromMin;
  const offset = (startMin - fromMin + 1440) % 1440;
  return offset + durationMin <= windowLen;
}

/** نهاية HH:MM زائد دقائق (اللفّة هنا للعرض/الحساب بس — المقارنات
 *  في vendorSlotAvailable رقمية غير ملفوفة). */
function addMinutes(t: string, mins: number): string {
  const total = hhmmToMinutes(t) + mins;
  const hh = Math.floor(total / 60) % 24;
  const mm = total % 60;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}
