// Global exception filter (fix round 8, D5): logs every 5xx with
// method + URL + stack so intermittent 500s can be traced in the
// Railway logs.
//
// R4-D502 (full-table arabisation): rejection messages are Arabic
// at the source across backend/src. This filter is the central
// safety net for anything that still reaches it in English —
// framework defaults (unknown route «Cannot GET /…», empty
// NotFoundException «Not Found», body-parser errors) and any
// future English throw — so a <500 response ALWAYS reaches the
// user in Arabic, and a 5xx never leaks env-var names or internal
// detail. Status codes and code fields are passed through
// unchanged. R4-D502 (review note): a 5xx body's free-text `error`
// (reset's raw DB reason) and any exception body's `errors[]`
// strings are arabised too — code-like `error` values
// (DUPLICATE_RECEIPT_NUMBER, standard 'Bad Request') stay exact,
// and <500 `error` is untouched. Diagnostic reports returned with
// 200 (daily-job/stale/recurring/push/reset seed) arabise their
// errors[]/error at the source via arabicDiagnosticError; the raw
// detail stays in the server log/audit only.
import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  HttpException,
} from '@nestjs/common';
import { logSafePath, redactLogString } from './observability';
import { assessTranslationQuality, translateArToEn } from './content-i18n';
import { fieldLabelEn } from './validation-ar';
/** P2 جولة الطفرات 2 (2026-12-21): الرسائل العامة المتكررة لها
 *  ترجمة إنجليزية بشرية ثابتة — قبل كده messageEn كانت فاضية أو
 *  ترجمة قاموسية رديئة («Al-Msar Wanted Not Found» /
 *  «Occurred Error Internal in Server»). */
