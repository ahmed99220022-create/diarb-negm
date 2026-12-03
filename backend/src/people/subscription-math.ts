// R35 — pure subscription math (D-06/D-16/D-17/D-19). No DB, no Nest:
// every rule the service and the daily scheduler apply is a pure
// function here so it is unit-testable in isolation.
import { monthBoundsOf, shiftMonthKey } from '../calendar';

/** Unpaid calendar months in [firstMonth .. throughMonth] (inclusive),
 *  in order. `paidMonths` is the set of 'YYYY-MM' keys with a ledger
 *  row. Returns [] when firstMonth is null (no obligation yet). */
export function unpaidMonths(
  firstMonth: string | null,
  paidMonths: ReadonlySet<string> | string[],
  throughMonth: string,
): string[] {
  if (!firstMonth) return [];
  const paid = new Set(paidMonths);
  const out: string[] = [];
  let cur = firstMonth;
  let guard = 0;
  while (cur <= throughMonth && guard++ < 1200) {
    if (!paid.has(cur)) out.push(cur);
    cur = shiftMonthKey(cur, 1);
  }
  return out;
}

/** Price in effect during month `yyyyMm` for a plan, from its price
 *  history. A history row covers [validFrom, validTo): the row whose
 *  validFrom is on/before the LAST day of the month and whose validTo
 *  is null or after the FIRST day of the month wins; the latest such
 *  row wins. No history at all (legacy plan / seed plan) falls back
 *  to the plan's current price — the same value the old code used, so
 *  legacy dues are unchanged. This is the D-17 fix: a plan-price edit
 *  is recorded as a new history row, so past unpaid months keep the
 *  price that was in effect when they accrued. */
export function priceAtMonth(
  history: { priceMonthly: number; validFrom: Date | string; validTo?: Date | string | null }[],
  currentPrice: number,
  yyyyMm: string,
): number {
  if (!history.length) return currentPrice;
  const { first, last } = monthBoundsOf(yyyyMm);
  const firstTs = new Date(first + 'T00:00:00').getTime();
  const lastTs = new Date(last + 'T23:59:59').getTime();
  let best: { priceMonthly: number; validFrom: Date | string } | null = null;
  let earliest: { priceMonthly: number; validFrom: Date | string } | null = null;
  for (const h of history) {
    const fromTs = new Date(h.validFrom).getTime();
    if (isNaN(fromTs)) continue;
    if (!earliest || fromTs < new Date(earliest.validFrom).getTime()) earliest = h;
    const toTs = h.validTo ? new Date(h.validTo).getTime() : Infinity;
    if (fromTs <= lastTs && toTs > firstTs) {
      if (!best || fromTs >= new Date(best.validFrom).getTime()) best = h;
    }
  }
  if (best) return Number(best.priceMonthly);
  // No row covers the month: it predates the earliest recorded price
  // change, so the price then was the plan's ORIGINAL price — the
  // earliest history row. (A plan's price only ever changes through
  // updatePlan, which always appends a history row, so the earliest
  // row's price is the price in effect before it.) Falling back to
  // the CURRENT price here would reprice old arrears — the D-17 bug.
  if (earliest) return Number(earliest.priceMonthly);
  return currentPrice;
}

/** R35 suspension rule (spec: due on the 1st, 1-week reminders before
 *  temporary suspension). `owedMonths` counts unpaid months through
 *  the CURRENT month; `dayOfMonth` is today's Cairo day-of-month.
 *  - Active grace never suspends.
 *  - Nothing owed never suspends.
 *  - A whole completed month unpaid (owedMonths >= 2 — the current
 *    month plus at least one earlier one) suspends any day.
 *  - Only the current month unpaid suspends once the reminder week
 *    has elapsed (day 8+ of the month). */
export function shouldSuspendVendor(args: {
  owedMonths: number;
  dayOfMonth: number;
  graceActive: boolean;
}): boolean {
  if (args.graceActive) return false;
  if (args.owedMonths <= 0) return false;
  if (args.owedMonths >= 2) return true;
  return args.dayOfMonth > 7;
}

