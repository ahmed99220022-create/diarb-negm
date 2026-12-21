import {
  aiImageTransition,
  aiImagePublishable,
  aiImageConfigFromEnv,
  buildAiImagePrompt,
  disabledAiImageProvider,
  AiImageDailyQuota,
  AI_IMAGE_STATE_AR,
} from './ai-product-image';

describe('ai-product-image foundation (OFF by default)', () => {
  it('config is disabled unless explicitly enabled with a known provider', () => {
    expect(aiImageConfigFromEnv({}).enabled).toBe(false);
    expect(
      aiImageConfigFromEnv({ AI_PRODUCT_IMAGE_ENABLED: 'true' }).enabled,
    ).toBe(false);
    expect(
      aiImageConfigFromEnv({
        AI_PRODUCT_IMAGE_ENABLED: 'true',
        AI_PRODUCT_IMAGE_PROVIDER: 'paid-thing',
      }).enabled,
    ).toBe(false);
    expect(
      aiImageConfigFromEnv({
        AI_PRODUCT_IMAGE_ENABLED: '1',
        AI_PRODUCT_IMAGE_PROVIDER: 'pollinations',
      }).enabled,
    ).toBe(false);
    const on = aiImageConfigFromEnv({
      AI_PRODUCT_IMAGE_ENABLED: 'true',
      AI_PRODUCT_IMAGE_PROVIDER: 'cloudflare',
    });
    expect(on).toEqual({
      enabled: true,
      provider: 'cloudflare',
      dailyLimitPerActivity: 3,
      dailyLimitGlobal: 50,
      dailyLimitPerOwner: 10,
    });
  });

  it('daily limit is bounded and defaults safely', () => {
    expect(
      aiImageConfigFromEnv({ AI_PRODUCT_IMAGE_DAILY_LIMIT: '0' })
        .dailyLimitPerActivity,
    ).toBe(3);
    expect(
      aiImageConfigFromEnv({ AI_PRODUCT_IMAGE_DAILY_LIMIT: '9999' })
        .dailyLimitPerActivity,
    ).toBe(3);
    expect(
      aiImageConfigFromEnv({ AI_PRODUCT_IMAGE_DAILY_LIMIT: '25' })
        .dailyLimitPerActivity,
    ).toBe(25);
  });

  it('never auto-publishes: only explicit approve from preview is publishable', () => {
    expect(aiImagePublishable('preview')).toBe(false);
    expect(aiImagePublishable('generating')).toBe(false);
    expect(aiImagePublishable('rejected')).toBe(false);
    expect(aiImagePublishable('approved')).toBe(true);
    // لا قفزة من التوليد للنشر، ولا موافقة بلا معاينة
    expect(aiImageTransition('generating', 'approve')).toBeNull();
    expect(aiImageTransition('idle', 'approve')).toBeNull();
    expect(aiImageTransition('preview', 'approve')).toBe('approved');
  });

  it('full lifecycle incl. waiting/failure/retry/cancel/quota/reject', () => {
    expect(aiImageTransition('disabled', 'start')).toBeNull();
    expect(aiImageTransition('disabled', 'enable')).toBe('idle');
    expect(aiImageTransition('idle', 'start')).toBe('generating');
    expect(aiImageTransition('generating', 'cancel')).toBe('cancelled');
    expect(aiImageTransition('generating', 'fail')).toBe('failed');
    expect(aiImageTransition('failed', 'start')).toBe('generating'); // retry
    expect(aiImageTransition('generating', 'quota')).toBe('quota_exhausted');
    expect(aiImageTransition('quota_exhausted', 'start')).toBeNull();
    expect(aiImageTransition('generating', 'succeed')).toBe('preview');
    expect(aiImageTransition('preview', 'reject')).toBe('rejected');
    expect(aiImageTransition('preview', 'regenerate')).toBe('generating');
    expect(aiImageTransition('rejected', 'approve')).toBeNull();
  });

  it('prompt is product-only, no people/text/logo, empty name refused', () => {
    const p = buildAiImagePrompt({
      nameAr: 'عطر مسك',
      categoryName: 'عناية وتجميل',
    });
    expect(p).toContain('عطر مسك');
    expect(p).toContain('No people');
    expect(p).toContain('no text');
    expect(buildAiImagePrompt({ nameAr: '  ' })).toBeNull();
  });

  it('disabled provider refuses honestly in Arabic, no fake promise', async () => {
    await expect(
      disabledAiImageProvider.generate('x', new AbortController().signal),
    ).rejects.toThrow('مش مفعّل');
  });

  it('daily quota per activity is enforced and isolated', () => {
    const q = new AiImageDailyQuota(2);
    expect(q.tryConsume('a1', '2026-12-15')).toBe(true);
    expect(q.tryConsume('a1', '2026-12-15')).toBe(true);
    expect(q.tryConsume('a1', '2026-12-15')).toBe(false);
    expect(q.tryConsume('a2', '2026-12-15')).toBe(true);
    expect(q.tryConsume('a1', '2026-12-16')).toBe(true);
    expect(q.remaining('a1', '2026-12-15')).toBe(0);
  });

  it('every state has an Arabic message', () => {
    for (const msg of Object.values(AI_IMAGE_STATE_AR)) {
      expect(msg.length).toBeGreaterThan(10);
    }
  });
});
