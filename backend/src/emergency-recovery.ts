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
      resourceId: r.id, resourceNameAr: r.nameAr,
      date: args.date, startTime: args.startTime,
    }));
}

/** Waitlist priority: earliest original appointment first (the 11:00
 *  patient beats a later one), then earliest booking creation. */
/** Insert impact (Ahmed 2026-12-16 clarification): the doctor MAY
 *  insert the emergency patient between appointments even when no
 *  free time exists. The app must warn him first: how many patients
 *  are booked in that hour, and the likely delay for the patients
 *  after the insertion. Affected patients are notified. */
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
    .map((b) => ({
      start: toMin(b.startTime),
      end: b.endTime ? toMin(b.endTime) : toMin(b.startTime) + slotMins,
      startTime: b.startTime,
    }))
    .sort((a, b) => a.start - b.start);
  const patientsInHour = sorted.filter(
    (b) => b.start >= hourStart && b.start < hourStart + 60).length;
  const overlappingRows = sorted.filter(
    (b) => b.start < start + durationMins && start < b.end);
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

export function waitlistOrder<T extends {
  originalDate: string; originalStartTime: string; createdAt: string;
}>(rows: T[]): T[] {
  return [...rows].sort((a, b) =>
    `${a.originalDate} ${a.originalStartTime}`.localeCompare(
      `${b.originalDate} ${b.originalStartTime}`)
    || a.createdAt.localeCompare(b.createdAt));
}

export type RecoveryChoice =
  | 'substitute' | 'earliest' | 'extra' | 'waitlist_offer'
  | 'waitlist' | 'cancel_refund';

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
    !!o && (!pick?.resourceId || o.resourceId === pick.resourceId)
    && (!pick?.date || o.date === pick.date)
    && (!pick?.startTime || o.startTime === pick.startTime);
  if (choice === 'substitute') return state.substitutes.find(match) ?? null;
  if (choice === 'extra') return state.extraSlots.find(match) ?? null;
  if (choice === 'earliest') return match(state.earliest) ? state.earliest : null;
  if (choice === 'waitlist_offer') {
    if (!state.waitlistOffer) return null;
    if (Date.parse(state.waitlistOffer.expiresAt) <= Date.now()) return null;
    return match(state.waitlistOffer) ? state.waitlistOffer : null;
  }
  return null;
}

export function buildRecoveryState(args: {
  windowId: string; vendorId: string; resourceId: string;
  resourceNameAr: string; originalDate: string; originalStartTime: string;
  substitutes: RecoverySlotOption[];
  earliest: RecoverySlotOption | null;
  extraSlots: RecoverySlotOption[];
  refundAmount: number;
  now?: Date;
}): EmergencyRecoveryState {
  return {
    windowId: args.windowId, vendorId: args.vendorId,
    resourceId: args.resourceId, resourceNameAr: args.resourceNameAr,
    status: 'awaiting_customer',
    createdAt: (args.now ?? new Date()).toISOString(),
    originalDate: args.originalDate,
    originalStartTime: args.originalStartTime,
    substitutes: args.substitutes, earliest: args.earliest,
    extraSlots: args.extraSlots, waitlistOffer: null,
    refundAmount: Math.max(0, Math.round(args.refundAmount * 100) / 100),
    choice: null, resolvedAt: null,
  };
}
