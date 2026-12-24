// شات الطلب — منطق نقي بلا قاعدة بيانات (فكرة 2 من القسم (ب) في
// better-features-PROPOSAL.md: محادثة قصيرة بين العميل والمندوب جوه
// الطلب النشط، تحل «مش لاقي العنوان» من غير تبادل أرقام برّه التطبيق).
// القواعد هنا خالصة حتى تُختبر وحدةً من غير خادم:
// - أقصى طول للرسالة 500 حرف؛ فارغة أو أطول تُرفض.
// - ممنوع أي رقم تليفون حقيقي في نص الرسالة (موبايل مصري بصيغه
//   الشائعة) — الشات يغني عن تبادل الأرقام، لا أن ينقلها.
// - الطلب «نشط» ما دام لم يُسلَّم ولم يُلغَ؛ بعدهما القراءة فقط.
// - أطراف المحادثة: عميل الطلب نفسه + المندوب المكلَّف بالطلب نفسه.
//   المالك (admin) يقرأ للمتابعة/الدعم ولا يرسل. أي طرف آخر ممنوع.
export const ORDER_CHAT_MAX_BODY_LEN = 500;
/** حدود إساءة الشات (P1-5): معدل لكل مرسل/طلب، سقف رسائل، صفحة قراءة. */
export const ORDER_CHAT_RATE_PER_MINUTE = 10;
export const ORDER_CHAT_MAX_MESSAGES_PER_ORDER = 200;
export const ORDER_CHAT_PAGE_SIZE = 50;
/** إفصاح المراجعة (P1-6) — يُعرض في الشات نفسه. */
export const ORDER_CHAT_REVIEW_NOTICE_AR =
  'المحادثة دي بينك وبين الطرف التاني في الطلب، وإدارة المنصة ممكن تراجعها للدعم وحل النزاعات — متكتبش فيها بيانات حساسة أو أرقام تليفونات.';

/** حالة الطلب التي ينتهي عندها الشات إلى القراءة فقط. */
export const ORDER_CHAT_CLOSED_STATUSES: string[] = ['delivered', 'cancelled'];

/** هل الطلب ما زال نشطًا (يقبل رسائل جديدة)؟ */
export function isOrderChatActive(status: string): boolean {
  return ORDER_CHAT_CLOSED_STATUSES.indexOf(status) === -1;
}

/** هل يحتوي النص رقم تليفون مصري؟ تُزال المسافات والشرطات والنقاط
 *  أولًا حتى لا يمرّ الرقم مكتوبًا «0100 123 4567» أو «0100-123-4567».
 *  النمط: 01 ثم 0/1/2/5 ثم 8 أرقام (11 رقمًا بالمجموع). */
/** تطبيع قبل الفحص (P1-7 + 2026-12-24): كل أرقام Unicode من فئة
 *  Nd -> لاتينية ASCII — لا العربية/الفارسية/العريضة فقط؛ الرياضي
 *  العريض (𝟎-𝟗) والديفاناغاري (०-९) وكل نظام عشري آخر يطوى بنفس
 *  القاعدة: كتل Nd أنظمة عشرية متتالية (0..9)، فقيمة الخانة هي
 *  بُعدها عن صفر كتلتها (أول خانة Nd متصلة قبلها في فضاء
 *  اليونيكود) modulo 10 — الكتل المتجاورة (رياضي بخمسة أشكال =
 *  50 خانة متصلة) تنقسم بنفس الحساب. وحذف المحارف الصفرية
 *  وعلامات الاتجاه التي تُدس بين الخانات.
 *  حدّ مقصود: حرف واحد ملتصق بين مجموعتين («0100x1234567»)
 *  يبقى مارًّا — كسر الرقم بحرف يجعله غير مؤكد كتليفون، وطيّ
 *  الحروف كان سيصنع إيجابًا كاذبًا من نص عادي فيه أرقام وحروف. */
