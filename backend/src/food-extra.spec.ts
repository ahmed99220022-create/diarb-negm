// Food/restaurants extra audit fixes (2026-12-21) — pure-function
// coverage for F-06 (type↔section), F-08/F-16 (overnight slots),
// F-14 (fractional quantities), F-15 (per-product extras catalogue).
import { resourceTypeAllowedInCategory } from './category-gates';
import { slotWithinWorkingHours, vendorSlotAvailable } from './open-now';
import { quantityValidForUnit } from './product-quantity';
import { priceOrderExtras } from './order-extras';

describe('food-extra F-06 resource type ↔ section', () => {
  it('restaurant may have tables only', () => {
    expect(resourceTypeAllowedInCategory('restaurants', null, 'table')).toBe(
      true,
    );
    expect(resourceTypeAllowedInCategory('restaurants', null, 'field')).toBe(
      false,
    );
  });
  it('supermarket has no bookable resources', () => {
    expect(resourceTypeAllowedInCategory('supermarkets', null, 'table')).toBe(
      false,
    );
    expect(resourceTypeAllowedInCategory('supermarkets', null, 'doctor')).toBe(
      false,
    );
  });
  it('invented type is refused everywhere', () => {
    expect(resourceTypeAllowedInCategory('restaurants', null, 'banana')).toBe(
      false,
    );
    expect(resourceTypeAllowedInCategory('sports', null, 'banana')).toBe(false);
  });
  it('rental only for rental cars', () => {
    expect(resourceTypeAllowedInCategory('cars', 'rental', 'rental')).toBe(
      true,
    );
    expect(resourceTypeAllowedInCategory('cars', 'used', 'rental')).toBe(false);
  });
});

describe('food-extra F-08/F-16 working-hours slots', () => {
  it('23:00 + 2h does not slip past a 23:59 close', () => {
    expect(
      slotWithinWorkingHours({ from: '12:00', to: '23:59' }, 23 * 60, 120),
    ).toBe(false);
    expect(
      slotWithinWorkingHours({ from: '12:00', to: '23:59' }, 22 * 60, 60),
    ).toBe(true);
  });
  it('overnight window accepts small hours, rejects after close', () => {
    const wh = { from: '18:00', to: '02:00' };
    expect(slotWithinWorkingHours(wh, 23 * 60, 120)).toBe(true); // 23→01
    expect(slotWithinWorkingHours(wh, 60, 60)).toBe(true); // 01→02
    expect(slotWithinWorkingHours(wh, 60, 120)).toBe(false); // 01→03
    expect(slotWithinWorkingHours(wh, 12 * 60, 60)).toBe(false);
  });
  it('vendorSlotAvailable honours overnight + unwrapped end', () => {
    const v = { workingHours: { from: '18:00', to: '02:00' } };
    expect(vendorSlotAvailable(v, '2026-12-25', '23:00', '01:00').ok).toBe(
      true,
    );
    expect(vendorSlotAvailable(v, '2026-12-25', '01:00', '03:00').ok).toBe(
      false,
    );
  });
});

describe('food-extra F-14 fractional quantities', () => {
  it('kilo/liter accept fractions, piece/pack stay whole', () => {
    expect(quantityValidForUnit(0.5, 'kilo')).toBe(true);
    expect(quantityValidForUnit(0.25, 'liter')).toBe(true);
    expect(quantityValidForUnit(0.5, 'piece')).toBe(false);
    expect(quantityValidForUnit(2, 'piece')).toBe(true);
    expect(quantityValidForUnit(0.01, 'kilo')).toBe(false);
    expect(quantityValidForUnit(0.1234, 'kilo')).toBe(false);
  });
});

describe('food-extra F-15 per-product extras catalogue', () => {
  it('prices from the vendor catalogue, not the platform one', () => {
    const catalogue = [
      { code: 'extra_1', nameAr: 'جبنة', price: 25 },
      { code: 'extra_2', nameAr: 'صوص', price: 7 },
    ];
    const priced = priceOrderExtras(['extra_1', 'extra_2'], 32, catalogue);
    expect(priced.extrasTotal).toBe(32);
  });
  it('empty vendor catalogue offers no extras', () => {
    expect(() => priceOrderExtras(['extra_cheese'], 15, [])).toThrow();
  });
});
