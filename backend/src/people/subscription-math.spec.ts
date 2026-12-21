// R35 — unit tests for the pure subscription math (no DB).
import {
  unpaidMonths,
  priceAtMonth,
  shouldSuspendVendor,
  shouldSuspendVendorDaily,
  rollingWindowStart,
  rollingWindowEnd,
  shouldSuspendVendorRolling,
  oldestUnpaidMonth,
  oldestUnpaidMonthEndedOverWeekAgo,
  paidWithinDays,
  pickSettlementMonths,
  isSeedFixtureOwnerPhone,
  isSeedVendor,
  seedTermsStartsAt,
  SEED_ARREARS_RESET_STARTS_AT,
  subscriptionGraceDaysOf,
  DEFAULT_SUBSCRIPTION_GRACE_DAYS,
  subscriptionMonthAccrues,
  legacyPaidUntil,
  trialEndAfterGrant,
} from './subscription-math';

describe('unpaidMonths', () => {
  it('lists every month from the first obligation month to the current month that has no payment', () => {
    expect(unpaidMonths('2026-10', ['2026-11'], '2026-12')).toEqual([
      '2026-10',
      '2026-12',
    ]);
  });
  it('returns [] with no obligation', () => {
    expect(unpaidMonths(null, [], '2026-12')).toEqual([]);
  });
  it('counts the current month as owed when unpaid', () => {
    expect(unpaidMonths('2026-12', [], '2026-12')).toEqual(['2026-12']);
  });
  it('crosses a year boundary', () => {
    expect(unpaidMonths('2025-11', ['2025-12'], '2026-01')).toEqual([
      '2025-11',
      '2026-01',
    ]);
  });
});

describe('priceAtMonth (D-17: a plan edit must not reprice past unpaid months)', () => {
  const history = [
    {
      priceMonthly: 500,
      validFrom: new Date('2026-01-01T00:00:00'),
      validTo: new Date('2026-11-15T00:00:00'),
    },
    {
      priceMonthly: 700,
      validFrom: new Date('2026-11-15T00:00:00'),
      validTo: null,
    },
  ];
  it('uses the old price for months before the change', () => {
    expect(priceAtMonth(history, 700, '2026-10')).toBe(500);
  });
  it('uses the new price for the change month and later', () => {
    expect(priceAtMonth(history, 700, '2026-11')).toBe(700);
    expect(priceAtMonth(history, 700, '2026-12')).toBe(700);
  });
  it('falls back to the current price with no history (legacy plan)', () => {
    expect(priceAtMonth([], 500, '2026-10')).toBe(500);
  });
  it('prices months before the earliest history row at the original price, never the current one', () => {
    const lateHistory = [
      {
        priceMonthly: 500,
        validFrom: new Date('2026-12-02T00:00:00'),
        validTo: new Date('2026-12-02T20:52:00'),
      },
      {
        priceMonthly: 700,
        validFrom: new Date('2026-12-02T20:52:00'),
        validTo: null,
      },
    ];
    expect(priceAtMonth(lateHistory, 700, '2026-09')).toBe(500);
    expect(priceAtMonth(lateHistory, 700, '2026-11')).toBe(500);
    expect(priceAtMonth(lateHistory, 700, '2026-12')).toBe(700);
  });
});

describe('shouldSuspendVendor (spec: 1-week reminders, then suspension)', () => {
  it('never suspends on active grace', () => {
    expect(
      shouldSuspendVendor({ owedMonths: 5, dayOfMonth: 20, graceActive: true }),
    ).toBe(false);
  });
  it('never suspends when nothing is owed', () => {
    expect(
      shouldSuspendVendor({
        owedMonths: 0,
        dayOfMonth: 20,
        graceActive: false,
      }),
    ).toBe(false);
  });
  it('suspends when a whole month is unpaid, any day of the month', () => {
    expect(
      shouldSuspendVendor({ owedMonths: 2, dayOfMonth: 2, graceActive: false }),
    ).toBe(true);
  });
  it('does not suspend for only the current month during the reminder week', () => {
    expect(
      shouldSuspendVendor({ owedMonths: 1, dayOfMonth: 7, graceActive: false }),
    ).toBe(false);
  });
  it('suspends for only the current month once the reminder week has elapsed', () => {
    expect(
      shouldSuspendVendor({ owedMonths: 1, dayOfMonth: 8, graceActive: false }),
    ).toBe(true);
  });
});