const ND_RE = /\p{Nd}/u;
const ndFoldCache = new Map<string, string>();
function foldNdDigit(ch: string): string {
  const hit = ndFoldCache.get(ch);
  if (hit !== undefined) return hit;
  let cp = ch.codePointAt(0) ?? 0;
  const start = cp;
  while (cp > 0 && ND_RE.test(String.fromCodePoint(cp - 1))) cp--;
  const folded = String((start - cp) % 10);
  ndFoldCache.set(ch, folded);
  return folded;
}
export function normalizeChatDigits(text: string): string {
  return String(text)
    .replace(/\p{Nd}/gu, (d) => foldNdDigit(d))
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, '');
}
const DIGIT_WORDS = new Set([
  'صفر',
  'واحد',
  'اتنين',
  'اثنين',
  'تلاته',
  'ثلاثه',
  'اربعه',
  'أربعه',
  'خمسه',
  'سته',
  'سبعه',
  'تمانيه',
  'ثمانيه',
  'تسعه',
  'zero',
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
]);
/** رقم مكتوب كلمات («صفر واحد صفر…») — 8 كلمات أرقام متتالية فأكثر. */
export function containsSpelledNumber(text: string): boolean {
  const toks = normalizeChatDigits(text)
    .toLowerCase()
    .replace(/[ً-ٰٟ]/g, '')
    .split(/[^\p{L}]+/u)
    .filter(Boolean)
    .map((t) => t.replace(/ة/g, 'ه').replace(/[إأآ]/g, 'ا'));
  let run = 0;
  for (const t of toks) {
    run = DIGIT_WORDS.has(t) ? run + 1 : 0;
    if (run >= 8) return true;
  }
  return false;
}
export function containsPhoneNumber(text: string): boolean {
  const squashed = normalizeChatDigits(text).replace(/[\s\-().+]/g, '');
  // موبايل مصري، ودولي يبدأ 20، وأي سلسلة 10-15 رقمًا متصلة.
  if (/(?:01[0125]\d{8}|20\d{10}|\d{10,15})/.test(squashed)) return true;
  return containsSpelledNumber(text);
}
/** روابط/معرّفات تواصل خارجي (واتساب/تليجرام/روابط) ممنوعة أيضًا. */
export function containsExternalContact(text: string): boolean {
  const t = normalizeChatDigits(text).toLowerCase();
  return /(https?:\/\/|www\.|wa\.me|whatsapp|t\.me|telegram|facebook\.com|instagram\.com|@\w{3,})/.test(
    t,
  );
}

/** تحقق نص الرسالة: نص غير فارغ بعد القص، حتى 500 حرف، بلا أرقام
 *  تليفونات. ترجع النص المقصوص أو سبب الرفض بالعربية. */
export function validateChatBody(
  body: unknown,
): { ok: true; text: string } | { ok: false; error: string } {
  if (typeof body !== 'string') return { ok: false, error: 'نص الرسالة مطلوب' };
  const text = body.trim();
  if (!text) return { ok: false, error: 'نص الرسالة فارغ' };
  if (text.length > ORDER_CHAT_MAX_BODY_LEN) {
    return {
      ok: false,
      error: `الرسالة طويلة — الحد الأقصى ${ORDER_CHAT_MAX_BODY_LEN} حرف`,
    };
  }
  if (containsPhoneNumber(text) || containsExternalContact(text)) {
    return {
      ok: false,
      error:
        'لا تُرسل أرقام تليفونات أو روابط تواصل في الشات — استخدم المحادثة هنا للتواصل',
    };
  }
  return { ok: true, text };
}

export type OrderChatRole = 'customer' | 'courier' | 'owner';

/** مدخل فحص الصلاحية: صاحب الطلب + المندوب المكلَّف (userId من سجل
 *  المندوب، لا id سجل المندوب نفسه) + هوية القارئ ودوره. */
export interface ChatAccessInput {
  orderUserId: string;
  assignedCourierUserId: string | null;
  userId: string;
  userRole: string;
}

export type ChatAccess =
  { allowed: true; role: OrderChatRole } | { allowed: false };

/** من يحق له فتح محادثة هذا الطلب؟ عميل الطلب، والمندوب المكلَّف به،
 *  والمالك (قراءة للمتابعة/الدعم). التاجر — حتى صاحب نشاط الطلب —
 *  ممنوع: الشات بين العميل والمندوب فقط، والتاجر ليس طرفًا فيه. */
export function resolveChatAccess(input: ChatAccessInput): ChatAccess {
  if (input.userId === input.orderUserId)
    return { allowed: true, role: 'customer' };
  if (
    input.assignedCourierUserId &&
    input.userId === input.assignedCourierUserId
  ) {
    return { allowed: true, role: 'courier' };
  }
  if (input.userRole === 'admin') return { allowed: true, role: 'owner' };
  return { allowed: false };
}
