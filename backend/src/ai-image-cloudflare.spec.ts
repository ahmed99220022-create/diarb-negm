import {
  cloudflareSettingsFromEnv,
  createCloudflareAiImageProvider,
  resolveAiImageProvider,
  AiFetch,
} from './ai-image-cloudflare';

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
          new Uint8Array(
            Buffer.from(
              'iVBORw0KGgoAAAANSUhEUgAAAQAAAAEACAIAAADTED8xAAACwUlEQVR4nO3TMQ0AMAzAsPIHMCQDMViD0SOWDCBP5t0DWbNeAIsMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYC0D0bkHw8PQOE1AAAAAElFTkSuQmCC',
              'base64',
            ),
          ).buffer as ArrayBuffer,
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
        result: {
          image:
            'iVBORw0KGgoAAAANSUhEUgAAAQAAAAEACAIAAADTED8xAAACwUlEQVR4nO3TMQ0AMAzAsPIHMCQDMViD0SOWDCBP5t0DWbNeAIsMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYC0D0bkHw8PQOE1AAAAAElFTkSuQmCC',
        },
      })(url, init);
    };
    const p = createCloudflareAiImageProvider(
      { accountId: 'acct-test', apiToken: 'token-test', model: '@cf/x' },
      fetchFn,
    );
    const out = await p.generate('prompt', new AbortController().signal);
    expect(out.imageUrl).toMatch(/^data:image\/png;base64,/);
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




});