describe('subscriptionGraceDaysOf (owner-configurable grace, 2026-12-08)', () => {
  it('defaults to 7 when the row is absent or invalid', () => {
    expect(DEFAULT_SUBSCRIPTION_GRACE_DAYS).toBe(7);
    expect(subscriptionGraceDaysOf(undefined)).toBe(7);
    expect(subscriptionGraceDaysOf(null)).toBe(7);
    expect(subscriptionGraceDaysOf({})).toBe(7);
    expect(subscriptionGraceDaysOf({ days: '15' })).toBe(7);
    expect(subscriptionGraceDaysOf({ days: 7.5 })).toBe(7);
    expect(subscriptionGraceDaysOf({ days: -1 })).toBe(7);
    expect(subscriptionGraceDaysOf({ days: 61 })).toBe(7);
  });
  it('passes through a valid 0..60 integer', () => {
    expect(subscriptionGraceDaysOf({ days: 0 })).toBe(0);
    expect(subscriptionGraceDaysOf({ days: 15 })).toBe(15);
    expect(subscriptionGraceDaysOf({ days: 60 })).toBe(60);
  });
});

describe('shouldSuspendVendor — owner-configurable graceDays (2026-12-08)', () => {
  it('day 10, only the current month owed: grace 15 does NOT suspend, grace 7 does', () => {
    expect(
      shouldSuspendVendor({
        owedMonths: 1,
        dayOfMonth: 10,
        graceActive: false,
        graceDays: 15,
      }),
    ).toBe(false);
    expect(
      shouldSuspendVendor({
        owedMonths: 1,
        dayOfMonth: 10,
        graceActive: false,
        graceDays: 7,
      }),
    ).toBe(true);
  });
  it('grace 0 suspends from day 1; grace 60 never suspends on the current month alone', () => {
    expect(
      shouldSuspendVendor({
        owedMonths: 1,
        dayOfMonth: 1,
        graceActive: false,
        graceDays: 0,
      }),
    ).toBe(true);
    expect(
      shouldSuspendVendor({
        owedMonths: 1,
        dayOfMonth: 28,
        graceActive: false,
        graceDays: 60,
      }),
    ).toBe(false);
  });
  it('the boundary is strict: day == grace does not suspend, day == grace + 1 does', () => {
    expect(
      shouldSuspendVendor({
        owedMonths: 1,
        dayOfMonth: 15,
        graceActive: false,
        graceDays: 15,
      }),
    ).toBe(false);
    expect(
      shouldSuspendVendor({
        owedMonths: 1,
        dayOfMonth: 16,
        graceActive: false,
        graceDays: 15,
      }),
    ).toBe(true);
  });
  it('omitted graceDays keeps the 7-day default', () => {
    expect(
      shouldSuspendVendor({ owedMonths: 1, dayOfMonth: 7, graceActive: false }),
    ).toBe(false);
    expect(
      shouldSuspendVendor({ owedMonths: 1, dayOfMonth: 8, graceActive: false }),
    ).toBe(true);
  });
});

describe('shouldSuspendVendor — 0-EGP rule (R45 follow-up, 2026-12-08)', () => {
  it('a vendor owing 0 EGP is never suspended, even past the grace with months owed', () => {
    expect(
      shouldSuspendVendor({
        owedMonths: 1,
        dayOfMonth: 20,
        graceActive: false,
        graceDays: 7,
        owedAmount: 0,
      }),
    ).toBe(false);
    expect(
      shouldSuspendVendor({
        owedMonths: 5,
        dayOfMonth: 20,
        graceActive: false,
        graceDays: 0,
        owedAmount: 0,
      }),
    ).toBe(false);
    expect(
      shouldSuspendVendor({
        owedMonths: 1,
        dayOfMonth: 20,
        graceActive: false,
        graceDays: 0,
        owedAmount: -50,
      }),
    ).toBe(false);
  });
  it('a vendor owing a positive amount follows the normal rule', () => {
    expect(
      shouldSuspendVendor({
        owedMonths: 1,
        dayOfMonth: 20,
        graceActive: false,
        graceDays: 7,
        owedAmount: 300,
      }),
    ).toBe(true);
    expect(
      shouldSuspendVendor({
        owedMonths: 1,
        dayOfMonth: 5,
        graceActive: false,
        graceDays: 7,
        owedAmount: 300,
      }),
    ).toBe(false);
  });
  it('omitted owedAmount keeps the old behaviour (assumed owed)', () => {
    expect(
      shouldSuspendVendor({
        owedMonths: 1,
        dayOfMonth: 20,
        graceActive: false,
      }),
    ).toBe(true);
  });
});