/** R43 — oldest unpaid month, or null when nothing is owed. First
 *  entry of unpaidMonths (same [firstMonth .. throughMonth] window). */
export function oldestUnpaidMonth(
  firstMonth: string | null,
  paidMonths: ReadonlySet<string> | string[],
  throughMonth: string,
): string | null {
  const unpaid = unpaidMonths(firstMonth, paidMonths, throughMonth);
  return unpaid.length ? unpaid[0] : null;
}

/** R43 — has the reminder week after the OLDEST unpaid month elapsed?
 *  The oldest unpaid month ended more than 7 days before `today`
 *  (last day of that month + 7 days < today). Same rule the owner-load
 *  due sweep already applies (pastGraceWeek): the vendor has had a
 *  full month plus a week of reminders before suspension. Null (nothing
 *  owed) is false. */
export function oldestUnpaidMonthEndedOverWeekAgo(
  oldestUnpaid: string | null,
  today: string,
): boolean {
  if (!oldestUnpaid) return false;
  const { last } = monthBoundsOf(oldestUnpaid);
  const endPlus7 = new Date(last + 'T00:00:00');
  endPlus7.setDate(endPlus7.getDate() + 7);
  return endPlus7.getTime() < new Date(today + 'T00:00:00').getTime();
}

/** R43 — was there a payment on `lastPaidDay` within the last `days`
 *  days before `today` (inclusive)? Same guard the due sweep applies:
 *  a payment in the last 7 days buys a fresh week. Null = no payment. */
export function paidWithinDays(
  lastPaidDay: string | null,
  today: string,
  days: number,
): boolean {
  if (!lastPaidDay) return false;
  const diff = new Date(today + 'T00:00:00').getTime()
    - new Date(lastPaidDay + 'T00:00:00').getTime();
  return diff >= 0 && diff <= days * 86400000;
}

/** R43 — the daily job's suspension predicate. It is
 *  shouldSuspendVendor PLUS the two guards the bare rule assumes
 *  but never checks:
 *  - a whole month (or more) unpaid suspends only once the reminder
 *    week after that oldest month has elapsed (spec: due on the 1st,
 *    1-week reminders, THEN temporary suspension). Without this, the
 *    first run of the job after a deploy suspends every vendor whose
 *    arrears predate the job itself — vendors who never got a single
 *    reminder (live 2026-12-03: 37 seed vendors, arrears from Nov,
 *    suspended by the boot run before any reminder went out).
 *  - a payment in the last 7 days buys a fresh week (same guard as
 *    the due sweep — a paying vendor is never re-suspended the hour
 *    after he paid).
 *  The single-month branch is unchanged: only the current month
 *  unpaid still suspends on day 8+ (the reminder week IS the first
 *  7 days of that month, during which the job reminds daily). */
export function shouldSuspendVendorDaily(args: {
  owedMonths: number;
  dayOfMonth: number;
  graceActive: boolean;
  oldestUnpaidMonth: string | null;
  today: string;
  lastPaidDay: string | null;
}): boolean {
  if (!shouldSuspendVendor(args)) return false;
  if (args.owedMonths >= 2
    && !oldestUnpaidMonthEndedOverWeekAgo(args.oldestUnpaidMonth, args.today)) return false;
  if (paidWithinDays(args.lastPaidDay, args.today, 7)) return false;
  return true;
}

/** Which months a cash payment of `count` months settles: the earliest
 *  unpaid months first (oldest arrears first), continuing into future
 *  months as prepayment once every month through `currentMonth` is
 *  paid. `firstMonth` is the first month of the obligation (null = no
 *  obligation — settles the current month). */
export function pickSettlementMonths(args: {
  firstMonth: string | null;
  paidMonths: ReadonlySet<string> | string[];
  count: number;
  currentMonth: string;
}): string[] {
  const paid = new Set(args.paidMonths);
  const out: string[] = [];
  let cur = args.firstMonth ?? args.currentMonth;
  let guard = 0;
  while (out.length < args.count && guard++ < 1200) {
    if (!paid.has(cur)) out.push(cur);
    cur = shiftMonthKey(cur, 1);
  }
  return out;
}
