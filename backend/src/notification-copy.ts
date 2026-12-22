/**
 * R4-D445..D450 — نصوص الإشعارات العربية ووجهاتها (وحدة نقية بلا
 * اعتماديات، قابلة لاختبار الوحدة بلا قاعدة بيانات).
 *
 * كل وحدة عندها notify() خاصة بها؛ بدل نسخ الإصلاح في 273 موضع
 * استدعاء، تمر كل نسخة notify من هنا عند نقطة الاختناق:
 *  - تعريب القيم الخام المعروفة (حالة/طريقة دفع/دور/صلاحية/إجراء
 *    بلاغ/محفظة/سبب تعليق) بأنماط مربوطة بسياقها، فلا تُمس أسماء
 *    المستخدمين/المنتجات الحرة.
 *  - إزالة «» والأقواس الفارغة وundefined وUUID الاحتياطي.
 *  - تنسيق موحّد للمبالغ (250.00 جنيه -> 250 جنيه، ج.م -> جنيه)،
 *    والنسب (٪)، والتواريخ/الشهور ISO -> عربية.
 *  - عزل LTR للأكواد/الهواتف/البريد في كل الوحدات (كان commerce فقط).
 *  - اشتقاق senderName باحتياطي آمن («ديرب نجم») فلا يصل إشعار
 *    بلا «من:».
 *  - وجهة push/جرس دقيقة من data (طلب/حجز/توصيل/تذكرة/تبويب) بدل
 *    '/' لكل شيء؛ '/' تبقى فقط عند غياب وجهة حقيقية. لا روابط
 *    خارجية ولا javascript: — المعرّفات مقيدة الحروف.
 * قرارات منتج لا تُنفَّذ هنا صامتًا: قنوات WhatsApp/recurring
 * وخصوصية نص الـpush على قفل الشاشة (تُرفع للمنسق).
 */

import { round2, parsePiastersStrict } from './money';
import { assessTranslationQuality, translateArToEn } from './content-i18n';
import type { MoneyInput } from './money';

const UUID_RE =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;

/** Scalar text: strings/numbers/booleans stringify, objects never
 *  become '[object Object]' (quality batch 12). */
function scalarText(v: unknown): string {
  return typeof v === 'string' ||
    typeof v === 'number' ||
    typeof v === 'boolean' ||
    typeof v === 'bigint'
    ? String(v)
    : '';
}

/** اسم آمن للعرض: فارغ/UUID/undefined -> البديل العربي، لا الخام. */
export function nameOrAr(value: unknown, fallback: string): string {
  const s = scalarText(value).trim();
  if (
    !s ||
    s === 'undefined' ||
    s === 'null' ||
    /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(s)
  )
    return fallback;
  return s;
}

export const PAYMENT_METHOD_AR: Record<string, string> = {
  cash: 'نقدي',
  cash_on_delivery: 'الدفع عند الاستلام',
  cash_on_site: 'نقدي في الموقع',
  wallet: 'محفظة إلكترونية',
  vodafone_cash: 'فودافون كاش',
  etisalat_cash: 'اتصالات كاش',
  orange_cash: 'أورنج كاش',
  instapay: 'إنستاباي',
  bank_transfer: 'تحويل بنكي',
  card: 'بطاقة بنكية',
};
export function paymentMethodAr(method: string | null | undefined): string {
  if (!method) return 'طريقة دفع غير محددة';
  return PAYMENT_METHOD_AR[method] ?? 'طريقة دفع أخرى';
}

export const WALLET_PROVIDER_AR: Record<string, string> = {
  vodafone: 'فودافون كاش',
  vodafone_cash: 'فودافون كاش',
  etisalat: 'اتصالات كاش',
  etisalat_cash: 'اتصالات كاش',
  orange: 'أورنج كاش',
  orange_cash: 'أورنج كاش',
  instapay: 'إنستاباي',
  wallet: 'محفظة إلكترونية',
};
export function walletProviderAr(key: string | null | undefined): string {
  return (key && WALLET_PROVIDER_AR[key]) || 'محفظة إلكترونية';
}

