// Part-B item 3 — sender-vs-customer name warning (WARNING ONLY).
//
// Rule (task): when the sender name on a receipt differs from the
// customer's account name, the order is NEVER rejected for the name
// alone, but the vendor gets a clear warning (in the pending row and
// in the receipt details). Fuzzy comparison reuses the S4 helpers
// (token overlap / transliteration / Arabic↔Latin initials).
//
// Note the spec distinction: the pre-existing S4 payee rule compares
// the OCR RECIPIENT against the VENDOR's registered holder name.
// This is a second, separate check — OCR SENDER against the
// CUSTOMER's account name — built the same way.
import {
  extractReceiptSender,
  checkReceiptSenderName,
  namesMatch,
} from './receipt-antifraud';

describe('Part-B item 3 — sender extraction', () => {
  it('extracts the sender after من / المرسل / from / sender labels', () => {
    expect(extractReceiptSender('From: Ahmed Ali\nTo: Stadium Owner')).toEqual({
      name: 'Ahmed Ali',
    });
    expect(
      extractReceiptSender('المرسل: خالد سعيد\nالمستلم: ملعب النجوم'),
    ).toEqual({ name: 'خالد سعيد' });
    expect(extractReceiptSender('من: محمد أحمد\nإلى: 01012345678')).toEqual({
      name: 'محمد أحمد',
    });
    expect(extractReceiptSender('Sender: Khaled Saeed\nAmount: 100')).toEqual({
      name: 'Khaled Saeed',
    });
  });

  it('returns null when no sender label is present', () => {
    expect(extractReceiptSender('رقم العملية: 1234567890')).toBeNull();
    expect(extractReceiptSender('')).toBeNull();
    expect(extractReceiptSender(null as unknown as string)).toBeNull();
  });
});

describe('Part-B item 3 — sender-vs-customer check', () => {
  it('the S4 initials-prefix rule is loose: «Ahmed Ali» matches a customer whose initials start with AA', () => {
    // «عميل اختبار ديرب نجم» → initials AADN; «Ahmed Ali» → AA, and
    // the S4 rule treats a ≥2-letter initials prefix as a match — so
    // the live receipt 005 sender («Ahmed Ali») does NOT warn against
    // this particular customer name. That is the spec'd rule, not a
    // bug in this check: a genuinely different name must differ in
    // tokens AND initials (see the «خالد سعيد» case below).
    expect(namesMatch('عميل اختبار ديرب نجم', 'Ahmed Ali')).toBe(true);
    const r = checkReceiptSenderName(
      'عميل اختبار ديرب نجم',
      'From: Ahmed Ali\nTo: Someone',
    );
    expect(r.senderName).toBe('Ahmed Ali');
    expect(r.mismatch).toBe(false);
  });

  it('a clearly different sender mismatches', () => {
    const r = checkReceiptSenderName(
      'عميل اختبار ديرب نجم',
      'المرسل: خالد سعيد',
    );
    expect(r.mismatch).toBe(true);
    expect(r.senderName).toBe('خالد سعيد');
  });

  it('the same name (Arabic or Latin initials) matches — no warning', () => {
    expect(
      checkReceiptSenderName('محمد أحمد علي حسن', 'From: M A A H').mismatch,
    ).toBe(false);
    expect(
      checkReceiptSenderName('محمد أحمد علي حسن', 'المرسل: محمد أحمد').mismatch,
    ).toBe(false);
    expect(
      checkReceiptSenderName('عميل اختبار ديرب نجم', 'من: عميل اختبار')
        .mismatch,
    ).toBe(false);
  });

  it('no sender in the OCR text, or no customer name → no warning', () => {
    expect(
      checkReceiptSenderName('عميل اختبار ديرب نجم', 'رقم العملية: 1234567890')
        .mismatch,
    ).toBe(false);
    expect(checkReceiptSenderName('عميل اختبار ديرب نجم', null).mismatch).toBe(
      false,
    );
    expect(checkReceiptSenderName('', 'From: Ahmed Ali').mismatch).toBe(false);
    expect(checkReceiptSenderName(null, 'From: Ahmed Ali').mismatch).toBe(
      false,
    );
  });
});
