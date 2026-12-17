// مدة منح الصلاحيات (أولوية أحمد 2026-12-15): كل خيار عند المالك
// يقدر يفعّله/يوقّفه، أو يفعّله لمدة. دي القواعد النقية لمدة
// المنح في نطاق الأدوار والصلاحيات بس (مش محرك مفاتيح ميزات عام —
// ده فريق تاني):
//   - دور مخصص لموظف منصة/نشاط: User.customRoleExpiresAt
//   - عضوية فريق نشاط (موظف تاجر/شركة أو مندوبها): VendorTeamMember.expiresAt
//     (والدعوة تحملها لحد القبول: VendorTeamInvitation.expiresAt)
//   - إيقاف حساب لمدة: User.statusExpiresAt — الإيقاف بس اللي
//     ينتهي تلقائيًا؛ الحظر ما ينتهيش أبدًا من نفسه.
// غياب تاريخ الانتهاء (null) = منح دائم زي ما كان بالظبط، فكل
// الصفوف القديمة تفضل شغالة من غير أي تغيير. الانتهاء يُحسب وقت
// القراءة في كل نقطة فرض (لا مهمة مجدولة ولا مسح دوري): المنح
// المنتهي كأنه مش موجود، وصاحبه يرجع لقدراته العادية (عميل/تاجر/
// مندوب) من غير ما يفقد حسابه.
// دوال نقية بلا imports عشان اختبارات الوحدة تغطيها (نفس قاعدة
// vendor-titles.ts / account-suspension.ts).

/** أقصى مدة منح: 10 سنين — سقف ضد غلطة كتابة (سنة 9999) مش
 *  تقييد على المالك؛ المنح الدائم متاح أصلًا بلا تاريخ انتهاء. */
export const MAX_GRANT_DURATION_MS = 10 * 365.25 * 24 * 60 * 60 * 1000;

export const GRANT_EXPIRY_INVALID_AR =
  'تاريخ انتهاء الصلاحية مش صحيح — اكتبه تاريخًا ووقتًا واضحين أو سيبه فاضي للمنح الدائم';
export const GRANT_EXPIRY_PAST_AR =
  'تاريخ انتهاء الصلاحية لازم يكون في المستقبل — التاريخ ده عدى خلاص';
export const GRANT_EXPIRY_TOO_FAR_AR =
  'مدة الصلاحية طويلة أوي — أقصاها 10 سنين، أو سيبها فاضية للمنح الدائم';

/** حوّل مدخل تاريخ الانتهاء (ISO string من الواجهة) إلى Date أو
 *  null (منح دائم). أي مدخل غلط يرمي Error عربي — المتصل يحوّله
 *  400. التاريخ الماضي مرفوض عند المنح عشان المنح ما يتولدش
 *  منتهيًا بصمت والمالك فاكر إنه فعّال. */
export function parseGrantExpiry(
  input: unknown,
  now: number = Date.now(),
): Date | null {
  if (input === undefined || input === null || input === '') return null;
  if (typeof input !== 'string' && !(input instanceof Date)) {
    throw new Error(GRANT_EXPIRY_INVALID_AR);
  }
  const t = input instanceof Date ? input.getTime() : Date.parse(input);
  if (!Number.isFinite(t)) throw new Error(GRANT_EXPIRY_INVALID_AR);
  if (t <= now) throw new Error(GRANT_EXPIRY_PAST_AR);
  if (t - now > MAX_GRANT_DURATION_MS) throw new Error(GRANT_EXPIRY_TOO_FAR_AR);
  return new Date(t);
}

/** هل انتهى منح له تاريخ انتهاء؟ null = دائم (مش منتهي). تاريخ
 *  مخزّن غير قابل للقراءة = منتهي (فشل مغلق: منح مش مفهوم ما
 *  يفضلش شغال). */
export function isGrantExpired(
  expiresAt: Date | string | null | undefined,
  now: number = Date.now(),
): boolean {
  if (expiresAt === null || expiresAt === undefined || expiresAt === '')
    return false;
  const t =
    expiresAt instanceof Date
      ? expiresAt.getTime()
      : Date.parse(String(expiresAt));
  if (!Number.isFinite(t)) return true;
  return t <= now;
}

/** صف فريق نشاط فعّال فعلًا: حالة نشطة ومدة المنح لسه ما خلصتش.
 *  نقطة الحقيقة الواحدة لكل قارئ لصفوف الفريق (الحارس والخدمات
 *  والإشعارات) — صف منتهي المدة ما يمنحش ولا يوسّع نطاق ولا
 *  يستقبل إشعارات شغل. */
export function teamGrantActive(
  row:
    | { status?: string | null; expiresAt?: Date | string | null }
    | null
    | undefined,
  now: number = Date.now(),
): boolean {
  return (
    !!row && row.status === 'active' && !isGrantExpired(row.expiresAt, now)
  );
}

/** حالة الحساب الفعّالة: إيقاف له تاريخ انتهاء عدى = الحساب رجع
 *  نشطًا تلقائيًا (المالك وقّفه لمدة وخلصت). الحظر ما بينتهيش
 *  أبدًا من نفسه، وتاريخ انتهاء غير مقروء ما يفكّش إيقافًا
 *  (فشل مغلق في الاتجاهين). */
export function effectiveAccountStatus(
  status: string | null | undefined,
  statusExpiresAt: Date | string | null | undefined,
  now: number = Date.now(),
): string {
  if (status !== 'suspended') return status ?? 'active';
  if (
    statusExpiresAt === null ||
    statusExpiresAt === undefined ||
    statusExpiresAt === ''
  ) {
    return 'suspended';
  }
  const t =
    statusExpiresAt instanceof Date
      ? statusExpiresAt.getTime()
      : Date.parse(String(statusExpiresAt));
  if (!Number.isFinite(t)) return 'suspended';
  return t <= now ? 'active' : 'suspended';
}

/** نص عربي قصير لمدة المنح للإشعارات («حتى ٢٠٢٦-١٢-٢٠») أو
 *  «دائمًا» بلا تاريخ. التاريخ بتوقيت القاهرة — توقيت التشغيل. */
export function grantExpiryLabelAr(
  expiresAt: Date | string | null | undefined,
): string {
  if (expiresAt === null || expiresAt === undefined || expiresAt === '')
    return 'دائمًا';
  const d = expiresAt instanceof Date ? expiresAt : new Date(String(expiresAt));
  if (!Number.isFinite(d.getTime())) return 'دائمًا';
  const day = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
  return `حتى ${day}`;
}

/** خيار مستخدم موقوف لمدة (canReview/canAds): الإيقاف يسري لحد
 *  تاريخ الانتهاء وبعده الخيار يرجع شغالًا لوحده. التفعيل (true)
 *  ما بيتنتهيش — المدة للإيقاف بس، وnull = إيقاف دائم. */
export function userToggleAllowed(
  flag: boolean | null | undefined,
  offExpiresAt: Date | string | null | undefined,
  now: number = Date.now(),
): boolean {
  if (flag !== false) return true;
  return (
    isGrantExpired(offExpiresAt, now) &&
    offExpiresAt != null &&
    offExpiresAt !== ''
  );
}
