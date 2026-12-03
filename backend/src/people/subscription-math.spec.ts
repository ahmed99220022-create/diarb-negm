// R35 — unit tests for the pure subscription math (no DB).
import {
  unpaidMonths,
  priceAtMonth,
  shouldSuspendVendor,
  pickSettlementMonths,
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
