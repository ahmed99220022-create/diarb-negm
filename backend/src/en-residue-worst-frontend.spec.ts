// EN Arabic residue — worst screens after main 8775f94 (2026-12-17):
// owner subscriptions (2024 Arabic DOM chars), doctor section (886),
// home (451), assistant as owner (426). The bulk was per-row/per-card
// composites: label+date/method/plan in subscriptions, weekday lists
// and clock ranges on doctor cards, greeting/unit/distance on home.
// Exercises the REAL translateString from index.html; business, doctor
// and product names (data) must stay Arabic.
import { readFileSync } from 'fs';
import { join } from 'path';
import * as vm from 'vm';

const html = readFileSync(
  join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf8',
);
const seg = html.slice(
  html.indexOf('var DICT = {'),
  html.indexOf("var lang = 'ar';"),
);
interface I18nSandbox extends vm.Context {
  translateString?: (s: string) => string;
}
const sandbox: I18nSandbox = {};
vm.createContext(sandbox);
vm.runInContext(seg, sandbox);
if (!sandbox.translateString) {
  throw new Error('frontend translateString not found');
}
const translateString: (s: string) => string = sandbox.translateString;

const AR = /[\u0600-\u06FF]/;

describe('EN worst residue — owner subscriptions', () => {
  it.each([
    'الاشتراك: 500.00 ج.م/شهر — من 01/12/2026 إلى 31/12/2026 — سماح حتى 07/01/2027 — آخر دفع: 01/12/2026 (نقدي) — الباقة: باقة مطعم — عمولة الشراء: 5% — عمولة مستحقة: 100.00 ج.م',
    'ينتهي خلال 3 يوم',
    'باقة الأطباء والعيادات — 400.00 ج.م/شهر',
    'اشتراك المنصة — حالة الاشتراك: مستحق — بداية الاشتراك: 01/12/2026 — شغال لحد 31/12/2026 — النمط: لم يدفع بعد — المدفوع طوال الاشتراك: 500.00 ج.م — مستحق: 2 شهر — 1000.00 ج.م',
    'طريقة دفع العمولة',
    'اسم الباقة',
  ])('%s', (ar) => {
    expect(translateString(ar)).not.toMatch(AR);
  });

  it('due row keeps the owner name, translates every label', () => {
    const out = translateString(
      'ينتهي: 31/12/2026 — الحالة: نشط حتى 07/01/2027 — باقة مطعم — 500.00 ج.م/شهر — صاحب الاشتراك: أحمد',
    );
    expect(out).toContain('أحمد');
    expect(out.replace('أحمد', '')).not.toMatch(AR);
  });
});

describe('EN worst residue — doctor section', () => {
  it.each([
    'أيام العمل: الأحد، الاثنين، الثلاثاء، الأربعاء، الخميس، السبت',
    'أيام العمل: يوميًا',
    'من 5 مساءً إلى 10 مساءً',
    'من 10 صباحًا إلى 2 مساءً',
    '5:30 مساءً',
    '2 — الإعادة 1: مجانية، الإعادة 2: 50.00 ج.م',
    'إعادة رقم 1 من 2 (مستخدم 0)',
    'السبت — أيام العمل: الأحد، الاثنين',
    'لا توجد مواعيد في 2026-12-18 (الجمعة)',
    ' — ليس من أيام عمل الطبيب (الأحد، الاثنين). اختر يومًا آخر من أيام العمل.',
  ])('%s', (ar) => {
    expect(translateString(ar)).not.toMatch(AR);
  });
});

describe('EN worst residue — home', () => {
  it.each([
    'عندك نشاط تجاري في ديرب نجم؟',
    'حسابك محظور من إدارة المنصة',
    '/ للكيلو',
    'في منطقتك',
    'على بُعد ~500 م',
    'على بُعد ~2.5 كم',
    'سعر الساعة: 100.00 ج.م نهاري / 150.00 ج.م ليلي — ألعاب',
  ])('%s', (ar) => {
    expect(translateString(ar)).not.toMatch(AR);
  });

  it('greeting keeps the person name', () => {
    const out = translateString(
      'أهلًا أحمد — حسابك نشط. اللي ظاهر لك هنا هو بالظبط اللي صلاحياتك تسمح به.',
    );
    expect(out).toContain('Hello أحمد');
    expect(out.replace('أحمد', '')).not.toMatch(AR);
  });
});

describe('EN worst residue — assistant as owner', () => {
  it('no-result, greeting and owner answers have EN branches', () => {
    expect(html).toContain('<b>No matching result</b> for your question.');
    expect(html).toContain('Hello, and welcome to the Diarb Negm platform.');
    expect(html).toContain(
      'The platform owner is <b>Eng. Ahmed Nagah Farag</b>',
    );
    expect(html).toContain('Here are some registered platform businesses');
  });
});

describe('names/data preserved', () => {
  it('proper names stay Arabic', () => {
    expect(translateString('محمد السيد')).toBe('محمد السيد');
    expect(translateString('مطعم الشيف')).toBe('مطعم الشيف');
    // A weekday inside a name (no list/working-days context) is data.
    expect(translateString('مسجد الجمعة الكبير')).toContain('الجمعة');
  });
});
