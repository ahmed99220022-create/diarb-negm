// EN Arabic residue — all-screens capture at main 5559508 (batches A-D).
// Exercises the REAL frontend translateString extracted verbatim from
// index.html: panel intros, tab labels, toasts, checkout, footer,
// activity badge sentence, doctor CTA, plus the systemic engine fixes
// (Arabic-punctuation boundaries, counted tab suffix, number+noun,
// /month rate, order-number prefix). Proper names stay Arabic.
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

describe('EN residue all-screens — captured strings fully translate', () => {
  it.each([
    // tab labels (vendor / company)
    ['الطلبات (2) — 1 جديد', 'Orders (2) — 1 new'],
    ['فريقي (1)', 'My team (1)'],
    ['الإعلانات المدفوعة (0)', 'Paid ads (0)'],
    ['طلبات واردة (0)', 'Incoming requests (0)'],
    ['توثيق نشاطي ', 'Verify my business '],
    ['0 شهر', '0 months'],
    // vendor / employee / company / courier intros
    [
      'النشاط المعروض — عندك 14 أنشطة',
      'Displayed business — you have 14 businesses',
    ],
    ['نشاطك: ', 'Your business: '],
    [
      '. كل تعديلاتك هنا تنعكس على طول في واجهة التصفح وتُحفظ على المنصة.',
      '. Every change you make here shows right away in the browsing interface and is saved on the platform.',
    ],
    [
      'محتاج إجراء دلوقتي: 1 طلب جديد — والحجوزات في تبويبها. اللي مالكش صلاحية فيه مش ظاهر أصلًا.',
      'Needs action now: 1 new order — and bookings are in their tab. Anything you have no permission for is not shown at all.',
    ],
    // permission list joined by Arabic comma
    [
      'عرض الطلبات، تحديث حالة الطلب، إضافة منتجات',
      'View orders,  Update order status,  Add products',
    ],
    // owner intro + impersonation card
    [
      'تحكم كامل في المنصة: الأقسام، أصحاب الأنشطة، الاشتراكات والعمولات، ومراجعة كل إضافة قبل ظهورها. كل إجراء هنا يُحفظ ويُسجَّل ويظهر أثره على طول في باقي الواجهات — وكل حدث في التطبيق بيوصلك في الإشعارات.',
      'Full control of the platform: sections, business owners, subscriptions and commissions, and reviewing every addition before it appears. Every action here is saved, logged, and its effect shows right away in the other interfaces — and every event in the app reaches you in notifications.',
    ],
    [
      'اختر أحد الموظفين المسجلين على المنصة، فيتحول عرض لوحة الإدارة إلى وضع الموظف: ما يملك دوره صلاحيته يعمل كالمعتاد، وما لا يملكه يُمنع برسالة «ماعندكش صلاحية…» ولا يُنفَّذ.',
      'Choose one of the employees registered on the platform and the admin panel switches to employee view: what his role permits works as usual, and what it does not is blocked with a “You do not have permission…” message and is not executed.',
    ],
    // checkout / footer / search
    [
      'الدفع مباشر لصاحب النشاط ببيانات دفعه المسجلة، بإحدى الطرق الأربع: نقدي، محفظة، إنستاباي، حساب بنكي.',
      'Payment is direct to the business owner using his recorded payment details, by one of the four methods: cash, wallet, InstaPay, bank account.',
    ],
    [
      'كل الأقسام والخدمات (الملاعب، المطاعم، الأطباء، الصيدليات، التعليم، العقارات، السيارات، الوظائف، الخدمات المنزلية، المناسبات، الإعلانات المبوبة، الدليل الحكومي، التوصيل وفريق التوصيل، البحث والمساعد الذكي، التقييمات، مركز المساعدة، الإشعارات)',
      'All sections and services (pitches, restaurants, doctors, pharmacies, education, real estate, cars, jobs, home services, events, classifieds, government directory, delivery and the delivery team, search and the smart assistant, reviews, help centre, notifications)',
    ],
    // activity badge sentence + doctor CTA
    [
      'هذا النشاط بلا شارة توثيق بعد — الشارات تُمنح من الإدارة بعد استيفاء معايير التحقق بس، وليس مقابل دفع اشتراك أو إعلان.',
      'This business has no verification badge yet — badges are granted by admin only after the verification criteria are met, not in exchange for paying a subscription or an ad.',
    ],
    [
      'احجز موعدًا وادفع الكشف أونلاين — من دليل الأطباء',
      'Book an appointment and pay the consultation online — from the doctors directory',
    ],
    // doctor setup composite / rate / bookings guest line
    ['اشتراك 400.00 EGP/شهر', 'Subscription 400.00 EGP/month'],
    ['4 أشخاص — العربون: ', '4 guests — Deposit: '],
    ['العنوان: ', 'Address: '],
  ])('%s -> %s', (ar, en) => {
    expect(translateString(ar)).toBe(en);
    expect(translateString(ar)).not.toMatch(AR);
  });

  it('toast fragment before a proper name translates; name stays Arabic', () => {
    expect(translateString('أنت الآن في لوحة «مطعم الشيف».')).toBe(
      'You are now in the “مطعم الشيف».',
    );
    expect(translateString('طلب DN-12 — أحمد')).toBe('Order DN-12 — أحمد');
    expect(translateString('محمد السيد')).toBe('محمد السيد');
  });

  it('single-word keys never rewrite user text', () => {
    expect(translateString('هذا بند مهم')).toContain('بند');
    expect(translateString('ليه كده يا صاحبي')).toContain('ليه');
  });
});