const ERROR_MESSAGE_EN: Record<string, string> = {
  'المطلوب غير موجود': 'The requested item was not found',
  'اكتب سعرًا صحيحًا أكبر من صفر':
    'Enter a valid price greater than zero',
  'المسار المطلوب غير موجود': 'The requested route was not found',
  'حدث خطأ داخلي في الخادم — حاول مرة أخرى':
    'An internal server error occurred — please try again',
  'حدث خطأ — حاول مرة أخرى': 'An error occurred — please try again',
  'لازم تسجّل دخولك الأول': 'You need to sign in first',
  'ماعندكش صلاحية تنفيذ هذا الإجراء':
    'You do not have permission to perform this action',
  'الطلب غير صحيح — راجع البيانات وحاول مرة أخرى':
    'Invalid request — check the data and try again',
  'في تعارض مع الحالة الحالية — حدّث الصفحة وحاول مرة أخرى':
    'This conflicts with the current state — refresh and try again',
  'طلبات كثيرة جدًا — انتظر وحاول مرة أخرى':
    'Too many requests — wait and try again',
  'الملف أو البيانات كبيرة أوي': 'The file or data is too large',
  'نوع الملف غير مدعوم': 'Unsupported file type',
  'البيانات غير قابلة للمعالجة — راجعها وحاول مرة أخرى':
    'The data could not be processed — check it and try again',
  'الخدمة غير متاحة دلوقتي — حاول مرة أخرى بعد لحظات':
    'The service is unavailable right now — try again in a few moments',
  'الخدمة مشغولة دلوقتي — حاول مرة أخرى بعد لحظات':
    'The service is busy right now — try again in a few moments',
  'قاعدة البيانات مش متاحة دلوقتي — حاول مرة أخرى بعد لحظات':
    'The database is unavailable right now — try again in a few moments',
  'انتهت مهلة الطلب — حاول مرة أخرى':
    'The request timed out — please try again',
  'الطريقة دي غير مسموحة هنا': 'This method is not allowed here',
  'المطلوب لم يعد متاحًا': 'The requested item is no longer available',
  'قيمة رقمية أكبر من المسموح — راجع البيانات وحاول مرة أخرى':
    'A numeric value is larger than allowed — check the data and try again',
  'قيمة أطول من المسموح — راجع البيانات وحاول مرة أخرى':
    'A value is longer than allowed — check the data and try again',
  'في بيانات مطلوبة ناقصة — راجع البيانات وحاول مرة أخرى':
    'Required data is missing — check the data and try again',
  'رقم الموبايل أو كلمة المرور غير صحيحة':
    'The mobile number or password is incorrect',
  'الاسم الكامل يجب أن يتكوّن من أربعة مقاطع':
    'The full name must consist of four parts',
  // Mutations run4: human EN for dynamic messages hit live this run
  // (were empty messageEn).
  'كلمة المرور دي شائعة وسهلة التخمين — اختر كلمة مختلفة مش معروفة':
    'This password is common and easy to guess — choose a different, uncommon one',
  'مينفعش حذف استرداد معتمد أو مسوّى — ده سجل مال وسقفه بيتحسب منه':
    'An approved or settled refund cannot be deleted — it is a money record its cap is computed from',
  'صورة الإثبات مش بتفتح — ارفعها تاني أو اكتب رقم التحويل':
    'The proof photo does not open — upload it again or enter the transfer number',
  'التاجر لسه مأرفقش إثبات تحويل — الاعتراض بعد إرفاق الإثبات بس':
    'The vendor has not attached transfer proof yet — you can dispute only after proof is attached',
  'النشاط ده مش بيوفّر طريقة الدفع دي — اختر طريقة تانية':
    'This business does not offer that payment method — choose another one',
  'السبب إجباري عند إلغاء طلب متأخر — اكتب ليه الطلب اتلغى':
    'A reason is required when cancelling a stale order — write why it was cancelled',
  'صورة الروشتة لازم تكون صورة JPEG أو PNG أو WebP صحيحة':
    'The prescription image must be a valid JPEG, PNG or WebP image',
  'لم يُسند مسؤول توصيل للطلب بعد — يظهر الشات فور الإسناد':
    'No courier has been assigned to this order yet — chat appears as soon as one is assigned',
  'قائمة الشرائح فاضية — ده هيخلي اشتراك كل نشاط جديد مجاني. لو قصدك كده ابعت confirmEmpty: true':
    'The tier list is empty — that would make every new business subscription free. Send confirmEmpty: true if that is intended',
  'الرقم السري اللي عملته وقت التسجيل مش مطابق — سجّل من جديد بنفس الإيميل واعمل رقم سري جديد، وبعدين أدخل الكود اللي هيوصلك':
    'The password set at registration does not match — register again with the same email, set a new password, then enter the code you receive',
  'مفيش ظرف طارئ مفتوح على الحجز ده':
    'There is no open emergency on this booking',
  'الحجز ده مش كاش — الباقي الأونلاين بيتأكد بالإيصال (confirm-receipt)':
    'This booking is not cash — the online balance is confirmed by receipt (confirm-receipt)',
  'مفيش عمولة مفتوحة على النشاط ده عشان تتمدد مهلتها':
    'There is no open commission on this business to extend',
  'النسخ الاحتياطي مش مفعّل لسه — التفعيل بعد فحص الأمان':
    'Backups are not enabled yet — activation follows the security review',
  'بيانات البوابة ناقصة أو شكلها مش مظبوط — راجع الخانات المطلوبة للبوابة المختارة':
    'Gateway credentials are incomplete or malformed — check the fields required for the selected gateway',
  'اكتب البديل واحفظه الأول، وبعدها اختبره':
    'Enter and save the alternative first, then test it',
  'الصق بيانات البوابة واحفظها الأول، وبعدها اختبر الاتصال':
    'Paste and save the gateway credentials first, then test the connection',
  'التسوية غير موجودة': 'The settlement was not found',
  'لا يوجد طلب نقل رقم مفتوح': 'There is no open phone-number claim',
  'كود التوصيل مش مقفول أصلًا': 'The delivery code is not locked',
  'الطلب ده مش بتاعك': 'This order is not yours',
  'النشاط ده مش بتاعك': 'This activity is not yours',
  // e2e-clusters C/D: grant refusals carry human messageEn
  // (was empty — English UI showed blank refusal reason).
  'منح أو تعديل أو سحب صلاحيات الموظفين لصاحب النشاط بس — الموظف ما يمنحش ولا يعدّل صلاحيات حد مهما كانت صلاحياته':
    "Granting, editing or revoking employee permissions is for the activity owner only — an employee cannot grant or edit anyone's permissions, whatever their own permissions are",
  'منح أو تعديل أو سحب الصلاحيات لمالك المنصة بس — الموظف ما يمنحش ولا يعدّل صلاحيات حد مهما كانت صلاحياته':
    "Granting, editing or revoking permissions is for the platform owner only — an employee cannot grant or edit anyone's permissions, whatever their own permissions are",
  'كود التسليم مقفل بعد محاولات خاطئة — تواصل مع إدارة المنصة':
    'The delivery code is locked after wrong attempts — contact platform administration',
  'الحجوزات دفع مقدّم بس — اختر طريقة دفع مباشرة':
    'Bookings are prepaid only — choose a direct payment method',
  'الإشعارات الفورية مش مهيأة على الخادم لسه — كلّم إدارة المنصة':
    'Push notifications are not configured on the server yet — contact the platform administration',
};

