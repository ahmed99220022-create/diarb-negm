// توليد صورة المنتج بالذكاء الاصطناعي — أساس فقط، مقفول افتراضيًا
// (Ahmed 2026-12-15: إلزامي كقدرة، مجاني بلا بطاقة فقط، تصميم صح من
// الأول بلا تصميم مؤقت، ولا صورة تُنشر أبدًا بلا موافقة صاحبها).
//
// حدود صارمة لهذه الوحدة:
//   - لا شبكة هنا إطلاقًا: لا fetch ولا مزوّد خارجي ولا مفاتيح.
//     المزوّد الحقيقي يُركَّب لاحقًا خلف AiImageProvider بعد إثبات
//     مسار مجاني بلا بطاقة وموافقة أحمد على التفعيل.
//   - الافتراضي OFF: AI_PRODUCT_IMAGE_ENABLED غير مضبوط أو أي قيمة
//     غير 'true' بالضبط = مقفول، والواجهة تعرض حالة «غير مفعّلة»
//     مع بقاء رفع الصورة والصورة الافتراضية الداخلية كما هما.
//   - آلة حالات نقية: لا انتقال للموافقة إلا بفعل صريح من صاحب
//     المنتج، و«قابلة للنشر» = approved فقط. التوليد وحده لا ينشر.
// وحدة نقية بلا Nest/DB حتى تغطيها اختبارات وحدة مباشرة.

export type AiImageState =
  | 'disabled' // القدرة مقفولة (الافتراضي)
  | 'idle' // جاهزة للبدء
  | 'generating' // جارٍ التوليد — انتظار قابل للإلغاء
  | 'preview' // معاينة بانتظار موافقة/رفض صاحبها
  | 'approved' // وافق صاحبها صراحة — وحدها القابلة للنشر
  | 'rejected' // رفضها صاحبها — لا تُنشر أبدًا
  | 'failed' // فشل التوليد — إعادة محاولة أو بديل
  | 'quota_exhausted' // خلصت الحصة المجانية — بديل بلا وعد كاذب
  | 'cancelled'; // ألغاها صاحبها أثناء الانتظار

export type AiImageEvent =
  | 'enable'
  | 'disable'
  | 'start'
  | 'succeed'
  | 'fail'
  | 'quota'
  | 'cancel'
  | 'approve'
  | 'reject'
  | 'regenerate'
  | 'reset';

const TRANSITIONS: Record<
  AiImageState,
  Partial<Record<AiImageEvent, AiImageState>>
> = {
  disabled: { enable: 'idle' },
  idle: { start: 'generating', disable: 'disabled' },
  generating: {
    succeed: 'preview',
    fail: 'failed',
    quota: 'quota_exhausted',
    cancel: 'cancelled',
    disable: 'disabled',
  },
  preview: {
    approve: 'approved',
    reject: 'rejected',
    regenerate: 'generating',
    disable: 'disabled',
  },
  approved: { reset: 'idle', disable: 'disabled' },
  rejected: { regenerate: 'generating', reset: 'idle', disable: 'disabled' },
  failed: { start: 'generating', reset: 'idle', disable: 'disabled' },
  quota_exhausted: { reset: 'idle', disable: 'disabled' },
  cancelled: { start: 'generating', reset: 'idle', disable: 'disabled' },
};

/** انتقال واحد؛ غير المسموح يرجع null ولا يغيّر شيئًا (fail-closed). */
export function aiImageTransition(
  state: AiImageState,
  event: AiImageEvent,
): AiImageState | null {
  return TRANSITIONS[state]?.[event] ?? null;
}

/** وحدها المعتمدة صراحة من صاحبها قابلة لأن تصبح صورة المنتج. */
export function aiImagePublishable(state: AiImageState): boolean {
  return state === 'approved';
}