export const STATUS_AR: Record<string, string> = {
  pending: 'قيد المراجعة',
  approved: 'مقبول',
  rejected: 'مرفوض',
  suspended: 'موقوف مؤقتًا',
  active: 'نشط',
  inactive: 'غير نشط',
  cancelled: 'ملغي',
  canceled: 'ملغي',
  open: 'مفتوح',
  closed: 'مغلق',
  accepted: 'مقبول',
  assigned: 'تم إسناده',
  confirmed: 'مؤكد',
  done: 'تم تنفيذه',
  completed: 'مكتمل',
  delivered: 'تم توصيله',
  processing: 'قيد التنفيذ',
  awaiting_payment_confirmation: 'بانتظار تأكيد الدفع',
  receipt_submitted: 'تم إرسال الإيصال',
  paid: 'مدفوع',
  unpaid: 'غير مدفوع',
  expired: 'منتهي',
  draft: 'مسودة',
  published: 'منشور',
  hidden: 'مخفي',
  dismissed: 'تم تجاهله',
  actioned: 'تم اتخاذ إجراء',
  resolved: 'تم حله',
  on_way: 'في الطريق',
  picked_up: 'تم الاستلام',
  trial: 'فترة تجربة',
};
export function statusAr(status: string | null | undefined): string {
  if (!status) return 'غير محددة';
  return STATUS_AR[status] ?? 'حالة أخرى';
}

export const ROLE_AR: Record<string, string> = {
  // i18n8 P2-7: aligned with the frontend ROLE_AR — 'owner' is the
  // platform owner everywhere; a business owner is 'vendor'.
  admin: 'مالك المنصة',
  owner: 'مالك المنصة',
  vendor: 'صاحب نشاط',
  delivery_company: 'شركة توصيل',
  company: 'شركة توصيل',
  guest: 'زائر',
  user: 'مستخدم',
  customer: 'عميل',
  courier: 'مسؤول توصيل',
  employee: 'موظف',
  staff: 'موظف',
  manager: 'مدير',
  delivery: 'مسؤول توصيل',
  supervisor: 'مشرف',
  sales: 'موظف مبيعات',
  cashier: 'كاشير',
  accountant: 'محاسب',
  receptionist: 'موظف استقبال',
};
export function roleAr(role: string | null | undefined): string {
  if (!role) return 'عضو فريق';
  return ROLE_AR[role] ?? 'عضو فريق';
}

const PERMISSION_SECTION_AR: Record<string, string> = {
  orders: 'الطلبات',
  bookings: 'الحجوزات',
  products: 'المنتجات',
  vendors: 'الأنشطة',
  categories: 'الأقسام',
  deliveries: 'التوصيل',
  couriers: 'مسؤولو التوصيل',
  subscriptions: 'الاشتراكات',
  addresses: 'العناوين',
  notifications: 'الإشعارات',
  payments: 'المدفوعات',
  refunds: 'الاستردادات',
  wallet: 'المحفظة',
  tickets: 'التذاكر',
  ads: 'الإعلانات',
  jobs: 'الوظائف',
  viewing: 'المعاينات',
  budget: 'الميزانية',
  expenses: 'المصروفات',
  hosting: 'الاستضافة',
  myorders: 'طلباتي',
  ops: 'التشغيل',
  tasks: 'المهام',
  company_tasks: 'مهام الشركة',
  user_reports: 'بلاغات المستخدمين',
  service_requests: 'طلبات الخدمة',
  seekers: 'الباحثون عن عمل',
  badges: 'الشارات',
  'hall-pricing': 'أسعار القاعات',
};
const PERMISSION_ACTION_AR: Record<string, string> = {
  view: 'عرض',
  create: 'إنشاء',
  update: 'تعديل',
  approve: 'اعتماد',
  delete: 'حذف',
  manage: 'إدارة',
  cancel: 'إلغاء',
  assign: 'إسناد',
  confirm_payment: 'تأكيد الدفع',
  update_status: 'تحديث الحالة',
  reschedule: 'إعادة جدولة',
  execute: 'تنفيذ',
  cash_proof: 'إثبات الدفع النقدي',
  pay: 'الدفع',
  apply: 'التقديم',
  update_own: 'تعديل نشاطه',
};
export function permissionAr(key: string | null | undefined): string {
  if (!key) return 'صلاحية';
  if (key === '*') return 'كل الصلاحيات';
  const [section, ...rest] = key.split('.');
  const action = rest.join('.');
  const s = PERMISSION_SECTION_AR[section];
  const a = PERMISSION_ACTION_AR[action];
  if (s && a) return `${a} ${s}`;
  if (s) return `صلاحية ${s}`;
  return 'صلاحية إضافية';
}
export function permissionsAr(keys: string[] | null | undefined): string {
  const list = (keys ?? []).filter(Boolean).map(permissionAr);
  return list.length ? [...new Set(list)].join('، ') : 'بلا صلاحيات لوحة';
}

