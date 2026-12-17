// Fix round 2 (D7) — unit tests for the server-side coupon maths in
// src/coupons/coupons.module.ts. Pure functions, no DB, no HTTP:
// code normalisation (case-insensitive codes) and the discount a
// coupon gives on a merchant subtotal (pct rounds, fixed caps at the
// subtotal, never negative, never more than the subtotal).
import { computeCouponDiscount, normalizeCouponCode } from './coupons.module';

describe('coupons (fix round 2, D7)', () => {
  it('normalizeCouponCode trims + uppercases (diarb10 == DIARB10)', () => {
    expect(normalizeCouponCode('  diarb10 ')).toBe('DIARB10');
    expect(normalizeCouponCode('DIARB10')).toBe('DIARB10');
    expect(normalizeCouponCode('')).toBe('');
  });

  it('pct: 10% of 240 is 24', () => {
    expect(computeCouponDiscount({ type: 'pct', value: 10 }, 240)).toBe(24);
  });

  it('pct: rounds to whole EGP (10% of 245 is 25, not 24.5)', () => {
    expect(computeCouponDiscount({ type: 'pct', value: 10 }, 245)).toBe(25);
  });

  it('pct: 100% zeroes the subtotal, never more', () => {
    expect(computeCouponDiscount({ type: 'pct', value: 100 }, 240)).toBe(240);
  });

  it('fixed: 50 off 240 is 50', () => {
    expect(computeCouponDiscount({ type: 'fixed', value: 50 }, 240)).toBe(50);
  });

  it('fixed: caps at the subtotal (50 off 30 is 30, never negative total)', () => {
    expect(computeCouponDiscount({ type: 'fixed', value: 50 }, 30)).toBe(30);
  });

  it('ultimate-money exact: pct half-boundary and fixed piastre rounding', () => {
    // Math.round((36.8 * 93.75) / 100) === 34 in float; exact 34.5 -> 35.
    expect(computeCouponDiscount({ type: 'pct', value: 93.75 }, 36.8)).toBe(35);
    expect(computeCouponDiscount({ type: 'fixed', value: '50.005' }, 240)).toBe(
      50.01,
    );
    expect(computeCouponDiscount({ type: 'pct', value: 100 }, 30.5)).toBe(30.5);
  });

  it('zero subtotal / zero value / negative inputs give no discount', () => {
    expect(computeCouponDiscount({ type: 'pct', value: 10 }, 0)).toBe(0);
    expect(computeCouponDiscount({ type: 'fixed', value: 0 }, 240)).toBe(0);
    expect(computeCouponDiscount({ type: 'pct', value: 10 }, -5)).toBe(0);
    expect(computeCouponDiscount({ type: 'fixed', value: -50 }, 240)).toBe(0);
  });
});
