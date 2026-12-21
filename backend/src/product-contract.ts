// عقد المنتج (جولة ١ — F1، 2026-12-10): قواعد أحمد الملزمة لكل مسارات
// كتابة المنتج (يدوي/تعديل/Excel/إعداد أولي/مالك/موظف مخوّل):
//   - السعر إجباري وأكبر من صفر — للمنتج والخدمة معًا (kind لا يعفي:
//     صفر الخدمة كان مرفوضًا أصلًا في Excel وفي نموذج الواجهة، فلا
//     دليل أن «خدمة مجانية بسعر صفر» مقصودة؛ R1-D001).
//   - الوصف اختياري (Ahmed 2026-12-15 إضافة سريعة: اسم+سعر+صورة اختيارية، والباقي بعدين).
//   - السعر قبل الخصم (oldPrice) إن وُجد لازم أكبر من السعر — لا خصم وهمي.
//   - الصورة ليست إلزامية إدخالًا: بلا صورة يُقبل ويُعيَّن افتراضي داخلي
//     مناسب للاسم/الوصف/القسم/النوع؛ لا منتج يظهر بلا صورة أبدًا،
//     وصاحب الصورة يحتفظ بها.
//   - imageUrl المُدخلة لازم رابط https كامل — http: وjavascript:/
//     data:/أي مخطط آخر مرفوض (R1-D402 + R3-D302: العقد المعلن في
//     رسالة الرفض https فقط، فلا محتوى مختلط على صفحة https).
//     الافتراضي الداخلي وحده data: SVG
//     مولّد خادميًا (بلا روابط خارجية هشة وبلا صور أشخاص)، وإذا رجع
//     من الواجهة عند التعديل يُعامل كـ«بلا صورة» ويُعاد توليده — لا
//     يُخزَّن أبدًا كما أرسله العميل.
// وحدة نقية بلا Nest/DB حتى تغطيها اختبارات وحدة مباشرة.

import { round2 } from './money';
import { isSafeImageDataUrl } from './image-sanitize';

export interface ProductContractInput {
  nameAr?: unknown;
  price?: unknown;
  oldPrice?: unknown;
  description?: unknown;
  imageUrl?: unknown;
}

export interface DefaultImageContext {
  nameAr?: string | null;
  description?: string | null;
  categorySlug?: string | null;
  categoryName?: string | null;
  kind?: string | null;
}

/** علامة الصورة الافتراضية الداخلية داخل الـ SVG المولّد. */
export const DEFAULT_PRODUCT_IMAGE_MARKER = 'diarb-negm-default-product';

const MAX_PRICE = 99999999.99; // حد عمود decimal(10,2)

/** تقريب لقرشين — نفس ما سيخزّنه العمود، فلا يمر سعر 0.001 فيُخزَّن 0.00. */
export function roundPrice(v: number): number {
  // نفس تقريب العمود العشري (R2-D102): النصف لأعلى كما في SQL.
  return round2(v);
}

export function isDefaultProductImage(v: unknown): boolean {
  return (
    typeof v === 'string' &&
    v.startsWith('data:image/svg+xml') &&
    v.includes(DEFAULT_PRODUCT_IMAGE_MARKER)
  );
}

/** رابط صورة آمن للإدخال والعرض: https كامل بلا مسافات، ≤2000 حرف.
 *  http مرفوض إدخالًا (R3-D302) ولا يُخدم من صف قديم — presentProductImage
 *  تستبدله بالافتراضي، وتعديل المنتج القديم لا ينحبس به. */
export function isSafeProductImageUrl(v: unknown): boolean {
  if (typeof v !== 'string') return false;
  const s = v.trim();
  if (!s || s.length > 2000 || /\s/.test(s)) return false;
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:' || !u.hostname) return false;
    // Coverage EX-P2-5: no credentials in the URL and no private /
    // loopback / link-local host — every customer's browser loads
    // this URL, so it must be a plain public https address.
    if (u.username || u.password) return false;
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (
      host === 'localhost' ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      host === '::1' ||
      /^127\./.test(host) ||
      /^10\./.test(host) ||
      /^192\.168\./.test(host) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
      /^169\.254\./.test(host) ||
      /^0\./.test(host) ||
      /^f[cd][0-9a-f]{2}:/.test(host) ||
      /^fe80:/.test(host)
    )
      return false;
    // Ultimate-security: a public product image must never point at
    // a sensitive (rx/receipt) storage object — the read-time signer
    // would otherwise re-publicise a private prescription/receipt.
    if (
      /\/storage\/v1\/object\/(?:public\/)?(?:photos-private|photos)\/(?:rx|receipt|document)\//.test(
        u.pathname,
      )
    )
      return false;
    return true;
  } catch {
    return false;
  }
}

