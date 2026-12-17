// 3 تعديلات أحمد (2026-12-09) — وحدة بلا قاعدة بيانات:
// سعة الحجوزات لكل تاجر (الملاعب سعة 1 بسبب منع الحجز المزدوج؛
// غيرها من إعداد صاحب النشاط) + أقسام بلا دفع.
import {
  resourceCapacity,
  capacityAllows,
  coerceBookingCapacity,
  hallPeriodClash,
  bookingInterval,
  shiftDateStr,
} from './booking-capacity';
import {
  isNoPaymentCategorySlug,
  isOrderCategorySlug,
  NO_PAYMENT_CATEGORY_SLUGS,
  ORDER_CATEGORY_SLUGS,
} from './commission';
import type { BookableResource } from './entities';

function res(
  type: string,
  half?: number | null,
  hour?: number | null,
): BookableResource {
  return {
    type,
    maxBookingsPerHalfHour: half ?? null,
    maxBookingsPerHour: hour ?? null,
  } as BookableResource;
}

describe('resourceCapacity (أحمد 2026-12-09 — سعة الحجز)', () => {
  it('fields are always capacity 1 (double-booking ban)', () => {
    expect(resourceCapacity(res('field', 4, 8))).toEqual({ half: 1, hour: 1 });
    expect(resourceCapacity(res('field'))).toEqual({ half: 1, hour: 1 });
  });
  it('other types default to 1 when unset', () => {
    expect(resourceCapacity(res('outings'))).toEqual({ half: 1, hour: 1 });
    expect(resourceCapacity(res('doctor'))).toEqual({ half: 1, hour: 1 });
    expect(resourceCapacity(res('lesson'))).toEqual({ half: 1, hour: 1 });
    expect(resourceCapacity(res('hall'))).toEqual({ half: 1, hour: 1 });
    expect(resourceCapacity(res('table'))).toEqual({ half: 1, hour: 1 });
  });
  it('other types use the vendor-set capacity (e.g. playstation 2/4)', () => {
    expect(resourceCapacity(res('outings', 2, 4))).toEqual({
      half: 2,
      hour: 4,
    });
    expect(resourceCapacity(res('outings', 3, 6))).toEqual({
      half: 3,
      hour: 6,
    });
  });
});

describe('capacityAllows (أحمد 2026-12-09 — فحص السعة)', () => {
  const live = (n: number, startTime = '17:00', hoursCount = 1) =>
    Array.from({ length: n }, () => ({
      startTime,
      hoursCount,
      status: 'confirmed',
    }));
  it('empty venue allows a booking', () => {
    expect(capacityAllows([], 17 * 60, 18 * 60, 2, 4)).toBe(true);
  });
  it('allows up to the half-hour capacity, then blocks', () => {
    expect(capacityAllows(live(1), 17 * 60, 18 * 60, 2, 4)).toBe(true);
    expect(capacityAllows(live(2), 17 * 60, 18 * 60, 2, 4)).toBe(false);
  });
  it('the hour window binds when the half-hour capacity is higher', () => {
    // 4 bookings at 17:00 (1h each): halves hold 4 (cap 6) but the
    // hour window holds 4 (cap 4) — a 5th is blocked.
    expect(capacityAllows(live(3), 17 * 60, 18 * 60, 6, 4)).toBe(true);
    expect(capacityAllows(live(4), 17 * 60, 18 * 60, 6, 4)).toBe(false);
  });
  it('bookings in another half-hour do not count', () => {
    expect(capacityAllows(live(2, '18:00'), 17 * 60, 17 * 60 + 30, 2, 4)).toBe(
      true,
    );
  });
  it('a stale awaiting booking does not count', () => {
    const stale = [
      {
        startTime: '17:00',
        hoursCount: 1,
        status: 'awaiting_payment_confirmation',
        createdAt: new Date(Date.now() - 25 * 3600 * 1000).toISOString(),
      },
    ];
    expect(capacityAllows(stale, 17 * 60, 18 * 60, 1, 1)).toBe(true);
  });
  it('windows are clock-aligned (a 17:30 booking shares the 17:00 hour)', () => {
    expect(capacityAllows(live(1, '17:00'), 17 * 60 + 30, 18 * 60, 1, 1)).toBe(
      false,
    );
  });
});

