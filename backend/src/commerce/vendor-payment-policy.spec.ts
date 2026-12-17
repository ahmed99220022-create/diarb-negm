// Unit tests for the vendor payment policy (Ahmed 2026-12-08 20:24 +
// 20:26 + 20:29): every vendor chooses his own 4-mode policy —
// online_full / cash_full / split_cash / split_online — and the
// deposit rules for split modes. Pure helpers — no Nest, no DB.
import {
  vendorPaymentMode,
  isSplitPaymentMode,
  balanceMethodForMode,
  validateVendorPaymentPolicy,
  VENDOR_DEPOSIT_MIN_EGP,
  VENDOR_DEPOSIT_MAX_EGP,
  DEFAULT_VENDOR_PAYMENT_MODE,
} from '../entities';
import type { PaymentDetails, PaymentMethod } from '../entities';

const enabledAll: PaymentMethod[] = [
  'cash_on_delivery',
  'vodafone_cash',
  'instapay',
  'bank_transfer',
];
const enabledOnlineOnly: PaymentMethod[] = [
  'vodafone_cash',
  'instapay',
  'bank_transfer',
];
const enabledCashOnly: PaymentMethod[] = ['cash_on_delivery'];
// تفاصيل مسجّلة فعلًا (إنستاباي) — لأن availablePaymentMethods
// بيرجع من القائمة المفعّلة بس الطرق اللي ليها رقم مسجّل.
const detailsInsta: PaymentDetails = { instapay: 'x@instapay' };

describe('vendor payment policy helpers', () => {
  it('default is online_full when the vendor never set a policy', () => {
    expect(DEFAULT_VENDOR_PAYMENT_MODE).toBe('online_full');
    expect(vendorPaymentMode(null)).toBe('online_full');
    expect(vendorPaymentMode({ paymentMode: null })).toBe('online_full');
    expect(vendorPaymentMode({ paymentMode: 'split_cash' as const })).toBe(
      'split_cash',
    );
  });
  it('split modes and balance method', () => {
    expect(isSplitPaymentMode('split_cash')).toBe(true);
    expect(isSplitPaymentMode('split_online')).toBe(true);
    expect(isSplitPaymentMode('online_full')).toBe(false);
    expect(isSplitPaymentMode('cash_full')).toBe(false);
    expect(balanceMethodForMode('split_cash')).toBe('cash_on_delivery');
    expect(balanceMethodForMode('split_online')).toBe('online');
    expect(balanceMethodForMode('online_full')).toBeNull();
    expect(balanceMethodForMode('cash_full')).toBeNull();
  });
  it('deposit bounds are 10–100000 EGP', () => {
    expect(VENDOR_DEPOSIT_MIN_EGP).toBe(10);
    expect(VENDOR_DEPOSIT_MAX_EGP).toBe(100000);
  });
  it('online_full is valid with any direct method enabled', () => {
    expect(() =>
      validateVendorPaymentPolicy(
        'online_full',
        null,
        detailsInsta,
        enabledOnlineOnly,
      ),
    ).not.toThrow();
    expect(() =>
      validateVendorPaymentPolicy('online_full', null, detailsInsta, null),
    ).not.toThrow();
  });
  it('online_full needs at least one direct method', () => {
    expect(() =>
      validateVendorPaymentPolicy('online_full', null, {}, enabledCashOnly),
    ).toThrow();
  });
  it('cash_full needs cash enabled', () => {
    expect(() =>
      validateVendorPaymentPolicy('cash_full', null, {}, enabledAll),
    ).not.toThrow();
    expect(() =>
      validateVendorPaymentPolicy('cash_full', null, {}, enabledOnlineOnly),
    ).toThrow();
  });
  it('split modes need a deposit of 10–100000 EGP', () => {
    expect(() =>
      validateVendorPaymentPolicy('split_cash', null, detailsInsta, enabledAll),
    ).toThrow(/عربون/);
    expect(() =>
      validateVendorPaymentPolicy('split_online', 5, detailsInsta, enabledAll),
    ).toThrow();
    expect(() =>
      validateVendorPaymentPolicy(
        'split_cash',
        200000,
        detailsInsta,
        enabledAll,
      ),
    ).toThrow();
    expect(() =>
      validateVendorPaymentPolicy('split_cash', 50, detailsInsta, enabledAll),
    ).not.toThrow();
    expect(() =>
      validateVendorPaymentPolicy(
        'split_online',
        '50',
        detailsInsta,
        enabledAll,
      ),
    ).not.toThrow();
  });
  it('split modes need at least one direct method (the deposit is always online)', () => {
    expect(() =>
      validateVendorPaymentPolicy('split_cash', 50, {}, enabledCashOnly),
    ).toThrow();
    expect(() =>
      validateVendorPaymentPolicy('split_online', 50, {}, enabledCashOnly),
    ).toThrow();
  });
  it('an unknown mode is rejected', () => {
    expect(() =>
      validateVendorPaymentPolicy('half_now', null, {}, enabledAll),
    ).toThrow();
  });
  it('an unset policy (legacy vendor) passes with no extra validation', () => {
    expect(() =>
      validateVendorPaymentPolicy(null, null, {}, enabledCashOnly),
    ).not.toThrow();
    expect(() =>
      validateVendorPaymentPolicy(undefined, null, {}, []),
    ).not.toThrow();
  });
});