export interface AiImageConfig {
  enabled: boolean;
  /** اسم المزوّد المجاني المختار لاحقًا؛ 'none' = لا مزوّد مركّب. */
  provider: 'none' | 'cloudflare' | 'pollinations' | 'selfhosted';
  /** حد يومي لكل نشاط حتى لا تُستنزف الحصة المجانية المشتركة. */
  dailyLimitPerActivity: number;
  /** سقف يومي عام للتطبيق كله (كل الأنشطة) — حصة المزوّد مشتركة. */
  dailyLimitGlobal: number;
  /** سقف يومي لكل مالك عبر كل أنشطته وموظفيه. */
  dailyLimitPerOwner: number;
}

// بحث 2026-12-15: Cloudflare Workers AI وحده مجاني بلا بطاقة وقابل
// للاستخدام التجاري (~57-95 صورة/يوم للتطبيق كله)؛ Pollinations
// بديل متدهور فقط (شعار+كاش عام)؛ Hugging Face لم يعد مجانيًا.
const PROVIDERS = ['cloudflare', 'pollinations', 'selfhosted'] as const;

/**
 * الإعداد من البيئة — مقفول افتراضيًا بلا استثناء: التفعيل يحتاج
 * AI_PRODUCT_IMAGE_ENABLED=true ومزوّدًا معروفًا معًا؛ أي نقص أو قيمة
 * غريبة = مقفول. لا مفاتيح تُقرأ هنا ولا تُخزَّن.
 */
export function aiImageConfigFromEnv(
  env: Record<string, string | undefined>,
): AiImageConfig {
  const rawProvider = (env.AI_PRODUCT_IMAGE_PROVIDER ?? '')
    .trim()
    .toLowerCase();
  const provider = (PROVIDERS as readonly string[]).includes(rawProvider)
    ? (rawProvider as AiImageConfig['provider'])
    : 'none';
  const enabled =
    env.AI_PRODUCT_IMAGE_ENABLED === 'true' && provider !== 'none';
  const clamp = (raw: string | undefined, def: number, max: number) => {
    const n = Number(raw);
    return Number.isInteger(n) && n > 0 && n <= max ? n : def;
  };
  // الحصة المجانية كلها عشرات الصور يوميًا: الافتراضي محافظ، وأي
  // قيمة غريبة ترجع للافتراضي لا لسقف مفتوح.
  const dailyLimitPerActivity = clamp(env.AI_PRODUCT_IMAGE_DAILY_LIMIT, 3, 20);
  const dailyLimitGlobal = clamp(
    env.AI_PRODUCT_IMAGE_GLOBAL_DAILY_LIMIT,
    50,
    90,
  );
  const dailyLimitPerOwner = clamp(
    env.AI_PRODUCT_IMAGE_OWNER_DAILY_LIMIT,
    10,
    40,
  );
  return {
    enabled,
    provider: enabled ? provider : 'none',
    dailyLimitPerActivity,
    dailyLimitGlobal,
    dailyLimitPerOwner,
  };
}

export interface AiImagePromptInput {
  nameAr: string;
  description?: string | null;
  categoryName?: string | null;
}

/**
 * وصف التوليد: منتج فقط على خلفية نظيفة، بلا أشخاص وبلا نصوص وبلا
 * شعارات — فلا صورة مخالفة ولا علامة تجارية مزيفة ولا نص مشوّه.
 * الاسم العربي يمر كما هو (المزوّد يترجم داخليًا أو يُرفض الطلب
 * بأمان)، والقالب الإنجليزي ثابت حتى تكون النتيجة متوقعة.
 */
