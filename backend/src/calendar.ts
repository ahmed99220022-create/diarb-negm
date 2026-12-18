// R35 (D-06/D-16) — calendar-month helpers. Deliberately
// dependency-free (no Nest imports): the pure subscription math
// (people/subscription-math.ts) imports from here so it stays
// unit-testable under jest, where common.ts cannot load (it pulls in
// @nestjs/jwt, an ESM module). common.ts re-exports these, so
// existing callers keep importing from '../common' unchanged.
// All helpers use local date getters — the app pins TZ=Africa/Cairo
// in main.ts before any Date is built.
function dateKey(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 'YYYY-MM' key of the calendar month containing d. */
// مفتاح شهر تقويمي بصيغة YYYY-MM لتاريخ ما.
export function monthKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}
/** First / last day ('YYYY-MM-DD') of the calendar month `yyyyMm`. */
// أول وآخر يوم (YYYY-MM-DD) من شهر تقويمي ما.
export function monthBoundsOf(yyyyMm: string): { first: string; last: string } {
  const [y, m] = yyyyMm.split('-').map(Number);
  const first = dateKey(new Date(y, m - 1, 1));
  const last = dateKey(new Date(y, m, 0));
  return { first, last };
}
/** Last day ('YYYY-MM-DD') of the calendar month containing d. */
// آخر يوم من الشهر الذي فيه هذا التاريخ.
export function endOfCalendarMonth(d: Date): string {
  return monthBoundsOf(monthKey(d)).last;
}
/** Last day ('YYYY-MM-DD') of the calendar month `months` ahead of d's
 *  month (months may be 0 or negative). */
export function endOfCalendarMonthShifted(d: Date, months: number): string {
  const [y, m] = monthKey(d).split('-').map(Number);
  const total = y * 12 + (m - 1) + months;
  const yy = Math.floor(total / 12);
  const mm = total - yy * 12 + 1;
  return monthBoundsOf(`${yy}-${String(mm).padStart(2, '0')}`).last;
}
/** Shift a 'YYYY-MM' key by n months (n may be negative). */
// مفتاح الشهر بعد إزاحة N شهر (سالب للرجوع) — لتتبع الشهور غير المدفوعة.
export function shiftMonthKey(yyyyMm: string, n: number): string {
  const [y, m] = yyyyMm.split('-').map(Number);
  const total = y * 12 + (m - 1) + n;
  const yy = Math.floor(total / 12);
  const mm = total - yy * 12 + 1;
  return `${yy}-${String(mm).padStart(2, '0')}`;
}
/** النموذج المتدحرج (أحمد 2026-12-09): نفس يوم الشهر بعد n شهرًا
 *  تقويميًا — مع التثبيت على آخر يوم حين لا يوجد اليوم نفسه في
 *  الشهر الهدف (31 يناير + شهر = 28 فبراير). «شهر من ضغطة تم
 *  الاستلام» يعني هذا التاريخ بالذات، لا أول الشهر ولا آخره. */
export function addCalendarMonth(d: Date | string, n = 1): string {
  const dt =
    typeof d === 'string' ? new Date(d.length > 10 ? d : d + 'T00:00:00') : d;
  const y = dt.getFullYear();
  const m = dt.getMonth();
  const day = dt.getDate();
  const total = y * 12 + m + n;
  const yy = Math.floor(total / 12);
  const mm = total - yy * 12;
  const lastDay = new Date(yy, mm + 1, 0).getDate();
  return dateKey(new Date(yy, mm, Math.min(day, lastDay)));
}
/** R4-D426 — calendar-day arithmetic on 'YYYY-MM-DD' strings.
 *  Date-only math goes through UTC midnights of the DATE ITSELF, so
 *  a Cairo DST week (167h/169h between local midnights) can never
 *  shift the result by a day the way `now + n*86400000` + local
 *  getters does near midnight, and a 7-calendar-day difference is
 *  exactly 7 even when it spans the autumn fall-back (169h). */
export function addCalendarDays(day: string, n: number): string {
  const [y, m, d] = day.slice(0, 10).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  const p = (x: number) => String(x).padStart(2, '0');
  return `${dt.getUTCFullYear()}-${p(dt.getUTCMonth() + 1)}-${p(dt.getUTCDate())}`;
}
/** Whole calendar days from `fromDay` to `toDay` (negative if
 *  toDay is earlier). Both 'YYYY-MM-DD'. DST-proof: see above. */
export function calendarDayDiff(fromDay: string, toDay: string): number {
  const parse = (s: string) => {
    const [y, m, d] = s.slice(0, 10).split('-').map(Number);
    return Date.UTC(y, m - 1, d);
  };
  return Math.round((parse(toDay) - parse(fromDay)) / 86400000);
}
/** R4-D426 — the Cairo calendar day of an instant, via Intl with an
 *  explicit zone: correct even if the process TZ pinning (main.ts)
 *  is missing (scripts/tests — TZ-08), unlike local getters, and
 *  never the UTC day (00:30 Cairo is still «yesterday» in UTC). */
