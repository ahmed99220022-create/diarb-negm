import {
  absenceOverlapsBooking,
  normalizeResourceScopes,
  proposeSequentialMoves,
  resourceScopeAllows,
  validateAbsenceWindow,
} from './clinic-scheduling';

const DOC_A = '11111111-1111-4111-8111-111111111111';
const DOC_B = '22222222-2222-4222-8222-222222222222';

describe('clinic emergency scheduling core', () => {
  it('secretary scope: legacy all, explicit all, named doctors, empty none', () => {
    expect(resourceScopeAllows({}, 'bookings.reschedule', DOC_A)).toBe(true);
    expect(
      resourceScopeAllows(
        { 'bookings.reschedule': ['*'] },
        'bookings.reschedule',
        DOC_B,
      ),
    ).toBe(true);
    expect(
      resourceScopeAllows(
        { 'bookings.reschedule': [DOC_A] },
        'bookings.reschedule',
        DOC_A,
      ),
    ).toBe(true);
    expect(
      resourceScopeAllows(
        { 'bookings.reschedule': [DOC_A] },
        'bookings.reschedule',
        DOC_B,
      ),
    ).toBe(false);
    expect(
      resourceScopeAllows(
        { 'bookings.reschedule': [] },
        'bookings.reschedule',
        DOC_A,
      ),
    ).toBe(false);
    expect(
      resourceScopeAllows(
        { 'bookings.reschedule': [DOC_A] },
        'bookings.reschedule',
        null,
      ),
    ).toBe(false);
  });

  it('assignment alone grants nothing; explicit scope is required', () => {
    const scopes = { 'bookings.reschedule': [] };
    expect(
      resourceScopeAllows(scopes, 'bookings.reschedule', DOC_A, {
        userId: 'doc-a-user',
        assignedUserId: 'doc-a-user',
      }),
    ).toBe(false);
    expect(
      resourceScopeAllows(
        { 'bookings.reschedule': [DOC_A] },
        'bookings.reschedule',
        DOC_A,
        { userId: 'doc-a-user', assignedUserId: 'doc-a-user' },
      ),
    ).toBe(true);
    expect(
      resourceScopeAllows(scopes, 'bookings.reschedule', DOC_B, {
        userId: 'doc-a-user',
        assignedUserId: 'doc-b-user',
      }),
    ).toBe(false);
  });

  it('scope validation rejects platform codes and bad ids, dedupes', () => {
    expect(
      normalizeResourceScopes({ 'bookings.view': [DOC_A, DOC_A] }),
    ).toEqual({ 'bookings.view': [DOC_A] });
    expect(() => normalizeResourceScopes({ 'admin.users': ['*'] })).toThrow();
    expect(() =>
      normalizeResourceScopes({ 'bookings.view': ['nope'] }),
    ).toThrow();
  });

  it('absence window overlaps only the absent doctor interval (Cairo time)', () => {
    const w = validateAbsenceWindow(
      {
        startsAt: '2027-01-10T08:00:00.000Z', // 10:00 Cairo (UTC+2)
        endsAt: '2027-01-10T12:00:00.000Z',
        reason: 'ظرف طارئ',
      },
      'secretary',
      'w1',
    );
    expect(absenceOverlapsBooking([w], '2027-01-10', '09:30', 30)).toBeNull();
    expect(absenceOverlapsBooking([w], '2027-01-10', '10:00', 30)?.id).toBe(
      'w1',
    );
    expect(absenceOverlapsBooking([w], '2027-01-10', '13:30', 30)?.id).toBe(
      'w1',
    );
    expect(absenceOverlapsBooking([w], '2027-01-10', '14:00', 30)).toBeNull();
    expect(() =>
      validateAbsenceWindow(
        { startsAt: w.endsAt, endsAt: w.startsAt },
        'x',
        'w2',
      ),
    ).toThrow();
  });

  it('proposals fill sequentially around other patients, preserving order', () => {
    const absence = validateAbsenceWindow(
      {
        startsAt: '2027-01-10T07:00:00.000Z', // 09:00 Cairo
        endsAt: '2027-01-10T10:00:00.000Z', // 12:00 Cairo
      },
      'secretary',
      'w1',
    );
    const moves = proposeSequentialMoves({
      affected: [
        { id: 'b2', date: '2027-01-10', startTime: '10:00', durationMins: 30 },
        { id: 'b1', date: '2027-01-10', startTime: '09:30', durationMins: 30 },
        { id: 'b3', date: '2027-01-10', startTime: '10:30', durationMins: 30 },
      ],
      existing: [
        {
          id: 'other',
          date: '2027-01-10',
          startTime: '12:30',
          durationMins: 30,
        },
      ],
      absence,
      workingFrom: '09:00',
      workingTo: '17:00',
      slotMinutes: 30,
    });
    expect(moves.map((m) => [m?.bookingId, m?.date, m?.startTime])).toEqual([
      ['b1', '2027-01-10', '12:00'],
      ['b2', '2027-01-10', '13:00'],
      ['b3', '2027-01-10', '13:30'],
    ]);
  });

  it('proposals respect capacity >1, days off and disabled hours', () => {
    const absence = validateAbsenceWindow(
      {
        startsAt: '2027-01-10T07:00:00.000Z',
        endsAt: '2027-01-10T15:00:00.000Z',
      },
      's',
      'w1',
    );
    const moves = proposeSequentialMoves({
      affected: [
        { id: 'a', date: '2027-01-10', startTime: '09:00', durationMins: 60 },
        { id: 'b', date: '2027-01-10', startTime: '10:00', durationMins: 60 },
        { id: 'c', date: '2027-01-10', startTime: '11:00', durationMins: 60 },
      ],
      existing: [],
      absence,
      workingFrom: '09:00',
      workingTo: '12:00',
      slotMinutes: 60,
      daysOff: ['2027-01-11'],
      disabledStartHours: [9],
      capacityPerSlot: 2,
    });
    // 2027-01-10 absence ends 17:00 Cairo (past close), 11th day off,
    // 12th: 09 disabled, capacity 2 at 10:00, third at 11:00.
    expect(moves.map((m) => [m?.date, m?.startTime])).toEqual([
      ['2027-01-12', '10:00'],
      ['2027-01-12', '10:00'],
      ['2027-01-12', '11:00'],
    ]);
  });

  it('ADV8 P2-B3b: workingDays=[] means every day, not no day', () => {
    const absence = validateAbsenceWindow(
      {
        startsAt: '2027-01-10T07:00:00.000Z',
        endsAt: '2027-01-10T10:00:00.000Z',
      },
      's',
      'w1',
    );
    const moves = proposeSequentialMoves({
      affected: [
        { id: 'b1', date: '2027-01-10', startTime: '10:00', durationMins: 30 },
      ],
      existing: [],
      absence,
      workingFrom: '09:00',
      workingTo: '17:00',
      slotMinutes: 30,
      workingDays: [],
    });
    expect(moves[0]).not.toBeNull();
  });

  it('doctor-dyn: off-grid existing booking blocks overlapping proposals', () => {
    // A regroup/extra-slot booking at 12:10-12:40 on a 30m grid must
    // block the 12:00 and 12:30 proposals, not hide behind its own
    // off-grid start key.
    const absence = validateAbsenceWindow(
      {
        startsAt: '2027-01-10T07:00:00.000Z', // 09:00 Cairo
        endsAt: '2027-01-10T10:00:00.000Z', // 12:00 Cairo
      },
      's',
      'w1',
    );
    const moves = proposeSequentialMoves({
      affected: [
        { id: 'b1', date: '2027-01-10', startTime: '10:00', durationMins: 30 },
      ],
      existing: [
        { id: 'x', date: '2027-01-10', startTime: '12:10', durationMins: 30 },
      ],
      absence,
      workingFrom: '09:00',
      workingTo: '17:00',
      slotMinutes: 30,
    });
    expect(moves[0]?.startTime).toBe('13:00');
  });
});
