// تنبيهات واتساب — دوال نقية بلا شبكة وبلا قاعدة بيانات (Ahmed 2026-12-08
// 22:33): زرّا «تفعيل» و«عدم تفعيل» في لوحة المالك، والافتراضي غير مفعّل.
// القناة ترسل رسايل معاملات (Utility) فقط — طلب/توصيل/دفع/استرداد —
// ومفيش أي رسالة تسويقية أبدًا. التفعيل نفسه بضغطة واحدة: كل الربط
// مجهز مسبقًا في الكود/الإعدادات (الرقم من إعدادات المالك، القوالب،
// الـ webhook) والضغطة تفتح صفحة التفعيل (Meta) جاهزة على التأكيد بس.

/** مفتاح AppConfig الذي يحفظ إعدادات واتساب (بلا جدول جديد). */
export const WHATSAPP_SETTINGS_KEY = 'whatsapp';
/** رقم الواتساب الافتراضي — نفس رقم دعم المنصة الظاهر في الواجهة. */
export const WHATSAPP_DEFAULT_SENDER = '01091463109';
/** نسخة Graph API المستخدمة في الإرسال. */
export const WHATSAPP_GRAPH_VERSION = 'v21.0';
export const WHATSAPP_GRAPH_BASE = 'https://graph.facebook.com';
/** مهلة إرسال واتساب (مللي ثانية) — الإرسال best-effort ولا يوقف أي انتقال. */
export const WHATSAPP_SEND_TIMEOUT_MS = 5000;
/** رابط الباكند الحيّ — احتياطي لما لا يوجد PUBLIC_BACKEND_URL. */
export const WHATSAPP_FALLBACK_BACKEND_URL =
  'https://diarb-negm-production.up.railway.app';
/** صفحة إدارة واتساب في Meta — تُفتح لما لا يوجد APP_ID للـ Embedded Signup. */
export const WHATSAPP_MANAGER_URL = 'https://business.facebook.com/wa/manage';

/** قالب واتساب معتمد (Utility) — الاسم والنص كما يُرسلان إلى Meta. */
export interface WhatsappTemplate {
  /** اسم القالب كما يُسجَّل في WhatsApp Manager. */
  name: string;
  language: string;
  category: 'UTILITY';
  /** نص القالب — {{n}} مواضع المتغيرات. */
  body: string;
  /** أسماء المتغيرات بالترتيب. */
  params: string[];
  /** لماذا يوجد هذا القالب (لصفحة التفعيل). */
  useAr: string;
}

/** كتالوج قوالب المعاملات — كلها Utility وبالعربية، ولا قالب تسويقي.
 *  الإرسال الفعلي يستخدم قالبًا عامًا واحدًا (diarbnegm_update: عنوان +
 *  نص) بنسختيه العربية والإنجليزية فقط — لا قوالب ميتة في الكتالوج
 *  (coverage-mail P2-3: كانت 7 قوالب لا تُستخدم وتُعدّ «جاهزة»). */
export const WHATSAPP_TEMPLATES: WhatsappTemplate[] = [
  {
    name: 'diarbnegm_update',
    language: 'ar',
    category: 'UTILITY',
    body: '{{1}}\n{{2}}',
    params: ['title', 'body'],
    useAr: 'تحديث عام — كل إشعارات المنصة (عنوان + نص) بقالب واحد معتمد',
  },
  {
    // Coverage-mail P2-1: English-preference users get the SAME
    // template name in its English version (must be approved in
    // WhatsApp Manager as the en translation of diarbnegm_update).
    name: 'diarbnegm_update',
    language: 'en',
    category: 'UTILITY',
    body: '{{1}}\n{{2}}',
    params: ['title', 'body'],
    useAr: 'نفس القالب العام بنسخته الإنجليزية للمستخدمين مفضّلي الإنجليزية',
  },
];

/** حوّل رقمًا مصريًا إلى E.164 (+20...) أو null لو مش رقم مصري صحيح.
 *  يقبل 01XXXXXXXXX (11 رقمًا) و+20XXXXXXXXXX و20XXXXXXXXXX. */
export function toE164Egyptian(phone: string): string | null {
  const d = String(phone || '').replace(/[^0-9+]/g, '');
  if (/^01[0-9]{9}$/.test(d)) return '+20' + d.slice(1);
  if (/^\+201[0-9]{9}$/.test(d)) return d;
  if (/^201[0-9]{9}$/.test(d)) return '+' + d;
  return null;
}

/** هل الرقم موبايل مصري صالح للإرسال عليه؟ */
export function isEgyptianMobile(phone: string): boolean {
  return toE164Egyptian(phone) !== null;
}

export interface WhatsappChecklistItem {
  key: string;
  labelAr: string;
  ready: boolean;
  noteAr?: string;
}

export interface WhatsappActivationPackage {
  /** هل التوكن + رقم الهاتف معرّفان في البيئة (الربط مع Meta تم)؟ */
  connected: boolean;
  /** هل سر التطبيق WHATSAPP_APP_SECRET معرّف؟ شرط للتفعيل (Phase8-C). */
  appSecretConfigured: boolean;
  /** صفحة التفعيل الجاهزة — Embedded Signup لو فيه APP_ID، وإلا مدير واتساب. */
  activationUrl: string;
  activationKind: 'embedded-signup' | 'manager';
  /** رابط الـ webhook كما يُسجَّل في Meta. */
  webhookUrl: string;
  /** توكن تحقق الـ webhook — يلصقه المالك في Meta مرة واحدة. */
  verifyToken: string;
  /** رقم الإرسال من إعدادات المالك. */
  senderNumber: string;
  /** True when WHATSAPP_SENDER_NUMBER is set and differs from the
   *  displayed senderNumber (sending follows PHONE_NUMBER_ID). */
  senderMismatch: boolean;
  templates: WhatsappTemplate[];
  checklist: WhatsappChecklistItem[];
}

