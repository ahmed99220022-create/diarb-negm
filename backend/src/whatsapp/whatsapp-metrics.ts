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
 *  نص) فتكفي موافقة واحدة من Meta لتغطية كل أحداث المنصة؛ والقوالب
 *  المسماة توثيقٌ لصفحة التفعيل وتوسعة مستقبلية بلا تغيير في المسار. */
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
    name: 'order_confirmed',
    language: 'ar',
    category: 'UTILITY',
    body: 'تم تأكيد طلبك {{1}} من «{{2}}» — جارٍ تجهيزه',
    params: ['orderNumber', 'merchantName'],
    useAr: 'تأكيد الطلب للعميل',
  },
  {
    name: 'order_on_way',
    language: 'ar',
    category: 'UTILITY',
    body: 'طلبك {{1}} في الطريق إليك — المندوب {{2}} ({{3}})',
    params: ['orderNumber', 'courierName', 'courierPhone'],
    useAr: 'الطلب في الطريق للعميل',
  },
  {
    name: 'order_delivered',
    language: 'ar',
    category: 'UTILITY',
    body: 'وصل طلبك {{1}} — شكرًا لثقتك',
    params: ['orderNumber'],
    useAr: 'تسليم الطلب للعميل',
  },
  {
    name: 'courier_assigned',
    language: 'ar',
    category: 'UTILITY',
    body: 'المندوب {{1}} ({{2}}) هيستلم طلبك {{3}} ويوصله ليك',
    params: ['courierName', 'courierPhone', 'orderNumber'],
    useAr: 'إسناد مندوب لطلب العميل',
  },
  {
    name: 'payment_confirmed',
    language: 'ar',
    category: 'UTILITY',
    body: 'تم تأكيد دفعك {{1}} جنيه للطلب {{2}}',
    params: ['amount', 'orderNumber'],
    useAr: 'تأكيد الدفع للعميل',
  },
  {
    name: 'refund_approved',
    language: 'ar',
    category: 'UTILITY',
    body: 'اعتُمد استرداد {{1}} جنيه للطلب {{2}} — راجعه في «محفظتي»',
    params: ['amount', 'orderNumber'],
    useAr: 'اعتماد الاسترداد للعميل',
  },
  {
    name: 'booking_confirmed',
    language: 'ar',
    category: 'UTILITY',
    body: 'تم تأكيد حجزك {{1}} — {{2}}',
    params: ['bookingNumber', 'merchantName'],
    useAr: 'تأكيد الحجز للعميل',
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
  templates: WhatsappTemplate[];
  checklist: WhatsappChecklistItem[];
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
      '&response_type=code&state=whatsapp-activation'
    : WHATSAPP_MANAGER_URL;
  return {
    connected: input.connected,
    appSecretConfigured: input.appSecretConfigured === true,
    activationUrl,
    activationKind,
    webhookUrl,
    verifyToken: input.verifyToken,
    senderNumber: input.senderNumber,
    templates: WHATSAPP_TEMPLATES,
    checklist: [
      {
        key: 'number',
        labelAr: 'رقم الإرسال',
        ready: numberOk,
        noteAr: numberOk
          ? input.senderNumber
          : 'رقم غير صالح — حدّثه من لوحة المالك',
      },
      {
        key: 'templates',
        labelAr: 'قوالب المعاملات',
        ready: true,
        noteAr: WHATSAPP_TEMPLATES.length + ' قالب Utility بالعربية، بلا تسويق',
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
