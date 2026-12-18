// بوابات الأقسام — وحدة نقية (fix-category-gates).
import {
  isCategoryActive,
  isProtectedCategorySlug,
  categorySlugChangeAllowed,
  resourceBookingAllowedInCategory,
  resourcePubliclyVisible,
  canSeePatientFollowUpState,
} from './category-gates';
import { NO_PAYMENT_CATEGORY_SLUGS } from './commission';

describe('isCategoryActive — القسم المعطّل/المفقود يقفل', () => {
  it('active row passes; isActive=false, null and undefined fail closed', () => {
    expect(isCategoryActive({ slug: 'restaurants', isActive: true })).toBe(
      true,
    );
    expect(isCategoryActive({ slug: 'restaurants', isActive: false })).toBe(
      false,
    );
    expect(isCategoryActive(null)).toBe(false);
    expect(isCategoryActive(undefined)).toBe(false);
  });
});

describe('protected category slugs — slug أقسام بلا دفع ثابت', () => {
  it('every no-payment slug is protected, paid sections are not', () => {
    for (const slug of NO_PAYMENT_CATEGORY_SLUGS) {
      expect(isProtectedCategorySlug(slug)).toBe(true);
    }
    for (const slug of ['restaurants', 'sports', 'doctors', 'home-services']) {
      expect(isProtectedCategorySlug(slug)).toBe(false);
    }
  });
  it('renaming a protected slug away is refused', () => {
    expect(categorySlugChangeAllowed('real-estate', 'estate')).toBe(false);
    expect(categorySlugChangeAllowed('cars', 'vehicles')).toBe(false);
    expect(categorySlugChangeAllowed('news', 'akhbar')).toBe(false);
  });
  it('renaming another section INTO a protected slug is refused', () => {
    expect(categorySlugChangeAllowed('sports', 'jobs')).toBe(false);
    expect(categorySlugChangeAllowed('my-section', 'classifieds')).toBe(false);
  });
  it('unchanged slug and ordinary renames stay allowed', () => {
    expect(categorySlugChangeAllowed('cars', 'cars')).toBe(true);
    expect(categorySlugChangeAllowed('cars', undefined)).toBe(true);
    expect(categorySlugChangeAllowed('my-section', 'my-section-2')).toBe(true);
  });
});

describe('resourceBookingAllowedInCategory — حجز مدفوع في قسم بلا دفع ممنوع', () => {
  it('paid sections book normally', () => {
    expect(resourceBookingAllowedInCategory('sports', null, 'field')).toBe(
      true,
    );
    expect(resourceBookingAllowedInCategory('doctors', null, 'doctor')).toBe(
      true,
    );
    expect(resourceBookingAllowedInCategory('events', null, 'hall')).toBe(true);
  });
  it('every no-payment section refuses a resource booking', () => {
    for (const slug of NO_PAYMENT_CATEGORY_SLUGS) {
      if (slug === 'cars') continue;
      expect(resourceBookingAllowedInCategory(slug, null, 'field')).toBe(false);
      expect(resourceBookingAllowedInCategory(slug, null, 'doctor')).toBe(
        false,
      );
    }
  });
  it('cars: only rental kind + rental resource books', () => {
    expect(resourceBookingAllowedInCategory('cars', 'rental', 'rental')).toBe(
      true,
    );
    expect(resourceBookingAllowedInCategory('cars', 'rental', 'field')).toBe(
      false,
    );
    expect(resourceBookingAllowedInCategory('cars', 'used', 'rental')).toBe(
      false,
    );
    expect(resourceBookingAllowedInCategory('cars', 'workshop', 'rental')).toBe(
      false,
    );
    expect(resourceBookingAllowedInCategory('cars', null, 'rental')).toBe(
      false,
    );
  });
});

describe('resourcePubliclyVisible — موارد غير المعتمد/المعطّل لا تظهر للعامة', () => {
  it('approved + active category only', () => {
    expect(resourcePubliclyVisible('approved', { isActive: true })).toBe(true);
    expect(resourcePubliclyVisible('pending', { isActive: true })).toBe(false);
    expect(resourcePubliclyVisible('suspended', { isActive: true })).toBe(
      false,
    );
    expect(resourcePubliclyVisible('rejected', { isActive: true })).toBe(false);
    expect(resourcePubliclyVisible('approved', { isActive: false })).toBe(
      false,
    );
    expect(resourcePubliclyVisible('approved', null)).toBe(false);
    expect(resourcePubliclyVisible(null, { isActive: true })).toBe(false);
  });
});

describe('canSeePatientFollowUpState — حالة متابعات المريض ليست للضيف', () => {
  const base = { patientName: 'أحمد محمد علي حسن', vendorOwnerId: 'doc-owner' };
  it('guest never sees patient state', () => {
    expect(canSeePatientFollowUpState({ ...base })).toBe(false);
    expect(canSeePatientFollowUpState({ ...base, requesterId: null })).toBe(
      false,
    );
  });
  it('a stranger account does not see it by typing the name', () => {
    expect(
      canSeePatientFollowUpState({
        ...base,
        requesterId: 'stranger',
        accountName: 'شخص آخر تماما هنا',
      }),
    ).toBe(false);
  });
  it('the patient himself, the booking account, the doctor owner and admin do', () => {
    expect(
      canSeePatientFollowUpState({
        ...base,
        requesterId: 'p1',
        accountName: 'أحمد محمد علي حسن',
      }),
    ).toBe(true);
    expect(
      canSeePatientFollowUpState({
        ...base,
        requesterId: 'parent',
        accountName: 'ولي الأمر',
        bookedForPatient: true,
      }),
    ).toBe(true);
    expect(
      canSeePatientFollowUpState({ ...base, requesterId: 'doc-owner' }),
    ).toBe(true);
    expect(
      canSeePatientFollowUpState({
        ...base,
        requesterId: 'root',
        isAdmin: true,
      }),
    ).toBe(true);
  });
});