/** Audit-api-edge H1 — public image fields beyond products
 *  (vendor profile, ads): same rule as products (https only,
 *  never a sensitive rx/receipt storage object), plus the
 *  downscaled data-URL fallback the frontend stores when photo
 *  storage is unconfigured. Empty/null is the caller's "no
 *  image" and passes here. */
export function isSafePublicImageUrl(v: unknown): boolean {
  if (v === undefined || v === null || v === '') return true;
  if (typeof v !== 'string') return false;
  const s = v.trim();
  if (!s) return true;
  if (s.startsWith('data:')) {
    // P2-2/P2-3: magic bytes + dimension caps + no EXIF/polyglot
    // tail, same as every other image path (was regex+length only,
    // so a tiny PNG declaring gigantic dimensions reached browsers).
    return s.length <= 2_000_000 && isSafeImageDataUrl(s);
  }
  return isSafeProductImageUrl(s);
}
/** Audit-api-edge H1 — a sensitive-photo field (receipt/proof/
 *  document) is user-writable text, so field-scoped signing alone
 *  would still let a planter store a VICTIM's rx/receipt storage
 *  URL in his own record and read it back signed. When the value
 *  IS a sensitive storage URL, its owner segment
 *  (`<kind>/<uploaderId>/…`) must be the writer himself — the
 *  legitimate flow always uploads as the same user who submits.
 *  Non-storage values (data URLs, external https) pass: they were
 *  never private-bucket objects. */