/** P2-7: رسالة خطأ ديناميكية ناقصة الجودة لا تُعرض نقلًا
 *  صوتيًا كإنجليزية؛ messageEn فاضية والعميل يعرض الأصل
 *  العربي مع لافتته. الرسائل العامة الثابتة أعلاه مستثناة
 *  بترجمة بشرية. */
export function errorMessageEn(m: string): string {
  const t = m.trim();
  // Multi-part validation (««purpose» مطلوب | «referenceId» مطلوب»):
  // translate each part; only if every part has human EN (mut4).
  if (t.includes(' | ')) {
    const parts = t.split(' | ').map((part) => errorMessageEn(part));
    if (parts.every((part) => part)) return parts.join(' | ');
  }
  const exact = ERROR_MESSAGE_EN[t];
  if (exact) return exact;
  // Dynamic suffixes («… (الصلاحية المطلوبة: admin.users)») keep the
  // human EN head + the suffix detail — i18n8 P2-6: the Arabic
  // suffix detail is never silently dropped; it is translated
  // when quality-complete, otherwise carried as original + label.
  for (const [ar, en] of Object.entries(ERROR_MESSAGE_EN)) {
    if (t.startsWith(ar) && t.length > ar.length) {
      const suffix = t
        .slice(ar.length)
        .trim()
        .replace(/^[\s(（]+|[\s)）]+$/g, '');
      if (!suffix) return en;
      if (!/[\u0600-\u06FF]/.test(suffix)) return `${en} (${suffix})`;
      const perm = suffix.match(/^الصلاحية المطلوبة:\s*(.+)$/);
      if (perm) return `${en} (required permission: ${perm[1].trim()})`;
      if (assessTranslationQuality(suffix, 'en').complete) {
        const tr = translateArToEn(suffix);
        if (tr && !/[\u0600-\u06FF]/.test(tr)) return `${en} (${tr})`;
      }
      return `${en} (Original in Arabic: ${suffix})`;
    }
  }
  // Validation templates (««التقييم» مطلوب») — human EN frame with
  // the field label itself translated (i18n8 P2-6); an unknown
  // Arabic label returns '' so the client shows the original
  // message + «(Original in Arabic)», never a half-translated frame.
  const label = (ar: string): string | null =>
    /[\u0600-\u06FF]/.test(ar) ? fieldLabelEn(ar) : ar;
  const templates: Array<[RegExp, (l: string, n?: string) => string]> = [
    [/^«([^»]+)» مطلوب$/, (l) => `«${l}» is required`],
    [
      /^«([^»]+)» قصير جدًا — الحد الأدنى ([\d.]+) أحرف$/,
      (l, n) => `«${l}» is too short — minimum ${n} characters`,
    ],
    [/^«([^»]+)» قصير جدًا$/, (l) => `«${l}» is too short`],
    [
      /^«([^»]+)» طويل جدًا — الحد الأقصى ([\d.]+) حرفًا$/,
      (l, n) => `«${l}» is too long — maximum ${n} characters`,
    ],
    [/^«([^»]+)» طويل جدًا$/, (l) => `«${l}» is too long`],
    [/^«([^»]+)» يجب أن يكون نصًا$/, (l) => `«${l}» must be text`],
    [/^«([^»]+)» يجب أن يكون رقمًا$/, (l) => `«${l}» must be a number`],
    [
      /^«([^»]+)» يجب أن يكون صح أو خطأ$/,
      (l) => `«${l}» must be true or false`,
    ],
    [/^قيمة «([^»]+)» غير صحيحة$/, (l) => `The value of «${l}» is invalid`],
    [/^«([^»]+)» يجب أن يكون قائمة$/, (l) => `«${l}» must be a list`],
    [
      /^«([^»]+)» يجب أن يكون بيانات صحيحة$/,
      (l) => `«${l}» must be valid data`,
    ],
    [/^«([^»]+)» غير صحيح$/, (l) => `«${l}» is invalid`],
    [
      /^«([^»]+)» يجب أن يكون تاريخًا صحيحًا$/,
      (l) => `«${l}» must be a valid date`,
    ],
    [
      /^«([^»]+)» يجب أن يكون رابطًا صحيحًا$/,
      (l) => `«${l}» must be a valid link`,
    ],
    [
      /^«([^»]+)» يجب أن يكون ([-\d.]+) أو أكثر$/,
      (l, n) => `«${l}» must be ${n} or more`,
    ],
    [
      /^«([^»]+)» يجب أن يكون ([-\d.]+) أو أقل$/,
      (l, n) => `«${l}» must be ${n} or less`,
    ],
    [/^قيمة «([^»]+)» صغيرة جدًا$/, (l) => `The value of «${l}» is too small`],
    [/^قيمة «([^»]+)» كبيرة جدًا$/, (l) => `The value of «${l}» is too large`],
    [
      /^«([^»]+)» يجب أن يحتوي على عنصر واحد على الأقل$/,
      (l) => `«${l}» must contain at least one item`,
    ],
    [
      /^«([^»]+)» فيه عناصر أكثر من المسموح — الحد الأقصى ([\d.]+) عنصر$/,
      (l, n) => `«${l}» has more items than allowed — maximum ${n} items`,
    ],
    [
      /^«([^»]+)» فيه عناصر أكثر من المسموح$/,
      (l) => `«${l}» has more items than allowed`,
    ],
    [/^صيغة «([^»]+)» غير صحيحة$/, (l) => `The format of «${l}» is invalid`],
    [
      /^«([^»]+)» يجب أن يكون أكبر من صفر$/,
      (l) => `«${l}» must be greater than zero`,
    ],
    [
      /^«([^»]+)» كبير أوي — الحد الأقصى ([\d.]+) جنيه، راجع الرقم$/,
      (l, n) => `«${l}» is too large — maximum ${n} EGP, check the number`,
    ],
    [
      /^«([^»]+)» كبير أوي — الحد الأقصى ([\d.]+)، راجع الرقم$/,
      (l, n) => `«${l}» is too large — maximum ${n}, check the number`,
    ],
    [
      /^«([^»]+)» غير صحيح — اكتب تاريخًا حقيقيًا بصيغة YYYY-MM-DD$/,
      (l) => `«${l}» is invalid — enter a real date as YYYY-MM-DD`,
    ],
    [/^خانة «([^»]+)» مطلوبة$/, (l) => `The «${l}» field is required`],
  ];
  for (const [re, frame] of templates) {
    const m = t.match(re);
    if (m) {
      const l = label(m[1]);
      return l ? frame(l, m[2]) : '';
    }
  }
  if (t === 'البريد الإلكتروني غير صحيح') return 'The email is invalid';
  if (t === 'رقم الهاتف غير صحيح') return 'The phone number is invalid';
  return assessTranslationQuality(m, 'en').complete ? translateArToEn(m) : '';
}

