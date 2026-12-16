// EN Arabic residue — long explanatory paragraphs (2026-12-16).
// ChatGPT reviewed all 249 screens x4 variants; Arabic mostly ACCEPT,
// English REVISE almost everywhere because long instructions/notices/
// footers stayed Arabic. This exercises the REAL translateString from
// index.html on representative long strings from vendor, company,
// owner, customer and section screens. Proper names stay Arabic.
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

describe('EN residue long paragraphs — no Arabic left', () => {
  it.each([
    // vendor Excel import instructions (fragment after <b> split)
    ' من ملف Excel: نزّل القالب الجاهز، اكتب كل منتج في صف (الاسم والسعر بس إجباريان والسعر أكبر من صفر، والباقي اختياري ومنه الوصف ومنه الصورة — بلا صورة هنحط افتراضية مناسبة — ومنه نوع الكمية: «محدودة» بمخزون ينقص مع البيع، أو «مفتوحة» بلا حد وتُجهَّز عند الطلب، والوصف اللي يظهر للعميل)، وبعدين ارفع الملف هنا. هنقولك كل صف نجح ولا فشل وليه — الصفوف السليمة تدخل حتى لو غيرها فشل، وصلّح الفاشل وارفعه لوحده. تقدر تضيف على دفعات متكررة حتى لو الاسم موجود عندك من قبل؛ الممنوع بس تكرار نفس الاسم جوه نفس الملف.',
    // vendor payment methods guidance
    'سجّل بس ما تملكه، وفعّل بس الطرق اللي تناسبك — الطريقة المقفولة مش هتظهر للمستخدمين عند الدفع، ورقمها بيفضل محفوظ عندك تقدر تفعّلها تاني في أي وقت من غير ما تكتبه من جديد. ما تسجله هنا هو ما يظهر للمستخدم في شاشة «الدفع المباشر لصاحب النشاط» عند طلبه منك، ويحوّل إليه على طول من تطبيقه، وبعدين تؤكد أنت استلام الدفع من تبويب «مدفوعات نشاطي». المنصة لا تستلم الأموال ولا تحتفظ بها؛ إيراد المنصة الاشتراك الشهري بس. بياناتك لا تظهر للعامة ولا لأي صاحب نشاط آخر.',
    // owner budget alerts explanation
    'تنبيهات الميزانية: لما مصروفات فئة في شهر توصل 80% من ميزانيتها الشهرية يتبعت تنبيه، ولما تتجاوز 100% يتبعت تنبيه تجاوز أقوى — كل عتبة مرة واحدة بس في الشهر لكل فئة. الفحص يتم لوحده عند كل إضافة مصروف جديد، ويدوي بزر «فحص التنبيهات». كل تنبيه يوصل للمالك وحاملي صلاحية الميزانية push + صف جرس. العتبتان (80% و100%) ثابتتان في هذه الشريحة.',
    // owner recurring expenses explanation
    '، فلا مصروف يتولد لوحده في الخلفية؛ التوليد يتم من هذا الزر أو من نقطة النهاية POST /finance/recurring-expenses/generate تُستدعى خارجيًا. القاعدة المولَّدة هذا الشهر لا تتولد تاني (قيد قاعدة/شهر)، ومسح قاعدة لا يمسح مصروفاتها المولَّدة. كل إضافة/تعديل/إيقاف/مسح/توليد متسجل في التدقيق (مين + إمتى).',
    // customer wallet explanation fragment
    'من استردادات معتمدة، وليس رصيدًا تشحنه: لا يوجد شحن رصيد في المنصة أبدًا. الرصيد يزيد بس باسترداد معتمد، وينقص بس بصرفه في طلب تالٍ من نفس النشاط، أو باستلامه كاش من النشاط بإثبات وموافقة الإدارة، أو بتحويله لك من النشاط بنفس وسيلة الدفع الأصلية وتأكيدك الاستلام — وبعدها يعود إلى صفر.',
    // section transaction cancellation policy
    'حجوزات الملاعب: الإلغاء قبل أكثر من 48 ساعة = استرداد كامل (100%)؛ قبل 48 ساعة وأكثر من 24 ساعة = استرداد 50%؛ قبل 24 ساعة أو أقل = لا يوجد استرداد. أما باقي الحجوزات (دكتور، طاولة، قاعة، خدمة): الإلغاء قبل أكثر من 24 ساعة = استرداد كامل؛ قبل 24 ساعة أو أقل = لا يوجد استرداد.',
    // create-coupon button (was Arabic in EN desktop)
    'إنشاء الكوبون',
    // short labels / empty-state fragments
    'فك التجميد',
    'الحساب نشط',
    'تبقّى أقل من 24 ساعة على الموعد — وفق الشروط المعلنة',
  ])('%s', (ar) => {
    expect(translateString(ar)).not.toMatch(AR);
  });

  it('proper names / user content stay Arabic', () => {
    expect(translateString('محمد السيد')).toBe('محمد السيد');
    expect(translateString('مطعم الشيف')).toBe('مطعم الشيف');
  });
});
