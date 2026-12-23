// Clinic / multi-resource emergency scheduling core (Ahmed 2026-12-16).
// Pure functions only: a doctor (or any bookable resource) can be absent
// for a date-time window without closing the whole clinic/activity;
// a secretary may be scoped to named resources; affected bookings get
// sequential proposed slots around existing bookings/capacity. Proposals
// never move a booking by themselves — an authorized human confirms the
// batch, then every concerned party is notified by the service layer.

/** Scalar text: strings/numbers/booleans stringify, objects never
 *  become '[object Object]' (quality batch 12). */
function scalarText(v: unknown): string {
  return typeof v === 'string' ||
    typeof v === 'number' ||
    typeof v === 'boolean' ||
    typeof v === 'bigint'
    ? String(v)
    : '';
}

export interface ResourceAbsenceWindow {
  id: string;
  startsAt: string; // ISO instant
  endsAt: string; // ISO instant, exclusive
  reason: string | null;
  createdBy: string;
  createdAt: string;
}

export type ResourceScopes = Record<string, string[]>;

export const RESOURCE_SCOPED_PERMISSIONS = new Set([
  'bookings.view',
  'bookings.create',
  'bookings.cancel',
  'bookings.reschedule',
  'bookings.confirm_payment',
  'bookings.delete',
  'resources.create',
  'payments.view',
  'refunds.view',
]);

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function normalizeResourceScopes(input: unknown): ResourceScopes {
  if (input == null) return {};
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('نطاق الموارد لازم يكون خريطة صلاحية إلى قائمة موارد');
  }
  const out: ResourceScopes = {};
  for (const [code, raw] of Object.entries(input as Record<string, unknown>)) {
    if (!RESOURCE_SCOPED_PERMISSIONS.has(code)) {
      throw new Error(`نطاق الموارد لا ينطبق على الصلاحية دي: ${code}`);
    }
    if (!Array.isArray(raw) || raw.length > 200) {
      throw new Error('قائمة موارد الصلاحية لازم تكون قائمة بحد أقصى 200 مورد');
    }
    const ids: string[] = [];
    for (const x of raw) {
      if (x === '*') {
        if (!ids.includes('*')) ids.push('*');
        continue;
      }
      if (typeof x !== 'string' || !UUID_RE.test(x)) {
        throw new Error('معرّف مورد غير صحيح في نطاق الصلاحية');
      }
      if (!ids.includes(x)) ids.push(x);
    }
    // '*' alone is the explicit all-resources scope; mixing it with ids
    // would hide the real intent, so it wins and is stored alone.
    out[code] = ids.includes('*') ? ['*'] : ids;
  }
  return out;
}

/**
 * Scope semantics (backward compatible):
 * - no entry for the code = legacy activity-wide grant (all resources);
 * - ['*'] = explicit all resources (secretary for the whole clinic);
 * - [ids...] = only those doctors/resources;
 * - [] = explicitly no resource (grant code present but unusable until
 *   the activity owner names resources).
 * Assignment alone grants NOTHING (safer explicit-grant assumption for
 * ChatGPT coordination): the doctor-employee still needs the code and
 * a scope covering his resource. assignedUserId is identity/defaults.
 */
export function resourceScopeAllows(
  scopes: unknown,
  code: string,
  resourceId: string | null | undefined,
  opts?: { userId?: string | null; assignedUserId?: string | null },
): boolean {
  if (!resourceId) {
    // Service bookings have no resource. A scoped employee must not
    // silently gain them; only legacy/all-scope grants cover them.
    const entry =
      scopes && typeof scopes === 'object' && !Array.isArray(scopes)
        ? (scopes as Record<string, unknown>)[code]
        : undefined;
    return entry === undefined || (Array.isArray(entry) && entry.includes('*'));
  }
  void opts; // assignment is identity only, never a grant
  if (!scopes || typeof scopes !== 'object' || Array.isArray(scopes))
    return true;
  const entry = (scopes as Record<string, unknown>)[code];
  if (entry === undefined) return true;
  if (!Array.isArray(entry)) return false;
  return entry.includes('*') || entry.includes(resourceId);
}

