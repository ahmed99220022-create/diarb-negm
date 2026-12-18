// Dues pending grace/due context (batch gaps 2026-12-15) — pure.
// A dues row must say WHICH phase it is in, not just an amount:
// still inside the grace window (pending — not yet enforceable),
// past grace (due now), suspended, or settled. Dates are Cairo
// calendar days (YYYY-MM-DD strings compare lexicographically).
export type DuesPhase = 'pending_grace' | 'due' | 'suspended' | 'settled';

export interface DuesContext {
  phase: DuesPhase;
  /** Subscription period end (the due date), YYYY-MM-DD or null. */
  dueDate: string | null;
  graceUntil: string | null;
  /** Whole days from today until grace ends (negative = past). */
  daysToGraceEnd: number | null;
  contextAr: string;
}

function dayOf(v: unknown): string | null {
  if (!v) return null;
  // Only scalar text can carry a YYYY-MM-DD day; objects stringified
  // to '[object Object]' never matched the regex anyway.
  const s =
    v instanceof Date
      ? v.toISOString()
      : typeof v === 'string'
        ? v
        : typeof v === 'number' || typeof v === 'bigint'
          ? String(v)
          : '';
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  return m ? m[1] : null;
}

function daysBetween(fromDay: string, toDay: string): number {
  const a = Date.parse(`${fromDay}T00:00:00Z`);
  const b = Date.parse(`${toDay}T00:00:00Z`);
  return Math.round((b - a) / 86400000);
}

export function duesContext(
  row: {
    status?: string | null;
    owedAmount?: number | string | null;
    endsAt?: unknown;
    graceUntil?: unknown;
  },
  todayCairo: string,
): DuesContext {
  const dueDate = dayOf(row.endsAt);
  const graceUntil = dayOf(row.graceUntil);
  const owed = Number(row.owedAmount ?? 0);
  const daysToGraceEnd = graceUntil
    ? daysBetween(todayCairo, graceUntil)
    : null;
  let phase: DuesPhase;
  if (row.status === 'suspended') phase = 'suspended';
  else if (owed <= 0) phase = 'settled';
  else if (graceUntil && todayCairo <= graceUntil) phase = 'pending_grace';
  else phase = 'due';
  const contextAr =
    phase === 'settled'
      ? 'مسدد — لا مستحق معلّق'
      : phase === 'pending_grace'
        ? `مستحق معلّق داخل المهلة حتى ${graceUntil} (${daysToGraceEnd === 0 ? 'آخر يوم مهلة اليوم' : `باقي ${daysToGraceEnd} يوم مهلة`})${dueDate ? ` — الاستحقاق الأصلي ${dueDate}` : ''}`
        : phase === 'suspended'
          ? `موقوف بسبب مستحق فاتت مهلته${graceUntil ? ` (انتهت ${graceUntil})` : ''}${dueDate ? ` — الاستحقاق الأصلي ${dueDate}` : ''}`
          : `مستحق واجب الدفع دلوقتي${graceUntil ? ` — المهلة انتهت ${graceUntil}` : ''}${dueDate ? ` — الاستحقاق الأصلي ${dueDate}` : ''}`;
  return { phase, dueDate, graceUntil, daysToGraceEnd, contextAr };
}
