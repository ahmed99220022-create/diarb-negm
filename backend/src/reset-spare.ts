// R64 Path A (D16/D18) — مجموعة الاستثناءات الوحيدة لإعادة
// تعيين المنصة: ثابت واحد، ومطابقة دقيقة (exact IDs/names) فقط —
// لا مطابقة تقريبية أبدًا (التقريب قد يُبقي بيانات اختبار أو يحذف
// بيانات أحمد). أي سجل مستثنًى غير موجود وقت إعادة التعيين يُبلَّغ
// في `sparedMissing` ولا يُفترض بصمت. عند الدمج يُعاد التحقق من
// الأرقام الحية (رقم طلب أحمد خصوصًا: الجرد الحي يقرؤه
// DN-MX22B4JM-BM0R بينما كتب التكليف الأصلي DN-MXBQ22B4JM-BM0R).
import { normalizeEgyptianPhone } from './common';

/** طلب أحمد نفسه (ملغى، سوبر ماركت الخير، 2026-11-29 — الجرد الحي
 *  inventory.md §3؛ الرقم البديل في التكليف يُفحص عند الدمج). */
export const SPARED_ORDER_NUMBERS = ['DN-MX22B4JM-BM0R'] as const;
/** حجز أحمد نفسه (بانتظار الدفع، ملعب النجوم الخماسي، 2026-12-09). */
export const SPARED_BOOKING_NUMBERS = ['BK-MX24JDYP-7ZVQ'] as const;
/** أنشطة تُستثنى كاملة (النشاط كله + منتجاته + موارده): نشاطا
 *  أحمد (سوبر ماركت الخير، ملعب النجوم الخماسي)، نشاطه «عربيات»،
 *  ونشاط الإعلانات المبوبة المملوك للمالك (بنية تحتية — شفاء
 *  الإقلاع يعيد إنشاءه أصلًا). */
export const SPARED_VENDOR_NAMES = [
  'عربيات',
  'سوبر ماركت الخير',
  'ملعب النجوم الخماسي',
  'الإعلانات المبوبة',
] as const;
/** حسابات البذرة (seed users): 01000000000–01000000006 (المالك،
 *  التاجر، الموظف، العميل، مسؤول التوصيل، الطبيب، صاحب الملعب) +
 *  01000000010–01000000012 (ملاك تجريبيون). */
export const SEED_USER_PHONES = [
  '01000000000',
  '01000000001',
  '01000000002',
  '01000000003',
  '01000000004',
  '01000000005',
  '01000000006',
  '01000000010',
  '01000000011',
  '01000000012',
] as const;
/** حسابات أحمد المحمية (D0): مسؤول التوصيل الخاص به، والبريد
 *  aaa@aaa.com — 01000000004 ضمن البذرة أصلًا ويُذكر هنا صراحة
 *  لأنه محمي بتعليمته. (01000000007 أُزيل في R64-followup W1:
 *  لا يوجد حساب حي بذلك الرقم إطلاقًا.) */
export const PROTECTED_PHONES = ['01000000004'] as const;
export const PROTECTED_EMAILS = ['aaa@aaa.com'] as const;
/** حسابات اختبار حية موثقة (لا تُحذف إلا بقرار صريح من أحمد):
 *  r50live و r52live (بانتظار التفعيل)، r47cust «عميل اختبار
 *  v152 ديرب»، r48reset «عميل اختبار إعادة تعيين». */
export const FIXTURE_EMAILS = [
  'ahmed99220022+r50live@gmail.com',
  'ahmed99220022+r52live@gmail.com',
  'ahmed99220022+r47cust@gmail.com',
  'ahmed99220022+r48reset@gmail.com',
] as const;
/** الموظفة منى عبد الله — صف حساب قائم. */
export const EMPLOYEE_PHONE = '01000000200';

/** الثابت الواحد (D16): كل ما لا تمسه إعادة التعيين أبدًا. */
export const RESET_SPARE = {
  orderNumbers: [...SPARED_ORDER_NUMBERS],
  bookingNumbers: [...SPARED_BOOKING_NUMBERS],
  vendorNames: [...SPARED_VENDOR_NAMES],
  seedPhones: [...SEED_USER_PHONES],
  protectedPhones: [...PROTECTED_PHONES],
  protectedEmails: [...PROTECTED_EMAILS],
  fixtureEmails: [...FIXTURE_EMAILS],
  employeePhone: EMPLOYEE_PHONE,
} as const;

/** كل الهواتف المستثناة (بذرة + محمية + موظفة) بصيغة موحدة. */
export const SPARED_PHONES = new Set(
  [...SEED_USER_PHONES, ...PROTECTED_PHONES, EMPLOYEE_PHONE].map((p) =>
    normalizeEgyptianPhone(p),
  ),
);
/** كل البريدات المستثناة (محمية + اختبار) بصيغة موحدة. */
export const SPARED_EMAILS = new Set(
  [...PROTECTED_EMAILS, ...FIXTURE_EMAILS].map((e) => e.trim().toLowerCase()),
);

/** هل صف المستخدم هذا مستثنًى من إعادة التعيين؟ (الدور admin، أو
 *  هاتف/بريد مستثنًى.) خالصة (pure) لاختبار الوحدة. */
export function isSparedUserRow(u: {
  phone?: string | null;
  email?: string | null;
  role?: string | null;
}): boolean {
  if (u.role === 'admin') return true;
  if (u.phone && SPARED_PHONES.has(normalizeEgyptianPhone(u.phone)))
    return true;
  if (u.email && SPARED_EMAILS.has(u.email.trim().toLowerCase())) return true;
  return false;
}

/** R64 Path A (D20) — نطاق هواتف عملاء الديمو المحجوز:
 *  01500000001–01500000099 (11 رقمًا، يبدأ بـ 015 — صيغة موبايل
 *  مصري صالحة). تُفحص التصادمات قبل الإنشاء ويُتخطى المشغول. */
export const DEMO_PHONE_PREFIX = '015';
export const DEMO_PHONE_FIRST = 1;
export const DEMO_PHONE_LAST = 99;
/** هاتف الديمو رقم n (1–99): 01500000001 … 01500000099. */
/** Coverage-seed S5/R1: reserved demo phone range check — real
 *  registration must never enter it, so a phone in range can only
 *  be a demo-seed row (and even then deletion needs isDemo). */
export function isDemoPhone(phone?: string | null): boolean {
  const p = (phone ?? '').replace(/\D/g, '');
  const local = p.startsWith('20') && p.length === 12 ? '0' + p.slice(2) : p;
  if (!/^015000000\d\d$/.test(local)) return false;
  const n = Number(local.slice(-2));
  return n >= DEMO_PHONE_FIRST && n <= DEMO_PHONE_LAST;
}
export function demoPhone(n: number): string {
  return `${DEMO_PHONE_PREFIX}${String(n).padStart(8, '0')}`;
}