export function validateAbsenceWindow(
  input: {
    startsAt?: unknown;
    endsAt?: unknown;
    reason?: unknown;
  },
  actorId: string,
  id: string,
  now = new Date(),
): ResourceAbsenceWindow {
  const startsAt =
    typeof input.startsAt === 'string'
      ? new Date(input.startsAt)
      : new Date(NaN);
  const endsAt =
    typeof input.endsAt === 'string' ? new Date(input.endsAt) : new Date(NaN);
  if (Number.isNaN(startsAt.getTime()) || Number.isNaN(endsAt.getTime())) {
    throw new Error('حدد بداية ونهاية الغياب الطارئ بتاريخ ووقت صحيحين');
  }
  if (endsAt <= startsAt) throw new Error('نهاية الغياب لازم تكون بعد بدايته');
  // P1-5: a wholly-past window would retroactively hit confirmed
  // bookings that already happened and hand out full-refund choices
  // after consumption. An absence that STARTED earlier today but
  // still runs is fine.
  if (endsAt.getTime() <= now.getTime())
    throw new Error('فترة الغياب دي خلصت خلاص — حدد فترة لسه جاية أو شغالة');
  if (startsAt.getTime() - now.getTime() > 366 * 86400000)
    throw new Error('بداية الغياب أقصاها سنة من دلوقتي');
  if (endsAt.getTime() - startsAt.getTime() > 366 * 86400000) {
    throw new Error('فترة الغياب الواحدة أقصاها سنة');
  }
  const reason =
    input.reason == null
      ? null
      : scalarText(input.reason).trim().slice(0, 500) || null;
  return {
    id,
    startsAt: startsAt.toISOString(),
    endsAt: endsAt.toISOString(),
    reason,
    createdBy: actorId,
    createdAt: now.toISOString(),
  };
}

export function normalizeAbsenceWindows(
  input: unknown,
): ResourceAbsenceWindow[] {
  if (!Array.isArray(input)) return [];
  const out: ResourceAbsenceWindow[] = [];
  for (const x of input) {
    if (!x || typeof x !== 'object') continue;
    const w = x as Record<string, unknown>;
    const s = new Date(scalarText(w.startsAt));
    const e = new Date(scalarText(w.endsAt));
    if (Number.isNaN(s.getTime()) || Number.isNaN(e.getTime()) || e <= s)
      continue;
    out.push({
      id: scalarText(w.id),
      startsAt: s.toISOString(),
      endsAt: e.toISOString(),
      reason: w.reason == null ? null : scalarText(w.reason).slice(0, 500),
      createdBy: scalarText(w.createdBy),
      createdAt: scalarText(w.createdAt),
    });
  }
  return out.sort((a, b) => a.startsAt.localeCompare(b.startsAt));
}

/** Cairo wall-clock booking interval as an instant range. Egypt is
 * UTC+2 year-round since 2023 DST reintroduction actually +3 in summer;
 * use Intl offset derivation instead of hardcoding. */
export function cairoInstant(date: string, time: string): Date {
  const [y, mo, d] = date.split('-').map(Number);
  const [h, mi] = time.split(':').map(Number);
  // Guess UTC then correct by the Cairo offset at that guess (two passes
  // settle DST edges for ordinary booking times).
  let guess = Date.UTC(y, mo - 1, d, h, mi);
  for (let i = 0; i < 2; i++) {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Africa/Cairo',
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).formatToParts(new Date(guess));
    const get = (t: string) =>
      Number(parts.find((p) => p.type === t)?.value ?? 0);
    const asUtc = Date.UTC(
      get('year'),
      get('month') - 1,
      get('day'),
      get('hour') % 24,
      get('minute'),
      get('second'),
    );
    guess += Date.UTC(y, mo - 1, d, h, mi) - asUtc;
  }
  return new Date(guess);
}

export function absenceOverlapsBooking(
  windows: unknown,
  date: string,
  startTime: string,
  durationMins: number,
): ResourceAbsenceWindow | null {
  const start = cairoInstant(date, startTime).getTime();
  const end = start + Math.max(1, durationMins) * 60000;
  for (const w of normalizeAbsenceWindows(windows)) {
    if (start < Date.parse(w.endsAt) && Date.parse(w.startsAt) < end) return w;
  }
  return null;
}

export interface SchedulableBooking {
  id: string;
  date: string;
  startTime: string;
  durationMins: number;
}
export interface ProposedMove {
  bookingId: string;
  oldDate: string;
  oldStartTime: string;
  date: string;
  startTime: string;
}

