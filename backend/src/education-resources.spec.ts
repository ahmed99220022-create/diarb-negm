import {
  allowedResourceTypesAr,
  bookingHorizonError,
  bookingLeadError,
  capacityPairConsistent,
  disabledSlotOverlaps,
  maxHoursForType,
  moneyHasValidScale,
  normalizeDisabledSlots,
  resourceTypeAllowedInCategory,
  startOnHourGrid,
} from './education-resources';

describe('education-resources (adv-extra 2026-12-21)', () => {
  it('category↔type map: restaurant cannot make a lesson, education cannot make a hall', () => {
    expect(resourceTypeAllowedInCategory('restaurants', 'lesson')).toBe(false);
    expect(resourceTypeAllowedInCategory('education', 'hall')).toBe(false);
    expect(resourceTypeAllowedInCategory('education', 'field')).toBe(false);
    expect(resourceTypeAllowedInCategory('education', 'lesson')).toBe(true);
    expect(resourceTypeAllowedInCategory('sports', 'field')).toBe(true);
    expect(resourceTypeAllowedInCategory('events', 'hall')).toBe(true);
    expect(resourceTypeAllowedInCategory('outings', 'outings')).toBe(true);
    expect(resourceTypeAllowedInCategory('cars', 'rental')).toBe(true);
    expect(resourceTypeAllowedInCategory('sports', 'xyz')).toBe(false);
    expect(resourceTypeAllowedInCategory('news', 'field')).toBe(false);
    expect(allowedResourceTypesAr('education')).toContain('درس');
  });

  it('money scale: 0.004 rejected, 10.25 ok', () => {
    expect(moneyHasValidScale(0.004)).toBe(false);
    expect(moneyHasValidScale(10.25)).toBe(true);
    expect(moneyHasValidScale(0)).toBe(true);
    expect(moneyHasValidScale('10')).toBe(false);
  });

  it('disabled slots normalize numbers and unpadded strings, reject 18:30', () => {
    expect(normalizeDisabledSlots([9, '9:00', '18:00'])).toEqual({
      ok: true,
      slots: ['09:00', '18:00'],
    });
    expect(normalizeDisabledSlots(['18:30'])).toEqual({ ok: false });
    expect(normalizeDisabledSlots([24])).toEqual({ ok: false });
    expect(normalizeDisabledSlots('x')).toEqual({ ok: false });
  });

  it('disabled overlap covers the whole interval, incl. past midnight', () => {
    // 17:00 x3h with 18:00 disabled
    expect(disabledSlotOverlaps(['18:00'], 17 * 60, 20 * 60)).toBe(true);
    expect(disabledSlotOverlaps(['18:00'], 15 * 60, 17 * 60)).toBe(false);
    // 23:00 x2h crosses midnight into disabled 00:00
    expect(disabledSlotOverlaps(['00:00'], 23 * 60, 25 * 60)).toBe(true);
    expect(disabledSlotOverlaps([9], 9 * 60, 10 * 60)).toBe(true);
  });

  it('capacity pair: half must not exceed hour', () => {
    expect(capacityPairConsistent(50, 1)).toBe(false);
    expect(capacityPairConsistent(2, 4)).toBe(true);
    expect(capacityPairConsistent(null, null)).toBe(true);
    expect(capacityPairConsistent(2, null)).toBe(false);
  });

  it('horizon + lead + grid + hour caps', () => {
    expect(bookingHorizonError('2100-01-01', '2026-12-21')).toBeTruthy();
    expect(bookingHorizonError('2027-06-01', '2026-12-21')).toBeNull();
    expect(
      bookingLeadError('2026-12-21', '10:01', '2026-12-21', 600),
    ).toBeTruthy();
    expect(
      bookingLeadError('2026-12-21', '11:00', '2026-12-21', 600),
    ).toBeNull();
    expect(
      bookingLeadError('2026-12-22', '00:00', '2026-12-21', 1439),
    ).toBeNull();
    expect(startOnHourGrid('17:00')).toBe(true);
    expect(startOnHourGrid('17:59')).toBe(false);
    expect(maxHoursForType('lesson')).toBe(3);
    expect(maxHoursForType('table')).toBe(3);
    expect(maxHoursForType('hall')).toBe(1);
  });
});

import { isStaleAwaitingBooking } from './booking-capacity';
import { vendorSlotAvailable } from './open-now';

describe('hold + midnight gates', () => {
  const base = {
    status: 'awaiting_payment_confirmation',
    createdAt: new Date('2026-12-21T10:00:00'),
  };
  it('unpaid hold ends 1h before a near appointment, not after 24h', () => {
    const b = { ...base, date: '2026-12-21', startTime: '12:00' };
    expect(isStaleAwaitingBooking(b, Date.parse('2026-12-21T10:30:00'))).toBe(
      false,
    );
    expect(isStaleAwaitingBooking(b, Date.parse('2026-12-21T11:30:00'))).toBe(
      true,
    );
  });
  it('pending receipt hold caps at 72h', () => {
    const b = { ...base, receiptStatus: 'pending' };
    expect(isStaleAwaitingBooking(b, Date.parse('2026-12-23T10:00:00'))).toBe(
      false,
    );
    expect(isStaleAwaitingBooking(b, Date.parse('2026-12-25T10:00:00'))).toBe(
      true,
    );
  });
  it('past-midnight end cannot pass a 23:00 close; next-day off blocks', () => {
    const v = { workingHours: { from: '08:00', to: '23:00' } };
    expect(vendorSlotAvailable(v, '2026-12-21', '22:00', '01:00').ok).toBe(
      false,
    );
    expect(vendorSlotAvailable(v, '2026-12-21', '20:00', '22:00').ok).toBe(
      true,
    );
    const v2 = { workingDays: [1] }; // Monday only; 2026-12-21 is Monday
    expect(vendorSlotAvailable(v2, '2026-12-21', '23:00', '01:00').ok).toBe(
      false,
    );
  });
});
