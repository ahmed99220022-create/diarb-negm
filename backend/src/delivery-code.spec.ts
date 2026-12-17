// F32-DELIVERY — unit spec for the delivery confirmation-code helpers
// (src/delivery-code.ts). Pure functions — no Nest, no DB.
import {
  DELIVERY_CODE_MAX_ATTEMPTS,
  deliveryCodeActive,
  deliveryCodeExpiryFrom,
  deliveryCodeLocked,
  isDeliveryCodeFormat,
  makeDeliveryCode,
} from './delivery-code';

describe('delivery confirmation code (F32-DELIVERY)', () => {
  it('generates a 6-digit numeric code', () => {
    for (let i = 0; i < 50; i++) {
      const code = makeDeliveryCode();
      expect(code).toMatch(/^\d{6}$/);
      expect(code.length).toBe(6);
    }
  });

  it('generates distinct codes across calls', () => {
    const codes = new Set(Array.from({ length: 20 }, () => makeDeliveryCode()));
    expect(codes.size).toBeGreaterThan(15);
  });

  it('accepts only exactly-6-digit strings as a supplied code', () => {
    expect(isDeliveryCodeFormat('123456')).toBe(true);
    expect(isDeliveryCodeFormat('12345')).toBe(false);
    expect(isDeliveryCodeFormat('1234567')).toBe(false);
    expect(isDeliveryCodeFormat('12345a')).toBe(false);
    expect(isDeliveryCodeFormat(' 123456')).toBe(false);
    expect(isDeliveryCodeFormat('123456 ')).toBe(false);
    expect(isDeliveryCodeFormat('')).toBe(false);
    expect(isDeliveryCodeFormat(123456)).toBe(false);
    expect(isDeliveryCodeFormat(null)).toBe(false);
    expect(isDeliveryCodeFormat(undefined)).toBe(false);
  });

  it('a fresh code is active', () => {
    expect(
      deliveryCodeActive({
        deliveryCode: '123456',
        deliveryCodeUsedAt: null,
        deliveryCodeExpiresAt: new Date(Date.now() + 60_000),
        deliveryCodeAttempts: 0,
      }),
    ).toBe(true);
  });

  it('a code is inactive once used, expired, locked, or missing', () => {
    const base = {
      deliveryCode: '123456',
      deliveryCodeUsedAt: null,
      deliveryCodeExpiresAt: new Date(Date.now() + 60_000),
      deliveryCodeAttempts: 0,
    };
    expect(
      deliveryCodeActive({ ...base, deliveryCodeUsedAt: new Date() }),
    ).toBe(false);
    expect(
      deliveryCodeActive({
        ...base,
        deliveryCodeExpiresAt: new Date(Date.now() - 1000),
      }),
    ).toBe(false);
    expect(
      deliveryCodeActive({
        ...base,
        deliveryCodeAttempts: DELIVERY_CODE_MAX_ATTEMPTS,
      }),
    ).toBe(false);
    expect(deliveryCodeActive({ ...base, deliveryCode: null })).toBe(false);
    expect(deliveryCodeActive({ ...base, deliveryCode: '12345' })).toBe(false);
    // String dates (as returned by the driver) behave the same.
    expect(
      deliveryCodeActive({
        ...base,
        deliveryCodeExpiresAt: new Date(Date.now() - 1000).toISOString(),
      }),
    ).toBe(false);
  });

  it('attempts below the budget keep the code active; at the budget it locks', () => {
    expect(
      deliveryCodeLocked({
        deliveryCodeAttempts: DELIVERY_CODE_MAX_ATTEMPTS - 1,
      }),
    ).toBe(false);
    expect(
      deliveryCodeLocked({ deliveryCodeAttempts: DELIVERY_CODE_MAX_ATTEMPTS }),
    ).toBe(true);
    expect(
      deliveryCodeLocked({
        deliveryCodeAttempts: DELIVERY_CODE_MAX_ATTEMPTS + 3,
      }),
    ).toBe(true);
    expect(deliveryCodeLocked({})).toBe(false);
  });

  it('expiry is 7 days after issue', () => {
    const issued = new Date('2026-12-08T09:00:00.000Z');
    expect(deliveryCodeExpiryFrom(issued).toISOString()).toBe(
      '2026-12-15T09:00:00.000Z',
    );
  });
});
