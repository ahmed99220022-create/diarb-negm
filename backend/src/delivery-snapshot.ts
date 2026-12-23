// Delivery OTP snapshot fix2 (2026-12-22/23) — وحدة مشتركة واحدة
// لأسطح القبول/الوسم/الإشعار/المرآة، حتى لا تتباعد الصيغ بين
// commerce.module.ts وcompany-notify.ts.
//
// المخطط الفعلي: Courier.companyId وDelivery.companyIdSnapshot
// وDeliveryCompany.id كلها uuid نصية (entities.ts + هجرة
// gap-ops-d-delivery-snapshots) — لا توجد id رقمية مشروعة، فغير
// النصي = تالف/غير صالح ولا يتحول «حر» خطأً عن شركة حقيقية.
//
// قرار منتجي مفتوح (أحمد/حسن): اسم شركة بلا id صالح يُعامل هنا
// «حر» وسمًا وإشعارًا ومرآةً. الصفوف القديمة قد تحمل اسم شركة
// غير مسجلة بلا id (legacy في entities.ts)؛ أثر ذلك على
// العمولة/الفوترة لم يُحسم هنا — الفوترة تقرأ companyIdSnapshot
// وحده أصلًا، لكن اعتماد هذا السلوك قبل الدمج قرار مالك.

/** نص نظيف: حارس نوع قبل أي trim، ZWSP يُزال كليًا من الأسماء. */
export const cleanText = (v: unknown): string =>
  typeof v === 'string' ? v.replace(/\u200B/g, '').trim() : '';

/** id نظيف: القيمة المقصوصة نفسها تُخزَّن/تُستعمل (مسافات وZWSP
 *  طرفية فقط — وسط الـid لا يتغير). غير النصي = '' غير صالح. */
export const cleanId = (v: unknown): string =>
  typeof v === 'string' ? v.replace(/^[\s\u200B]+|[\s\u200B]+$/g, '') : '';

/** حذف بادئة «شركة» متكررًا ولو بلا مسافة لاحقة/وحدها. */
export const stripCompanyPrefix = (s: string): string =>
  s.replace(/^(?:شركة(?:\s+|$))+/, '').trim();

export interface AcceptSnapshot {
  courierNameSnapshot?: unknown;
  companyIdSnapshot?: unknown;
  companyNameSnapshot?: unknown;
}

/** علامة قبول موحّدة للأسطح الثلاثة: أي حقل snapshot غير null
 *  (ولو '' أو 0 أو false أو {}) = «قُبلت» فلا fallback للانتماء
 *  الحالي أبدًا — العلامة التالفة النوع تمنع التسرّب. */
export const hasAcceptSnapshot = (
  s: AcceptSnapshot | null | undefined,
): boolean =>
  !!s &&
  (s.courierNameSnapshot != null ||
    s.companyIdSnapshot != null ||
    s.companyNameSnapshot != null);

/** اسم شركة الـsnapshot للعرض: لا يُعرض بلا id صالح بعد التنظيف
 *  (اسم-بلا-id = حر). «شركة» وحدها/ZWSP/غير نصي ← «التوصيل»،
 *  واسم «حر» مع id صالح ← ««حر»» رفعًا للالتباس (عرض فقط). */
export function snapshotCompanyName(
  s: AcceptSnapshot | null | undefined,
): string | null {
  if (!s || !cleanId(s.companyIdSnapshot)) return null;
  const n = stripCompanyPrefix(cleanText(s.companyNameSnapshot)) || 'التوصيل';
  return n === 'حر' ? '«حر»' : n;
}

/** هدف إشعار/مرآة الشركة: مع علامة قبول الهدف هو
 *  cleanId(companyIdSnapshot) حصرًا (null = حر، لا fallback
 *  للانتماء الحالي B)؛ بلا علامة (قبل القبول/صف قديم) الانتماء
 *  الحالي مقصوصًا بنفس cleanId. */
export function resolveCompanyTarget(
  s: AcceptSnapshot | null | undefined,
  currentCompanyId: unknown,
): string | null {
  if (hasAcceptSnapshot(s)) return cleanId(s?.companyIdSnapshot) || null;
  return cleanId(currentCompanyId) || null;
}

/** وسم الانتماء في enrich: مع علامة قبول الـsnapshot وحده يحكم
 *  (شركة/«حر») مهما كان الانتماء الحالي أو حُذف المندوب؛ بلا
 *  علامة الانتماء الحالي كما هو بعد التنظيف/حذف البادئة؛ بلا
 *  مندوب وبلا علامة = null (لا تخمين). */
export function deliveryAffiliation(
  d: AcceptSnapshot,
  current: { companyId?: unknown; company?: unknown } | null | undefined,
): { courierCompany: string | null; courierAffiliationLabel: string | null } {
  if (hasAcceptSnapshot(d)) {
    const name = snapshotCompanyName(d);
    return {
      courierCompany: name,
      courierAffiliationLabel: name ? `شركة ${name}` : 'حر',
    };
  }
  if (!current) return { courierCompany: null, courierAffiliationLabel: null };
  const raw = stripCompanyPrefix(cleanText(current.company));
  const name = raw === 'حر' ? '«حر»' : raw;
  return {
    courierCompany: name || null,
    courierAffiliationLabel: name ? `شركة ${name}` : 'حر',
  };
}
