// محوّل Cloudflare Workers AI لتوليد صورة المنتج — مركّب خلف بوابة
// مقفولة افتراضيًا (Ahmed 2026-12-15: مجاني بلا بطاقة فقط، ولا صورة
// تُنشر بلا موافقة صاحبها). لا حساب ولا مفتاح ولا شبكة في الاختبارات:
// الجلب يُحقن، والتفعيل يحتاج موافقة أحمد + حسابًا مجانيًا منه.
// الحصة المجانية ~10,000 Neuron/يوم (~57-95 صورة للتطبيق كله)؛
// تجاوزها = 429 بلا فاتورة مفاجئة، ويُعرض كـ quota_exhausted صادقًا.
import {
  AiImageConfig,
  AiImageDailyQuota,
  AiImageProvider,
  AiImageState,
  aiImageConfigFromEnv,
  aiImagePublishable,
  buildAiImagePrompt,
  AiImagePromptInput,
  disabledAiImageProvider,
} from './ai-product-image';

export const AI_IMAGE_LABEL_AR =
  'صورة مولّدة بالذكاء الاصطناعي — بانتظار موافقتك قبل النشر';
export const AI_IMAGE_LABEL_EN =
  'AI-generated image — pending your approval before publishing';
export const CLOUDFLARE_AI_MODEL = '@cf/black-forest-labs/flux-1-schnell';
/** وسم العميل بعد النشر — لا يضيع عند الموافقة (P1-3). */
export const AI_IMAGE_PUBLISHED_LABEL_AR = 'صورة مولّدة بالذكاء الاصطناعي';
export const AI_IMAGE_PUBLISHED_LABEL_EN = 'AI-generated image';
/** قائمة سماح النماذج (P2-7): env خاطئ لا يوجّه لنموذج غير صورة. */
export const CLOUDFLARE_AI_MODELS = [
  CLOUDFLARE_AI_MODEL,
  '@cf/stabilityai/stable-diffusion-xl-base-1.0',
  '@cf/lykon/dreamshaper-8-lcm',
] as const;
/** سقف رد المزوّد (P1-11): صورة منتج لا تحتاج أكثر من 2MB. */
export const AI_IMAGE_MAX_BYTES = 2 * 1024 * 1024;
export function aiImageBytesOk(buf: Buffer): string | null {
  if (!buf.length || buf.length > AI_IMAGE_MAX_BYTES) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg';
  if (
    buf.length > 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  )
    return 'image/png';
  if (
    buf.length > 12 &&
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WEBP'
  )
    return 'image/webp';
  return null;
}

export interface CloudflareAiSettings {
  accountId: string;
  apiToken: string;
  model: string;
}

/** إعدادات المزوّد من البيئة؛ أي نقص = null = مقفول (fail-closed). */
export function cloudflareSettingsFromEnv(
  env: Record<string, string | undefined>,
): CloudflareAiSettings | null {
  const accountId = (env.CLOUDFLARE_ACCOUNT_ID ?? '').trim();
  const apiToken = (env.CLOUDFLARE_WORKERS_AI_TOKEN ?? '').trim();
  if (!accountId || !apiToken) return null;
  const model =
    (env.AI_PRODUCT_IMAGE_MODEL ?? '').trim() || CLOUDFLARE_AI_MODEL;
  if (!(CLOUDFLARE_AI_MODELS as readonly string[]).includes(model)) return null;
  return { accountId, apiToken, model };
}

export type AiFetch = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    signal: AbortSignal;
  },
) => Promise<{
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
  arrayBuffer(): Promise<ArrayBuffer>;
}>;

export class AiImageQuotaError extends Error {}

/**
 * مزوّد Cloudflare الحقيقي. يُبنى فقط بإعدادات كاملة؛ بلا إعدادات
 * يرجع المزوّد المعطّل. الصورة ترجع data URL (base64) حتى تُحفظ
 * كمعاينة معلّقة، ولا تُنشر أبدًا من هنا.
 */