/** Minimal structural req/res shapes (quality batch 12): the
 *  filter only reads request identity/method/path and writes
 *  status/json/Retry-After — no `any` at the boundary. */
interface FilterRequest {
  requestId?: string;
  traceContext?: { traceId?: string };
  method?: string;
  path?: string;
  url?: string;
}
interface FilterResponse {
  setHeader?: (name: string, value: string) => void;
  status: (code: number) => { json: (body: unknown) => void };
}

const ARABIC = /[؀-ۿ]/;
const LATIN = /[A-Za-z]/;

const FRAMEWORK_MESSAGES: Record<string, string> = {
  'Not Found': 'المطلوب غير موجود',
  Unauthorized: 'لازم تسجّل دخولك الأول',
  Forbidden: 'ماعندكش صلاحية تنفيذ هذا الإجراء',
  'Bad Request': 'الطلب غير صحيح — راجع البيانات وحاول مرة أخرى',
  Conflict: 'في تعارض مع الحالة الحالية — حدّث الصفحة وحاول مرة أخرى',
  'Too Many Requests': 'طلبات كثيرة جدًا — انتظر وحاول مرة أخرى',
  'Payload Too Large': 'الملف أو البيانات كبيرة أوي',
  'Unsupported Media Type': 'نوع الملف غير مدعوم',
  'Unprocessable Entity': 'البيانات غير قابلة للمعالجة — راجعها وحاول مرة أخرى',
  'Internal server error': 'حدث خطأ داخلي في الخادم — حاول مرة أخرى',
  'Service Unavailable': 'الخدمة غير متاحة دلوقتي — حاول مرة أخرى بعد لحظات',
  'Bad Gateway': 'حدث خطأ داخلي في الخادم — حاول مرة أخرى',
  'Gateway Timeout': 'انتهت مهلة الطلب — حاول مرة أخرى',
  'Request Timeout': 'انتهت مهلة الطلب — حاول مرة أخرى',
  'Method Not Allowed': 'الطريقة دي غير مسموحة هنا',
  Gone: 'المطلوب لم يعد متاحًا',
};