export const REPORT_ACTION_AR: Record<string, string> = {
  ban: 'حظر الحساب المخالف',
  disable: 'تعطيل المحتوى المخالف',
  dismiss: 'حفظ البلاغ',
  warn: 'تنبيه المخالف',
  delete: 'حذف المحتوى المخالف',
};
export function reportActionAr(action: string | null | undefined): string {
  return (action && REPORT_ACTION_AR[action]) || 'إجراء إداري';
}

/** سبب تعليق النشاط بالعربي — اليدوي لا يُعلَّل بتأخر السداد. */
export function suspensionReasonAr(reason: string | null | undefined): string {
  if (!reason || reason === 'manual') return 'تعليق يدوي من إدارة المنصة';
  const m = String(reason).match(
    /owed\s+(\d+)\s+month\(s\),\s*([\d.]+)\s*EGP/i,
  );
  if (m) {
    const months = Number(m[1]);
    const monthsAr =
      months === 1 ? 'شهر واحد' : months === 2 ? 'شهرين' : `${months} شهور`;
    return `تأخر سداد ${monthsAr} بقيمة ${moneyAr(m[2])}`;
  }
  return 'تأخر سداد الاشتراك الشهري';
}

/** مبلغ موحّد: 250.00 -> «250 جنيه»، 250.50 -> «250.5 جنيه». */
export function moneyValueAr(value: unknown): string {
  // exact decimal (ultimate-money): 1.005 -> «1.01» لا «1» كما كان
  // Math.round(n * 100) / 100 في float؛ الفاسد يبقى «غير محدد».
  if (parsePiastersStrict(value as MoneyInput) === null) return 'غير محدد';
  const rounded = round2(value as MoneyInput);
  return Number.isInteger(rounded)
    ? String(rounded)
    : String(rounded).replace(/0+$/, '').replace(/\.$/, '');
}
export function moneyAr(value: unknown): string {
  const v = moneyValueAr(value);
  return v === 'غير محدد' ? 'مبلغ غير محدد' : `${v} جنيه`;
}
export function percentAr(value: unknown): string {
  return `${moneyValueAr(value)}٪`;
}

const MONTHS_AR = [
  'يناير',
  'فبراير',
  'مارس',
  'أبريل',
  'مايو',
  'يونيو',
  'يوليو',
  'أغسطس',
  'سبتمبر',
  'أكتوبر',
  'نوفمبر',
  'ديسمبر',
];
export function dateAr(value: unknown): string {
  const s = scalarText(value).slice(0, 10);
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return nameOrAr(value, 'تاريخ غير محدد');
  const month = MONTHS_AR[Number(m[2]) - 1];
  if (!month) return 'تاريخ غير محدد';
  return `${Number(m[3])} ${month} ${m[1]}`;
}
export function monthAr(value: unknown): string {
  const s = scalarText(value).slice(0, 7);
  const m = s.match(/^(\d{4})-(\d{2})$/);
  if (!m || !MONTHS_AR[Number(m[2]) - 1])
    return nameOrAr(value, 'شهر غير محدد');
  return `${MONTHS_AR[Number(m[2]) - 1]} ${m[1]}`;
}

