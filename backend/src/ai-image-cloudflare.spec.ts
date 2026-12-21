import {
  cloudflareSettingsFromEnv,
  createCloudflareAiImageProvider,
  resolveAiImageProvider,
  generatePendingAiImage,
  AiFetch,
} from './ai-image-cloudflare';
import { AiImageDailyQuota } from './ai-product-image';

// لا شبكة ولا مفتاح حقيقي: جلب مزيف محقون فقط.
const fakeFetch =
  (status: number, body: unknown, type = 'application/json'): AiFetch =>
  () =>
    Promise.resolve({
      ok: status >= 200 && status < 300,
      status,
      headers: { get: () => type },
      json: () => Promise.resolve(body),
      arrayBuffer: () =>
        Promise.resolve(
          new Uint8Array([
            0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3,
          ]).buffer,
        ),
    });

const ON = {
  AI_PRODUCT_IMAGE_ENABLED: 'true',
  AI_PRODUCT_IMAGE_PROVIDER: 'cloudflare',
  CLOUDFLARE_ACCOUNT_ID: 'acct-test',
  CLOUDFLARE_WORKERS_AI_TOKEN: 'token-test',
};

describe('cloudflare ai image adapter (OFF gate)', () => {
  it('settings fail closed without account/token', () => {
    expect(cloudflareSettingsFromEnv({})).toBeNull();
    expect(
      cloudflareSettingsFromEnv({ CLOUDFLARE_ACCOUNT_ID: 'a' }),
    ).toBeNull();
    expect(cloudflareSettingsFromEnv(ON)?.model).toContain('flux');
  });

  it('resolver stays disabled without explicit enable+settings', () => {
    expect(resolveAiImageProvider({}, fakeFetch(200, {})).config.enabled).toBe(
      false,
    );
    expect(
      resolveAiImageProvider(
        {
          AI_PRODUCT_IMAGE_ENABLED: 'true',
          AI_PRODUCT_IMAGE_PROVIDER: 'cloudflare',
        },
        fakeFetch(200, {}),
      ).provider.name,
    ).toBe('none');
    expect(resolveAiImageProvider(ON, fakeFetch(200, {})).provider.name).toBe(
      'cloudflare',
    );
  });

  it('adapter posts prompt with bearer and returns pending data url (json)', async () => {
    let seen: { url: string; headers: Record<string, string> } | null = null;
    const fetchFn: AiFetch = async (url, init) => {
      seen = { url, headers: init.headers };
      return fakeFetch(200, {
        result: { image: '/9j/4AAQSkZJRgAAAAAAAAAAAAAAAAAAAAAAAAAA' },
      })(url, init);
    };
    const p = createCloudflareAiImageProvider(
      { accountId: 'acct-test', apiToken: 'token-test', model: '@cf/x' },
      fetchFn,
    );
    const out = await p.generate('prompt', new AbortController().signal);
    expect(out.imageUrl).toBe(
      'data:image/jpeg;base64,/9j/4AAQSkZJRgAAAAAAAAAAAAAAAAAAAAAAAAAA',
    );
    expect(seen!.url).toContain('/accounts/acct-test/ai/run/@cf/x');
    expect(seen!.headers.Authorization).toBe('Bearer token-test');
  });

  it('adapter handles binary image and 429 quota', async () => {
    const settings = { accountId: 'a', apiToken: 't', model: 'm' };
    const bin = createCloudflareAiImageProvider(
      settings,
      fakeFetch(200, null, 'image/png'),
    );
    expect(
      (await bin.generate('p', new AbortController().signal)).imageUrl,
    ).toMatch(/^data:image\/png;base64,/);
    const limited = createCloudflareAiImageProvider(
      settings,
      fakeFetch(429, {}),
    );
    await expect(
      limited.generate('p', new AbortController().signal),
    ).rejects.toThrow('quota');
  });

  it('orchestration: disabled/quota/preview-labelled, never publishable', async () => {
    const quota = new AiImageDailyQuota(1);
    const off = resolveAiImageProvider({}, fakeFetch(200, {}));
    const r0 = await generatePendingAiImage({
      ...off,
      quota,
      activityId: 'a1',
      dayKey: '2026-12-15',
      input: { nameAr: 'عطر' },
    });
    expect(r0.state).toBe('disabled');
    expect(r0.publishable).toBe(false);

    const on = resolveAiImageProvider(
      ON,
      fakeFetch(200, {
        result: { image: '/9j/4AAQSkZJRgAAAAAAAAAAAAAAAAAAAAAAAAAA' },
      }),
    );
    const r1 = await generatePendingAiImage({
      ...on,
      quota,
      activityId: 'a1',
      dayKey: '2026-12-15',
      input: { nameAr: 'عطر مسك' },
    });
    expect(r1.state).toBe('preview');
    expect(r1.publishable).toBe(false);
    expect(r1.labelAr).toContain('بانتظار موافقتك');
    expect(r1.quotaRemaining).toBe(0);

    const r2 = await generatePendingAiImage({
      ...on,
      quota,
      activityId: 'a1',
      dayKey: '2026-12-15',
      input: { nameAr: 'عطر' },
    });
    expect(r2.state).toBe('quota_exhausted');
    expect(r2.imageUrl).toBeNull();
  });

  it('provider 429 maps to quota_exhausted, failure to failed', async () => {
    const quota = new AiImageDailyQuota(5);
    const limited = resolveAiImageProvider(ON, fakeFetch(429, {}));
    expect(
      (
        await generatePendingAiImage({
          ...limited,
          quota,
          activityId: 'a1',
          dayKey: 'd',
          input: { nameAr: 'عطر' },
        })
      ).state,
    ).toBe('quota_exhausted');
    const broken = resolveAiImageProvider(ON, fakeFetch(500, {}));
    expect(
      (
        await generatePendingAiImage({
          ...broken,
          quota,
          activityId: 'a1',
          dayKey: 'd',
          input: { nameAr: 'عطر' },
        })
      ).state,
    ).toBe('failed');
  });
});
