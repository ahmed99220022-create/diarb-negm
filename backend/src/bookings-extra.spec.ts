// Bookings-extra adversarial fixes (2026-12-21) — pure-rule tests.
import {
  normalizePatientNameArabic,
  countFollowUps,
  resourceTypeAllowedForCategory,
  validateWorkingHoursInput,
  bookingStartAligned,
  isQuoteExpired,
  type FollowUpRow,
} from './bookings-extra';
import { isStaleAwaitingBooking } from './booking-capacity';
import { regroupPlan, insertImpact } from './emergency-recovery';
import { validateAbsenceWindow } from './clinic-scheduling';

const row = (p: Partial<FollowUpRow>): FollowUpRow => ({
  userId: 'u1',
  patientName: 'فاطمة أحمد',
  visitReason: 'new',
  status: 'completed',
  date: '2026-12-01',
  startTime: '10:00',
  ...p,
});
const NOW = new Date(2026, 11, 21, 12, 0);

describe('normalizePatientNameArabic', () => {
  it('folds ة/ه, ى/ي, hamza, diacritics, tatweel, spaces', () => {
    expect(normalizePatientNameArabic('فاطمة  أحمد')).toBe(
      normalizePatientNameArabic('فاطمه احمد'),
    );
    expect(normalizePatientNameArabic('مُوسَى')).toBe(
      normalizePatientNameArabic('موسي'),
    );
    expect(normalizePatientNameArabic('إبراهيــم')).toBe(
      normalizePatientNameArabic('ابراهيم'),
    );
  });
});

describe('countFollowUps (P1-1)', () => {
  const base = { patientName: 'فاطمه احمد', userId: 'u1', now: NOW };
  it('completed consultation unlocks; spelling variant matches', () => {
    expect(countFollowUps([row({})], base)).toEqual({
      used: 0,
      hasPriorConsultation: true,
    });
  });
  it('unpaid awaiting consultation never unlocks', () => {
    expect(
      countFollowUps([row({ status: 'awaiting_payment_confirmation' })], base)
        .hasPriorConsultation,
    ).toBe(false);
  });
  it('future confirmed consultation does not unlock yet', () => {
    expect(
      countFollowUps([row({ status: 'confirmed', date: '2026-12-25' })], base)
        .hasPriorConsultation,
    ).toBe(false);
  });
  it('no_show / cancelled do not unlock', () => {
    for (const status of ['no_show', 'cancelled']) {
      expect(countFollowUps([row({ status })], base).hasPriorConsultation).toBe(
        false,
      );
    }
  });
  it('past confirmed consultation unlocks', () => {
    expect(
      countFollowUps([row({ status: 'confirmed' })], base).hasPriorConsultation,
    ).toBe(true);
  });
  it('another account knowing the name does not consume', () => {
    const rows = [
      row({}),
      row({
        visitReason: 'followup',
        date: '2026-12-10',
        userId: 'stranger',
      }),
    ];
    expect(countFollowUps(rows, base).used).toBe(0);
    expect(
      countFollowUps(rows, { ...base, userId: 'stranger' })
        .hasPriorConsultation,
    ).toBe(false);
  });
  it('nameIdentity counts family-booked rows', () => {
    const rows = [row({ userId: 'father' })];
    expect(
      countFollowUps(rows, { ...base, nameIdentity: true })
        .hasPriorConsultation,
    ).toBe(true);
  });
  it('reserved future follow-up consumes its ordinal; stale does not', () => {
    const rows = [
      row({}),
      row({ visitReason: 'followup', status: 'confirmed', date: '2026-12-28' }),
    ];
    expect(countFollowUps(rows, base).used).toBe(1);
    const staleRows = [
      row({}),
      row({
        visitReason: 'followup',
        status: 'awaiting_payment_confirmation',
        date: '2026-12-28',
      }),
    ];
    expect(
      countFollowUps(staleRows, { ...base, isStaleAwaiting: () => true }).used,
    ).toBe(0);
    expect(countFollowUps(staleRows, base).used).toBe(1);
  });
});

describe('resourceTypeAllowedForCategory (P1-12)', () => {
  it('restaurant cannot mint doctor/field; invented type refused', () => {
    expect(resourceTypeAllowedForCategory('restaurants', 'doctor')).toBe(false);
    expect(resourceTypeAllowedForCategory('restaurants', 'field')).toBe(false);
    expect(resourceTypeAllowedForCategory('restaurants', 'table')).toBe(true);
    expect(resourceTypeAllowedForCategory('doctors', 'spaceship')).toBe(false);
    expect(resourceTypeAllowedForCategory('doctors', 'doctor')).toBe(true);
    expect(resourceTypeAllowedForCategory('custom-x', 'doctor')).toBe(false);
    expect(resourceTypeAllowedForCategory('custom-x', 'rental')).toBe(false);
    expect(resourceTypeAllowedForCategory('custom-x', 'lesson')).toBe(true);
  });
});