describe('oldestUnpaidMonth (R43)', () => {
  it('returns the earliest unpaid month in the window', () => {
    expect(oldestUnpaidMonth('2026-10', ['2026-11'], '2026-12')).toBe(
      '2026-10',
    );
  });
  it('returns null when nothing is owed', () => {
    expect(
      oldestUnpaidMonth(
        '2026-10',
        ['2026-10', '2026-11', '2026-12'],
        '2026-12',
      ),
    ).toBeNull();
    expect(oldestUnpaidMonth(null, [], '2026-12')).toBeNull();
  });
});

describe('oldestUnpaidMonthEndedOverWeekAgo (R43)', () => {
  it('is false while the reminder week after the oldest month is still running', () => {
    // Nov ends 2026-11-30; +7 days = 2026-12-07, not yet past on Dec 3.
    expect(oldestUnpaidMonthEndedOverWeekAgo('2026-11', '2026-12-03')).toBe(
      false,
    );
    expect(oldestUnpaidMonthEndedOverWeekAgo('2026-11', '2026-12-07')).toBe(
      false,
    );
  });
  it('is true once the week after the oldest month has elapsed', () => {
    expect(oldestUnpaidMonthEndedOverWeekAgo('2026-11', '2026-12-08')).toBe(
      true,
    );
    expect(oldestUnpaidMonthEndedOverWeekAgo('2026-10', '2026-12-03')).toBe(
      true,
    );
  });
  it('is false with no arrears', () => {
    expect(oldestUnpaidMonthEndedOverWeekAgo(null, '2026-12-03')).toBe(false);
  });
});

describe('paidWithinDays (R43)', () => {
  it('is true for a payment in the last 7 days, false beyond', () => {
    expect(paidWithinDays('2026-12-01', '2026-12-03', 7)).toBe(true);
    expect(paidWithinDays('2026-11-26', '2026-12-03', 7)).toBe(true);
    expect(paidWithinDays('2026-11-25', '2026-12-03', 7)).toBe(false);
  });
  it('is false with no payment', () => {
    expect(paidWithinDays(null, '2026-12-03', 7)).toBe(false);
  });
});

