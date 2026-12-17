// Vendor titles + customer honorifics — pure-function unit tests.
// No DB, no HTTP. Covers the title map (all 18 category slugs ×
/// gender), the neutral fallback, and the customer honorifics.
import {
  VENDOR_TITLES,
  vendorTitleFor,
  vendorTitleOrFallback,
  customerHonorific,
  titledCustomerName,
  titledCustomerNameStandalone,
  normalizeGender,
  isValidGender,
  NEUTRAL_VENDOR_TITLE,
} from './vendor-titles';

describe('vendorTitleFor — all 18 slugs', () => {
  it('anchors verbatim (Ahmed): teacher / restaurant-shop / doctor', () => {
    expect(vendorTitleFor('education', 'male')).toBe('أستاذ');
    expect(vendorTitleFor('education', 'female')).toBe('أستاذة');
    expect(vendorTitleFor('restaurants', 'male')).toBe('التاجر');
    expect(vendorTitleFor('restaurants', 'female')).toBe('التاجرة');
    expect(vendorTitleFor('shops', 'male')).toBe('التاجر');
    expect(vendorTitleFor('shops', 'female')).toBe('التاجرة');
    expect(vendorTitleFor('doctors', 'male')).toBe('دكتور');
    expect(vendorTitleFor('doctors', 'female')).toBe('دكتورة');
  });
  it('pharmacist pair', () => {
    expect(vendorTitleFor('pharmacies', 'male')).toBe('صيدلي');
    expect(vendorTitleFor('pharmacies', 'female')).toBe('صيدلانية');
  });
  it('every other section has a male and a female title', () => {
    const expected: Record<string, [string, string]> = {
      sports: ['صاحب الملعب', 'صاحبة الملعب'],
      fashion: ['التاجر', 'التاجرة'],
      mobiles: ['التاجر', 'التاجرة'],
      supermarkets: ['التاجر', 'التاجرة'],
      'real-estate': ['صاحب مكتب العقارات', 'صاحبة مكتب العقارات'],
      cars: ['صاحب المعرض', 'صاحبة المعرض'],
      jobs: ['صاحب شركة التوظيف', 'صاحبة شركة التوظيف'],
      events: ['صاحب القاعة', 'صاحبة القاعة'],
      outings: ['صاحب مكان الألعاب', 'صاحبة مكان الألعاب'],
      transport: ['صاحب شركة النقل', 'صاحبة شركة النقل'],
      classifieds: ['المعلن', 'المعلنة'],
    };
    for (const [slug, [m, f]] of Object.entries(expected)) {
      expect(vendorTitleFor(slug, 'male')).toBe(m);
      expect(vendorTitleFor(slug, 'female')).toBe(f);
    }
    // The map covers exactly the 19 slugs.
    expect(Object.keys(VENDOR_TITLES)).toHaveLength(19);
  });
  it('government / news / home-services have NO personal title', () => {
    expect(vendorTitleFor('government', 'male')).toBeNull();
    expect(vendorTitleFor('government', 'female')).toBeNull();
    expect(vendorTitleFor('news', 'male')).toBeNull();
    expect(vendorTitleFor('news', 'female')).toBeNull();
    // home-services: individual vs company — no safe gendered default.
    expect(vendorTitleFor('home-services', 'male')).toBeNull();
    expect(vendorTitleFor('home-services', 'female')).toBeNull();
  });
  it('fallback: unknown gender or unknown category -> neutral, never a guess', () => {
    expect(vendorTitleFor('doctors', null)).toBeNull();
    expect(vendorTitleFor('doctors', undefined as never)).toBeNull();
    expect(vendorTitleFor('unknown-slug', 'male')).toBeNull();
    expect(vendorTitleFor(null, 'male')).toBeNull();
    expect(vendorTitleOrFallback('doctors', null)).toBe(NEUTRAL_VENDOR_TITLE);
    expect(vendorTitleOrFallback('unknown-slug', 'female')).toBe(
      NEUTRAL_VENDOR_TITLE,
    );
    expect(vendorTitleOrFallback('government', 'male')).toBe(
      NEUTRAL_VENDOR_TITLE,
    );
    expect(vendorTitleOrFallback('home-services', 'female')).toBe(
      NEUTRAL_VENDOR_TITLE,
    );
    expect(vendorTitleOrFallback('doctors', 'female')).toBe('دكتورة');
  });
});

describe('customer honorifics', () => {
  it('male -> السيد, female -> السيدة, unknown -> null', () => {
    expect(customerHonorific('male')).toBe('السيد');
    expect(customerHonorific('female')).toBe('السيدة');
    expect(customerHonorific(null)).toBeNull();
  });
  it('titledCustomerName (next to a label): unknown gender -> bare name, never «السيد» guessed', () => {
    expect(titledCustomerName('male', 'أحمد محمد علي حسن')).toBe(
      'السيد أحمد محمد علي حسن',
    );
    expect(titledCustomerName('female', 'منى أحمد علي حسن')).toBe(
      'السيدة منى أحمد علي حسن',
    );
    expect(titledCustomerName(null, 'أحمد محمد علي حسن')).toBe(
      'أحمد محمد علي حسن',
    );
    expect(titledCustomerName(null, null)).toBe('');
    expect(titledCustomerName('male', null)).toBe('');
  });
  it('standalone (notification sentence): unknown named -> العميل, unnamed -> عميل', () => {
    expect(titledCustomerNameStandalone('male', 'أحمد محمد علي حسن')).toBe(
      'السيد أحمد محمد علي حسن',
    );
    expect(titledCustomerNameStandalone('female', 'منى أحمد علي حسن')).toBe(
      'السيدة منى أحمد علي حسن',
    );
    expect(titledCustomerNameStandalone(null, 'أحمد محمد علي حسن')).toBe(
      'العميل أحمد محمد علي حسن',
    );
    expect(titledCustomerNameStandalone(null, null)).toBe('عميل');
    expect(titledCustomerNameStandalone(null, '  ')).toBe('عميل');
  });
  it('never parses the name: «السيد» as a surname is untouched', () => {
    // A customer literally named «محمد السيد» with unknown gender gets
    // no honorific invented in front of his name.
    expect(titledCustomerName(null, 'محمد السيد')).toBe('محمد السيد');
    expect(titledCustomerNameStandalone(null, 'محمد السيد')).toBe(
      'العميل محمد السيد',
    );
  });
});

describe('gender validation', () => {
  it('normalizeGender passes male/female through, everything else -> null', () => {
    expect(normalizeGender('male')).toBe('male');
    expect(normalizeGender('female')).toBe('female');
    expect(normalizeGender(null)).toBeNull();
    expect(normalizeGender(undefined)).toBeNull();
    expect(normalizeGender('other')).toBeNull();
    expect(normalizeGender('ذكر')).toBeNull();
    expect(normalizeGender('')).toBeNull();
  });
  it('isValidGender rejects anything but male/female/null/undefined', () => {
    expect(isValidGender('male')).toBe(true);
    expect(isValidGender('female')).toBe(true);
    expect(isValidGender(null)).toBe(true);
    expect(isValidGender(undefined)).toBe(true);
    expect(isValidGender('other')).toBe(false);
    expect(isValidGender('ذكر')).toBe(false);
    expect(isValidGender(1)).toBe(false);
  });
});
