// R35 — unit tests for the pure subscription math (no DB).
import {
  unpaidMonths,
  priceAtMonth,
  shouldSuspendVendor,
  shouldSuspendVendorDaily,
  oldestUnpaidMonth,
  oldestUnpaidMonthEndedOverWeekAgo,
  paidWithinDays,
  pickSettlementMonths,
  isSeedFixtureOwnerPhone,
  isSeedVendor,
  seedTermsStartsAt,
  SEED_ARREARS_RESET_STARTS_AT,
} from './subscription-math';

describe('unpaidMonths', () => {
  it('lists every month from the first obligation month to the current month that has no payment', () => {
    expect(unpaidMonths('2026-10', ['2026-11'], '2026-12')).toEqual(['2026-10', '2026-12']);
  });
  it('returns [] with no obligation', () => {
    expect(unpaidMonths(null, [], '2026-12')).toEqual([]);
  });
  it('counts the current month as owed when unpaid', () => {
    expect(unpaidMonths('2026-12', [], '2026-12')).toEqual(['2026-12']);
  });
  it('crosses a year boundary', () => {
    expect(unpaidMonths('2025-11', ['2025-12'], '2026-01')).toEqual(['2025-11', '2026-01']);
  });
});

describe('priceAtMonth (D-17: a plan edit must not reprice past unpaid months)', () => {
  const history = [
    { priceMonthly: 500, validFrom: new Date('2026-01-01T00:00:00'), validTo: new Date('2026-11-15T00:00:00') },
    { priceMonthly: 700, validFrom: new Date('2026-11-15T00:00:00'), validTo: null },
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
      { priceMonthly: 500, validFrom: new Date('2026-12-02T00:00:00'), validTo: new Date('2026-12-02T20:52:00') },
      { priceMonthly: 700, validFrom: new Date('2026-12-02T20:52:00'), validTo: null },
    ];
    expect(priceAtMonth(lateHistory, 700, '2026-09')).toBe(500);
    expect(priceAtMonth(lateHistory, 700, '2026-11')).toBe(500);
    expect(priceAtMonth(lateHistory, 700, '2026-12')).toBe(700);
  });
});

describe('shouldSuspendVendor (spec: 1-week reminders, then suspension)', () => {
  it('never suspends on active grace', () => {
    expect(shouldSuspendVendor({ owedMonths: 5, dayOfMonth: 20, graceActive: true })).toBe(false);
  });
  it('never suspends when nothing is owed', () => {
    expect(shouldSuspendVendor({ owedMonths: 0, dayOfMonth: 20, graceActive: false })).toBe(false);
  });
  it('suspends when a whole month is unpaid, any day of the month', () => {
    expect(shouldSuspendVendor({ owedMonths: 2, dayOfMonth: 2, graceActive: false })).toBe(true);
  });
  it('does not suspend for only the current month during the reminder week', () => {
    expect(shouldSuspendVendor({ owedMonths: 1, dayOfMonth: 7, graceActive: false })).toBe(false);
  });
  it('suspends for only the current month once the reminder week has elapsed', () => {
    expect(shouldSuspendVendor({ owedMonths: 1, dayOfMonth: 8, graceActive: false })).toBe(true);
  });
});

describe('oldestUnpaidMonth (R43)', () => {
  it('returns the earliest unpaid month in the window', () => {
    expect(oldestUnpaidMonth('2026-10', ['2026-11'], '2026-12')).toBe('2026-10');
  });
  it('returns null when nothing is owed', () => {
    expect(oldestUnpaidMonth('2026-10', ['2026-10', '2026-11', '2026-12'], '2026-12')).toBeNull();
    expect(oldestUnpaidMonth(null, [], '2026-12')).toBeNull();
  });
});

