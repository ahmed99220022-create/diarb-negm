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
  const dailyLimitPerActivity = clamp(env.AI_PRODUCT_IMAGE_DAILY_LIMIT, 3, 100);
  const dailyLimitGlobal = clamp(
    env.AI_PRODUCT_IMAGE_GLOBAL_DAILY_LIMIT,
    50,
    500,
  );
  const dailyLimitPerOwner = clamp(
    env.AI_PRODUCT_IMAGE_OWNER_DAILY_LIMIT,
    10,
    200,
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
const AI_PROMPT_BLOCKED =
  /(امرأة|امراه|رجل|شخص|أشخاص|اشخاص|وجه|عارضة|عارضه|موديل|يلبس|تلبس|لابس|شعار|لوجو|علامة تجارية|علامه تجاريه|نص مكتوب|اكتب|حروف|واترمارك|woman|women|man\b|person|people|face|model wearing|wearing|logo|brand|trademark|watermark|text saying|letters|nike|adidas|apple logo|samsung|gucci|zara)/i;
export function aiPromptBlocked(text: string): boolean {
  return AI_PROMPT_BLOCKED.test(String(text ?? ''));
}
function cleanPromptPart(v: string | null | undefined, max: number): string {
  // أسطر/اقتباسات/محارف تحكم تُزال حتى لا تُبنى تعليمة ثانية.
  return String(v ?? '')
    .split('')
    .map((ch) => (ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127 ? ' ' : ch))
    .join('')
    .replace(/["“”«»`]/g, ' ')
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

/** عدّاد حصة يومي بسيط لكل نشاط (ذاكرة العملية؛ الدائم لاحقًا مع التفعيل). */
export class AiImageDailyQuota {
  private counts = new Map<string, number>();
  constructor(private readonly limit: number) {}
  /** true لو لسه فيه حصة اليوم لهذا النشاط، ويحجز محاولة واحدة. */
  tryConsume(activityId: string, dayKey: string): boolean {
    const key = `${activityId}|${dayKey}`;
    const used = this.counts.get(key) ?? 0;
    if (used >= this.limit) return false;
    this.counts.set(key, used + 1);
    return true;
  }
  remaining(activityId: string, dayKey: string): number {
    return Math.max(
      0,
      this.limit - (this.counts.get(`${activityId}|${dayKey}`) ?? 0),
    );
  }
}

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
