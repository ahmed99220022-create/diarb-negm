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

/** حالة الطلب التي ينتهي عندها الشات إلى القراءة فقط. */
export const ORDER_CHAT_CLOSED_STATUSES: string[] = ['delivered', 'cancelled'];

/** هل الطلب ما زال نشطًا (يقبل رسائل جديدة)؟ */
export function isOrderChatActive(status: string): boolean {
  return ORDER_CHAT_CLOSED_STATUSES.indexOf(status) === -1;
}

/** هل يحتوي النص رقم تليفون مصري؟ تُزال المسافات والشرطات والنقاط
 *  أولًا حتى لا يمرّ الرقم مكتوبًا «0100 123 4567» أو «0100-123-4567».
 *  النمط: 01 ثم 0/1/2/5 ثم 8 أرقام (11 رقمًا بالمجموع). */
export function containsPhoneNumber(text: string): boolean {
  const squashed = String(text).replace(/[\s\-().]/g, '');
  return /01[0125]\d{8}/.test(squashed);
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
  if (containsPhoneNumber(text)) {
    return {
      ok: false,
      error: 'لا تُرسل أرقام تليفونات في الشات — استخدم المحادثة هنا للتواصل',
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