describe('oldestUnpaidMonthEndedOverWeekAgo (R43)', () => {
  it('is false while the reminder week after the oldest month is still running', () => {
    // Nov ends 2026-11-30; +7 days = 2026-12-07, not yet past on Dec 3.
    expect(oldestUnpaidMonthEndedOverWeekAgo('2026-11', '2026-12-03')).toBe(false);
    expect(oldestUnpaidMonthEndedOverWeekAgo('2026-11', '2026-12-07')).toBe(false);
  });
  it('is true once the week after the oldest month has elapsed', () => {
    expect(oldestUnpaidMonthEndedOverWeekAgo('2026-11', '2026-12-08')).toBe(true);
    expect(oldestUnpaidMonthEndedOverWeekAgo('2026-10', '2026-12-03')).toBe(true);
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
  const base = { dayOfMonth: 3, graceActive: false, lastPaidDay: null as string | null };
  it('LIVE 2026-12-03: two months owed from November, no payment — does NOT suspend before the reminder week elapses', () => {
    expect(shouldSuspendVendorDaily({ ...base, owedMonths: 2, oldestUnpaidMonth: '2026-11', today: '2026-12-03' })).toBe(false);
    expect(shouldSuspendVendorDaily({ ...base, owedMonths: 2, oldestUnpaidMonth: '2026-11', today: '2026-12-07' })).toBe(false);
  });
  it('same arrears suspend once the week after the oldest month has elapsed', () => {
    expect(shouldSuspendVendorDaily({ ...base, owedMonths: 2, oldestUnpaidMonth: '2026-11', today: '2026-12-08' })).toBe(true);
  });
  it('single-month arrears still suspend on day 8+ (reminder week is the first 7 days of the month)', () => {
    expect(shouldSuspendVendorDaily({ ...base, owedMonths: 1, dayOfMonth: 8, oldestUnpaidMonth: '2026-12', today: '2026-12-08' })).toBe(true);
    expect(shouldSuspendVendorDaily({ ...base, owedMonths: 1, dayOfMonth: 7, oldestUnpaidMonth: '2026-12', today: '2026-12-07' })).toBe(false);
  });
  it('a payment in the last 7 days buys a fresh week even with two months owed', () => {
    expect(shouldSuspendVendorDaily({ ...base, owedMonths: 2, oldestUnpaidMonth: '2026-11', today: '2026-12-08', lastPaidDay: '2026-12-05' })).toBe(false);
    expect(shouldSuspendVendorDaily({ ...base, owedMonths: 2, oldestUnpaidMonth: '2026-11', today: '2026-12-08', lastPaidDay: '2026-11-30' })).toBe(true);
  });
  it('never suspends on active grace or with nothing owed', () => {
    expect(shouldSuspendVendorDaily({ ...base, owedMonths: 5, dayOfMonth: 20, graceActive: true, oldestUnpaidMonth: '2026-10', today: '2026-12-08' })).toBe(false);
    expect(shouldSuspendVendorDaily({ ...base, owedMonths: 0, oldestUnpaidMonth: null, today: '2026-12-08' })).toBe(false);
  });
});

describe('pickSettlementMonths (oldest arrears first, then prepay)', () => {
  it('settles the earliest unpaid months first', () => {
    expect(
      pickSettlementMonths({ firstMonth: '2026-10', paidMonths: ['2026-11'], count: 2, currentMonth: '2026-12' }),
    ).toEqual(['2026-10', '2026-12']);
  });
  it('pre-pays future months once all months through the current one are paid', () => {
    expect(
      pickSettlementMonths({ firstMonth: '2026-10', paidMonths: ['2026-10', '2026-11', '2026-12'], count: 2, currentMonth: '2026-12' }),
    ).toEqual(['2027-01', '2027-02']);
  });
  it('settles the current month when there is no obligation yet', () => {
    expect(
      pickSettlementMonths({ firstMonth: null, paidMonths: [], count: 1, currentMonth: '2026-12' }),
    ).toEqual(['2026-12']);
  });
});

describe('R44 seed-vendor arrears reset: the seed discriminator', () => {
  it('matches exactly the seed fixture owner phones (seed.ts:11-14, 197-207)', () => {
    for (const phone of ['01000000000', '01000000001', '01000000002', '01000000003', '01000000004', '01000000005', '01000000006', '01000000010', '01000000011', '01000000012']) {
      expect(isSeedFixtureOwnerPhone(phone)).toBe(true);
    }
  });
  it('rejects the real-or-unknown 07/08/09 numbers and every real phone', () => {
    for (const phone of ['01000000007', '01000000008', '01000000009', '01000000013', '01000000999', '01012345678', '01123456789', '', null, undefined]) {
      expect(isSeedFixtureOwnerPhone(phone as any)).toBe(false);
    }
  });
  it('a fixture-owned vendor created in the November seed window IS a seed vendor', () => {
    expect(isSeedVendor(new Date('2026-11-27T10:00:00'), '01000000001')).toBe(true);
    expect(isSeedVendor(new Date('2026-11-28T23:59:00'), '01000000006')).toBe(true);
    expect(isSeedVendor('2026-11-27T10:00:00.000Z', '01000000010')).toBe(true);
  });
  it('a self-registered vendor under a real phone is NEVER a seed vendor, whatever his creation date', () => {
    expect(isSeedVendor(new Date('2026-11-27T10:00:00'), '01012345678')).toBe(false);
    expect(isSeedVendor(new Date('2026-10-27T10:00:00'), '01098765432')).toBe(false);
  });
  it('a fixture-owned vendor created in December is NOT a seed vendor (seed window is November)', () => {
    expect(isSeedVendor(new Date('2026-12-01T00:00:00'), '01000000001')).toBe(false);
    expect(isSeedVendor(new Date('2026-12-04T10:00:00'), '01000000001')).toBe(false);
  });
  it('new terms for a seed vendor start 2026-12-01; every other vendor keeps his creation date', () => {
    expect(seedTermsStartsAt(new Date('2026-11-27T10:00:00'), '01000000001')).toBe('2026-12-01');
    expect(seedTermsStartsAt(new Date('2026-11-27T10:00:00'), '01000000001')).toBe(SEED_ARREARS_RESET_STARTS_AT);
    expect(seedTermsStartsAt(new Date('2026-11-27T10:00:00'), '01012345678')).toBe('2026-11-27');
    expect(seedTermsStartsAt(new Date('2026-10-15T10:00:00'), '01012345678')).toBe('2026-10-15');
    expect(seedTermsStartsAt(new Date('2026-12-04T10:00:00'), '01000000001')).toBe('2026-12-04');
  });
});