describe('validateWorkingHoursInput (P1-12)', () => {
  it('normalises and clears', () => {
    expect(validateWorkingHoursInput({ from: '9:00', to: '17:00' })).toEqual({
      from: '09:00',
      to: '17:00',
      slotMinutes: 60,
    });
    expect(validateWorkingHoursInput(null)).toBeNull();
  });
  it('rejects malformed', () => {
    for (const bad of [
      'garbage',
      { from: '25:00', to: '26:00' },
      { from: '17:00', to: '09:00' },
      { from: '09:00', to: '17:00', slotMinutes: 9999 },
      { from: '09:00', to: '17:00', slotMinutes: 1 },
    ]) {
      expect(() => validateWorkingHoursInput(bad)).toThrow();
    }
  });
});

describe('bookingStartAligned (P2-1)', () => {
  it('doctor grid from workingFrom', () => {
    expect(bookingStartAligned('10:30', 60, '09:30')).toBe(true);
    expect(bookingStartAligned('10:00', 60, '09:30')).toBe(false);
    expect(bookingStartAligned('10:37', 30)).toBe(false);
    expect(bookingStartAligned('10:30', 30)).toBe(true);
  });
});

describe('isQuoteExpired (P2-10)', () => {
  it('7-day TTL and past request date', () => {
    const now = new Date('2026-12-21T12:00:00Z');
    expect(
      isQuoteExpired('2026-12-13T12:00:00Z', '2026-12-25', '2026-12-21', now),
    ).toBe(true);
    expect(
      isQuoteExpired('2026-12-20T12:00:00Z', '2026-12-25', '2026-12-21', now),
    ).toBe(false);
    expect(
      isQuoteExpired('2026-12-20T12:00:00Z', '2026-12-20', '2026-12-21', now),
    ).toBe(true);
  });
});

describe('isStaleAwaitingBooking (P2-2)', () => {
  const mk = (p: Record<string, unknown>) =>
    ({
      status: 'awaiting_payment_confirmation',
      paymentStatus: 'awaiting_payment_confirmation',
      // future relative date: fixed dates rot (appointment reached)
      date: new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10),
      startTime: '10:00',
      createdAt: new Date(Date.now() - 3600000),
      receiptStatus: null,
      receiptSubmittedAt: null,
      ...p,
    }) as never;
  it('appointment reached -> stale even if created recently', () => {
    const past = new Date(Date.now() - 86400000);
    const d = `${past.getFullYear()}-${String(past.getMonth() + 1).padStart(2, '0')}-${String(past.getDate()).padStart(2, '0')}`;
    expect(isStaleAwaitingBooking(mk({ date: d }))).toBe(true);
  });
  it('pending receipt holds at 25h but not past 7 days', () => {
    expect(
      isStaleAwaitingBooking(
        mk({
          receiptStatus: 'pending',
          receiptSubmittedAt: new Date(Date.now() - 25 * 3600000),
          createdAt: new Date(Date.now() - 25 * 3600000),
        }),
      ),
    ).toBe(false);
    expect(
      isStaleAwaitingBooking(
        mk({
          receiptStatus: 'pending',
          receiptSubmittedAt: new Date(Date.now() - 8 * 86400000),
          createdAt: new Date(Date.now() - 8 * 86400000),
        }),
      ),
    ).toBe(true);
  });
});

describe('emergency pure helpers (P2-6/P1-10)', () => {
  it('regroup past midnight rolls to next day, not past same-day', () => {
    const plan = regroupPlan({
      patients: [
        { bookingId: 'a', date: '2026-12-21', startTime: '23:00' },
        { bookingId: 'b', date: '2026-12-21', startTime: '23:00' },
        { bookingId: 'c', date: '2026-12-21', startTime: '23:00' },
        { bookingId: 'd', date: '2026-12-21', startTime: '23:00' },
      ],
      targetDayBookings: [],
      targetDate: '2026-12-21',
      targetStartTime: '23:00',
      minutesPerPatient: 30,
    });
    const dates = plan.assignments.map((a) => `${a.toDate} ${a.toStartTime}`);
    expect(dates).toContain('2026-12-22 00:00');
    expect(dates).not.toContain('2026-12-21 00:00');
  });
  it('insertImpact treats end<=start as crossing midnight', () => {
    const impact = insertImpact(
      [{ startTime: '23:00', endTime: '00:30' }],
      '23:30',
      60,
    );
    expect(impact.patientsInHour).toBeGreaterThan(0);
  });
});

describe('validateAbsenceWindow (P1-4)', () => {
  it('rejects fully-past and >1y windows', () => {
    const now = new Date('2026-12-21T12:00:00Z');
    expect(() =>
      validateAbsenceWindow(
        { startsAt: '2026-12-01T00:00:00Z', endsAt: '2026-12-02T00:00:00Z' },
        'actor',
        'w1',
        now,
      ),
    ).toThrow();
    expect(() =>
      validateAbsenceWindow(
        { startsAt: '2028-01-01T00:00:00Z', endsAt: '2028-01-02T00:00:00Z' },
        'actor',
        'w2',
        now,
      ),
    ).toThrow();
    expect(
      validateAbsenceWindow(
        { startsAt: '2026-12-21T00:00:00Z', endsAt: '2026-12-22T00:00:00Z' },
        'actor',
        'w3',
        now,
      ),
    ).toBeTruthy();
  });
});
