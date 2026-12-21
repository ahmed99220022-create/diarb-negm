// Emergency recovery (Ahmed 2026-12-16): when a doctor/resource has an
// emergency, the affected patient must NOT wait a week and must NOT be
// moved silently, and another patient's confirmed slot is never taken.
// The customer chooses: substitute doctor (only when the clinic really
// has another doctor — a single-doctor clinic hides the option),
// earliest free slot, a voluntary extra slot the doctor opened,
// priority waitlist (first cancellation offered to him first), or
// cancel with a FULL refund of what he actually paid (vendor-caused).
// Pure helpers only; the service layer persists + notifies.

export interface RecoverySlotOption {
  resourceId: string;
  resourceNameAr: string;
  date: string;
  startTime: string;
  /** Extra/inserted slots may be shorter than a normal visit so the
   *  doctor can insert the emergency patient BETWEEN appointments
   *  using freed/extra time without displacing anyone. */
  durationMins?: number;
  insertBetween?: boolean;
}

export interface EmergencyRecoveryState {
  windowId: string;
  vendorId: string;
  resourceId: string;
  resourceNameAr: string;
  status: 'awaiting_customer' | 'waitlisted' | 'resolved';
  createdAt: string;
  originalDate: string;
  originalStartTime: string;
  /** Substitute doctors free at the SAME date/time. Empty for a
   *  single-doctor clinic — the UI hides the option entirely. */
  substitutes: RecoverySlotOption[];
  /** Earliest free slot with the same doctor (may be a week away —
   *  offered, never imposed). */
  earliest: RecoverySlotOption | null;
  /** Voluntary extra slots the doctor/secretary opened for the
   *  affected patients (outside normal hours allowed). */
  extraSlots: RecoverySlotOption[];
  /** First-cancellation offer while waitlisted. */
  waitlistOffer: (RecoverySlotOption & { expiresAt: string }) | null;
  /** Full refund of confirmed-paid money if the customer cancels. */
  refundAmount: number;
  choice: string | null;
  resolvedAt: string | null;
  /** Slot-proposal expiry (R6 rebuild 2026-12-17: 72h). After it,
   *  substitute/earliest/extra choices are stale and rejected;
   *  waitlist and the full-refund cancel stay open — expiry never
   *  traps the customer's money, and the original booking stays put
   *  until the customer himself accepts a proposal. Absent on
   *  states written before this field = no expiry. */
  expiresAt?: string | null;
}

export const RECOVERY_PROPOSAL_TTL_MS = 72 * 3600000;

export function isRecoveryProposalExpired(
  r: unknown,
  now: Date | number = Date.now(),
): boolean {
  if (!r || typeof r !== 'object') return false;
  const exp = (r as EmergencyRecoveryState).expiresAt;
  if (!exp) return false;
  const t = Date.parse(exp);
  return Number.isFinite(t) && t <= (now instanceof Date ? now.getTime() : now);
}

export function isRecoveryOpen(r: unknown): r is EmergencyRecoveryState {
  if (!r || typeof r !== 'object') return false;
  const s = (r as EmergencyRecoveryState).status;
  return s === 'awaiting_customer' || s === 'waitlisted';
}

/** Substitutes only exist when the activity has MORE than one active
 *  resource of the same type; a single-doctor clinic gets [] so the
 *  option is hidden, never shown dead. Candidates must be free at the
 *  patient's exact date/time (capacity-aware, checked by caller via
 *  `freeIds`). */
export function substituteOptions(args: {
  sameTypeActive: Array<{ id: string; nameAr: string }>;
  originalResourceId: string;
  freeIds: Set<string>;
  date: string;
  startTime: string;
}): RecoverySlotOption[] {
  if (args.sameTypeActive.length <= 1) return [];
  return args.sameTypeActive
    .filter((r) => r.id !== args.originalResourceId && args.freeIds.has(r.id))
    .map((r) => ({
      resourceId: r.id,
      resourceNameAr: r.nameAr,
      date: args.date,
      startTime: args.startTime,
    }));
}

/** Insert impact (Ahmed 2026-12-16 clarification): the doctor MAY
 *  insert the emergency patient between appointments even when no
 *  free time exists. The app must warn him first: how many patients
 *  are booked in that hour, and the likely delay for the patients
 *  after the insertion. Patients are notified only when the doctor
 *  explicitly chooses to notify. */
export interface InsertImpact {
  patientsInHour: number;
  overlapping: number;
  likelyDelayMins: number;
  affectedStartTimes: string[];
}