function genericArabic(status: number): string {
  if (status === 400) return 'الطلب غير صحيح — راجع البيانات وحاول مرة أخرى';
  if (status === 401) return 'لازم تسجّل دخولك الأول';
  if (status === 403) return 'ماعندكش صلاحية تنفيذ هذا الإجراء';
  if (status === 404) return 'المطلوب غير موجود';
  if (status === 409)
    return 'في تعارض مع الحالة الحالية — حدّث الصفحة وحاول مرة أخرى';
  if (status === 413) return 'الملف أو البيانات كبيرة أوي';
  if (status === 429) return 'طلبات كثيرة جدًا — انتظر وحاول مرة أخرى';
  if (status >= 500) return 'حدث خطأ داخلي في الخادم — حاول مرة أخرى';
  return 'حدث خطأ — حاول مرة أخرى';
}

/** Arabic user message for any error body leaving the server.
 *  Already-Arabic messages pass through untouched (source
 *  arabisation is the contract; this only catches English). */
export function arabicUserMessage(status: number, message: unknown): unknown {
  if (Array.isArray(message)) {
    return message.map((m) => arabicUserMessage(status, m));
  }
  if (typeof message !== 'string' || !message) return message;
  if (ARABIC.test(message) || !LATIN.test(message)) return message;
  if (/^Cannot (GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) /.test(message)) {
    return 'المسار المطلوب غير موجود';
  }
  return FRAMEWORK_MESSAGES[message] ?? genericArabic(status);
}

