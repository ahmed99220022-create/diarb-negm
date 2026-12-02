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