describe('hallPeriodClash + midnight spill (تدقيق الحجوزات الأخير)', () => {
  it('same hall period at a different time clashes; other period does not', () => {
    const live = [{ id: 'a', startTime: '10:00', status: 'confirmed' }];
    expect(hallPeriodClash(live, '12:00', 18)).toBe(true);
    expect(hallPeriodClash(live, '19:00', 18)).toBe(false);
    expect(hallPeriodClash(live, '12:00', 18, 'a')).toBe(false);
  });
  it('a stale awaiting hall booking does not hold the period', () => {
    const stale = [
      {
        id: 'a',
        startTime: '10:00',
        status: 'awaiting_payment_confirmation',
        createdAt: new Date(Date.now() - 25 * 3600 * 1000).toISOString(),
      },
    ];
    expect(hallPeriodClash(stale, '12:00', 18)).toBe(false);
  });
  it('a 23:00 2h booking shifted from yesterday blocks 00:30 today', () => {
    const prev = {
      startTime: '23:00',
      endTime: '01:00',
      hoursCount: 2,
      status: 'confirmed',
    };
    expect(bookingInterval(prev, -1)).toEqual({ startMin: -60, endMin: 60 });
    const live = [{ ...prev, ...bookingInterval(prev, -1) }];
    expect(capacityAllows(live, 30, 90, 1, 1)).toBe(false);
    expect(capacityAllows(live, 60, 120, 1, 1)).toBe(true);
    expect(shiftDateStr('2026-12-31', 1)).toBe('2027-01-01');
    expect(shiftDateStr('2027-01-01', -1)).toBe('2026-12-31');
  });
});

describe('coerceBookingCapacity (أحمد 2026-12-09 — تحقق السعة)', () => {
  it('accepts 1..50, rejects 0 / 51 / fractions / text', () => {
    expect(coerceBookingCapacity(1, 'x')).toBe(1);
    expect(coerceBookingCapacity(50, 'x')).toBe(50);
    expect(coerceBookingCapacity('4', 'x')).toBe(4);
    expect(() => coerceBookingCapacity(0, 'x')).toThrow();
    expect(() => coerceBookingCapacity(51, 'x')).toThrow();
    expect(() => coerceBookingCapacity(1.5, 'x')).toThrow();
    expect(() => coerceBookingCapacity('abc', 'x')).toThrow();
  });
  it('null / undefined clear to the default (1)', () => {
    expect(coerceBookingCapacity(null, 'x')).toBeNull();
    expect(coerceBookingCapacity(undefined, 'x')).toBeNull();
  });
});

describe('isNoPaymentCategorySlug (أحمد 2026-12-09 — أقسام بلا دفع)', () => {
  it('the six no-payment sections are exactly real-estate/jobs/government/classifieds/news/cars', () => {
    expect([...NO_PAYMENT_CATEGORY_SLUGS].sort()).toEqual([
      'cars',
      'classifieds',
      'government',
      'jobs',
      'news',
      'real-estate',
    ]);
    for (const slug of NO_PAYMENT_CATEGORY_SLUGS) {
      expect(isNoPaymentCategorySlug(slug)).toBe(true);
      expect(isOrderCategorySlug(slug)).toBe(false);
    }
  });
  it('payment sections are not no-payment (cars is no-payment but not orderable either)', () => {
    for (const slug of [
      'sports',
      'restaurants',
      'doctors',
      'education',
      'home-services',
      'transport',
      'events',
      'outings',
    ]) {
      expect(isNoPaymentCategorySlug(slug)).toBe(false);
    }
    // أحمد 2026-12-09 «حتى الصيانة زيها برده»: قسم السيارات كله
    // (بيع + صيانة) بلا دفع — لكنه برضه مش في أقسام الطلبات الست.
    expect(isNoPaymentCategorySlug('cars')).toBe(true);
    expect(isOrderCategorySlug('cars')).toBe(false);
    expect(isNoPaymentCategorySlug(null)).toBe(false);
    expect(isNoPaymentCategorySlug(undefined)).toBe(false);
  });
  it('the six orderable sections are unchanged', () => {
    expect([...ORDER_CATEGORY_SLUGS].sort()).toEqual([
      'fashion',
      'mobiles',
      'pharmacies',
      'restaurants',
      'shops',
      'supermarkets',
    ]);
    for (const slug of ORDER_CATEGORY_SLUGS)
      expect(isOrderCategorySlug(slug)).toBe(true);
  });
});