/** R4-D502 — Arabic diagnostic line for owner-facing 200 reports
 *  (errors[]/error/seedError): names what failed, never the raw
 *  English/internal exception text. Callers log the raw error
 *  server-side before using this. */
export function arabicDiagnosticError(contextAr: string): string {
  return `${contextAr} — حصل خطأ داخلي أثناء التنفيذ، والتفاصيل مسجلة في سجل الخادم`;
}

/** ULTIMATE-PERF (2026-12-12, measured local): at concurrency 1000
 *  the pg pool (max 10, connectionTimeoutMillis 5000) queued
 *  checkouts past 5s and every queued request surfaced as a 500
 *  «timeout exceeded when trying to connect» (173/1000 on
 *  GET /products). That is overload, not a bug: answer 503 +
 *  Retry-After so clients/proxies back off instead of treating it
 *  as a server fault. Narrow match on the pg-pool message only. */
export function isPoolCheckoutTimeout(exception: unknown): boolean {
  return (
    exception instanceof Error &&
    exception.message.includes('timeout exceeded when trying to connect')
  );
}

/** Audit-arch2: client-caused Postgres errors must not surface as
 *  500. A malformed uuid in ANY path/body/query id that reaches a
 *  uuid column throws 22P02 — services guard the ids they know
 *  about (R55/W20-B2 scattered UUID_RE checks), but ~199 @Param('id')
 *  routes plus body ids meant any missed one was a 500 + stack log
 *  instead of the contract's 404 (fix-f32-api-contract: bad UUIDs
 *  are 404, never 500). Same class: numeric overflow (22003, e.g.
 *  a price past decimal(10,2)), string-too-long (22001), not-null
 *  (23502) and check (23514) are the caller's data -> 400; unique
 *  (23505) / FK (23503) violations that no service mapped are a
 *  state conflict -> 409. Genuine DB failures (connection, syntax,
 *  undefined table/column) stay 500. The raw PG detail/constraint
 *  text never leaves the server. */
const PG_CLIENT_ERRORS: Record<string, { status: number; messageAr: string }> =
  {
    '22P02': { status: 404, messageAr: 'المطلوب غير موجود' },
    '22003': {
      status: 400,
      messageAr: 'قيمة رقمية أكبر من المسموح — راجع البيانات وحاول مرة أخرى',
    },
    '22001': {
      status: 400,
      messageAr: 'قيمة أطول من المسموح — راجع البيانات وحاول مرة أخرى',
    },
    '23502': {
      status: 400,
      messageAr: 'في بيانات مطلوبة ناقصة — راجع البيانات وحاول مرة أخرى',
    },
    '23514': {
      status: 400,
      messageAr: 'الطلب غير صحيح — راجع البيانات وحاول مرة أخرى',
    },
    '23505': {
      status: 409,
      messageAr: 'في تعارض مع الحالة الحالية — حدّث الصفحة وحاول مرة أخرى',
    },
    '23503': {
      status: 409,
      messageAr: 'في تعارض مع الحالة الحالية — حدّث الصفحة وحاول مرة أخرى',
    },
  };

/** Audit-resilience (Team O): a DB outage is 503, not 500. Only the
 *  pool-checkout timeout was classified before, so DB-down requests
 *  (refused/reset/DNS, pooler session cap, server starting/stopping,
 *  too-many-connections) surfaced as generic 500 «internal error» —
 *  clients and monitors could not tell an outage from a bug and got
 *  no Retry-After. Narrow: connection-class codes/messages only;
 *  client-caused PG errors above keep their 4xx mapping, and genuine
 *  query/syntax failures stay 500. */