describe('shouldSuspendVendorDaily (R43: spec-aligned daily-job predicate)', () => {
  const base = {
    dayOfMonth: 3,
    graceActive: false,
    lastPaidDay: null as string | null,
  };
  it('LIVE 2026-12-03: two months owed from November, no payment — does NOT suspend before the reminder week elapses', () => {
    expect(
      shouldSuspendVendorDaily({
        ...base,
        owedMonths: 2,
        oldestUnpaidMonth: '2026-11',
        today: '2026-12-03',
      }),
    ).toBe(false);
    expect(
      shouldSuspendVendorDaily({
        ...base,
        owedMonths: 2,
        oldestUnpaidMonth: '2026-11',
        today: '2026-12-07',
      }),
    ).toBe(false);
  });
  it('same arrears suspend once the week after the oldest month has elapsed', () => {
    expect(
      shouldSuspendVendorDaily({
        ...base,
        owedMonths: 2,
        oldestUnpaidMonth: '2026-11',
        today: '2026-12-08',
      }),
    ).toBe(true);
  });
  it('single-month arrears still suspend on day 8+ (reminder week is the first 7 days of the month)', () => {
    expect(
      shouldSuspendVendorDaily({
        ...base,
        owedMonths: 1,
        dayOfMonth: 8,
        oldestUnpaidMonth: '2026-12',
        today: '2026-12-08',
      }),
    ).toBe(true);
    expect(
      shouldSuspendVendorDaily({
        ...base,
        owedMonths: 1,
        dayOfMonth: 7,
        oldestUnpaidMonth: '2026-12',
        today: '2026-12-07',
      }),
    ).toBe(false);
  });
  it('owner-configurable grace (2026-12-08): day 10, current month only — grace 15 does NOT suspend, grace 7 does, grace 0 does', () => {
    const day10 = {
      ...base,
      owedMonths: 1,
      dayOfMonth: 10,
      oldestUnpaidMonth: '2026-12',
      today: '2026-12-10',
    };
    expect(shouldSuspendVendorDaily({ ...day10, graceDays: 15 })).toBe(false);
    expect(shouldSuspendVendorDaily({ ...day10, graceDays: 7 })).toBe(true);
    expect(shouldSuspendVendorDaily({ ...day10, graceDays: 0 })).toBe(true);
  });
  it('0-EGP rule (R45 follow-up): a vendor owing 0 EGP never suspends, even past the grace', () => {
    const day10 = {
      ...base,
      owedMonths: 1,
      dayOfMonth: 10,
      oldestUnpaidMonth: '2026-12',
      today: '2026-12-10',
    };
    expect(
      shouldSuspendVendorDaily({ ...day10, graceDays: 0, owedAmount: 0 }),
    ).toBe(false);
    expect(
      shouldSuspendVendorDaily({ ...day10, graceDays: 7, owedAmount: 0 }),
    ).toBe(false);
    expect(
      shouldSuspendVendorDaily({ ...day10, graceDays: 0, owedAmount: 300 }),
    ).toBe(true);
  });
  it('finance audit #26: vendor starting Jan 20 is not suspended Jan 21 — grace runs from start', () => {
    const jan = {
      ...base,
      owedMonths: 1,
      oldestUnpaidMonth: '2027-01',
      startsAt: '2027-01-20',
    };
    expect(
      shouldSuspendVendorDaily({ ...jan, dayOfMonth: 21, today: '2027-01-21' }),
    ).toBe(false);
    expect(
      shouldSuspendVendorDaily({ ...jan, dayOfMonth: 27, today: '2027-01-27' }),
    ).toBe(false);
    expect(
      shouldSuspendVendorDaily({ ...jan, dayOfMonth: 28, today: '2027-01-28' }),
    ).toBe(true);
  });
  it('a payment in the last 7 days buys a fresh week even with two months owed', () => {
    expect(
      shouldSuspendVendorDaily({
        ...base,
        owedMonths: 2,
        oldestUnpaidMonth: '2026-11',
        today: '2026-12-08',
        lastPaidDay: '2026-12-05',
      }),
    ).toBe(false);
    expect(
      shouldSuspendVendorDaily({
        ...base,
        owedMonths: 2,
        oldestUnpaidMonth: '2026-11',
        today: '2026-12-08',
        lastPaidDay: '2026-11-30',
      }),
    ).toBe(true);
  });
  it('never suspends on active grace or with nothing owed', () => {
    expect(
      shouldSuspendVendorDaily({
        ...base,
        owedMonths: 5,
        dayOfMonth: 20,
        graceActive: true,
        oldestUnpaidMonth: '2026-10',
        today: '2026-12-08',
      }),
    ).toBe(false);
    expect(
      shouldSuspendVendorDaily({
        ...base,
        owedMonths: 0,
        oldestUnpaidMonth: null,
        today: '2026-12-08',
      }),
    ).toBe(false);
  });
});

describe('pickSettlementMonths (oldest arrears first, then prepay)', () => {
  it('settles the earliest unpaid months first', () => {
    expect(
      pickSettlementMonths({
        firstMonth: '2026-10',
        paidMonths: ['2026-11'],
        count: 2,
        currentMonth: '2026-12',
      }),
    ).toEqual(['2026-10', '2026-12']);
  });
  it('pre-pays future months once all months through the current one are paid', () => {
    expect(
      pickSettlementMonths({
        firstMonth: '2026-10',
        paidMonths: ['2026-10', '2026-11', '2026-12'],
        count: 2,
        currentMonth: '2026-12',
      }),
    ).toEqual(['2027-01', '2027-02']);
  });
  it('settles the current month when there is no obligation yet', () => {
    expect(
      pickSettlementMonths({
        firstMonth: null,
        paidMonths: [],
        count: 1,
        currentMonth: '2026-12',
      }),
    ).toEqual(['2026-12']);
  });
});

