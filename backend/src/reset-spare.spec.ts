// R64 Path A (D16/D18/D20) — spare-set + demo-phone unit tests
// (pure helpers only; no DB, no network).
import {
  RESET_SPARE,
  SPARED_PHONES,
  SPARED_EMAILS,
  isSparedUserRow,
  demoPhone,
  DEMO_PHONE_FIRST,
  DEMO_PHONE_LAST,
} from './reset-spare';

describe('RESET_SPARE (R64 Path A D16/D18)', () => {
  it('spares the live-read order number (DN-MX22B4JM-BM0R), not the brief spelling', () => {
    expect(RESET_SPARE.orderNumbers).toEqual(['DN-MX22B4JM-BM0R']);
    expect(RESET_SPARE.orderNumbers).not.toContain('DN-MXBQ22B4JM-BM0R');
  });

  it("spares Ahmed's booking, the three whole vendors + classifieds", () => {
    expect(RESET_SPARE.bookingNumbers).toEqual(['BK-MX24JDYP-7ZVQ']);
    expect(RESET_SPARE.vendorNames).toEqual(
      expect.arrayContaining([
        'عربيات',
        'سوبر ماركت الخير',
        'ملعب النجوم الخماسي',
        'الإعلانات المبوبة',
      ]),
    );
  });

  it('isSparedUserRow(): admin / seed phones / protected phones+email / fixtures / employee ⇒ spared; ordinary ⇒ not', () => {
    expect(isSparedUserRow({ role: 'admin' })).toBe(true);
    expect(isSparedUserRow({ phone: '01000000000', role: 'customer' })).toBe(
      true,
    );
    expect(isSparedUserRow({ phone: '01000000004', role: 'courier' })).toBe(
      true,
    ); // Ahmed's courier
    // R64-followup W1: 01000000007 never existed as a live account —
    // it is NOT spared by the reset (an ordinary phone, deletable).
    expect(isSparedUserRow({ phone: '01000000007', role: 'customer' })).toBe(
      false,
    );
    expect(isSparedUserRow({ email: 'aaa@aaa.com', role: 'customer' })).toBe(
      true,
    );
    expect(isSparedUserRow({ email: 'AAA@AAA.COM', role: 'customer' })).toBe(
      true,
    ); // case-insensitive
    expect(isSparedUserRow({ email: 'ahmed99220022+r50live@gmail.com' })).toBe(
      true,
    );
    expect(isSparedUserRow({ email: 'ahmed99220022+r52live@gmail.com' })).toBe(
      true,
    );
    expect(isSparedUserRow({ email: 'ahmed99220022+r47cust@gmail.com' })).toBe(
      true,
    );
    expect(isSparedUserRow({ email: 'ahmed99220022+r48reset@gmail.com' })).toBe(
      true,
    );
    expect(isSparedUserRow({ phone: '01000000200', role: 'customer' })).toBe(
      true,
    ); // منى عبد الله
    expect(isSparedUserRow({ phone: '01000000010', role: 'vendor' })).toBe(
      true,
    );
    expect(isSparedUserRow({ phone: '01000000012', role: 'vendor' })).toBe(
      true,
    );
    expect(isSparedUserRow({ phone: '01012345678', role: 'customer' })).toBe(
      false,
    );
    expect(
      isSparedUserRow({ email: 'someone@example.com', role: 'customer' }),
    ).toBe(false);
    expect(isSparedUserRow({ role: 'customer' })).toBe(false);
    expect(isSparedUserRow({})).toBe(false);
  });

  it('spared phone/email sets are normalised (lower-cased emails)', () => {
    expect(SPARED_PHONES.has('01000000004')).toBe(true);
    // R64-followup W1: 01000000007 is gone from the protected set.
    expect(SPARED_PHONES.has('01000000007')).toBe(false);
    expect(RESET_SPARE.protectedPhones).toEqual(['01000000004']);
    expect(SPARED_EMAILS.has('AAA@AAA.COM')).toBe(false); // set stores lower-case only
    expect(SPARED_EMAILS.has('aaa@aaa.com')).toBe(true);
  });
});

describe('demoPhone (R64 Path A D20)', () => {
  it('range is 01500000001–01500000099, all valid 11-digit Egyptian mobiles', () => {
    expect(DEMO_PHONE_FIRST).toBe(1);
    expect(DEMO_PHONE_LAST).toBe(99);
    expect(demoPhone(1)).toBe('01500000001');
    expect(demoPhone(99)).toBe('01500000099');
    for (const n of [1, 2, 50, 99]) {
      expect(demoPhone(n)).toMatch(/^015[0-9]{8}$/);
      expect(demoPhone(n)).toHaveLength(11);
    }
  });
});