const DB_UNAVAILABLE_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  '08000',
  '08001',
  '08003',
  '08004',
  '08006',
  '08007',
  '57P01',
  '57P02',
  '57P03',
  '53300',
]);
const DB_UNAVAILABLE_MESSAGES = [
  'Connection terminated',
  'connection terminated',
  'terminating connection due to administrator command',
  'the database system is starting up',
  'the database system is shutting down',
  'EMAXCONNSESSION',
  'max client connections reached',
  'remaining connection slots are reserved',
  'sorry, too many clients already',
];
export function isDbUnavailable(exception: unknown): boolean {
  if (exception instanceof HttpException) return false;
  const seen = new Set<unknown>();
  const visit = (e: unknown): boolean => {
    if (!e || typeof e !== 'object' || seen.has(e)) return false;
    seen.add(e);
    const o = e as {
      code?: unknown;
      message?: unknown;
      driverError?: unknown;
      errors?: unknown;
    };
    if (typeof o.code === 'string' && DB_UNAVAILABLE_CODES.has(o.code))
      return true;
    if (
      typeof o.message === 'string' &&
      DB_UNAVAILABLE_MESSAGES.some((m) => (o.message as string).includes(m))
    )
      return true;
    if (visit(o.driverError)) return true;
    // Node happy-eyeballs connect failures arrive as AggregateError.
    if (Array.isArray(o.errors)) return o.errors.some(visit);
    return false;
  };
  return visit(exception);
}

export function pgClientError(
  exception: unknown,
): { status: number; messageAr: string } | null {
  if (exception instanceof HttpException) return null;
  const e = exception as {
    code?: unknown;
    driverError?: { code?: unknown };
  } | null;
  const code =
    typeof e?.driverError?.code === 'string'
      ? e.driverError.code
      : typeof e?.code === 'string'
        ? e.code
        : null;
  return code ? (PG_CLIENT_ERRORS[code] ?? null) : null;
}

