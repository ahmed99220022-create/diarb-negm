// R63 — per-vendor payment methods: pure-function unit tests.
// availablePaymentMethods / paymentDetailForMethod with an explicit
// enabled list, plus the save validation (validateVendorPaymentSave).
// No DB, no HTTP — the service wiring is covered by the Round 63 e2e.
import {
  availablePaymentMethods,
  paymentDetailForMethod,
  validateVendorPaymentSave,
  paymentMethodValueValid,
} from './entities';
import type { PaymentDetails, PaymentMethod } from './entities';

const DETAILS: PaymentDetails = {
  bankAccount: 'EG001234567890123456789',
  bankName: 'البنك الأهلي المصري',
  bankAccountName: 'محمد أحمد علي حسن',
  wallets: { vodafone: '01001234567', etisalat: '01111234567' },
  walletNames: { vodafone: 'محمد أحمد علي حسن', etisalat: 'محمد أحمد علي حسن' },
  instapay: 'chef@instapay',
  instapayName: 'محمد أحمد علي حسن',
};

describe('R63 availablePaymentMethods', () => {
  it('(a) NULL list -> legacy derivation incl. cash', () => {
    expect(availablePaymentMethods(DETAILS, null)).toEqual([
      'cash_on_delivery',
      'vodafone_cash',
      'etisalat_cash',
      'instapay',
      'bank_transfer',
    ]);
    expect(availablePaymentMethods(DETAILS)).toEqual([
      'cash_on_delivery',
      'vodafone_cash',
      'etisalat_cash',
      'instapay',
      'bank_transfer',
    ]);
    expect(availablePaymentMethods({}, null)).toEqual(['cash_on_delivery']);
    expect(availablePaymentMethods(null, null)).toEqual(['cash_on_delivery']);
  });

  it('(b) explicit list -> only enabled ∩ has-number, canonical order', () => {
    expect(
      availablePaymentMethods(DETAILS, ['vodafone_cash', 'cash_on_delivery']),
    ).toEqual(['cash_on_delivery', 'vodafone_cash']);
    // A method with no stored number is never offered, even enabled.
    expect(
      availablePaymentMethods(DETAILS, ['orange_cash', 'cash_on_delivery']),
    ).toEqual(['cash_on_delivery']);
    expect(availablePaymentMethods(DETAILS, ['bank_transfer'])).toEqual([
      'bank_transfer',
    ]);
  });

  it('(c) disabled method with a stored number is not listed', () => {
    const enabled: PaymentMethod[] = ['cash_on_delivery', 'etisalat_cash'];
    const out = availablePaymentMethods(DETAILS, enabled);
    expect(out).not.toContain('vodafone_cash');
    expect(out).toContain('etisalat_cash');
    expect(out).toContain('cash_on_delivery');
  });

  it('cash can be disabled: an explicit list without it offers no cash', () => {
    expect(availablePaymentMethods(DETAILS, ['vodafone_cash'])).toEqual([
      'vodafone_cash',
    ]);
    expect(availablePaymentMethods(DETAILS, ['vodafone_cash'])).not.toContain(
      'cash_on_delivery',
    );
  });
});

describe('R63 paymentDetailForMethod with enabled list', () => {
  it('(d) disabled method with a stored number -> null', () => {
    expect(
      paymentDetailForMethod('vodafone_cash', DETAILS, [
        'cash_on_delivery',
        'etisalat_cash',
      ]),
    ).toBeNull();
    expect(paymentDetailForMethod('vodafone_cash', DETAILS, null)).toEqual({
      method: 'vodafone_cash',
      label: 'Vodafone Cash',
      value: '01001234567',
    });
  });

  it('enabled method with a number -> detail; cash never has a detail', () => {
    expect(paymentDetailForMethod('instapay', DETAILS, ['instapay'])).toEqual({
      method: 'instapay',
      label: 'InstaPay',
      value: 'chef@instapay',
    });
    expect(
      paymentDetailForMethod('cash_on_delivery', DETAILS, ['cash_on_delivery']),
    ).toBeNull();
    expect(
      paymentDetailForMethod('orange_cash', DETAILS, ['orange_cash']),
    ).toBeNull();
  });

  it('bank_transfer detail carries bank name + holder name with the number (Ahmed 2026-12-08 + فكرة 3 2026-12-10)', () => {
    expect(
      paymentDetailForMethod('bank_transfer', DETAILS, ['bank_transfer']),
    ).toEqual({
      method: 'bank_transfer',
      label: 'Bank account',
      value: 'EG001234567890123456789',
      bankName: 'البنك الأهلي المصري',
      bankAccountName: 'محمد أحمد علي حسن',
    });
    // Other methods never carry a bankName key.
    expect(paymentDetailForMethod('vodafone_cash', DETAILS, null)).toEqual({
      method: 'vodafone_cash',
      label: 'Vodafone Cash',
      value: '01001234567',
    });
    // No bank name stored -> that key is absent (not an empty string);
    // the holder name still rides (فكرة 3).
    const noBankName: PaymentDetails = {
      bankAccount: 'EG001234567890123456789',
      bankAccountName: 'محمد أحمد علي حسن',
    };
    expect(paymentDetailForMethod('bank_transfer', noBankName, null)).toEqual({
      method: 'bank_transfer',
      label: 'Bank account',
      value: 'EG001234567890123456789',
      bankAccountName: 'محمد أحمد علي حسن',
    });
  });
});