describe('R44 seed-vendor arrears reset: the seed discriminator', () => {
  it('matches exactly the seed fixture owner phones (seed.ts:11-14, 197-207)', () => {
    for (const phone of [
      '01000000000',
      '01000000001',
      '01000000002',
      '01000000003',
      '01000000004',
      '01000000005',
      '01000000006',
      '01000000010',
      '01000000011',
      '01000000012',
    ]) {
      expect(isSeedFixtureOwnerPhone(phone)).toBe(true);
    }
  });
  it('rejects the real-or-unknown 07/08/09 numbers and every real phone', () => {
    for (const phone of [
      '01000000007',
      '01000000008',
      '01000000009',
      '01000000013',
      '01000000999',
      '01012345678',
      '01123456789',
      '',
      null,
      undefined,
    ]) {
      expect(isSeedFixtureOwnerPhone(phone)).toBe(false);
    }
  });
  it('a fixture-owned vendor created in the November seed window IS a seed vendor', () => {
    expect(isSeedVendor(new Date('2026-11-27T10:00:00'), '01000000001')).toBe(
      true,
    );
    expect(isSeedVendor(new Date('2026-11-28T23:59:00'), '01000000006')).toBe(
      true,
    );
    expect(isSeedVendor('2026-11-27T10:00:00.000Z', '01000000010')).toBe(true);
  });
  it('a self-registered vendor under a real phone is NEVER a seed vendor, whatever his creation date', () => {
    expect(isSeedVendor(new Date('2026-11-27T10:00:00'), '01012345678')).toBe(
      false,
    );
    expect(isSeedVendor(new Date('2026-10-27T10:00:00'), '01098765432')).toBe(
      false,
    );
  });
  it('a fixture-owned vendor created in December is NOT a seed vendor (seed window is November)', () => {
    expect(isSeedVendor(new Date('2026-12-01T00:00:00'), '01000000001')).toBe(
      false,
    );
    expect(isSeedVendor(new Date('2026-12-04T10:00:00'), '01000000001')).toBe(
      false,
    );
  });
  it('new terms for a seed vendor start 2026-12-01; every other vendor keeps his creation date', () => {
    expect(
      seedTermsStartsAt(new Date('2026-11-27T10:00:00'), '01000000001'),
    ).toBe('2026-12-01');
    expect(
      seedTermsStartsAt(new Date('2026-11-27T10:00:00'), '01000000001'),
    ).toBe(SEED_ARREARS_RESET_STARTS_AT);
    expect(
      seedTermsStartsAt(new Date('2026-11-27T10:00:00'), '01012345678'),
    ).toBe('2026-11-27');
    expect(
      seedTermsStartsAt(new Date('2026-10-15T10:00:00'), '01012345678'),
    ).toBe('2026-10-15');
    expect(
      seedTermsStartsAt(new Date('2026-12-04T10:00:00'), '01000000001'),
    ).toBe('2026-12-04');
  });
});