export function sensitivePhotoOwnerId(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  // Phase3 Team B: `document/` was missing here while the signer
  // (SENSITIVE_URL_RE) and downloadPrivate both treat it as
  // sensitive — a planter could store a victim's verification-doc
  // URL in his own receipt/proof field and read it back signed.
  // Empty/dot owner segments (receipt//<victim>/…, receipt/./…)
  // and percent-encoded owners fail closed via a sentinel that
  // never equals a real user id.
  const m = v.match(
    /\/storage\/v1\/object\/(?:public\/)?(?:photos-private|photos)\/(?:rx|receipt|document)\/([^/\s"'<>?#]*)\//,
  );
  if (!m) return null;
  let owner = m[1];
  try {
    owner = decodeURIComponent(owner);
  } catch {
    return '__invalid__';
  }
  if (!owner || owner === '.' || owner === '..' || /[/\\%]/.test(owner)) {
    return '__invalid__';
  }
  return owner;
}
export function isOwnSensitivePhotoUrl(v: unknown, userId: string): boolean {
  if (typeof v !== 'string') return true;
  // Phase4 permsec2 (signer-oracle bypass): checking only the FIRST
  // sensitive URL let a planter prefix his OWN receipt URL and embed
  // a victim's after it (space- or ?u=-separated) — the read-side
  // signer rewrites EVERY match in a sensitive field, so the victim
  // URL came back signed. Every sensitive storage URL in the value
  // must belong to the writer; any foreign/invalid owner fails.
  const re =
    /\/storage\/v1\/object\/(?:public\/)?(?:photos-private|photos)\/(?:rx|receipt|document)\/([^/\s"'<>?#]*)\//g;
  for (const m of v.matchAll(re)) {
    let owner = m[1];
    try {
      owner = decodeURIComponent(owner);
    } catch {
      return false;
    }
    if (!owner || owner === '.' || owner === '..' || /[/\\%]/.test(owner))
      return false;
    if (owner !== userId) return false;
  }
  return true;
}
export const SENSITIVE_PHOTO_NOT_OWN_ERROR_AR =
  'رابط صورة الإيصال ده مش بتاعك — ارفع الصورة من حسابك وحاول تاني.';
export const PUBLIC_IMAGE_URL_ERROR_AR =
  'رابط الصورة لازم يكون رابط إنترنت كامل يبدأ بـ https:// — أو سيبه فاضي.';

/**
 * فحص العقد على القيم النهائية (إنشاء: المُدخلة؛ تعديل: المدمجة مع
 * الحالي — فتعديل منتج قديم ناقص يلزم إكمال الوصف والسعر، والتعديل
 * لا يفرّغ أيًا منهما). يرجع رسالة عربية أو null لو سليم.
 * الصورة الفارغة/الافتراضية سليمة (تُستبدل بافتراضي)؛ غير الآمنة خطأ.
 */
export function productContractError(
  input: ProductContractInput,
): string | null {
  if (
    input.nameAr !== undefined &&
    (typeof input.nameAr !== 'string' || !input.nameAr.trim())
  ) {
    return 'اسم المنتج إجباري — اكتب اسم المنتج قبل الحفظ.';
  }
  const price =
    typeof input.price === 'string' ? Number(input.price) : input.price;
  if (
    typeof price !== 'number' ||
    !Number.isFinite(price) ||
    roundPrice(price) <= 0
  ) {
    return 'سعر المنتج لازم يكون أكبر من صفر — اكتب سعرًا صحيحًا بالجنيه قبل الحفظ.';
  }
  if (price > MAX_PRICE) return 'السعر كبير أوي — راجع الرقم.';
  if (
    input.oldPrice !== undefined &&
    input.oldPrice !== null &&
    input.oldPrice !== ''
  ) {
    const old =
      typeof input.oldPrice === 'string'
        ? Number(input.oldPrice)
        : input.oldPrice;
    if (
      typeof old !== 'number' ||
      !Number.isFinite(old) ||
      roundPrice(old) <= roundPrice(price)
    ) {
      return 'السعر قبل الخصم لازم يكون أكبر من السعر الحالي — عدّله أو سيبه فاضي لو مفيش خصم.';
    }
    if (old > MAX_PRICE) return 'السعر قبل الخصم كبير أوي — راجع الرقم.';
  }
  // Ahmed 2026-12-15 (إضافة سريعة): الوصف اختياري ويُكمل بعدين —
  // الاسم والسعر بس إجباريان. وصف غير نصي (نوع غلط) مرفوض، والفارغ سليم.
  if (
    input.description !== undefined &&
    input.description !== null &&
    typeof input.description !== 'string'
  ) {
    return 'وصف المنتج لازم يكون نصًا — اكتبه أو سيبه فاضي وكمّله بعدين.';
  }
  const img = input.imageUrl;
  if (
    img !== undefined &&
    img !== null &&
    img !== '' &&
    !isDefaultProductImage(img) &&
    !isSafeProductImageUrl(img)
  ) {
    return 'رابط الصورة لازم يكون رابط إنترنت كامل يبدأ بـ https:// — أو سيبه فاضي وهنحط صورة افتراضية مناسبة.';
  }
  return null;
}

/* ---------- الصورة الافتراضية الداخلية ---------- */

interface Theme {
  label: string;
  from: string;
  to: string;
  glyph: string;
}

/** ثيمات حسب كلمات الاسم/الوصف أولًا (الأقرب للمنتج)، ثم القسم، ثم النوع. */
const KEYWORD_THEMES: Array<[RegExp, Theme]> = [
  [
    /فراخ|دجاج|كفتة|كباب|لحم|مشوي|شاورما|برجر|بيتزا|مكرونة|رز|أرز|سمك|جمبري|ساندويتش|فطار|غدا|عشا|وجبة|أكل|طعام|حلويات|كنافة|كيك|عصير|قهوة|شاي|مشروب/,
    { label: 'أكل ومشروبات', from: '#b3541e', to: '#7a2e0e', glyph: '🍽' },
  ],
  [
    /دواء|فيتامين|كريم|صيدل|مسكن|مضاد|شراب|حبوب|مرهم|قطرة|تحليل|طبي/,
    { label: 'صحة وصيدلية', from: '#0e7a5f', to: '#084c3a', glyph: '✚' },
  ],
  [
    /عباية|فستان|قميص|بنطلون|ملابس|أزياء|حجاب|طرحة|حذاء|شنطة|جاكيت|تيشيرت/,
    { label: 'ملابس وأزياء', from: '#7a3b69', to: '#4a1f3f', glyph: '👗' },
  ],
  [
    /موبايل|هاتف|شاشة|بطارية|سماعة|شاحن|لابتوب|كمبيوتر|إلكترون/,
    {
      label: 'موبايلات وإلكترونيات',
      from: '#205c8a',
      to: '#123a5c',
      glyph: '📱',
    },
  ],
  [
    /سيارة|عربية|إطار|بطارية سيارة|ميكانيكا|غسيل سيارات|صيانة سيارات/,
    { label: 'سيارات وصيانة', from: '#3d4a5c', to: '#1f2733', glyph: '🚗' },
  ],
  [
    /سباكة|سباك|كهرباء|كهربائي|نجارة|دهان|تكييف|صيانة منزلية|تنظيف/,
    { label: 'خدمات منزلية', from: '#a35a10', to: '#6b3a08', glyph: '🔧' },
  ],
  [
    /كورس|دورة|درس|تعليم|تدريب|حصة|مدرسة|حضانة|لغة|رياضيات/,
    { label: 'تعليم وتدريب', from: '#2e5e8c', to: '#1a3a5c', glyph: '📚' },
  ],
  [
    /ملعب|كورة|رياضة|جيم|لياقة|سباحة|تنس/,
    { label: 'رياضة وملاعب', from: '#1e7a34', to: '#0f4d20', glyph: '⚽' },
  ],
  [
    /شقة|عقار|أرض|محل للإيجار|فيلا|سكن/,
    { label: 'عقارات', from: '#5c4a2e', to: '#382c1a', glyph: '🏠' },
  ],
  [
    /عطر|برفان|مكياج|تجميل|عناية بالبشرة/,
    { label: 'عناية وتجميل', from: '#8c2e5e', to: '#5c1a3d', glyph: '✦' },
  ],
  [
    /خضار|فاكهة|طماطم|بطاطس|بصل|سوبر ماركت|بقالة|زيت|سكر|دقيق/,
    { label: 'مواد غذائية', from: '#4a7a1e', to: '#2e4d10', glyph: '🧺' },
  ],
];

const CATEGORY_THEMES: Record<string, Theme> = {
  restaurants: {
    label: 'مطاعم وكافيهات',
    from: '#b3541e',
    to: '#7a2e0e',
    glyph: '🍽',
  },
  fashion: {
    label: 'ملابس وأزياء',
    from: '#7a3b69',
    to: '#4a1f3f',
    glyph: '👗',
  },
  mobiles: {
    label: 'موبايلات وإلكترونيات',
    from: '#205c8a',
    to: '#123a5c',
    glyph: '📱',
  },
  doctors: {
    label: 'أطباء وعيادات',
    from: '#0e7a5f',
    to: '#084c3a',
    glyph: '✚',
  },
  pharmacies: { label: 'صيدليات', from: '#0e7a5f', to: '#084c3a', glyph: '✚' },
  supermarkets: {
    label: 'سوبر ماركت',
    from: '#4a7a1e',
    to: '#2e4d10',
    glyph: '🧺',
  },
  'real-estate': {
    label: 'عقارات',
    from: '#5c4a2e',
    to: '#382c1a',
    glyph: '🏠',
  },
  cars: {
    label: 'سيارات ومركبات',
    from: '#3d4a5c',
    to: '#1f2733',
    glyph: '🚗',
  },
  jobs: { label: 'وظائف وتوظيف', from: '#3d4a5c', to: '#1f2733', glyph: '💼' },
  education: { label: 'تعليم', from: '#2e5e8c', to: '#1a3a5c', glyph: '📚' },
  'home-services': {
    label: 'خدمات منزلية',
    from: '#a35a10',
    to: '#6b3a08',
    glyph: '🔧',
  },
  events: {
    label: 'مناسبات وأفراح',
    from: '#8c2e5e',
    to: '#5c1a3d',
    glyph: '🎉',
  },
  transport: {
    label: 'نقل وتوصيل',
    from: '#205c8a',
    to: '#123a5c',
    glyph: '🚚',
  },
  shops: { label: 'محلات ومولات', from: '#11603f', to: '#0a3d28', glyph: '🛍' },
  classifieds: {
    label: 'إعلانات مبوبة',
    from: '#5c4a2e',
    to: '#382c1a',
    glyph: '🏷',
  },
  sports: {
    label: 'ملاعب ورياضة',
    from: '#1e7a34',
    to: '#0f4d20',
    glyph: '⚽',
  },
  outings: {
    label: 'خروجات وألعاب',
    from: '#7a3b69',
    to: '#4a1f3f',
    glyph: '🎮',
  },
};

function xmlEscape(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * صورة افتراضية داخلية (SVG data URI مولّد خادميًا): تدرّج بلون القسم/
 * الموضوع + رمز + اسم المنتج + تسمية القسم/النوع. بلا أي رابط خارجي
 * وبلا صور أشخاص، فلا تنكسر ولا تخالف قاعدة الحجاب.
 */
export function defaultProductImage(ctx: DefaultImageContext): string {
  const hay = `${ctx.nameAr ?? ''} ${ctx.description ?? ''}`;
  const theme =
    KEYWORD_THEMES.find(([re]) => re.test(hay))?.[1] ??
    (ctx.categorySlug ? CATEGORY_THEMES[ctx.categorySlug] : undefined) ??
    (ctx.kind === 'service'
      ? { label: 'خدمة', from: '#a35a10', to: '#6b3a08', glyph: '🔧' }
      : { label: 'منتج', from: '#11603f', to: '#0a3d28', glyph: '🛍' });
  const name = (ctx.nameAr ?? '').trim().slice(0, 42) || theme.label;
  const sub = (ctx.categoryName ?? '').trim() || theme.label;
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="480" viewBox="0 0 640 480">` +
    `<!--${DEFAULT_PRODUCT_IMAGE_MARKER}-->` +
    `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">` +
    `<stop offset="0" stop-color="${theme.from}"/><stop offset="1" stop-color="${theme.to}"/>` +
    `</linearGradient></defs>` +
    `<rect width="640" height="480" fill="url(#g)"/>` +
    `<circle cx="320" cy="185" r="92" fill="rgba(255,255,255,0.16)"/>` +
    `<text x="320" y="225" font-size="104" text-anchor="middle">${theme.glyph}</text>` +
    `<text x="320" y="345" font-family="sans-serif" font-size="40" font-weight="bold" fill="#ffffff" text-anchor="middle">${xmlEscape(name)}</text>` +
    `<text x="320" y="398" font-family="sans-serif" font-size="27" fill="rgba(255,255,255,0.85)" text-anchor="middle">${xmlEscape(sub)}</text>` +
    `</svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

/**
 * صورة العرض لأي قراءة: صورة صاحبها الآمنة كما هي؛ الفارغة أو غير
 * الآمنة (صف قديم بـ javascript: مثلًا) تُستبدل بالافتراضي عند
 * العرض فقط — الصف القديم يبقى حيًا وظاهرًا بلا حذف ولا إيقاف.
 */
export function presentProductImage(
  row: { imageUrl?: string | null } & DefaultImageContext,
): string {
  if (
    row.imageUrl &&
    (isSafeProductImageUrl(row.imageUrl) || isDefaultProductImage(row.imageUrl))
  ) {
    return row.imageUrl;
  }
  return defaultProductImage(row);
}

/**
 * صورة الكتابة: مُدخلة آمنة تُحفظ كما هي؛ فارغة/افتراضية راجعة من
 * الواجهة تُولَّد من جديد من بيانات المنتج النهائية. (غير الآمنة
 * يرفضها productContractError قبل الوصول هنا.)
 */
export function resolveProductImageForWrite(
  input: unknown,
  ctx: DefaultImageContext,
): string {
  if (
    typeof input === 'string' &&
    input.trim() &&
    !isDefaultProductImage(input) &&
    isSafeProductImageUrl(input)
  ) {
    return input.trim();
  }
  return defaultProductImage(ctx);
}
