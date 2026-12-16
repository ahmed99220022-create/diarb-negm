// EN Arabic residue — next static-audit batch (2026-12-17, on main
// 0d18832/a47f979). Static audit of DOM-like segments from index.html
// literals through the REAL translateString: 466 residue runs before,
// 144 after; the remainder is mostly code-fragment false positives
// (labels that are separate DOM nodes and already in DICT), assistant
// keyword-matching strings, and names/data that must stay Arabic.
// This batch is shared-dictionary only: offline/error/empty states,
// placeholders/examples, labels, «name» interpolation fragments and
// button composites. Also fixes a UI typo: رُفس -> رُفض (rejected
// receipt). Business/doctor/product/person names stay Arabic (data).
import { readFileSync } from 'fs';
import { join } from 'path';

const html = readFileSync(
  join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf8',
);
const seg = html.slice(
  html.indexOf('var DICT = {'),
  html.indexOf("var lang = 'ar';"),
);
// eslint-disable-next-line @typescript-eslint/no-implied-eval
const { translateString } = new Function(
  seg + '; return { translateString: translateString };',
)() as { translateString: (s: string) => string };

const AR = /[\u0600-\u06FF]/;

describe('EN residue next — states, placeholders, labels', () => {
  it.each([
    'مفيش اتصال دلوقتي',
    'حصلت مشكلة',
    'بياناتك محفوظة — أول ما الاتصال يرجع هنكمّل من نفس المكان.',
    'أول ما تعمل طلب أو حجز أو تضيف حاجة هتظهر هنا على طول.',
    'لا توجد تذاكر بعد — افتح تذكرة من النموذج وهيظهر رد الإدارة هنا.',
    'مثال: بدون بصل، حار زيادة…',
    'مثال: الإعلان وهمي / السعر غير حقيقي / تواصلت ولم يرد…',
    'سبب المخالفة (مثال: شكوى مثبَتة بتضليل المستخدم)',
    'كود التسليم (6 أرقام)',
    'كود تأكيد التسليم (6 أرقام)',
    'اكتب نوع المكان (حتى 40 حرفًا)',
    'المدفوعات والتسويات',
    'مفضلتي',
    'بدون حد',
    'بدون خصم',
    'اسم الدور',
    'درجة المخالفة',
    'عدد الأشهر المُسدَّدة',
    'أيام فترة السماح',
    'حالة طلب الخدمة',
    'خطوات الاعتماد',
    'فشل الدفع',
    'انشر إعلان',
    'المحفظة غير متاحة دلوقتي.',
    'التفعيل مقفول في الوضع التجريبي',
    'تم استلام الكاش — 500.00 ج.م',
    'ادفع العمولة المستحقة — 100.00 ج.م',
    'نهاري (قبل 6 مساءً): 100.00 ج.م / ساعة',
    'ليلي (من 6 مساءً): 150.00 ج.م / ساعة',
    'رُفض صورة الإيصال — أرسل إيصالًا صحيحًا.',
    'اتجمع 3 مريض في مواعيدهم الجديدة، والساعة بقى فيها 7 مريض، واتبعت إشعار لكل مريض بموعدِه الجديد.',
  ])('%s', (ar) => {
    expect(translateString(ar)).not.toMatch(AR);
  });

  it('rejected-receipt typo is fixed in the UI string', () => {
    expect(html).not.toContain('>رُفس ');
    expect(html).toContain('>رُفض ');
  });
});

describe('EN residue next — names/data preserved', () => {
  it('«name» fragments translate around the preserved name', () => {
    const out = translateString('نتائج «مطعم الشيف»');
    expect(out).toContain('مطعم الشيف');
    expect(out.replace('مطعم الشيف', '')).not.toMatch(AR);
    const del = translateString('هيتمسح «منتج تجريبي» نهائي.');
    expect(del).toContain('منتج تجريبي');
    expect(del.replace('منتج تجريبي', '')).not.toMatch(AR);
  });

  it('proper names stay Arabic', () => {
    expect(translateString('محمد السيد')).toBe('محمد السيد');
    expect(translateString('مطعم الشيف')).toBe('مطعم الشيف');
    expect(translateString('د. محمد علي')).toBe('د. محمد علي');
    expect(translateString('مسجد الجمعة الكبير')).toContain('الجمعة');
  });
});