function minutes(t: string): number {
  const [h, m] = t.split(':').map(Number);
  return h * 60 + m;
}
function hhmm(mins: number): string {
  return `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;
}
function shiftDate(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}
function weekday(date: string): number {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/**
 * Sequential earliest-slot proposals for affected bookings, preserving
 * their original order. Existing live bookings and already-proposed
 * moves both consume capacity, so a clinic day that already has other
 * patients is filled around them — never double-booked. Returns a
 * proposal or null per booking (null = no slot inside the horizon;
 * a human then chooses cancel/refund or a farther date).
 */
export function proposeSequentialMoves(args: {
  affected: SchedulableBooking[];
  existing: SchedulableBooking[]; // live, excluding affected ids
  absence: ResourceAbsenceWindow;
  workingFrom: string;
  workingTo: string;
  slotMinutes: number;
  workingDays?: number[] | null;
  daysOff?: string[];
  disabledStartHours?: number[];
  capacityPerSlot?: number;
  horizonDays?: number;
  notBefore?: Date;
}): Array<ProposedMove | null> {
  const slot = Math.max(5, Math.min(240, args.slotMinutes || 60));
  const cap = Math.max(1, args.capacityPerSlot ?? 1);
  const horizon = Math.max(1, Math.min(90, args.horizonDays ?? 30));
  const occupied = new Map<string, number>();
  const key = (date: string, startMin: number) => `${date}@${startMin}`;
  // Doctor-dyn 2026-12-23: consume GRID cells (anchored at
  // workingFrom, the same grid proposals are searched on), not
  // cells starting at the booking's own start. An off-grid booking
  // (regroup/extra-slot, e.g. 12:10-12:40 on a 30m grid) used to
  // occupy only key 12:10, so a 12:00 proposal overlapping it was
  // offered as free — a double-book. Every grid cell the interval
  // intersects is now consumed.
  const anchor = minutes(args.workingFrom);
  const consume = (date: string, startMin: number, dur: number) => {
    const first =
      anchor + Math.floor((startMin - anchor) / slot) * slot;
    for (let t = first; t < startMin + dur; t += slot) {
      occupied.set(key(date, t), (occupied.get(key(date, t)) ?? 0) + 1);
    }
  };
  for (const b of args.existing)
    consume(b.date, minutes(b.startTime), b.durationMins);
  const affected = [...args.affected].sort((a, b) =>
    `${a.date} ${a.startTime}`.localeCompare(`${b.date} ${b.startTime}`),
  );
  const absenceEnd = new Date(args.absence.endsAt);
  const floor =
    args.notBefore && args.notBefore > absenceEnd ? args.notBefore : absenceEnd;
  const out: Array<ProposedMove | null> = [];
  for (const b of affected) {
    const dur = Math.max(slot, Math.ceil(b.durationMins / slot) * slot);
    let found: ProposedMove | null = null;
    for (let dayOff = 0; dayOff <= horizon && !found; dayOff++) {
      const date = shiftDate(b.date, dayOff);
      if (args.daysOff?.includes(date)) continue;
      // ADV8 P2-B3b: a legacy stored [] means «every day» (same
      // semantics as doctorSettingsOf / salon checks), never
      // «no day is valid» — it used to null every proposal.
      if (
        args.workingDays &&
        args.workingDays.length &&
        !args.workingDays.includes(weekday(date))
      )
        continue;
      for (
        let t = minutes(args.workingFrom);
        t + dur <= minutes(args.workingTo);
        t += slot
      ) {
        if (args.disabledStartHours?.includes(Math.floor(t / 60))) continue;
        const start = cairoInstant(date, hhmm(t));
        if (start < floor) continue;
        let ok = true;
        for (let x = t; x < t + dur; x += slot) {
          if ((occupied.get(key(date, x)) ?? 0) >= cap) {
            ok = false;
            break;
          }
        }
        if (!ok) continue;
        found = {
          bookingId: b.id,
          oldDate: b.date,
          oldStartTime: b.startTime,
          date,
          startTime: hhmm(t),
        };
        consume(date, t, dur);
        break;
      }
    }
    out.push(found);
  }
  return out;
}
