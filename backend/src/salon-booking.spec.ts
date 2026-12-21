// صالونات/مواعيد (2026-12-21) — اختبارات الوحدة النقية لقرار
// المنتج المحافظ: نوع salon صريح + سعة خدمة عامة (P2-6: أول
// اختبارات صالون/حلاقة في المشروع).
import {
  isResourceType,
  resourceTypeAllowedInCategory,
  bookingBeyondHorizon,
  coerceServiceDurationMinutes,
  startAlignedToGrid,
  intervalInsideWorkingWindow,
  serviceBookingCapacity,
  salonTotalPrice,
  bookingCompletableAt,
  customerMayReschedule,
} from './salon-booking';

describe('salon resource type + category whitelist (P0-3)', () => {
  it('salon is explicit and bound to home-services/shops only', () => {
    expect(isResourceType('salon')).toBe(true);
    expect(resourceTypeAllowedInCategory('salon', 'home-services')).toBe(true);
    expect(resourceTypeAllowedInCategory('salon', 'shops')).toBe(true);
    expect(resourceTypeAllowedInCategory('salon', 'doctors')).toBe(false);
    expect(resourceTypeAllowedInCategory('salon', 'sports')).toBe(false);
  });
  it('no impersonation: doctor/field/table/lesson stay in their sections', () => {
    expect(resourceTypeAllowedInCategory('doctor', 'home-services')).toBe(
      false,
    );
    expect(resourceTypeAllowedInCategory('doctor', 'doctors')).toBe(true);
    expect(resourceTypeAllowedInCategory('field', 'shops')).toBe(false);
    expect(resourceTypeAllowedInCategory('table', 'sports')).toBe(false);
    expect(resourceTypeAllowedInCategory('lesson', 'education')).toBe(true);
    expect(resourceTypeAllowedInCategory('hall', 'events')).toBe(true);
    expect(resourceTypeAllowedInCategory('outings', 'outings')).toBe(true);
  });
  it('free-text / unknown types never pass', () => {
    expect(isResourceType('barber')).toBe(false);
    expect(resourceTypeAllowedInCategory('barber', 'shops')).toBe(false);
    expect(resourceTypeAllowedInCategory('', 'shops')).toBe(false);
    expect(resourceTypeAllowedInCategory(null, 'shops')).toBe(false);
  });
  it('rental still needs a rental cars vendor', () => {
    expect(resourceTypeAllowedInCategory('rental', 'cars', 'rental')).toBe(
      true,
    );
    expect(resourceTypeAllowedInCategory('rental', 'cars', 'used')).toBe(false);
    expect(resourceTypeAllowedInCategory('rental', 'shops', 'rental')).toBe(
      false,
    );
  });
});

describe('booking horizon (P0-5)', () => {
  it('salon/service horizon is 90 days, not year 2100', () => {
    expect(bookingBeyondHorizon('2027-03-21', '2026-12-21', 90)).toBe(false);
    expect(bookingBeyondHorizon('2027-03-22', '2026-12-21', 90)).toBe(true);
    expect(bookingBeyondHorizon('2100-01-01', '2026-12-21', 365)).toBe(true);
  });
});

describe('service duration + slot alignment (P1-2/P1-8)', () => {
  it('duration is 15..480 in 15-minute steps, default 60', () => {
    expect(coerceServiceDurationMinutes(undefined)).toBe(60);
    expect(coerceServiceDurationMinutes(30)).toBe(30);
    expect(coerceServiceDurationMinutes(180)).toBe(180);
    expect(coerceServiceDurationMinutes(10)).toBeNull();
    expect(coerceServiceDurationMinutes(481)).toBeNull();
    expect(coerceServiceDurationMinutes(40)).toBeNull();
    expect(coerceServiceDurationMinutes('x')).toBeNull();
  });
  it('a 10:29 start cannot fragment the grid', () => {
    expect(startAlignedToGrid(10 * 60 + 29, 15)).toBe(false);
    expect(startAlignedToGrid(10 * 60 + 30, 15)).toBe(true);
    expect(startAlignedToGrid(10 * 60, 30, 9 * 60)).toBe(true);
    expect(startAlignedToGrid(10 * 60 + 15, 30, 9 * 60)).toBe(false);
  });
  it('salon price is per slot: 30-min cut and 3h bridal package', () => {
    expect(salonTotalPrice(50, 30, 30)).toBe(50);
    expect(salonTotalPrice(50, 180, 30)).toBe(300);
    expect(salonTotalPrice(50, 45, 30)).toBe(100);
  });
});

describe('overnight working window (P1-9)', () => {
  it('16:00-01:00 contains 23:30+60 and 00:30+30, not 02:00', () => {
    expect(intervalInsideWorkingWindow(23 * 60 + 30, 60, 16 * 60, 60)).toBe(
      true,
    );
    expect(intervalInsideWorkingWindow(30, 30, 16 * 60, 60)).toBe(true);
    expect(intervalInsideWorkingWindow(2 * 60, 30, 16 * 60, 60)).toBe(false);
    expect(intervalInsideWorkingWindow(15 * 60, 30, 16 * 60, 60)).toBe(false);
  });
  it('a wrapped end cannot leak past a 23:59 close', () => {
    expect(
      intervalInsideWorkingWindow(23 * 60 + 30, 60, 9 * 60, 23 * 60 + 59),
    ).toBe(false);
  });
});

describe('general service capacity (P0-1/P1-1)', () => {
  it('salon chairs sum; otherwise declared stock, default 1', () => {
    expect(
      serviceBookingCapacity({
        salonCaps: [
          { half: 1, hour: 1 },
          { half: 2, hour: 2 },
        ],
      }),
    ).toEqual({ half: 3, hour: 3 });
    expect(serviceBookingCapacity({ productStock: 3 })).toEqual({
      half: 3,
      hour: 3,
    });
    expect(serviceBookingCapacity({})).toEqual({ half: 1, hour: 1 });
    expect(serviceBookingCapacity({ productStock: 0 })).toEqual({
      half: 1,
      hour: 1,
    });
  });
});

describe('complete / customer reschedule guards (P1-5/P1-4)', () => {
  const start = Date.UTC(2026, 11, 22, 18, 0);
  it('future booking cannot complete; early arrival within 60m can', () => {
    expect(bookingCompletableAt(start, start - 7 * 86400000)).toBe(false);
    expect(bookingCompletableAt(start, start - 61 * 60000)).toBe(false);
    expect(bookingCompletableAt(start, start - 30 * 60000)).toBe(true);
    expect(bookingCompletableAt(start, start)).toBe(true);
  });
  it('customer reschedules own booking only 4h+ ahead', () => {
    expect(customerMayReschedule(start, start - 5 * 3600000)).toBe(true);
    expect(customerMayReschedule(start, start - 3600000)).toBe(false);
  });
});