/** عزل LTR (U+2066..U+2069) للأكواد والهواتف والبريد — كل الوحدات. */
export function isolateNotificationLtrAr(
  text: string | null | undefined,
): string {
  if (text == null) return '';
  const s = String(text).replace(/[\u2066\u2069]/g, '');
  const wrap = (m: string) => '\u2066' + m + '\u2069';
  return s
    .replace(/(DN|BK|RF|TK|ORD|LEDGER|SUB|SR|RP|VW)-[A-Z0-9-]+/g, wrap)
    .replace(/01[0-9](?: ?[0-9]){8}/g, wrap)
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, wrap);
}

const PAREN_ENUM_AR: Record<string, string> = {
  ...PAYMENT_METHOD_AR,
  ...REPORT_ACTION_AR,
  manual: 'تعليق يدوي من إدارة المنصة',
};

/**
 * تنظيف نص إشعار جاهز عند نقطة الاختناق. الأنماط مربوطة بسياقها
 * (قوس/نقطتان/«بدور») فلا تتبدل أسماء حرة تشبه قيمة خام.
 */
export function cleanNotificationText(text: string | null | undefined): string {
  let s = text == null ? '' : String(text);
  // سبب تعليق إنجليزي كامل قبل أي معالجة أخرى.
  s = s.replace(/owed\s+\d+\s+month\(s\),\s*[\d.]+\s*EGP/gi, (m) =>
    suspensionReasonAr(m),
  );
  // UUID احتياطي مكان اسم (مقتبس أو عارٍ) وundefined/null/NaN.
  s = s.replace(new RegExp(`«${UUID_RE.source}»`, 'gi'), '«غير محدد»');
  s = s.replace(UUID_RE, 'غير محدد');
  s = s.replace(/«\s*(?:undefined|null|NaN)\s*»/g, '«غير محدد»');
  s = s.replace(/\b(?:undefined|null|NaN)\b/g, 'غير محدد');
  // أقواس/اقتباسات فارغة.
  s = s.replace(/«\s*»/g, '«غير محدد»');
  s = s.replace(/"\s*"/g, '«غير محدد»');
  s = s.replace(/\s*\(\s*[،,]?\s*\)/g, '');
  s = s.replace(/\(\s*،\s*/g, '(');
  // قيم خام داخل أقواس: (cash) / (ban) / (manual) …
  s = s.replace(/\(([a-z][a-z_]{1,30})\)/g, (whole, key: string) =>
    PAREN_ENUM_AR[key] ? `(${PAREN_ENUM_AR[key]})` : whole,
  );
  // حالة بعد نقطتين: «أصبحت: rejected» / «إلى: open» / «الحالة: pending»
  // مفاتيح STATUS_AR المعروفة فقط — كلمة حرة بعد «إلى:» (طريقة دفع
  // instapay أو اسم) ليست حالة ولا تصير «حالة أخرى»؛ المصدر يترجم
  // الحالات الحقيقية أصلًا، وهذه شبكة أمان للمفاتيح المعروفة بس.
  s = s.replace(
    /(أصبحت|إلى|الحالة|حالة الطلب|حالة الحجز):\s*([a-z][a-z_]{1,40})\b/g,
    (whole, label: string, key: string) =>
      STATUS_AR[key] ? `${label}: ${STATUS_AR[key]}` : whole,
  );
  // دور: «(الدور: staff)» / «بدور «courier»» / «دورك: employee»
  s = s.replace(
    /(الدور|دورك):\s*([a-z][a-z_]{1,30})\b/g,
    (_w, label: string, key: string) => `${label}: ${roleAr(key)}`,
  );
  s = s.replace(
    /بدور\s*«([a-z][a-z_]{1,30})»/g,
    (_w, key: string) => `بدور «${roleAr(key)}»`,
  );
  // محفظة بمفتاح خام: «محفظة vodafone 0100…»
  s = s.replace(
    /محفظة\s+(vodafone_cash|etisalat_cash|orange_cash|vodafone|etisalat|orange|instapay)\b/g,
    (_w, key: string) => walletProviderAr(key),
  );
  // مفاتيح صلاحيات معروفة القسم (orders.view …) — لا نطاقات حرة.
  // حارس نص حر: بريد orders.view@example.com (قبل/بعد @)، واسم مقتبس
  // «orders.view» أو (orders.view)، ونطاق orders.view.com — كلها تبقى
  // كما هي؛ المفتاح الحقيقي يأتي عاريًا في قائمة صلاحيات.
  s = s.replace(
    /\b([a-z][a-z_-]*)\.([a-z][a-z_]*)\b/g,
    (whole, section: string, action: string, offset: number, full: string) => {
      if (!PERMISSION_SECTION_AR[section] || !PERMISSION_ACTION_AR[action])
        return whole;
      const before = offset > 0 ? full[offset - 1] : '';
      const after = full[offset + whole.length] ?? '';
      const afterNext = full[offset + whole.length + 1] ?? '';
      // before/after فارغان عند حدود النص: includes('') دائمًا true،
      // فبلا اشتراط عدم الفراغ يبقى مفتاح أول/آخر النص خامًا.
      if (before && '@«"\'(.'.includes(before)) return whole;
      if (after && '@»"\')'.includes(after)) return whole;
      if (after === '.' && /[A-Za-z0-9]/.test(afterNext)) return whole;
      return permissionAr(`${section}.${action}`);
    },
  );
  // مبالغ/نسب/تواريخ موحدة.
  s = s.replace(/(\d+(?:\.\d+)?)\s*ج\.م/g, (_w, n: string) => moneyAr(n));
  s = s.replace(/(\d+(?:\.\d+)?)\s*EGP\b/g, (_w, n: string) => moneyAr(n));
  s = s.replace(/(\d+)\.(\d+)\s+جنيه/g, (_w, i: string, f: string) =>
    moneyAr(`${i}.${f}`),
  );
  s = s.replace(/(\d+(?:\.\d+)?)\s*%/g, (_w, n: string) => percentAr(n));
  s = s.replace(
    /(?<![\w-])(\d{4})-(\d{2})-(\d{2})(?:[T ]\d{2}:\d{2}(?::\d{2})?)?(?![\w-])/g,
    (whole, y: string, mo: string, d: string) =>
      MONTHS_AR[Number(mo) - 1]
        ? `${Number(d)} ${MONTHS_AR[Number(mo) - 1]} ${y}`
        : whole,
  );
  s = s.replace(
    /(?<![\w-])(\d{4})-(\d{2})(?![\w-])/g,
    (whole, y: string, mo: string) =>
      MONTHS_AR[Number(mo) - 1] ? `${MONTHS_AR[Number(mo) - 1]} ${y}` : whole,
  );
  s = s
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\s+([،.؟!])/g, '$1')
    .trim();
  return isolateNotificationLtrAr(s);
}

