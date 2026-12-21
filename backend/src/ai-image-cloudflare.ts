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
import { sniffImageType, sanitizeImageBytes } from './image-sanitize';

/** P2-4: provider response caps. A compromised/misconfigured
 *  provider must not flood memory or the DB: image bytes capped
 *  like an upload (2 MB, AI_IMAGE_MAX_BYTES), JSON capped proportionally,
 *  and magic bytes + dimensions + metadata stripping are checked
 *  on receipt, not deferred to approval. */
export const AI_IMAGE_MAX_JSON_BYTES = 8 * 1024 * 1024;

type CappedResponse = {
  headers: { get(name: string): string | null };
  body?: {
    getReader?: () => {
      read: () => Promise<{ done: boolean; value?: Uint8Array }>;
      cancel: () => Promise<void>;
      releaseLock?: () => void;
    };
  } | null;
  arrayBuffer(): Promise<ArrayBuffer>;
};
async function readCapped(
  res: CappedResponse,
  maxBytes: number,
): Promise<Buffer | null> {
  const len = Number(res.headers.get('content-length') ?? '');
  if (Number.isFinite(len) && len > maxBytes) return null;
  const reader = res.body?.getReader?.();
  if (reader) {
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value?.length ?? 0;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          return null;
        }
        if (value) chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock?.();
    }
    return Buffer.concat(chunks);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  return buf.length > maxBytes ? null : buf;
}
function validatedImageDataUrl(bytes: Buffer): string {
  const mime = sniffImageType(bytes);
  const clean = mime ? sanitizeImageBytes(bytes) : null;
  if (!mime || !clean || !clean.length)
    throw new Error('cloudflare-ai-bad-image');
  return `data:${mime};base64,${clean.toString('base64')}`;
}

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
    // Adv5-sec P2-4: fixed-host fetch refuses redirects so the
    // bearer token/body can never be replayed to another origin.
    redirect: 'error';
  },
) => Promise<{
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
  arrayBuffer(): Promise<ArrayBuffer>;
  body?: CappedResponse['body'];
}>;

export class AiImageQuotaError extends Error {}

/* CATALOG-EXTRA P2-13: provider bytes are validated BEFORE anything
 * is stored or shown — raster only (never SVG/script), hard byte cap,
 * magic-byte sniff must agree with the claimed type. The approval
 * upload re-checks (defence in depth), but a giant/SVG preview must
 * never reach the DB or the vendor's screen in the first place. */
const AI_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;
export function sniffAiImageType(bytes: Buffer): string | null {
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  )
    return 'image/jpeg';
  if (
    bytes.length >= 8 &&
    bytes
      .subarray(0, 8)
      .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  )
    return 'image/png';
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  )
    return 'image/webp';
  return null;
}
/** Validate a provider data-URL; returns it normalised or throws. */
export function assertAiImageDataUrl(imageUrl: string): string {
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/.exec(
    imageUrl ?? '',
  );
  if (!m) throw new Error('cloudflare-ai-bad-image');
  const bytes = Buffer.from(m[2], 'base64');
  if (!bytes.length || bytes.length > AI_IMAGE_MAX_BYTES)
    throw new Error('cloudflare-ai-bad-image');
  if (sniffAiImageType(bytes) !== m[1])
    throw new Error('cloudflare-ai-bad-image');
  return `data:${m[1]};base64,${bytes.toString('base64')}`;
}
function checkedProviderImage(bytes: Buffer, claimed: string): string {
  if (!bytes.length || bytes.length > AI_IMAGE_MAX_BYTES)
    throw new Error('cloudflare-ai-bad-image');
  const sniffed = sniffAiImageType(bytes);
  if (!sniffed || !(AI_IMAGE_TYPES as readonly string[]).includes(claimed))
    throw new Error('cloudflare-ai-bad-image');
  if (sniffed !== claimed) throw new Error('cloudflare-ai-bad-image');
  return `data:${sniffed};base64,${bytes.toString('base64')}`;
}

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
      // Catalog-extra P2-13 + assistant: encode every segment,
      // refuse dot-segments, keep @cf readable (@ is path-safe).
      const modelPath = settings.model
        .split('/')
        .map((seg) => {
          if (!seg || seg === '.' || seg === '..')
            throw new Error('cloudflare-ai-bad-model');
          return encodeURIComponent(seg).replace(/%40/g, '@');
        })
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
        redirect: 'error',
      });
      if (res.status === 429) throw new AiImageQuotaError('quota');
      if (!res.ok) throw new Error(`cloudflare-ai-${res.status}`);
      const type = (res.headers.get('content-type') ?? '')
        .split(';')[0]
        .trim()
        .toLowerCase();
      if (type.startsWith('image/')) {
        const bytes = await readCapped(res, AI_IMAGE_MAX_BYTES);
        if (!bytes || !bytes.length) throw new Error('cloudflare-ai-empty');
        // Catalog-extra: claimed type must match the sniffed
        // bytes; uploads-extra: sanitize before it is stored.
        if (sniffAiImageType(bytes) !== type)
          throw new Error('cloudflare-ai-bad-image');
        return { imageUrl: validatedImageDataUrl(bytes) };
      }
      const raw = await readCapped(res, AI_IMAGE_MAX_JSON_BYTES);
      if (!raw) throw new Error('cloudflare-ai-too-large');
      let body: { result?: { image?: string } };
      try {
        body = JSON.parse(raw.toString('utf8')) as typeof body;
      } catch {
        // Test fakes may only implement json(); real fetch always
        // carries a stream/arrayBuffer body read above.
        body = (await res.json()) as typeof body;
      }
      const image = body?.result?.image;
      if (!image || typeof image !== 'string')
        throw new Error('cloudflare-ai-empty');
      const b64 = image.startsWith('data:')
        ? (image.split(',', 2)[1] ?? '')
        : image;
      if (b64.length > Math.ceil((AI_IMAGE_MAX_BYTES * 4) / 3) + 4)
        throw new Error('cloudflare-ai-too-large');
      const bytes = Buffer.from(b64, 'base64');
      if (!bytes.length || bytes.length > AI_IMAGE_MAX_BYTES)
        throw new Error('cloudflare-ai-empty');
      // A data: URL's claimed type must match its bytes
      // (catalog-extra); bare base64 is sniffed. Either way the
      // stored image is the sanitized re-encode (uploads-extra).
      if (image.startsWith('data:')) {
        const claimed = /^data:(image\/[a-z]+);base64,/i.exec(image)?.[1];
        if (!claimed || sniffAiImageType(bytes) !== claimed.toLowerCase())
          throw new Error('cloudflare-ai-bad-image');
      }
      return { imageUrl: validatedImageDataUrl(bytes) };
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