/** Coverage-mail P2-12: unpredictable embedded-signup state bound
 *  to the server-generated verify token (never the fixed guessable
 *  string). Pure FNV-1a hex — a CSRF nonce, not a secret. */
export function embeddedSignupState(verifyToken: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  const t = 'wa-state:' + String(verifyToken ?? '');
  for (let i = 0; i < t.length; i++) {
    h1 = Math.imul(h1 ^ t.charCodeAt(i), 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (t.charCodeAt(i) + i), 0x85ebca6b) >>> 0;
  }
  return (
    'wa-' + h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0')
  );
}

/** ابنِ حزمة التفعيل الجاهزة من الإعدادات والبيئة (دالة نقية).
 *  كل شيء مجهز مسبقًا: الرقم من إعدادات المالك، القوالب معرّفة في
 *  الكود، الـ webhook منفَّذ في الباكند — فيبقى على المالك في صفحة
 *  Meta التأكيد فقط (وربط التوكن مرة واحدة في تدفق آمن). */
export function buildActivationPackage(input: {
  senderNumber: string;
  verifyToken: string;
  connected: boolean;
  appSecretConfigured?: boolean;
  /** WHATSAPP_SENDER_NUMBER env (the number behind PHONE_NUMBER_ID)
   *  when the owner set it — mismatch with the displayed number is
   *  surfaced instead of silently sending from another number. */
  envSenderNumber?: string | null;
  appId?: string | null;
  publicBackendUrl?: string | null;
}): WhatsappActivationPackage {
  const base =
    String(input.publicBackendUrl || '').replace(/\/+$/, '') ||
    WHATSAPP_FALLBACK_BACKEND_URL;
  const webhookUrl = base + '/whatsapp/webhook';
  const numberOk = isEgyptianMobile(input.senderNumber);
  const activationKind = input.appId ? 'embedded-signup' : 'manager';
  // عودة الـ Embedded Signup: مسار عام في وحدة الـ webhook
  // (GET /whatsapp/embedded-signup-return) — بلا حراس، لأن Meta يعيد
  // توجيه المتصفح إليه بلا توكن.
  const activationUrl = input.appId
    ? 'https://www.facebook.com/' +
      WHATSAPP_GRAPH_VERSION +
      '/dialog/oauth' +
      '?client_id=' +
      encodeURIComponent(input.appId) +
      '&redirect_uri=' +
      encodeURIComponent(base + '/whatsapp/embedded-signup-return') +
      '&scope=whatsapp_business_management,whatsapp_business_messaging' +
      '&response_type=code&state=' +
      encodeURIComponent(embeddedSignupState(input.verifyToken))
    : WHATSAPP_MANAGER_URL;
  return {
    connected: input.connected,
    appSecretConfigured: input.appSecretConfigured === true,
    activationUrl,
    activationKind,
    webhookUrl,
    verifyToken: input.verifyToken,
    senderNumber: input.senderNumber,
    senderMismatch:
      !!input.envSenderNumber &&
      isEgyptianMobile(input.envSenderNumber) &&
      toE164Egyptian(input.envSenderNumber) !==
        toE164Egyptian(input.senderNumber),
    templates: WHATSAPP_TEMPLATES,
    checklist: [
      {
        key: 'number',
        labelAr: 'رقم الإرسال',
        ready:
          numberOk &&
          !(
            input.envSenderNumber &&
            isEgyptianMobile(input.envSenderNumber) &&
            toE164Egyptian(input.envSenderNumber) !==
              toE164Egyptian(input.senderNumber)
          ),
        noteAr: !numberOk
          ? 'رقم غير صالح — حدّثه من لوحة المالك'
          : input.envSenderNumber &&
              isEgyptianMobile(input.envSenderNumber) &&
              toE164Egyptian(input.envSenderNumber) !==
                toE164Egyptian(input.senderNumber)
            ? 'تحذير: رقم العرض يختلف عن WHATSAPP_SENDER_NUMBER — الإرسال الفعلي من رقم PHONE_NUMBER_ID في Meta'
            : input.senderNumber,
      },
      {
        key: 'templates',
        labelAr: 'قوالب المعاملات',
        ready: true,
        noteAr:
          'قالب Utility واحد (diarbnegm_update) بنسختين عربية وإنجليزية، بلا تسويق — لازم اعتماد النسختين في Meta',
      },
      {
        key: 'webhook',
        labelAr: 'الـ webhook',
        ready: true,
        noteAr: webhookUrl,
      },
      {
        key: 'webhook-secret',
        labelAr: 'سر الـ webhook',
        ready: input.appSecretConfigured === true,
        noteAr:
          input.appSecretConfigured === true
            ? 'WHATSAPP_APP_SECRET معرّف — توقيع Meta يتحقق'
            : 'WHATSAPP_APP_SECRET مش معرّف — التفعيل ممنوع من غيره (الـ webhook يرفض Meta)',
      },
      {
        key: 'connection',
        labelAr: 'الربط مع Meta',
        ready: input.connected,
        noteAr: input.connected
          ? 'متربط — التوكن ورقم الهاتف معرّفان'
          : 'مش متربط بعد — افتح صفحة التفعيل وأكّد الربط مرة واحدة',
      },
    ],
  };
}
