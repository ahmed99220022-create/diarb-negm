// EN Arabic residue — classification of the remaining ~144 segments
// after main 3d411ad (2026-12-17). Reproducing the static audit
// (index.html literals, translator segment excluded, segments split
// on tags/interpolations, through the REAL translateString) gives
// 146 residue segments / 148 runs before this batch, classified as:
//   - 99 code/comment fragments: glued tag/attribute/onclick text
//     whose clean DOM label is already in DICT (تعديل/مسح/رفض…),
//     counted-tab fragments (الأطباء (5)), label+input fragments,
//     single letters, and sentence fragments whose full runtime
//     string already translates (ماينفعش…, ارفع صورة…, اتجمع…).
//   - 37 assistant matching keywords (اعمل ايه, اطلب ازاي, جلديه…):
//     matched against the user's Arabic question, never displayed
//     as-is — must stay Arabic or matching breaks.
//   - 4 names/data/internal matching: د. محمد علي (seed doctor),
//     احمد نجاح (owner-name matching), شحن (wallet-note filter),
//     صالة ألعاب — (default value prefix, data not UI text).
//   - 6 segments carrying real residue: alt/aria-label text,
//     N نجوم aria-labels, توجد N…, ابدأ كده:, من \ إلى.
// A DOM-clean audit (text nodes + translated attrs only) plus a
// check of code-fragment DICT keys ('>سعر باقة «' etc., which match
// the glued audit segment but never real DOM text) exposed further
// real composites the glued audit hid: package price/duration
// labels, company card-payment buttons, points redemption, table
// deposit buttons, the accumulated-commission بنسبة fragment, the
// CV-summary placeholder and the coverage-areas example placeholder.
// This batch fixes only that real residue, in the shared dictionary
// (plus one digit-anchored توجد N rule). Names inside «…» and all
// matching keywords stay Arabic.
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

describe('EN residue144 — real residue fixed', () => {
  it.each([
    'معاينة الصورة المرفوعة',
    'تقدّم رفع الصورة',
    'اكتب ملخص خبراتك ومهاراتك…',
    'ابدأ كده:',
    'من \\ إلى',
    '1 نجوم',
    '2 نجوم',
    '3 نجوم',
    '4 نجوم',
    '5 نجوم',
    'ادفع اشتراك الشركة بالبطاقة — 500.00 ج.م',
    'ادفع عمولة الشركة بالبطاقة — 50.00 ج.م',
    'استبدال نقاطي بخصم (100 نقطة = 10 ج.م)',
    'تأكيد والدفع المباشر لصاحب النشاط — عربون 100.00 ج.م',
    'تأكيد ودفع العربون المباشر لصاحب النشاط — 100.00 ج.م',
    'توجد 3 مهمة نشطة مسندة لمسؤولي توصيل آخرين من الإدارة — لا تظهر في قائمتك. المهام غير المسندة تظهر لك هنا وتقدر تقبلها بنفسك.',
    '(متراكمة 100.00 ج.م بنسبة 5% على الشراء الأونلاين — دفعت منها 20.00 ج.م) — تُنسَّق مع مالك المنصة.',
    'مثال:\nصفط زريق\nبهنيا\nعزبة الجندي\nديرب نجم',
  ])('%s', (ar) => {
    expect(translateString(ar)).not.toMatch(AR);
  });

  it('package labels translate around the preserved plan name', () => {
    const price = translateString('سعر باقة «الأساسية» (ج.م)');
    expect(price).toContain('الأساسية');
    expect(price.replace('الأساسية', '')).not.toMatch(AR);
    const days = translateString('مدة باقة «الأساسية» (أيام)');
    expect(days).toContain('الأساسية');
    expect(days.replace('الأساسية', '')).not.toMatch(AR);
  });
});

describe('EN residue144 — names and matching preserved', () => {
  it('proper names and data stay Arabic', () => {
    expect(translateString('د. محمد علي')).toBe('د. محمد علي');
    expect(translateString('احمد نجاح')).toBe('احمد نجاح');
    expect(translateString('محمد السيد')).toBe('محمد السيد');
    expect(translateString('مطعم الشيف')).toBe('مطعم الشيف');
  });

  it('assistant matching keywords are untouched', () => {
    for (const kw of ['اعمل ايه', 'اطلب ازاي', 'جلديه', 'نسا', 'شحن']) {
      expect(translateString(kw)).toBe(kw);
    }
    // The matching strings themselves are still in the source.
    expect(html).toContain("has('اعمل ايه','ابدأ منين'");
    expect(html).toContain("indexOf('احمد نجاح')");
    expect(html).toContain("indexOf('شحن')");
  });

  it('توجد rule is digit-anchored, prose is not rewritten', () => {
    expect(translateString('توجد مشكلة في الطلب')).toBe(
      'توجد مشكلة في الطلب',
    );
  });
});

describe('EN residue144 — code fragments are false positives', () => {
  it('clean DOM labels behind glued fragments already translate', () => {
    for (const label of [
      'تعديل',
      'مسح',
      'رفض',
      'حفظ',
      'ذكر',
      'أنثى',
      'النوع',
      'المنطقة',
      'تقاريري',
      'قطعة',
      'كيلو',
      'الحالة',
      'السبب',
      'القيمة',
      'الباقة',
      'يوم',
      'البيت',
    ]) {
      expect(translateString(label)).not.toMatch(AR);
    }
  });

  it('counted-tab fragments translate at runtime with their count', () => {
    for (const tab of [
      'الأطباء (5)',
      'الوظائف (2)',
      'تنبيه (3)',
      'مدفوعاتي (3)',
      'الكل (2)',
      'نشطة (2)',
      'مكتملة (2)',
    ]) {
      expect(translateString(tab)).not.toMatch(AR);
    }
  });
});