describe('R63 validateVendorPaymentSave', () => {
  it('(e) empty explicit list -> 400', () => {
    expect(validateVendorPaymentSave(DETAILS, [])).toMatch(
      /يجب تفعيل طريقة دفع واحدة على الأقل/,
    );
  });

  it('(e) enabled method without a number -> 400 naming the method', () => {
    expect(
      validateVendorPaymentSave(DETAILS, ['orange_cash', 'cash_on_delivery']),
    ).toMatch(/orange_cash.*تحتاج رقمًا مسجلًا/);
    expect(
      validateVendorPaymentSave({ wallets: { vodafone: '01001234567' } }, [
        'instapay',
      ]),
    ).toMatch(/instapay.*تحتاج رقمًا مسجلًا/);
    // Cash alone is a valid list (a cash-only vendor).
    expect(validateVendorPaymentSave(DETAILS, ['cash_on_delivery'])).toBeNull();
  });

  it('(e) bad wallet format -> 400 naming the method', () => {
    const bad: PaymentDetails = { wallets: { vodafone: '12345' } };
    expect(validateVendorPaymentSave(bad, ['vodafone_cash'])).toMatch(
      /الرقم المسجل لطريقة الدفع.*vodafone_cash/,
    );
    expect(validateVendorPaymentSave(bad, null)).toMatch(
      /الرقم المسجل لطريقة الدفع.*vodafone_cash/,
    );
    // A bad number for a DISABLED method is inert data, never checked (D2).
    expect(validateVendorPaymentSave(bad, ['cash_on_delivery'])).toBeNull();
  });

  it('(e) unknown codes -> 400 (fawry, visa, cash_on_site, card)', () => {
    for (const code of ['fawry', 'visa', 'cash_on_site', 'mastercard']) {
      expect(
        validateVendorPaymentSave(DETAILS, [code as PaymentMethod]),
      ).toMatch(new RegExp(`طريقة دفع غير معروفة: ${code}`));
    }
  });

  it('(e) duplicate codes -> 400', () => {
    expect(
      validateVendorPaymentSave(DETAILS, ['vodafone_cash', 'vodafone_cash']),
    ).toMatch(/طريقة دفع مكررة: vodafone_cash/);
  });

  it('valid saves pass: explicit full list, legacy mode, cash-only', () => {
    expect(
      validateVendorPaymentSave(DETAILS, [
        'cash_on_delivery',
        'vodafone_cash',
        'etisalat_cash',
        'instapay',
        'bank_transfer',
      ]),
    ).toBeNull();
    expect(validateVendorPaymentSave(DETAILS, null)).toBeNull();
    expect(validateVendorPaymentSave(DETAILS)).toBeNull();
    expect(validateVendorPaymentSave({}, null)).toBeNull();
  });

  it('(S4b) enabled method with a number but no account-holder name -> 400 naming the method', () => {
    const noName: PaymentDetails = {
      bankAccount: 'EG001234567890123456789',
      wallets: { vodafone: '01001234567' },
      instapay: 'chef@instapay',
    };
    expect(
      validateVendorPaymentSave(noName, ['vodafone_cash', 'cash_on_delivery']),
    ).toMatch(/vodafone_cash.*تحتاج اسم صاحب الحساب/);
    // A number for a DISABLED method without a name is inert (legacy
    // rows without names skip payee matching quietly — no false warning).
    expect(validateVendorPaymentSave(noName, ['cash_on_delivery'])).toBeNull();
  });

  it('(bank name, Ahmed 2026-12-08) bank_transfer with number + holder name but no bank name -> 400', () => {
    const noBankName: PaymentDetails = {
      bankAccount: 'EG001234567890123456789',
      bankAccountName: 'محمد أحمد علي حسن',
    };
    expect(
      validateVendorPaymentSave(noBankName, [
        'bank_transfer',
        'cash_on_delivery',
      ]),
    ).toMatch(/bank_transfer.*تحتاج اسم البنك/);
    // Legacy derive mode (null list) also requires it on a fresh save.
    expect(validateVendorPaymentSave(noBankName, null)).toMatch(
      /bank_transfer.*تحتاج اسم البنك/,
    );
    // With the bank name the same save passes.
    expect(
      validateVendorPaymentSave(
        { ...noBankName, bankName: 'البنك الأهلي المصري' },
        ['bank_transfer', 'cash_on_delivery'],
      ),
    ).toBeNull();
    expect(
      validateVendorPaymentSave(
        { ...noBankName, bankName: 'البنك الأهلي المصري' },
        null,
      ),
    ).toBeNull();
  });

  it('(bank name) a blank or too-short/too-long bank name -> 400; disabled bank_transfer without one is inert', () => {
    const base: PaymentDetails = {
      bankAccount: 'EG001234567890123456789',
      bankAccountName: 'محمد أحمد علي حسن',
    };
    expect(
      validateVendorPaymentSave({ ...base, bankName: ' ' }, ['bank_transfer']),
    ).toMatch(/bank_transfer.*تحتاج اسم البنك/);
    expect(
      validateVendorPaymentSave({ ...base, bankName: 'ب' }, ['bank_transfer']),
    ).toMatch(/اسم البنك غير صحيح.*bank_transfer/);
    expect(
      validateVendorPaymentSave({ ...base, bankName: 'ب'.repeat(61) }, [
        'bank_transfer',
      ]),
    ).toMatch(/اسم البنك غير صحيح.*bank_transfer/);
    // Disabled method: no number offered, no bank-name check (D2).
    expect(validateVendorPaymentSave(base, ['cash_on_delivery'])).toBeNull();
  });
});