export function insertImpact(
  dayBookings: Array<{ startTime: string; endTime?: string | null }>,
  startTime: string,
  durationMins: number,
  slotMins = 60,
): InsertImpact {
  const toMin = (t: string) => {
    const [h, m] = t.split(':').map(Number);
    return h * 60 + (m || 0);
  };
  const start = toMin(startTime);
  const hourStart = Math.floor(start / 60) * 60;
  const sorted = [...dayBookings]
    .map((b) => {
      const start = toMin(b.startTime);
      let end = b.endTime ? toMin(b.endTime) : start + slotMins;
      // End at/before start crosses midnight (23:00-00:00) — unwrap
      // so the impact warning does not under-count (P2-6).
      if (end <= start) end += 1440;
      return { start, end, startTime: b.startTime };
    })
    .sort((a, b) => a.start - b.start);
  const patientsInHour = sorted.filter(
    (b) => b.start >= hourStart && b.start < hourStart + 60,
  ).length;
  const overlappingRows = sorted.filter(
    (b) => b.start < start + durationMins && start < b.end,
  );
  // Everyone from the insertion point onward that day shifts by the
  // inserted duration when the time is not actually free.
  const affected = overlappingRows.length
    ? sorted.filter((b) => b.end > start)
    : [];
  return {
    patientsInHour,
    overlapping: overlappingRows.length,
    likelyDelayMins: overlappingRows.length ? durationMins : 0,
    affectedStartTimes: affected.map((b) => b.startTime),
  };
}

/** Doctor-controlled regrouping (Ahmed 2026-12-16 example): an hour
 *  has 4 patients, an emergency arrives — the doctor may regroup
 *  those 4 into a chosen hour (or spread over more than one hour),
 *  and the chosen hour may deliberately hold 6 or 8 patients if the
 *  doctor wants. Capacity limits do NOT block a regroup the doctor
 *  explicitly confirms after the warning (count in the target hour
 *  + likely delay/queue). Every regrouped patient is notified of
 *  his new appointment time — regrouping without notifying the new
 *  time is refused by the service layer. */
export interface RegroupAssignment {
  bookingId: string;
  fromDate: string;
  fromStartTime: string;
  toDate: string;
  toStartTime: string;
  toEndTime: string;
  /** Position in the regrouped queue (1-based). */
  queuePosition: number;
  /** Minutes this patient may wait past his new start if everyone
   *  ahead of him takes the full per-patient time. */
  likelyWaitMins: number;
}

export interface RegroupPlan {
  assignments: RegroupAssignment[];
  movedCount: number;
  /** Patients already booked in the target hour (before regroup). */
  patientsAlreadyInTargetHour: number;
  /** Total patients the target hour will hold after regrouping. */
  patientsInTargetHourAfter: number;
  minutesPerPatient: number;
  /** Total span the regrouped queue needs, in minutes. */
  spanMins: number;
  /** Worst likely wait for the last regrouped patient. */
  maxLikelyWaitMins: number;
  warning: string;
}

const regroupToMin = (t: string) => {
  const [h, m] = t.split(':').map(Number);
  return h * 60 + (m || 0);
};
const regroupToTime = (mins: number) => {
  const wrapped = ((mins % 1440) + 1440) % 1440;
  const h = Math.floor(wrapped / 60);
  const m = wrapped % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
};

export function regroupPlan(args: {
  /** Patients to regroup, in their original appointment order. */
  patients: Array<{ bookingId: string; date: string; startTime: string }>;
  /** Bookings already in the target day (for the hour count). */
  targetDayBookings: Array<{ startTime: string }>;
  targetDate: string;
  targetStartTime: string;
  minutesPerPatient: number;
}): RegroupPlan {
  const per = Math.max(
    5,
    Math.min(240, Math.round(args.minutesPerPatient) || 15),
  );
  const start = regroupToMin(args.targetStartTime);
  const hourStart = Math.floor(start / 60) * 60;
  const already = args.targetDayBookings.filter((b) => {
    const s = regroupToMin(b.startTime);
    return s >= hourStart && s < hourStart + 60;
  }).length;
  const shiftDate = (date: string, days: number) => {
    const [y, m, d] = date.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
  };
  // P1-10: a queue crossing midnight rolls into the NEXT day —
  // never wraps to 00:xx on the same (past) date.
  const assignments = args.patients.map((p, i) => {
    const startAbs = start + i * per;
    return {
      bookingId: p.bookingId,
      fromDate: p.date,
      fromStartTime: p.startTime,
      toDate: shiftDate(args.targetDate, Math.floor(startAbs / 1440)),
      toStartTime: regroupToTime(startAbs),
      toEndTime: regroupToTime(startAbs + per),
      queuePosition: i + 1,
      likelyWaitMins: i * per,
    };
  });
  const inHourAfter =
    already +
    assignments.filter((a) => {
      if (a.toDate !== args.targetDate) return false;
      const s = regroupToMin(a.toStartTime);
      return s >= hourStart && s < hourStart + 60;
    }).length;
  const maxWait = assignments.length
    ? assignments[assignments.length - 1].likelyWaitMins
    : 0;
  return {
    assignments,
    movedCount: assignments.length,
    patientsAlreadyInTargetHour: already,
    patientsInTargetHourAfter: inHourAfter,
    minutesPerPatient: per,
    spanMins: assignments.length * per,
    maxLikelyWaitMins: maxWait,
    warning: assignments.length
      ? `تنبيه: هتنقل ${assignments.length} مريض لمواعيد جديدة تبدأ ${args.targetStartTime} يوم ${args.targetDate}، كل مريض ${per} دقيقة. الساعة دي فيها ${already} مريض أصلًا وهتبقى ${inHourAfter} مريض بعد التجميع، وآخر مريض ممكن يستنى حوالي ${maxWait} دقيقة. هيوصل لكل مريض إشعار بموعدِه الجديد.`
      : 'مفيش مرضى في الساعة المختارة للتجميع.',
  };
}