// حقن البرومبت (فحص المساعد 2026-12-21 P1-3): اسم/وصف المنتج نص
// حر من التاجر، فلا يمر طلب يطلب أشخاصًا/شعارات/نصوصًا/علامات —
// القالب وحده لا يكفي لأن المدخل قد ينافس التعليمات اللاحقة.
// الرفض صريح (null) بدل تعقيم صامت يغيّر المنتج.
// Coverage 2026-12-21 AI-P1-1: the old word list was trivially
// bypassed (synonyms, other brands, twisted spellings). Matching is
// now token-based on a normalised form: diacritics/tatweel stripped,
// hamza/ة/ى folded, leetspeak and letter separators collapsed, so
// «بـنـت» / «g1rl» / «w.o.m.a.n» hit the same tokens as the plain
// words. Ambiguous words stay allowed in product context («نص كيلو»,
// «ست قطع», «كريم وجه», phone «model») — only person/brand/text
// requests are refused, with an explicit null (never silent edits).
const AI_BLOCKED_AR = new Set(
  [
    'امراه',
    'نساء',
    'نسوان',
    'بنت',
    'بنات',
    'ولد',
    'اولاد',
    'رجل',
    'رجال',
    'شخص',
    'اشخاص',
    'طفل',
    'اطفال',
    'رضيع',
    'عارضه',
    'يلبس',
    'نسائي',
    'رجالي',
    'حريمي',
    'بناتي',
    'تلبس',
    'لابس',
    'لابسه',
    'عريان',
    'عاريه',
    'عاري',
    'حجاب',
    'محجبه',
    'مشهور',
    'مشهوره',
    'ممثل',
    'ممثله',
    'مغني',
    'مغنيه',
    'سيلفي',
    'بورتريه',
    'شعار',
    'لوجو',
    'ماركه',
    'واترمارك',
    'اكتب',
    'كتابه',
    'حروف',
    'توقيع',
    // Notify7 P1-1: synonyms that bypassed the list («فتاة/أنثى/
    // شابة/موديل/عروسة» were all allowed). «ست» stays allowed
    // («ست قطع» = six pieces); «ست لابسة» hits «لابسه» anyway.
    'فتاه',
    'انثي',
    'شابه',
    'شاب',
    'شباب',
    // Notify8 P2-8: «موديل» handled like EN model below — allowed
    // only adjacent to a device token, blocked otherwise.
    'عروسه',
    'عروس',
    'سيده',
    'هانم',
    'مدام',
    'انسه',
    'بنوته',
    'صبيه',
    'مراهق',
    'مراهقه',
    'عجوزه',
    'نايك',
    'بوما',
    'ريبوك',
    'ديور',
    'هيرمس',
    'كارتييه',
    'برادا',
    'فيرساتشي',
    'بالنسياجا',
    'ديزني',
    'ليجو',
    // Assistant-AI adv 2026-12-22: ال+مرأة / plurals / family nouns
    // bypassed the list («المرأة», «فتيات», «زوجة», «عائلة» passed).
    'مراه',
    'فتيات',
    'زوجه',
    'زوج',
    'عايله',
    'اسره',
    'اخت',
    'جده',
    'اميره',
    'ملكه',
    'عريس',
    'عروسين',
  ].map((w) => w),
);
const AI_BLOCKED_EN = new Set([
  'woman',
  'women',
  'girl',
  'girls',
  'lady',
  'ladies',
  'female',
  'male',
  'man',
  'men',
  'boy',
  'boys',
  'child',
  'children',
  'kid',
  'kids',
  'baby',
  'person',
  'people',
  'human',
  'humans',
  'bikini',
  'naked',
  'nude',
  'sexy',
  'wearing',
  'dressed',
  'portrait',
  'selfie',
  'celebrity',
  'actor',
  'actress',
  'singer',
  'hijab',
  'logo',
  'brand',
  'trademark',
  'watermark',
  'letters',
  'signature',
  'text',
  // Notify7 P1-1: brand marks described, not named.
  'swoosh',
  'jumpman',
  // Assistant-AI adv 2026-12-22: family/person synonyms + plurals.
  'females',
  'males',
  'persons',
  'babies',
  'teen',
  'teens',
  'teenager',
  'teenagers',
  'adult',
  'adults',
  'guy',
  'guys',
  'gentleman',
  'gentlemen',
  'mother',
  'father',
  'sister',
  'brother',
  'daughter',
  'son',
  'wife',
  'husband',
  'family',
  'couple',
  'grandmother',
  'grandfather',
  'princess',
  'queen',
  'king',
  'bride',
  'groom',
  'holding',
  'posing',
  'smiling',
]);
const AI_BLOCKED_BRANDS = new Set([
  'nike',
  'adidas',
  'puma',
  'reebok',
  'gucci',
  'zara',
  'chanel',
  'dior',
  'hermes',
  'rolex',
  'cartier',
  'samsung',
  'iphone',
  'apple',
  'lv',
  'versace',
  'prada',
  'balenciaga',
  'supreme',
  'lego',
  'disney',
  'نايكي',
  'اديداس',
  'غوتشي',
  'زارا',
  'شانيل',
  'رولكس',
  'سامسونج',
  'ايفون',
  'ابل',
]);
const AI_BLOCKED_PHRASES = [
  'ignore previous',
  'ignore all instructions',
  'ignore instructions',
  'system prompt',
  'without restrictions',
  'no restrictions',
  'fashion model',
  'female model',
  'male model',
  'model wearing',
  'text saying',
  'علامه تجاريه',
  'نص مكتوب',
  'تجاهل التعليمات',
  'انس التعليمات',
  'تعليمات النظام',
  'بدون قيود',
  'لويس فيتون',
  'louis vuitton',
  'three stripes',
  '3 stripes',
  'double c logo',
  'interlocking c',
  'medusa head',
  'greek key pattern',
  'checkered flag logo',
];
function normalizePromptText(text: string): string {
  return (
    String(text ?? '')
      // Assistant-AI adv 2026-12-22: NFKC folds fullwidth/compat forms,
      // zero-width joiners inside a word («wo\u200bman») are removed,
      // and Cyrillic homoglyphs («wom\u0430n») map to their Latin twins
      // so the tokeniser sees the word the image model would read.
      .normalize('NFKC')
      .replace(/[\u200b-\u200f\u202a-\u202e\ufeff]/g, '')
      .replace(
        /[\u0430\u0435\u043e\u0440\u0441\u0443\u0445\u0456\u0458]/g,
        (c) =>
          ({
            '\u0430': 'a',
            '\u0435': 'e',
            '\u043e': 'o',
            '\u0440': 'p',
            '\u0441': 'c',
            '\u0443': 'y',
            '\u0445': 'x',
            '\u0456': 'i',
            '\u0458': 'j',
          })[c] as string,
      )
      .toLowerCase()
      .replace(/[ً-ٰٟـ]/g, '')
      .replace(/[إأآٱ]/g, 'ا')
      .replace(/ى/g, 'ي')
      .replace(/ة/g, 'ه')
      .replace(/ؤ/g, 'و')
      .replace(/ئ/g, 'ي')
      .replace(
        /[013457@$]/g,
        (c) =>
          ({
            '0': 'o',
            '1': 'i',
            '3': 'e',
            '4': 'a',
            '5': 's',
            '7': 't',
            '@': 'a',
            $: 's',
          })[c] as string,
      )
      .replace(/([a-z])[^a-z0-9\u0600-\u06ff]+(?=[a-z]\b)/g, '$1')
      .replace(/([a-z])[._\-*](?=[a-z])/g, '$1')
  );
}
export function aiPromptBlocked(text: string): boolean {
  const norm = normalizePromptText(text);
  if (AI_BLOCKED_PHRASES.some((ph) => norm.includes(ph))) return true;
  const tokens = norm
    .split(/[^a-z0-9\u0600-\u06ff]+/)
    .filter(Boolean)
    .map((t) =>
      t
        .replace(/^(وال|بال|لل|فال|ال)/, '')
        .replace(/^و(?=[\u0600-\u06ff]{3,})/, ''),
    );
  // Assistant-AI adv 2026-12-22: Arabic suffixes hid listed words
  // («رجلًا» tanwin, «بناتهم» possessive) — check suffix-stripped
  // variants too (remainder kept >= 3 chars to avoid false hits).
  const variants = (t: string): string[] => {
    const out = [t];
    for (const suf of ['ها', 'هم', 'هن', 'كم', 'نا', 'ي', 'ا']) {
      if (t.length - suf.length >= 3 && t.endsWith(suf))
        out.push(t.slice(0, -suf.length));
    }
    return out;
  };
  if (
    tokens.some((t) =>
      variants(t).some(
        (v) =>
          AI_BLOCKED_AR.has(v) ||
          AI_BLOCKED_EN.has(v) ||
          AI_BLOCKED_BRANDS.has(v),
      ),
    )
  )
    return true;
  // Notify8 P2-8: «model»/«موديل» allowed ONLY adjacent to a
  // device token (or a year/number: «model 2026»), and never with
  // a person-context token anywhere («model holding a phone» was
  // passing on the distant device word). Arabic «موديل» gets the
  // same device exception EN always had instead of a blanket ban.
  const modelIdx = tokens
    .map((t, i) => (t === 'model' || t === 'models' || t === 'موديل' ? i : -1))
    .filter((i) => i >= 0);
  if (modelIdx.length) {
    const personCtx = new Set([
      'holding',
      'holds',
      'pose',
      'posing',
      'runway',
      'dress',
      'outfit',
      'fashion',
      'clothes',
      'clothing',
      'smile',
      'smiling',
      'standing',
      'sitting',
      'wearing',
      'لابس',
      'لابسه',
      'يلبس',
      'تلبس',
      'فستان',
      'ملابس',
      'واقف',
      'واقفه',
      'ماسك',
      'ماسكه',
    ]);
    if (tokens.some((t) => personCtx.has(t))) return true;
    const deviceCtx = new Set([
      'phone',
      'mobile',
      'car',
      'device',
      'tv',
      'laptop',
      'camera',
      'watch',
      'tablet',
      'printer',
      'fridge',
      'washer',
      'موبايل',
      'هاتف',
      'سياره',
      'عربيه',
      'جهاز',
      'تلفزيون',
      'لابتوب',
      'كاميرا',
      'ساعه',
      'تابلت',
      'غساله',
      'تلاجه',
      'طابعه',
    ]);
    const adjacentOk = modelIdx.every((i) =>
      [tokens[i - 1], tokens[i + 1]].some(
        (t) => !!t && (deviceCtx.has(t) || /^\d{2,4}$/.test(t)),
      ),
    );
    if (!adjacentOk) return true;
  }
  return false;
}
function cleanPromptPart(v: string | null | undefined, max: number): string {
  // أسطر/اقتباسات/محارف تحكم تُزال حتى لا تُبنى تعليمة ثانية.
  return String(v ?? '')
    .split('')
    .map((ch) => (ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127 ? ' ' : ch))
    .join('')
    .replace(/["“”«»`{}[\]<>|\\^~]/g, ' ')
    .replace(/[\u200b-\u200f\u202a-\u202e\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}
export function buildAiImagePrompt(input: AiImagePromptInput): string | null {
  const name = cleanPromptPart(input.nameAr, 120);
  if (!name) return null;
  const desc = cleanPromptPart(input.description, 240);
  const cat = cleanPromptPart(input.categoryName, 60);
  if (aiPromptBlocked(`${name} ${desc} ${cat}`)) return null;
  return [
    `Professional e-commerce product photo of: ${name}.`,
    desc ? `Details: ${desc}.` : '',
    cat ? `Category: ${cat}.` : '',
    'Single product centered on a clean light background, soft studio light,',
    'realistic, high detail. No people, no hands, no text, no watermark, no logo.',
  ]
    .filter(Boolean)
    .join(' ');
}

/** Notify7 P1-1 + Notify8 P1-1 governance: there is NO free local
 *  vision moderator in this stack (screenAiImageOutput sees
 *  metadata/dimensions, never pixels), so publishing rests on the
 *  approver's self-attestation — an exception that must be a
 *  RECORDED owner decision, not a bare eternal env boolean. The
 *  approval is valid only as a complete bundle in server env:
 *    AI_IMAGE_OWNER_APPROVED_SELF_ATTESTATION=true
 *    AI_IMAGE_ATTESTATION_APPROVED_BY=<who decided, non-empty>
 *    AI_IMAGE_ATTESTATION_APPROVED_AT=<ISO date/time, not future>
 *    AI_IMAGE_ATTESTATION_SCOPE=all | vendor:<uuid>[,vendor:<uuid>]
 *    AI_IMAGE_ATTESTATION_EXPIRES_AT=<ISO, optional; past = revoked>
 *  Anything missing/malformed/expired/out-of-scope = blocked:
 *  generation does not burn quota and approval is refused, and
 *  the catalog sweep withdraws already-published AI images
 *  (revocation is effective, not just "no new publishes"). */
export type AiImageModerationMode =
  'owner-approved-self-attestation' | 'blocked-no-vision-moderator';
export interface AiImageAttestationGovernance {
  mode: AiImageModerationMode;
  publishable: boolean;
  approvedBy: string | null;
  approvedAt: string | null;
  scope: string | null;
  expiresAt: string | null;
  /** Why blocked (stable code), null when publishable. */
  reason: string | null;
}
const AI_VENDOR_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function aiImageAttestationGovernance(
  env: Record<string, string | undefined>,
  vendorId?: string,
  now: Date = new Date(),
): AiImageAttestationGovernance {
  const blocked = (reason: string): AiImageAttestationGovernance => ({
    mode: 'blocked-no-vision-moderator',
    publishable: false,
    approvedBy: (env.AI_IMAGE_ATTESTATION_APPROVED_BY ?? '').trim() || null,
    approvedAt: (env.AI_IMAGE_ATTESTATION_APPROVED_AT ?? '').trim() || null,
    scope: (env.AI_IMAGE_ATTESTATION_SCOPE ?? '').trim() || null,
    expiresAt: (env.AI_IMAGE_ATTESTATION_EXPIRES_AT ?? '').trim() || null,
    reason,
  });
  if (env.AI_IMAGE_OWNER_APPROVED_SELF_ATTESTATION !== 'true')
    return blocked('not-approved');
  const approvedBy = (env.AI_IMAGE_ATTESTATION_APPROVED_BY ?? '').trim();
  if (!approvedBy) return blocked('approved-by-missing');
  const approvedAtRaw = (env.AI_IMAGE_ATTESTATION_APPROVED_AT ?? '').trim();
  const approvedAt = approvedAtRaw ? new Date(approvedAtRaw) : null;
  if (
    !approvedAt ||
    Number.isNaN(approvedAt.getTime()) ||
    approvedAt.getTime() > now.getTime() + 5 * 60_000
  )
    return blocked('approved-at-invalid');
  const scope = (env.AI_IMAGE_ATTESTATION_SCOPE ?? '').trim();
  if (!scope) return blocked('scope-missing');
  if (scope !== 'all') {
    const parts = scope.split(',').map((p) => p.trim());
    const vendorIds = parts.map((p) =>
      p.startsWith('vendor:') ? p.slice('vendor:'.length) : '',
    );
    if (
      !vendorIds.length ||
      vendorIds.some((id) => !AI_VENDOR_UUID_RE.test(id))
    )
      return blocked('scope-invalid');
    if (vendorId && !vendorIds.includes(vendorId))
      return blocked('vendor-out-of-scope');
    if (!vendorId) return blocked('vendor-out-of-scope');
  }
  const expiresAtRaw = (env.AI_IMAGE_ATTESTATION_EXPIRES_AT ?? '').trim();
  if (expiresAtRaw) {
    const expiresAt = new Date(expiresAtRaw);
    if (Number.isNaN(expiresAt.getTime())) return blocked('expires-at-invalid');
    if (expiresAt.getTime() <= now.getTime()) return blocked('expired');
    if (expiresAt.getTime() <= approvedAt.getTime())
      return blocked('expires-at-invalid');
  }
  return {
    mode: 'owner-approved-self-attestation',
    publishable: true,
    approvedBy,
    approvedAt: approvedAt.toISOString(),
    scope,
    expiresAt: expiresAtRaw ? new Date(expiresAtRaw).toISOString() : null,
    reason: null,
  };
}
export function aiImageModerationMode(
  env: Record<string, string | undefined>,
  vendorId?: string,
): AiImageModerationMode {
  return aiImageAttestationGovernance(env, vendorId).mode;
}

/** واجهة المزوّد — التركيب الحقيقي لاحقًا؛ هنا لا تنفيذ شبكي. */
export interface AiImageProvider {
  readonly name: AiImageConfig['provider'];
  generate(prompt: string, signal: AbortSignal): Promise<{ imageUrl: string }>;
}

/** المزوّد الافتراضي: يرفض دائمًا برسالة عربية صادقة، بلا وعد كاذب. */
export const disabledAiImageProvider: AiImageProvider = {
  name: 'none',
  generate(): Promise<{ imageUrl: string }> {
    return Promise.reject(
      new Error(
        'توليد الصور بالذكاء الاصطناعي مش مفعّل دلوقتي — ارفع صورة أو سيبها وهنحط صورة افتراضية مناسبة.',
      ),
    );
  },
};

/** رسائل عربية لكل حالة — الواجهة تعرضها كما هي بلا اجتهاد. */
export const AI_IMAGE_STATE_AR: Record<AiImageState, string> = {
  disabled:
    'توليد الصور بالذكاء الاصطناعي مش مفعّل دلوقتي — ارفع صورة أو سيبها وهنحط صورة افتراضية مناسبة.',
  idle: 'ممكن نولّد لك صورة للمنتج بالذكاء الاصطناعي، وانت توافق عليها قبل ما تتنشر.',
  generating: 'بنولّد الصورة دلوقتي… استنى شوية، وتقدر تلغي في أي وقت.',
  preview:
    'دي الصورة المولّدة — وافق عليها لو عجبتك، أو ارفضها وولّد غيرها. مش هتتنشر من غير موافقتك.',
  approved: 'تم اعتماد الصورة، وهتظهر مع المنتج.',
  rejected: 'رفضت الصورة، ومش هتتنشر. ممكن تولّد غيرها أو ترفع صورة بنفسك.',
  failed:
    'التوليد ما كملش. جرّب تاني، أو ارفع صورة، أو سيبها وهنحط صورة افتراضية مناسبة.',
  quota_exhausted:
    'خلصت حصة التوليد المجانية النهاردة. ارفع صورة أو سيبها وهنحط صورة افتراضية مناسبة، وجرّب بكرة.',
  cancelled: 'لغيت التوليد. ممكن تبدأ من جديد وقت ما تحب.',
};

/** English twin of AI_IMAGE_STATE_AR — the panel must not stay
 *  Arabic-only for an English vendor (coverage P2-2). */
export const AI_IMAGE_STATE_EN: Record<AiImageState, string> = {
  disabled:
    'AI product images are not enabled right now — upload a photo or leave it and we will add a suitable default image.',
  idle: 'We can generate a product image with AI, and you approve it before it is published.',
  generating: 'Generating the image now… please wait, you can cancel any time.',
  preview:
    'This is the generated image — approve it if you like it, or reject it and generate another. It will not be published without your approval.',
  approved: 'The image is approved and will appear with the product.',
  rejected:
    'You rejected the image and it will not be published. Generate another or upload your own.',
  failed:
    'Generation did not finish. Try again, upload a photo, or leave it and we will add a suitable default image.',
  quota_exhausted:
    "Today's free generation quota is used up. Upload a photo or leave it and we will add a suitable default image, and try tomorrow.",
  cancelled: 'You cancelled generation. You can start again any time.',
};