export interface NotificationDestination {
  kind: string;
  id: string;
}

/** وجهة دقيقة من data — أول معرّف حقيقي آمن الحروف، وإلا null. */
export function notificationDestination(
  type: string,
  data: Record<string, unknown>,
): NotificationDestination | null {
  const pick = (
    kind: string,
    value: unknown,
  ): NotificationDestination | null => {
    const id = scalarText(value);
    return SAFE_ID_RE.test(id) ? { kind, id } : null;
  };
  return (
    pick('delivery', data.deliveryId) ??
    pick('order', data.orderId) ??
    pick('booking', data.bookingId) ??
    pick('ticket', data.ticketId) ??
    pick('viewing', data.viewingRequestId) ??
    pick('refund', data.refundRequestId) ??
    pick('service_request', data.serviceRequestId) ??
    pick('job', data.jobId) ??
    pick('ad', data.adId) ??
    pick('report', data.reportId) ??
    pick('product', data.productId) ??
    pick('vendor', data.vendorId) ??
    // تنبيهات مالية: المعرّف يسمّي تبويب الإدارة المعني نفسه (ميزانية/
    // مستحقات/مصروفات متكررة) لا «alerts» عامة — الواجهة تفتحه لأصحاب
    // صلاحية budget والمالك فقط، لا مدفوعات العميل.
    (type === 'budget_alert'
      ? { kind: 'finance', id: 'budget-alerts' }
      : null) ??
    (type === 'receivable_alert'
      ? { kind: 'finance', id: 'receivables' }
      : null) ??
    (type === 'recurring_reminder'
      ? { kind: 'finance', id: 'recurring' }
      : null) ??
    (type === 'registration' ? { kind: 'admin', id: 'users' } : null) ??
    null
  );
}

