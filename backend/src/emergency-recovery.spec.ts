import {
  buildRecoveryState,
  isRecoveryOpen,
  offeredSlotFor,
  substituteOptions,
  waitlistOrder,
  insertImpact,
  regroupPlan,
} from './emergency-recovery';

const slot = (
  resourceId: string,
  date = '2026-12-17',
  startTime = '11:00',
) => ({
  resourceId,
  resourceNameAr: resourceId,
  date,
  startTime,
});

describe('emergency recovery (Ahmed 2026-12-16)', () => {
  it('single-doctor clinic hides the substitute option entirely', () => {
    expect(
      substituteOptions({
        sameTypeActive: [{ id: 'd1', nameAr: 'دكتور واحد' }],
        originalResourceId: 'd1',
        freeIds: new Set(['d1']),
        date: '2026-12-17',
        startTime: '11:00',
      }),
    ).toEqual([]);
  });

  it('multi-doctor clinic offers only free substitutes at the same time', () => {
    const out = substituteOptions({
      sameTypeActive: [
        { id: 'd1', nameAr: 'أ' },
        { id: 'd2', nameAr: 'ب' },
        { id: 'd3', nameAr: 'ج' },
      ],
      originalResourceId: 'd1',
      freeIds: new Set(['d3']),
      date: '2026-12-17',
      startTime: '11:00',
    });
    expect(out).toEqual([
      {
        resourceId: 'd3',
        resourceNameAr: 'ج',
        date: '2026-12-17',
        startTime: '11:00',
      },
    ]);
  });

  it('customer can only pick a slot actually offered to him', () => {
    const s = buildRecoveryState({
      windowId: 'w1',
      vendorId: 'v1',
      resourceId: 'd1',
      resourceNameAr: 'أ',
      originalDate: '2026-12-17',
      originalStartTime: '11:00',
      substitutes: [slot('d2')],
      earliest: slot('d1', '2026-12-24'),
      extraSlots: [slot('d1', '2026-12-17', '20:00')],
      refundAmount: 300,
    });
    expect(isRecoveryOpen(s)).toBe(true);
    expect(
      offeredSlotFor(s, 'substitute', { resourceId: 'd2' })?.startTime,
    ).toBe('11:00');
    // Another patient's slot / unoffered doctor: refused.
    expect(offeredSlotFor(s, 'substitute', { resourceId: 'd9' })).toBeNull();
    expect(offeredSlotFor(s, 'earliest', { date: '2026-12-18' })).toBeNull();
    expect(offeredSlotFor(s, 'extra', { startTime: '20:00' })?.date).toBe(
      '2026-12-17',
    );
    expect(offeredSlotFor(s, 'waitlist')).toBeNull();
    expect(s.refundAmount).toBe(300);
  });

  it('expired waitlist offer cannot be taken', () => {
    const s = buildRecoveryState({
      windowId: 'w1',
      vendorId: 'v1',
      resourceId: 'd1',
      resourceNameAr: 'أ',
      originalDate: '2026-12-17',
      originalStartTime: '11:00',
      substitutes: [],
      earliest: null,
      extraSlots: [],
      refundAmount: 0,
    });
    s.status = 'waitlisted';
    s.waitlistOffer = {
      ...slot('d1', '2026-12-18', '12:00'),
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    };
    expect(offeredSlotFor(s, 'waitlist_offer')).toBeNull();
    s.waitlistOffer.expiresAt = new Date(Date.now() + 3600000).toISOString();
    expect(offeredSlotFor(s, 'waitlist_offer')?.startTime).toBe('12:00');
  });

  it('insert impact: warns patients in hour + likely delay', () => {
    const day = [
      { startTime: '11:00', endTime: '12:00' },
      { startTime: '12:00', endTime: '13:00' },
      { startTime: '13:00', endTime: '14:00' },
    ];
    const busy = insertImpact(day, '11:30', 30);
    expect(busy.patientsInHour).toBe(1);
    expect(busy.overlapping).toBe(1);
    expect(busy.likelyDelayMins).toBe(30);
    expect(busy.affectedStartTimes).toEqual(['11:00', '12:00', '13:00']);
    const free = insertImpact(day, '15:00', 30);
    expect(free.overlapping).toBe(0);
    expect(free.likelyDelayMins).toBe(0);
    expect(free.affectedStartTimes).toEqual([]);
  });

  it('regroup: 4 patients into a chosen hour that may hold 6 or 8', () => {
    const patients = ['11:00', '11:15', '11:30', '11:45'].map((t, i) => ({
      bookingId: `b${i}`,
      date: '2026-12-17',
      startTime: t,
    }));
    // Target hour already has 2 patients; doctor regroups the 4 in
    // at 10 minutes each -> the hour deliberately holds 6.
    const plan = regroupPlan({
      patients,
      targetDayBookings: [{ startTime: '14:00' }, { startTime: '14:30' }],
      targetDate: '2026-12-17',
      targetStartTime: '14:00',
      minutesPerPatient: 10,
    });
    expect(plan.movedCount).toBe(4);
    expect(plan.patientsAlreadyInTargetHour).toBe(2);
    expect(plan.patientsInTargetHourAfter).toBe(6);
    expect(plan.assignments.map((a) => a.toStartTime)).toEqual([
      '14:00',
      '14:10',
      '14:20',
      '14:30',
    ]);
    expect(plan.maxLikelyWaitMins).toBe(30);
    expect(plan.warning).toContain('هتبقى 6 مريض');
    // Spread over more than an hour at 20 minutes each.
    const spread = regroupPlan({
      patients,
      targetDayBookings: [],
      targetDate: '2026-12-18',
      targetStartTime: '09:00',
      minutesPerPatient: 20,
    });
    expect(spread.assignments.map((a) => a.toStartTime)).toEqual([
      '09:00',
      '09:20',
      '09:40',
      '10:00',
    ]);
    expect(spread.spanMins).toBe(80);
  });

  it('waitlist priority: earliest original appointment first', () => {
    const rows = waitlistOrder([
      {
        originalDate: '2026-12-17',
        originalStartTime: '12:00',
        createdAt: 'a',
      },
      {
        originalDate: '2026-12-17',
        originalStartTime: '11:00',
        createdAt: 'b',
      },
      {
        originalDate: '2026-12-16',
        originalStartTime: '18:00',
        createdAt: 'c',
      },
    ]);
    expect(rows.map((r) => r.createdAt)).toEqual(['c', 'b', 'a']);
  });

  it('recovery TTL is exactly 72h from createdAt, never 1ms over', () => {
    // من غير now صريحة: لحظتا إنشاء منفصلتان كانتا تزودان 1ms.
    for (let i = 0; i < 50; i++) {
      const s = buildRecoveryState({
        windowId: 'w1',
        vendorId: 'v1',
        resourceId: 'd1',
        resourceNameAr: 'دكتور',
        originalDate: '2026-12-17',
        originalStartTime: '11:00',
        substitutes: [],
        earliest: null,
        extraSlots: [],
        refundAmount: 0,
      });
      expect(Date.parse(s.expiresAt!) - Date.parse(s.createdAt)).toBe(
        72 * 3600000,
      );
    }
  });
});