describe('R63 paymentMethodValueValid (D6 formats)', () => {
  it('wallets: 01 + 9 digits only', () => {
    expect(paymentMethodValueValid('vodafone_cash', '01001234567')).toBe(true);
    expect(paymentMethodValueValid('etisalat_cash', '01111234567')).toBe(true);
    expect(paymentMethodValueValid('orange_cash', '01223456789')).toBe(true);
    expect(paymentMethodValueValid('vodafone_cash', '0100123456')).toBe(false);
    expect(paymentMethodValueValid('vodafone_cash', '02001234567')).toBe(false);
    expect(paymentMethodValueValid('vodafone_cash', '0100123456a')).toBe(false);
  });

  it('instapay: mobile OR handle (incl. the seed chef@instapay shape)', () => {
    expect(paymentMethodValueValid('instapay', '01001234567')).toBe(true);
    expect(paymentMethodValueValid('instapay', 'chef@instapay')).toBe(true);
    expect(paymentMethodValueValid('instapay', 'nour-pharmacy@instapay')).toBe(
      true,
    );
    expect(paymentMethodValueValid('instapay', 'ahmed_123')).toBe(true);
    expect(paymentMethodValueValid('instapay', 'ab')).toBe(false);
    expect(paymentMethodValueValid('instapay', 'a b')).toBe(false);
    expect(paymentMethodValueValid('instapay', 'x'.repeat(65))).toBe(false);
  });

  it('bank account: 8-34 alphanumerics', () => {
    expect(
      paymentMethodValueValid('bank_transfer', 'EG001234567890123456789'),
    ).toBe(true);
    expect(paymentMethodValueValid('bank_transfer', '12345678')).toBe(true);
    expect(paymentMethodValueValid('bank_transfer', '1234567')).toBe(false);
    expect(paymentMethodValueValid('bank_transfer', 'EG00-1234')).toBe(false);
  });
});