export function cairoDayStr(
  d: Date | string | null | undefined,
): string | null {
  return dayStrInTz(d, 'Africa/Cairo');
}

const cairoPartsFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Africa/Cairo',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});
function cairoWallParts(instant: Date): {
  y: number;
  m: number;
  d: number;
  hh: number;
  mm: number;
  ss: number;
} {
  const parts = Object.fromEntries(
    cairoPartsFmt.formatToParts(instant).map((p) => [p.type, Number(p.value)]),
  );
  return {
    y: parts.year,
    m: parts.month,
    d: parts.day,
    hh: parts.hour % 24,
    mm: parts.minute,
    ss: parts.second,
  };
}
/** Instant at which Cairo wall-clock midnight STARTS `day`
 *  ('YYYY-MM-DD'). On the spring-forward day midnight does not
 *  exist (00:00 jumps to 01:00) — the first instant of that Cairo
 *  day is returned. Intl offset iteration, no manual offset table,
 *  so it follows Egypt's DST rules wherever the process runs. */
export function cairoDayStartInstant(day: string): Date {
  const [y, m, d] = day.slice(0, 10).split('-').map(Number);
  const wallAsUtc = Date.UTC(y, m - 1, d);
  let candidate = wallAsUtc;
  const seen: number[] = [];
  for (let i = 0; i < 4; i++) {
    const p = cairoWallParts(new Date(candidate));
    const offset =
      Date.UTC(p.y, p.m - 1, p.d, p.hh, p.mm, p.ss) -
      Math.floor(candidate / 1000) * 1000;
    const next = wallAsUtc - offset;
    if (next === candidate) return new Date(candidate);
    seen.push(next);
    candidate = next;
  }
  // Oscillation = nonexistent wall time (spring-forward midnight):
  // the later candidate is the first instant of the target day.
  return new Date(Math.max(...seen));
}
/** R4-D422 — the next Cairo midnight strictly after `now`, and the
 *  delay until it. The daily job aligns to this instead of
 *  boot+24h, so day-boundary transitions (suspension, trial/fee
 *  expiry, commission statement) fire at the boundary they are
 *  due, in both DST directions (23h/25h days included). */
export function nextCairoMidnight(now: Date): Date {
  const today = cairoDayStr(now)!;
  let start = cairoDayStartInstant(addCalendarDays(today, 1));
  if (start.getTime() <= now.getTime()) {
    start = cairoDayStartInstant(addCalendarDays(today, 2));
  }
  return start;
}
export function msUntilNextCairoMidnight(now: Date): number {
  return Math.max(0, nextCairoMidnight(now).getTime() - now.getTime());
}

/** R46 (grace-date) — the calendar day of an instant in a NAMED IANA
 *  timezone (e.g. the acting owner's browser TZ, 'Asia/Kuwait').
 *  dayStr() in common.ts reads the SERVER-local calendar (Africa/Cairo,
 *  pinned in main.ts): an owner acting at 00:41 Kuwait on Dec 4 is
 *  23:41 Cairo on Dec 3, so a Cairo «today» reads as «yesterday» for
 *  one hour every night (00:00–01:00 Kuwait) — the same
 *  yesterday-for-hours class the dayStr comment documents for UTC,
 *  shifted by the 1h Cairo/Kuwait offset. A grace is the owner's own
 *  instrument, so its «today+7» must be counted in the GRANTOR's
 *  calendar, not the server's: live 2026-12-04 00:41–00:53 +03 the 37
 *  reactivations stored graceUntil 2026-12-10 (Cairo Dec 3 + 7) while
 *  the owner granted on Dec 4 and expected 2026-12-11. Intl does the
 *  zone math (no manual offset); an unknown/empty zone falls back to
 *  the local-getter day (Cairo in the app) so a bad client value can
 *  never break the grant. Lives here (not common.ts) so it stays
 *  unit-testable under jest. */
export function dayStrInTz(
  d: Date | string | null | undefined,
  tz?: string | null,
): string | null {
  const localDay = (): string | null => {
    if (d == null) return null;
    if (typeof d === 'string') {
      if (d.length > 10 && d.includes('T')) return localDayOf(new Date(d));
      return d.slice(0, 10);
    }
    if (d instanceof Date) return localDayOf(d);
    return String(d).slice(0, 10);
  };
  const localDayOf = (dt: Date): string | null =>
    isNaN(dt.getTime()) ? null : dateKey(dt);
  if (!tz || typeof tz !== 'string') return localDay();
  const instant = d instanceof Date ? d : d == null ? null : new Date(d);
  if (instant == null || isNaN(instant.getTime())) return localDay();
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(instant);
  } catch {
    return localDay();
  }
}
