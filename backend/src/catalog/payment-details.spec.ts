// Audit Round 1, team A (F-A1 / F-A2) — payment-details shape safety.
// The canonical PaymentDetails shape is FLAT (bankAccount = the number
// string, bankAccountName = the holder name). POST /vendors used to
// store any object raw, so a legacy NESTED payload
//   {bankAccount: {accountNumber, bankName, accountHolderName}}
// was persisted as-is; then (a) stripPaymentDetailNames copied the
// nested object whole as the account value, (b) PATCH
// /payment-details silently wiped the details to {} (sanitize
// trim(object) === ''), and (c) paymentDetailForMethod returned the
// object as the bank `value`. Unit-level: pure functions only —
// no DB, no HTTP.
import { normalizePaymentDetails, stripPaymentDetailNames } from './catalog.module';
import { paymentDetailForMethod } from '../entities';

const NESTED: any = {
  bankAccount: { accountNumber: '1234567890123456', bankName: 'البنك الأهلي المصري', accountHolderName: 'أحمد نجاح فرج' },
  wallets: { vodafone: '01011111111' },
  instapay: 'ahmed@instapay',
};
const FLAT: any = {
  bankAccount: '1234567890123456',
  bankName: 'البنك الأهلي المصري',
  bankAccountName: 'أحمد نجاح فرج',
  wallets: { vodafone: '01011111111' },
  walletNames: { vodafone: 'اسم محفظة سري' },
  instapay: 'ahmed@instapay',
  instapayName: 'اسم إنستاباي سري',
};

describe('normalizePaymentDetails (audit R1-A F-A2)', () => {
  it('flattens a legacy nested bankAccount object', () => {
    const out = normalizePaymentDetails(NESTED);
    expect(out.bankAccount).toBe('1234567890123456');
    expect(out.bankName).toBe('البنك الأهلي المصري');
    expect(out.bankAccountName).toBe('أحمد نجاح فرج');
    expect(typeof out.bankAccount).toBe('string');
  });
  it('leaves an already-flat object untouched', () => {
    expect(normalizePaymentDetails(FLAT)).toEqual(FLAT);
  });
  it('keeps an explicit flat bankAccountName over the nested one', () => {
    const out = normalizePaymentDetails({ ...NESTED, bankAccountName: 'اسم آخر' });
    expect(out.bankAccountName).toBe('اسم آخر');
  });
  it('returns {} for null/undefined', () => {
    expect(normalizePaymentDetails(null)).toEqual({});
    expect(normalizePaymentDetails(undefined)).toEqual({});
  });
});

describe('stripPaymentDetailNames (فكرة 3 — أحمد 2026-12-10)', () => {
  it('exposes bank name + number + BANK holder name; wallet/InstaPay names stay hidden', () => {
    const out = stripPaymentDetailNames(FLAT);
    expect(out.bankAccount).toBe('1234567890123456');
    expect(out.bankName).toBe('البنك الأهلي المصري');
    expect(out.bankAccountName).toBe('أحمد نجاح فرج');
    expect(JSON.stringify(out)).not.toContain('اسم محفظة سري');
    expect(JSON.stringify(out)).not.toContain('اسم إنستاباي سري');
    expect(out.walletNames).toBeUndefined();
    expect(out.instapayName).toBeUndefined();
    expect(out.wallets).toEqual({ vodafone: '01011111111' });
    expect(out.instapay).toBe('ahmed@instapay');
  });
  it('flattens a LEGACY nested object into number + bank + holder name', () => {
    const out = stripPaymentDetailNames(NESTED);
    expect(typeof out.bankAccount).toBe('string');
    expect(out.bankAccount).toBe('1234567890123456');
    expect(out.bankName).toBe('البنك الأهلي المصري');
    expect(out.bankAccountName).toBe('أحمد نجاح فرج');
  });
  it('does not mutate the input row', () => {
    const copy = JSON.parse(JSON.stringify(NESTED));
    stripPaymentDetailNames(NESTED);
    expect(NESTED).toEqual(copy);
  });
});

describe('paymentDetailForMethod bank_transfer (فكرة 3 — أحمد 2026-12-10)', () => {
  it('returns number string + bank name + holder name for a nested row', () => {
    const d = paymentDetailForMethod('bank_transfer', NESTED);
    expect(d).not.toBeNull();
    expect(d!.value).toBe('1234567890123456');
    expect(typeof d!.value).toBe('string');
    expect(d!.bankName).toBe('البنك الأهلي المصري');
    expect(d!.bankAccountName).toBe('أحمد نجاح فرج');
  });
  it('returns number + bank name + holder name for a flat row', () => {
    const d = paymentDetailForMethod('bank_transfer', FLAT);
    expect(d!.value).toBe('1234567890123456');
    expect(d!.bankName).toBe('البنك الأهلي المصري');
    expect(d!.bankAccountName).toBe('أحمد نجاح فرج');
    // Wallet/InstaPay holder names never ride on any detail.
    expect(JSON.stringify(paymentDetailForMethod('vodafone_cash', FLAT))).not.toContain('اسم محفظة سري');
    expect(JSON.stringify(paymentDetailForMethod('instapay', FLAT))).not.toContain('اسم إنستاباي سري');
  });
});
