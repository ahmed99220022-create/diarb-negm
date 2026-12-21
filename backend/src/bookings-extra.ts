// Bookings-extra adversarial fixes (2026-12-21) — pure helpers shared
// by commerce + service-requests so the rules are unit-testable
// without the full Nest/TypeORM chain.

/** Arabic-aware patient-name normalisation for follow-up identity:
 *  whitespace + ة/ه, ى/ي, hamza forms, ؤ/و, ئ/ي, diacritics and
 *  tatweel all fold to one spelling, so «فاطمة» and «فاطمه» (or a
 *  name typed with تشكيل) are the SAME patient for counting. */
export function normalizePatientNameArabic(name: string): string {
  return String(name ?? '')
    .normalize('NFKC')
    .replace(/[ً-ٰٟـ]/g, '')
    .replace(/[إأآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .trim()
    .replace(/\s+/g, ' ');
}

export interface FollowUpRow {
  userId?: string | null;
  patientName?: string | null;
  visitReason?: string | null;
  status: string;
  date: string;
  startTime: string;
  createdAt?: Date | string | null;
  receiptStatus?: string | null;
  paymentStatus?: string | null;
}

/** Follow-up (إعادة) counting that cannot be gamed:
 *  - the prior consultation must have actually HAPPENED: completed,
 *    or confirmed with its appointment already past AND before the
 *    new booking's appointment. An unpaid awaiting booking, a
 *    no-show, a cancelled row, or a future consultation never
 *    unlocks / resets follow-ups.
 *  - identity is the booking account (userId) plus the normalised
 *    patient name — knowing a patient's name is not enough. When
 *    the caller's own account name IS the patient name
 *    (nameIdentity), rows booked for him by family also count.
 *  - used follow-ups are live reservations (awaiting not stale /
 *    confirmed / completed) after that consultation; a reserved
 *    future follow-up consumes its ordinal so two bookings cannot
 *    both take the free first follow-up. */
export function countFollowUps(
  rows: FollowUpRow[],
  args: {
    patientName: string;
    userId?: string | null;
    nameIdentity?: boolean;
    forDate?: string;
    forTime?: string;
    now?: Date;
    isStaleAwaiting?: (b: FollowUpRow) => boolean;
  },
): { used: number; hasPriorConsultation: boolean } {
  const now = args.now ?? new Date();
  const name = normalizePatientNameArabic(args.patientName);
  const forKey =
    args.forDate && args.forTime
      ? `${args.forDate} ${args.forTime}`
      : '9999-12-31 23:59';
  const todayKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const mine = rows.filter(
    (b) =>
      normalizePatientNameArabic(b.patientName ?? '') === name &&
      (args.nameIdentity || !args.userId || b.userId === args.userId),
  );
  const keyOf = (b: FollowUpRow) =>
    `${String(b.date).slice(0, 10)} ${b.startTime}`;
  const consultations = mine
    .filter(
      (b) =>
        (b.visitReason === 'new' || b.visitReason == null) &&
        keyOf(b) < forKey &&
        (b.status === 'completed' ||
          (b.status === 'confirmed' && keyOf(b) <= todayKey)),
    )
    .sort((a, b) => keyOf(b).localeCompare(keyOf(a)));
  const prior = consultations[0];
  if (!prior) return { used: 0, hasPriorConsultation: false };
  const used = mine.filter(
    (b) =>
      b.visitReason === 'followup' &&
      keyOf(b) > keyOf(prior) &&
      (b.status === 'confirmed' ||
        b.status === 'completed' ||
        (b.status === 'awaiting_payment_confirmation' &&
          !(args.isStaleAwaiting?.(b) ?? false))),
  ).length;
  return { used, hasPriorConsultation: true };
}

export const RESOURCE_TYPES = [
  'doctor',
  'field',
  'hall',
  'table',
  'lesson',
  'outings',
  'rental',
  'salon',
] as const;

/** Which resource types a category may create. A restaurant cannot
 *  mint a `doctor` (free follow-ups) or a `field`; an invented type
 *  is refused outright. Unknown/custom categories get the generic
 *  slot types but never doctor/rental (privileged rules). */
export function resourceTypeAllowedForCategory(
  slug: string | null | undefined,
  type: string | null | undefined,
): boolean {
  if (!type || !(RESOURCE_TYPES as readonly string[]).includes(type))
    return false;
  switch (slug) {
    case 'doctors':
    case 'clinics':
      return type === 'doctor';
    case 'sports':
      return type === 'field' || type === 'outings';
    case 'events':
      return type === 'hall' || type === 'outings';
    case 'outings':
      return type === 'outings' || type === 'field' || type === 'hall';
    case 'restaurants':
    case 'food':
      return type === 'table';
    case 'education':
      return type === 'lesson';
    case 'cars':
      return type === 'rental';
    case 'home-services':
    case 'shops':
      return type === 'salon';
    default:
      return type !== 'doctor' && type !== 'rental' && type !== 'salon';
  }
}

/** Validate + normalise a workingHours payload for ANY resource
 *  type. Malformed hours used to be stored raw for non-doctors and
 *  then silently disabled the working-hours check at booking time
 *  (3am bookings). Returns the normalised value, null for an
 *  explicit clear, or throws with an Arabic message. */
export function validateWorkingHoursInput(
  raw: unknown,
): { from: string; to: string; slotMinutes: number } | null {
  if (raw === null) return null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new Error('مواعيد العمل لازم تكون من/إلى بصيغة HH:MM');
  const rec = raw as Record<string, unknown>;
  const norm = (v: unknown): string | null => {
    if (typeof v !== 'string') return null;
    const m = v.trim().match(/^(\d{1,2}):(\d{2})$/);
    if (!m) return null;
    const h = Number(m[1]);
    const min = Number(m[2]);
    if (h > 23 || min > 59) return null;
    return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
  };
  const from = norm(rec.from);
  const to = norm(rec.to);
  if (!from || !to || !(from < to))
    throw new Error(
      'مواعيد العمل لازم تكون من/إلى بصيغة HH:MM والبداية قبل النهاية',
    );
  const slotRaw = rec.slotMinutes;
  if (
    slotRaw !== undefined &&
    slotRaw !== null &&
    (typeof slotRaw !== 'number' ||
      !Number.isFinite(slotRaw) ||
      slotRaw < 5 ||
      slotRaw > 240)
  )
    throw new Error('مدة الموعد لازم تكون من 5 لـ240 دقيقة');
  return {
    from,
    to,
    slotMinutes: typeof slotRaw === 'number' ? Math.round(slotRaw) : 60,
  };
}

/** Start-time alignment: bookings start on the resource's slot grid
 *  (workingFrom + k*slotMinutes for doctors; hour/half-hour grid
 *  otherwise) instead of fragmenting the day at 10:37. */
export function bookingStartAligned(
  startTime: string,
  slotMinutes: number,
  workingFrom?: string | null,
): boolean {
  const toMin = (t: string) => {
    const [h, m] = t.split(':').map(Number);
    return h * 60 + (m || 0);
  };
  const slot = Math.max(5, Math.min(240, Math.round(slotMinutes) || 60));
  const base = workingFrom ? toMin(workingFrom) : 0;
  return (toMin(startTime) - base) % slot === 0;
}

/** Quote expiry: a price quote lives 7 days and never past the
 *  request's own date. */
export const QUOTE_TTL_MS = 7 * 86400000;
export function isQuoteExpired(
  createdAt: Date | string | null | undefined,
  requestDate: string,
  today: string,
  now: Date = new Date(),
): boolean {
  if (requestDate < today) return true;
  if (!createdAt) return false;
  const t =
    createdAt instanceof Date
      ? createdAt.getTime()
      : Date.parse(String(createdAt));
  return Number.isFinite(t) && now.getTime() - t > QUOTE_TTL_MS;
}