export function notificationDestinationUrl(
  dest: NotificationDestination | null,
): string {
  return dest ? `./#notif/${dest.kind}/${encodeURIComponent(dest.id)}` : './';
}

/** اشتقاق المرسل: صريح > نشاط للعميل > عميل > فاعل > نشاط > المنصة. */
export function deriveSenderName(
  userId: string,
  data: Record<string, unknown>,
): string {
  const explicit = nameOrAr(data.senderName, '');
  if (explicit) return explicit;
  const merchant = nameOrAr(
    data.merchantName ?? data.vendorName ?? data.activityName,
    '',
  );
  const customer = nameOrAr(data.customerName, '');
  if (
    data.customerId != null &&
    scalarText(data.customerId) === userId &&
    merchant
  )
    return merchant;
  if (customer && scalarText(data.customerId) !== userId) return customer;
  const actor = nameOrAr(data.actorName, '');
  if (actor && scalarText(data.actorId) !== userId) return actor;
  if (merchant && scalarText(data.vendorOwnerId ?? data.ownerId) !== userId)
    return merchant;
  if (customer) return customer;
  return 'ديرب نجم';
}

export interface PreparedNotification {
  titleAr: string;
  bodyAr: string;
  // EN twin (2026-12-15): dictionary translation of the cleaned
  // Arabic; subscriber also fills entity titleEn/bodyEn on save.
  titleEn: string;
  bodyEn: string;
  data: Record<string, unknown>;
  url: string;
  tag?: string;
}

/**
 * نقطة الاختناق الواحدة لكل notify(): نص نظيف + مرسل + وجهة +
 * actionKind عند غيابه (open_destination — زر «فتح» في الجرس يوجّه
 * بحسب دور المستلم؛ الأنواع القائمة receipt/order/… لا تُمس).
 * المستلمون ودلالات الإشعار نفسها خارج النطاق تمامًا.
 */
export function prepareNotification(
  userId: string,
  type: string,
  titleAr: string,
  bodyAr: string,
  data: Record<string, unknown> = {},
): PreparedNotification {
  const d: Record<string, unknown> = { ...data };
  d.senderName = deriveSenderName(userId, d);
  const dest = notificationDestination(type, d);
  if (dest) {
    d.destination = dest;
    // زر الجرس للكيانات القابلة للفتح فقط؛ وجهة النشاط/المنتج/التبويب
    // للـpush وحده حتى لا تتغير دلالة «إشعار التاجر بلا إجراء» (F3).
    const OPENABLE = [
      'order',
      'booking',
      'delivery',
      'ticket',
      'viewing',
      'refund',
      'service_request',
      'job',
      'ad',
      'report',
    ];
    if (!d.actionKind && OPENABLE.includes(dest.kind))
      d.actionKind = 'open_destination';
  }
  const oid = scalarText(data.orderId);
  const bid = scalarText(data.bookingId);
  const cleanTitle = cleanNotificationText(titleAr);
  const cleanBody = cleanNotificationText(bodyAr);
  return {
    titleAr: cleanTitle,
    bodyAr: cleanBody,
    // P1-1: نقل صوتي غالب لا يُخزن كترجمة إشعار مكتملة؛
    // فاضي => الواجهة تعرض الأصل مع لافتة لغته.
    titleEn: assessTranslationQuality(cleanTitle, 'en').complete
      ? translateArToEn(cleanTitle)
      : '',
    bodyEn: assessTranslationQuality(cleanBody, 'en').complete
      ? translateArToEn(cleanBody)
      : '',
    data: d,
    url: notificationDestinationUrl(dest),
    tag: oid ? `order-${oid}` : bid ? `booking-${bid}` : undefined,
  };
}