@Catch()
export class LoggingExceptionFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<FilterResponse>();
    const req = ctx.getRequest<FilterRequest>();
    const poolTimeout =
      !(exception instanceof HttpException) && isPoolCheckoutTimeout(exception);
    const dbDown = !poolTimeout && isDbUnavailable(exception);
    const pg = poolTimeout || dbDown ? null : pgClientError(exception);
    const status =
      exception instanceof HttpException
        ? exception.getStatus()
        : poolTimeout || dbDown
          ? 503
          : (pg?.status ?? 500);
    // D-2: an SSE capacity shed is deliberate load-shedding, not a
    // fault — RealtimeService already aggregate-logs it (throttled,
    // counts only). Stack-logging every shed here would turn a
    // reconnect storm into a log flood.
    const rawBody: unknown =
      exception instanceof HttpException ? exception.getResponse() : null;
    const sseShed =
      status === 503 &&
      !!rawBody &&
      typeof rawBody === 'object' &&
      (rawBody as Record<string, unknown>).code === 'sse-capacity';
    // P2 جولة الطفرات 2: 503 مقصودة (مثل push بلا VAPID) ليست
    // عطل خادم — تُسجل [http-503] بلا stack حتى لا تلوث مراقبة
    // الـ500. الـ500 الحقيقية وحدها [http-500] مع stack.
    if (status === 503 && !sseShed) {
      console.warn(
        '[http-503]',
        redactLogString(
          JSON.stringify({
            requestId: req.requestId ?? null,
            method: req.method,
            path: logSafePath(req.path ?? req.url ?? ''),
            status,
          }),
          2000,
        ),
      );
    }
    if (status >= 500 && status !== 503 && !sseShed) {
      // Ultimate-infra: structured prefix ties the line to the
      // X-Request-Id the client saw; path only (query may carry
      // codes/tokens). Stack follows for diagnosis.
      console.error(
        '[http-500]',
        redactLogString(
          JSON.stringify({
            requestId: req.requestId ?? null,
            ...(req.traceContext ? { traceId: req.traceContext.traceId } : {}),
            method: req.method,
            path: logSafePath(req.path ?? req.url ?? ''),
            status,
          }),
          2000,
        ),
        // Phase6 Team D: stacks/messages routinely embed connection
        // strings, bearer tokens and user emails/phones — redact
        // before the log sink (was logged raw).
        redactLogString(
          exception instanceof Error
            ? (exception.stack ?? exception.message)
            : String(exception),
          4000,
        ),
      );
    }
    if (poolTimeout) res.setHeader?.('Retry-After', '2');
    if (dbDown) res.setHeader?.('Retry-After', '5');
    if (sseShed) {
      // Controller sets it too; re-assert from the body so the
      // header survives any SSE/passthrough header handling.
      const retry = (rawBody as Record<string, unknown>).retryAfterSeconds;
      if (typeof retry === 'number' && Number.isFinite(retry) && retry > 0) {
        res.setHeader?.('Retry-After', String(Math.ceil(retry)));
      }
    }
    const body: unknown =
      exception instanceof HttpException
        ? exception.getResponse()
        : poolTimeout
          ? {
              statusCode: 503,
              message: 'الخدمة مشغولة دلوقتي — حاول مرة أخرى بعد لحظات',
            }
          : dbDown
            ? {
                statusCode: 503,
                message:
                  'قاعدة البيانات مش متاحة دلوقتي — حاول مرة أخرى بعد لحظات',
              }
            : pg
              ? { statusCode: pg.status, message: pg.messageAr }
              : {
                  statusCode: 500,
                  message: 'حدث خطأ داخلي في الخادم — حاول مرة أخرى',
                };
    if (typeof body === 'object' && body !== null) {
      const out: Record<string, unknown> = {
        ...(body as Record<string, unknown>),
      };
      if ('message' in out)
        out.message = arabicUserMessage(status, out.message);
      // EN residue 2026-12-15: additive English twin of the final
      // Arabic user message; Arabic `message` contract unchanged,
      // EN-screen clients pick messageEn. Arrays map elementwise.
      if ('message' in out && !('messageEn' in out)) {
        out.messageEn = Array.isArray(out.message)
          ? (out.message as unknown[]).map((m) =>
              typeof m === 'string' ? errorMessageEn(m) : m,
            )
          : typeof out.message === 'string'
            ? errorMessageEn(out.message)
            : out.message;
      }
      // R4-D502: 5xx free-text `error` (e.g. reset's raw reason)
      // must not leak English/internal detail; code-like values
      // and <500 bodies keep their exact contract.
      if (
        status >= 500 &&
        typeof out.error === 'string' &&
        !/^[A-Z][A-Z0-9_]*$/.test(out.error)
      ) {
        out.error = arabicUserMessage(status, out.error);
      }
      // API governance (2026-12-12): additive only — echo the
      // X-Request-Id (observability middleware) inside the error body
      // so a user-reported error can be tied to the [http-500] log
      // line without header access. Existing fields are untouched;
      // clients ignoring unknown fields see no change.
      if (req.requestId && !('requestId' in out)) out.requestId = req.requestId;
      if (Array.isArray(out.errors)) {
        out.errors = (out.errors as unknown[]).map((e) =>
          typeof e === 'string' ? arabicUserMessage(status, e) : e,
        );
        if (!('errorsEn' in out)) {
          out.errorsEn = (out.errors as unknown[]).map((e) =>
            typeof e === 'string' ? errorMessageEn(e) : e,
          );
        }
      }
      res.status(status).json(out);
    } else {
      const arMsg = arabicUserMessage(status, body);
      res.status(status).json({
        statusCode: status,
        message: arMsg,
        messageEn: typeof arMsg === 'string' ? errorMessageEn(arMsg) : arMsg,
        ...(req.requestId ? { requestId: req.requestId } : {}),
      });
    }
  }
}
