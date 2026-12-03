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
export function monthKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}
/** First / last day ('YYYY-MM-DD') of the calendar month `yyyyMm`. */
export function monthBoundsOf(yyyyMm: string): { first: string; last: string } {
  const [y, m] = yyyyMm.split('-').map(Number);
  const first = dateKey(new Date(y, m - 1, 1));
  const last = dateKey(new Date(y, m, 0));
  return { first, last };
}
/** Last day ('YYYY-MM-DD') of the calendar month containing d. */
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
export function shiftMonthKey(yyyyMm: string, n: number): string {
  const [y, m] = yyyyMm.split('-').map(Number);
  const total = y * 12 + (m - 1) + n;
  const yy = Math.floor(total / 12);
  const mm = total - yy * 12 + 1;
  return `${yy}-${String(mm).padStart(2, '0')}`;
}