export function createCloudflareAiImageProvider(
  settings: CloudflareAiSettings,
  fetchFn: AiFetch,
): AiImageProvider {
  return {
    name: 'cloudflare',
    async generate(
      prompt: string,
      signal: AbortSignal,
    ): Promise<{ imageUrl: string }> {
      const modelPath = settings.model
        .split('/')
        .map((seg) => encodeURIComponent(seg).replace(/%40/g, '@'))
        .join('/');
      const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(settings.accountId)}/ai/run/${modelPath}`;
      const res = await fetchFn(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${settings.apiToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ prompt }),
        signal,
      });
      if (res.status === 429) throw new AiImageQuotaError('quota');
      if (!res.ok) throw new Error(`cloudflare-ai-${res.status}`);
      const declared = Number(res.headers.get('content-length') ?? 0);
      if (declared > AI_IMAGE_MAX_BYTES)
        throw new Error('cloudflare-ai-too-large');
      const type = res.headers.get('content-type') ?? '';
      if (type.startsWith('image/')) {
        const bytes = Buffer.from(await res.arrayBuffer());
        const real = aiImageBytesOk(bytes);
        if (!real) throw new Error('cloudflare-ai-invalid-image');
        return {
          imageUrl: `data:${real};base64,${bytes.toString('base64')}`,
        };
      }
      const body = (await res.json()) as { result?: { image?: string } };
      const image = body?.result?.image;
      if (!image || typeof image !== 'string')
        throw new Error('cloudflare-ai-empty');
      // لا نقبل data: كما هي من المزوّد — نفكّ ونفحص النوع الفعلي.
      const b64 = image.startsWith('data:')
        ? (image.split(',')[1] ?? '')
        : image;
      if (!b64 || b64.length > Math.ceil(AI_IMAGE_MAX_BYTES * 1.4))
        throw new Error('cloudflare-ai-too-large');
      const bytes = Buffer.from(b64, 'base64');
      const real = aiImageBytesOk(bytes);
      if (!real) throw new Error('cloudflare-ai-invalid-image');
      return {
        imageUrl: `data:${real};base64,${bytes.toString('base64')}`,
      };
    },
  };
}

/** اختيار المزوّد: مقفول إلا بتفعيل صريح + cloudflare + إعدادات كاملة. */
export function resolveAiImageProvider(
  env: Record<string, string | undefined>,
  fetchFn: AiFetch,
): { config: AiImageConfig; provider: AiImageProvider } {
  const config = aiImageConfigFromEnv(env);
  if (!config.enabled || config.provider !== 'cloudflare') {
    return {
      config: { ...config, enabled: false, provider: 'none' },
      provider: disabledAiImageProvider,
    };
  }
  const settings = cloudflareSettingsFromEnv(env);
  if (!settings) {
    return {
      config: { ...config, enabled: false, provider: 'none' },
      provider: disabledAiImageProvider,
    };
  }
  return {
    config,
    provider: createCloudflareAiImageProvider(settings, fetchFn),
  };
}

export interface AiImagePendingResult {
  state: AiImageState;
  publishable: boolean;
  labelAr: string;
  labelEn: string;
  imageUrl: string | null;
  quotaRemaining: number;
}

/**
 * توليد واحد معلّق للموافقة: يفحص البوابة والحصة قبل أي شبكة،
 * والنتيجة دائمًا preview غير قابلة للنشر حتى يوافق صاحبها صراحة.
 */
export async function generatePendingAiImage(args: {
  config: AiImageConfig;
  provider: AiImageProvider;
  quota: AiImageDailyQuota;
  activityId: string;
  dayKey: string;
  input: AiImagePromptInput;
  signal?: AbortSignal;
}): Promise<AiImagePendingResult> {
  const base = {
    publishable: false,
    labelAr: AI_IMAGE_LABEL_AR,
    labelEn: AI_IMAGE_LABEL_EN,
    imageUrl: null,
    quotaRemaining: args.quota.remaining(args.activityId, args.dayKey),
  };
  if (!args.config.enabled || args.provider.name === 'none') {
    return { ...base, state: 'disabled' };
  }
  const prompt = buildAiImagePrompt(args.input);
  if (!prompt) return { ...base, state: 'failed' };
  if (!args.quota.tryConsume(args.activityId, args.dayKey)) {
    return { ...base, state: 'quota_exhausted', quotaRemaining: 0 };
  }
  try {
    const { imageUrl } = await args.provider.generate(
      prompt,
      args.signal ?? new AbortController().signal,
    );
    return {
      ...base,
      state: 'preview',
      imageUrl,
      publishable: aiImagePublishable('preview'),
      quotaRemaining: args.quota.remaining(args.activityId, args.dayKey),
    };
  } catch (e) {
    const state: AiImageState =
      e instanceof AiImageQuotaError
        ? 'quota_exhausted'
        : (e as Error)?.name === 'AbortError'
          ? 'cancelled'
          : 'failed';
    return {
      ...base,
      state,
      quotaRemaining: args.quota.remaining(args.activityId, args.dayKey),
    };
  }
}
