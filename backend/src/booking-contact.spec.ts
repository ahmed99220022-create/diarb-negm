// R47 (f4) — booking contact fallback: every booking surface must show
// «العنوان: … — هاتف: …» with the SAME rule as the order card (live
// check 6): the account phone wins, else the default-address phone;
// the address text is the customer's default address (formatAddressAr).
// R45 returned the fallback phone but no address text, and no booking
// surface rendered even the phone.
//
// These are the pure helpers in ./booking-contact (presentBooking in
// commerce.module.ts delegates to them). The presenter itself cannot be
// imported by unit jest — commerce.module.ts pulls in @nestjs/typeorm,
// which is ESM-only under this repo's jest setup — so presentBooking is
// pinned end-to-end in test-e2e.py (R47 block: view/list/mine/control).
import { formatAddressAr, resolveBookingContact } from './booking-contact';

describe('R47 formatAddressAr (booking address text)', () => {
  it('joins street + area + city, with no phone in the text', () => {
    expect(
      formatAddressAr({
        street: 'شارع النصر',
        area: 'داخل مدينة ديرب نجم',
        city: 'ديرب نجم',
        phone: '01000400025',
      }),
    ).toBe('شارع النصر، داخل مدينة ديرب نجم، ديرب نجم');
  });
  it('includes building/floor/apartment when present', () => {
    expect(
      formatAddressAr({
        street: 'شارع النصر',
        building: '12',
        floor: '2',
        apartment: '5',
        area: 'وسط البلد',
        city: 'ديرب نجم',
        governorate: 'الشرقية',
      }),
    ).toBe(
      'شارع النصر، عمارة 12، الدور 2، شقة 5، وسط البلد، ديرب نجم، الشرقية',
    );
  });
  it('null address -> null', () => {
    expect(formatAddressAr(null)).toBeNull();
    expect(formatAddressAr(undefined)).toBeNull();
  });
});

describe('R47 resolveBookingContact (account-wins fallback)', () => {
  it('email-only customer: phone falls back to the default-address phone and the address text rides along', () => {
    expect(
      resolveBookingContact(
        null,
        '01000400025',
        'شارع النصر، داخل مدينة ديرب نجم، ديرب نجم',
      ),
    ).toEqual({
      customerPhone: '01000400025',
      customerAddress: 'شارع النصر، داخل مدينة ديرب نجم، ديرب نجم',
    });
  });
  it('account phone wins over the address phone, address text still rides along', () => {
    expect(
      resolveBookingContact(
        '01000000003',
        '01000000999',
        'شارع النصر، عمارة 12، الدور 2، شقة 5، وسط البلد، ديرب نجم، الشرقية',
      ),
    ).toEqual({
      customerPhone: '01000000003',
      customerAddress:
        'شارع النصر، عمارة 12، الدور 2، شقة 5، وسط البلد، ديرب نجم، الشرقية',
    });
  });
  it('no phone anywhere and no address -> both null (renderer shows nothing, like the order card)', () => {
    expect(resolveBookingContact(null, null, null)).toEqual({
      customerPhone: null,
      customerAddress: null,
    });
  });
  it('account phone with no address on file -> phone shown, address null', () => {
    expect(resolveBookingContact('01000000003', null, null)).toEqual({
      customerPhone: '01000000003',
      customerAddress: null,
    });
  });
});