/** Waitlist priority: earliest original appointment first (the 11:00
 *  patient beats a later one), then earliest booking creation. */
export function waitlistOrder<
  T extends {
    originalDate: string;
    originalStartTime: string;
    createdAt: string;
  },
>(rows: T[]): T[] {
  return [...rows].sort(
    (a, b) =>
      `${a.originalDate} ${a.originalStartTime}`.localeCompare(
        `${b.originalDate} ${b.originalStartTime}`,
      ) || a.createdAt.localeCompare(b.createdAt),
  );
}

export type RecoveryChoice =
  | 'substitute'
  | 'earliest'
  | 'extra'
  | 'waitlist_offer'
  | 'waitlist'
  | 'cancel_refund';

/** Resolve a customer choice to the exact offered slot, or null when
 *  the choice is not actually on offer (tampered/stale request). The
 *  customer can only ever pick a slot the system offered him — never
 *  another patient's confirmed slot. */
export function offeredSlotFor(
  state: EmergencyRecoveryState,
  choice: string,
  pick?: { resourceId?: string; date?: string; startTime?: string },
): RecoverySlotOption | null {
  const match = (o: RecoverySlotOption | null | undefined) =>
    !!o &&
    (!pick?.resourceId || o.resourceId === pick.resourceId) &&
    (!pick?.date || o.date === pick.date) &&
    (!pick?.startTime || o.startTime === pick.startTime);
  if (choice === 'substitute') return state.substitutes.find(match) ?? null;
  if (choice === 'extra') return state.extraSlots.find(match) ?? null;
  if (choice === 'earliest')
    return match(state.earliest) ? state.earliest : null;
  if (choice === 'waitlist_offer') {
    if (!state.waitlistOffer) return null;
    if (Date.parse(state.waitlistOffer.expiresAt) <= Date.now()) return null;
    return match(state.waitlistOffer) ? state.waitlistOffer : null;
  }
  return null;
}

export function buildRecoveryState(args: {
  windowId: string;
  vendorId: string;
  resourceId: string;
  resourceNameAr: string;
  originalDate: string;
  originalStartTime: string;
  substitutes: RecoverySlotOption[];
  earliest: RecoverySlotOption | null;
  extraSlots: RecoverySlotOption[];
  refundAmount: number;
  now?: Date;
}): EmergencyRecoveryState {
  // لحظة واحدة للإنشاء والانتهاء: لحظتان منفصلتان كانتا تزودان
  // الـTTL ملي ثانية فوق الحد (72.0000002777h) فتوقع حد الـ72 ساعة.
  const now = args.now ?? new Date();
  return {
    windowId: args.windowId,
    vendorId: args.vendorId,
    resourceId: args.resourceId,
    resourceNameAr: args.resourceNameAr,
    status: 'awaiting_customer',
    createdAt: now.toISOString(),
    originalDate: args.originalDate,
    originalStartTime: args.originalStartTime,
    substitutes: args.substitutes,
    earliest: args.earliest,
    extraSlots: args.extraSlots,
    waitlistOffer: null,
    refundAmount: Math.max(0, Math.round(args.refundAmount * 100) / 100),
    choice: null,
    resolvedAt: null,
    expiresAt: new Date(now.getTime() + RECOVERY_PROPOSAL_TTL_MS).toISOString(),
  };
}
