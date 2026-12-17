// قرارات أحمد الستة (audit-decisions-6) — وحدة بلا قاعدة بيانات:
// D-16-01 (حارس نشر المنتجات الضيق) + F-I1 (رسالتا حارس البنك عربي).
// باقي القرارات: F-A3/C2 وحدة SQL/عرض (يغطيها الـ e2e)، والعمولة
// على المحصّل (قرار 5) في finance-buckets.spec.ts، وتأكيد الإيصال
// (قرار 6) بلا كود — موثّق بالاختبار في audit-decisions-6.e2e-spec.ts.
import {
  isNoProductPublishCategorySlug,
  NO_PRODUCT_PUBLISH_CATEGORY_SLUGS,
  isNoPaymentCategorySlug,
} from './commission';
import { validateVendorPaymentSave } from './entities';
import type { PaymentDetails } from './entities';

describe('D-16-01 — نشر المنتجات محظور في الحكومي والأخبار بس', () => {
  it('الحارس الضيق: government/news بس', () => {
    expect([...NO_PRODUCT_PUBLISH_CATEGORY_SLUGS].sort()).toEqual([
      'government',
      'news',
    ]);
    expect(isNoProductPublishCategorySlug('government')).toBe(true);
    expect(isNoProductPublishCategorySlug('news')).toBe(true);
  });
  it('العقارات والوظائف والمبوبة والسيارات والأقسام المدفوعة مسموحة', () => {
    for (const slug of [
      'real-estate',
      'jobs',
      'classifieds',
      'cars',
      'restaurants',
      'sports',
      'doctors',
    ]) {
      expect(isNoProductPublishCategorySlug(slug)).toBe(false);
    }
    expect(isNoProductPublishCategorySlug(null)).toBe(false);
    expect(isNoProductPublishCategorySlug(undefined)).toBe(false);
  });
  it('أضيق من حارس بلا دفع: العقارات بلا دفع لكن النشر فيها مسموح', () => {
    // three-changes T5 بيتعمد 201 لإنشاء منتج عقاري — الحارس
    // الواسع isNoPaymentCategorySlug كان هيكسره.
    expect(isNoPaymentCategorySlug('real-estate')).toBe(true);
    expect(isNoProductPublishCategorySlug('real-estate')).toBe(false);
    expect(isNoPaymentCategorySlug('government')).toBe(true);
    expect(isNoProductPublishCategorySlug('government')).toBe(true);
    expect(isNoPaymentCategorySlug('news')).toBe(true);
    expect(isNoProductPublishCategorySlug('news')).toBe(true);
  });
});

describe('F-I1 — رسالتا حارس البنك عربي متسق', () => {
  const NO_BANK_NAME: PaymentDetails = {
    bankAccount: 'EG001234567890123456789',
    bankAccountName: 'محمد أحمد علي حسن',
  };
  it('بلا اسم بنك -> عربي، بلا أي كلمة إنجليزية', () => {
    const msg = validateVendorPaymentSave(NO_BANK_NAME, [
      'bank_transfer',
      'cash_on_delivery',
    ]);
    expect(msg).toMatch(/bank_transfer.*تحتاج اسم البنك/);
    expect(msg).not.toMatch(/requires|Payment method/);
  });
  it('اسم بنك قصير أو طويل -> عربي', () => {
    expect(
      validateVendorPaymentSave({ ...NO_BANK_NAME, bankName: 'ب' }, [
        'bank_transfer',
      ]),
    ).toMatch(/اسم البنك غير صحيح.*bank_transfer/);
    expect(
      validateVendorPaymentSave({ ...NO_BANK_NAME, bankName: 'ب'.repeat(61) }, [
        'bank_transfer',
      ]),
    ).toMatch(/اسم البنك غير صحيح/);
    const msg = validateVendorPaymentSave({ ...NO_BANK_NAME, bankName: 'ب' }, [
      'bank_transfer',
    ]);
    expect(msg).not.toMatch(/Invalid/);
  });
  it('مع اسم بنك سليم الحفظ يمر', () => {
    expect(
      validateVendorPaymentSave(
        { ...NO_BANK_NAME, bankName: 'البنك الأهلي المصري' },
        ['bank_transfer', 'cash_on_delivery'],
      ),
    ).toBeNull();
  });
});