describe('rolling model (Ahmed 2026-12-09: a month activates from the confirm click)', () => {
  describe('rollingWindowStart / rollingWindowEnd', () => {
    it('a first payment starts today and ends the same day next month', () => {
      expect(rollingWindowStart(null, new Date('2026-12-09T10:00:00'))).toBe(
        '2026-12-09',
      );
      expect(rollingWindowEnd('2026-12-09')).toBe('2027-01-09');
    });
    it('an early renewal stacks after the current coverage instead of wasting paid days', () => {
      expect(
        rollingWindowStart('2027-01-09', new Date('2026-12-20T10:00:00')),
      ).toBe('2027-01-09');
      expect(rollingWindowEnd('2027-01-09')).toBe('2027-02-09');
    });
    it('a renewal after the coverage lapsed starts today', () => {
      expect(
        rollingWindowStart('2027-01-09', new Date('2027-01-15T10:00:00')),
      ).toBe('2027-01-15');
    });
    it('clamps to the month end when the day does not exist (Jan 31 -> Feb 28)', () => {
      expect(rollingWindowEnd('2026-01-31')).toBe('2026-02-28');
      expect(rollingWindowEnd('2026-12-31')).toBe('2027-01-31');
    });
  });
  describe('shouldSuspendVendorRolling', () => {
    const base = {
      paidUntil: '2027-01-09',
      today: '2027-01-20',
      graceActive: false,
      lastPaidDay: '2026-12-09',
      graceDays: 7,
      owedAmount: 500,
    };
    it('never suspends while the paid month is still running', () => {
      expect(shouldSuspendVendorRolling({ ...base, today: '2027-01-09' })).toBe(
        false,
      );
      expect(shouldSuspendVendorRolling({ ...base, today: '2027-01-08' })).toBe(
        false,
      );
    });
    it('never suspends inside the grace days after the paid month ends', () => {
      expect(shouldSuspendVendorRolling({ ...base, today: '2027-01-16' })).toBe(
        false,
      );
    });
    it('suspends only once the grace days after the paid month have elapsed', () => {
      expect(shouldSuspendVendorRolling({ ...base, today: '2027-01-17' })).toBe(
        true,
      );
      expect(shouldSuspendVendorRolling({ ...base, today: '2027-01-20' })).toBe(
        true,
      );
    });
    it('a payment in the last 7 days buys a fresh week even past grace', () => {
      expect(
        shouldSuspendVendorRolling({ ...base, lastPaidDay: '2027-01-15' }),
      ).toBe(false);
    });
    it('an active owner grace never suspends', () => {
      expect(shouldSuspendVendorRolling({ ...base, graceActive: true })).toBe(
        false,
      );
    });
    it('zero owed never suspends', () => {
      expect(shouldSuspendVendorRolling({ ...base, owedAmount: 0 })).toBe(
        false,
      );
    });
    it('no paidUntil at all returns false — the caller falls back to the calendar rule', () => {
      expect(shouldSuspendVendorRolling({ ...base, paidUntil: null })).toBe(
        false,
      );
    });
  });
});

describe('subscriptionMonthAccrues (cancelled subscription stops accruing)', () => {
  const cancelled = [
    { startsAt: '2026-10-01', endsAt: '2026-11-15', status: 'cancelled' },
  ];
  it('historical months up to cancellation month accrue, later months do not', () => {
    expect(subscriptionMonthAccrues(cancelled, '2026-10')).toBe(true);
    expect(subscriptionMonthAccrues(cancelled, '2026-11')).toBe(true);
    expect(subscriptionMonthAccrues(cancelled, '2026-12')).toBe(false);
    expect(subscriptionMonthAccrues(cancelled, '2027-06')).toBe(false);
  });
  it('a later restart resumes accrual from its start month only', () => {
    const subs = [
      ...cancelled,
      { startsAt: '2027-02-01', endsAt: null, status: 'active' },
    ];
    expect(subscriptionMonthAccrues(subs, '2027-01')).toBe(false);
    expect(subscriptionMonthAccrues(subs, '2027-02')).toBe(true);
  });
  it('active subscription accrues normally', () => {
    expect(
      subscriptionMonthAccrues(
        [{ startsAt: '2026-10-01', endsAt: null, status: 'active' }],
        '2027-06',
      ),
    ).toBe(true);
  });
});


describe('legacyPaidUntil (subs-wallet adv5 P1-6)', () => {
  it('caps coverage at the first day after the last paid month', () => {
    // endsAt rolled forward for free must not fabricate coverage.
    expect(legacyPaidUntil(['2026-10', '2026-11'], '2027-06-30')).toBe(
      '2026-12-01',
    );
  });
  it('keeps an earlier endsAt', () => {
    expect(legacyPaidUntil(['2026-11'], '2026-11-15')).toBe('2026-11-15');
  });
  it('null with no paid months', () => {
    expect(legacyPaidUntil([], '2027-06-30')).toBeNull();
  });
});

describe('trialEndAfterGrant (subs-wallet adv5 P2-14)', () => {
  it('extends a running trial from its current end, never shortens', () => {
    expect(trialEndAfterGrant('2026-12-21', '2027-01-20', 1)).toBe(
      '2027-01-21',
    );
    expect(trialEndAfterGrant('2026-12-21', '2027-01-20', 7)).toBe(
      '2027-01-27',
    );
  });
  it('starts today when no trial is running (days-1)', () => {
    expect(trialEndAfterGrant('2026-12-21', null, 7)).toBe('2026-12-27');
    expect(trialEndAfterGrant('2026-12-21', '2026-12-01', 7)).toBe(
      '2026-12-27',
    );
  });
});
