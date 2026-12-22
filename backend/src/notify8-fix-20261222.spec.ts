// Notify8 fix (2026-12-22): adv8 notify/assistant/AI/Excel
// P1x4 + P2x10. No network, no DB, no real provider — fakes only.
import * as fs from 'fs';
import * as path from 'path';
import {
  aiImageAttestationGovernance,
  aiPromptBlocked,
} from './ai-product-image';
import { assessTranslationQuality } from './content-i18n';
import { describeContentTranslations } from './translation-lifecycle';
import { maskPrivateForPush } from './push/private-mask';
import { PushService } from './push/push.module';
import { WhatsappService, whatsappCaps } from './whatsapp/whatsapp.module';
import { MailerService, classifyMailFailure } from './mail/mailer.service';

const read = (rel: string) =>
  fs.readFileSync(path.join(__dirname, rel), 'utf8');
const html = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf8',
);
const VENDOR = '11111111-1111-4111-8111-111111111111';
const GOV = {
  AI_IMAGE_OWNER_APPROVED_SELF_ATTESTATION: 'true',
  AI_IMAGE_ATTESTATION_APPROVED_BY: 'platform-owner',
  AI_IMAGE_ATTESTATION_APPROVED_AT: '2026-12-20T00:00:00Z',
  AI_IMAGE_ATTESTATION_SCOPE: 'all',
};

describe('P1-1 AI attestation governance + P2-8 model adjacency', () => {
  it('bare true / missing who-when-scope / expired / out-of-scope all block', () => {
    expect(
      aiImageAttestationGovernance(
        { AI_IMAGE_OWNER_APPROVED_SELF_ATTESTATION: 'true' },
        VENDOR,
      ).publishable,
    ).toBe(false);
    expect(aiImageAttestationGovernance(GOV, VENDOR).publishable).toBe(true);
    expect(
      aiImageAttestationGovernance(
        { ...GOV, AI_IMAGE_ATTESTATION_EXPIRES_AT: '2026-12-23T00:00:00Z' },
        VENDOR,
        new Date('2026-12-24T00:00:00Z'),
      ).reason,
    ).toBe('expired');
    expect(
      aiImageAttestationGovernance(
        {
          ...GOV,
          AI_IMAGE_ATTESTATION_SCOPE:
            'vendor:22222222-2222-4222-8222-222222222222',
        },
        VENDOR,
      ).reason,
    ).toBe('vendor-out-of-scope');
    expect(
      aiImageAttestationGovernance(
        { ...GOV, AI_IMAGE_ATTESTATION_APPROVED_AT: '2999-01-01T00:00:00Z' },
        VENDOR,
      ).publishable,
    ).toBe(false);
  });
  it('catalog: generation gated before quota, revocation sweep, audit bundle', () => {
    const catalog = read('catalog/catalog.module.ts');
    expect(catalog).toContain('aiImageRevokePublishedIfGovernanceOff');
    expect(catalog).toContain('ai_image.revoked_governance_off');
    expect(catalog).toContain('attestationApprovedBy: governance.approvedBy');
    expect(catalog).toContain('مش هنولّد صورة مش هتتنشر ولا هنحرق حصتك');
    expect(html).toContain('AI_IMG.publishable === false');
  });
  it('model holding a phone blocked; watch/phone model and موديل موبايل allowed', () => {
    expect(aiPromptBlocked('model holding a phone')).toBe(true);
    expect(aiPromptBlocked('fashion model with watch')).toBe(true);
    expect(aiPromptBlocked('watch model')).toBe(false);
    expect(aiPromptBlocked('phone model 2026 case')).toBe(false);
    expect(aiPromptBlocked('موديل موبايل جديد')).toBe(false);
    expect(aiPromptBlocked('موديل فستان')).toBe(true);
  });
});

function waSvc(
  senderImpl: () => Promise<{ ok: boolean; status: number }>,
  enabled = true,
) {
  const store = new Map<string, unknown>([
    [
      'whatsapp',
      { enabled, senderNumber: '01000000000', verifyToken: 'x' },
    ],
  ]);
  const config = {
    findOne: jest.fn(({ where }: { where: { key: string } }) => {
      const v = store.get(where.key);
      return Promise.resolve(
        v === undefined ? null : { key: where.key, value: v },
      );
    }),
    create: jest.fn((d: unknown) => d),
    save: jest.fn((r: unknown) => Promise.resolve(r)),
  };
  const sender = jest.fn(senderImpl);
  const svc = new WhatsappService(
    config as never,
    {
      create: (d: unknown) => d,
      save: (r: unknown) => Promise.resolve(r),
    } as never,
    {
      findOne: () =>
        Promise.resolve({ id: 'u1', phone: '01091463109', status: 'active' }),
    } as never,
    { getRepository: () => ({}) } as never,
    sender as never,
  );
  return { svc, sender };
}

describe('P1-2/P1-3 WhatsApp queue, OFF metrics, ambiguous failure', () => {
  const OLD = { ...process.env };
  beforeEach(() => {
    process.env.WHATSAPP_ACCESS_TOKEN = 'tok';
    process.env.WHATSAPP_PHONE_NUMBER_ID = '123';
    process.env.WHATSAPP_APP_SECRET = 'secret';
    delete process.env.WHATSAPP_MAX_CONCURRENT;
    delete process.env.WHATSAPP_MAX_QUEUE;
  });
  afterEach(() => {
    process.env = { ...OLD };
  });

  it('ambiguous 5xx keeps claim: retry is duplicate, sender called once', async () => {
    const { svc, sender } = waSvc(() =>
      Promise.resolve({ ok: false, status: 500 }),
    );
    const r1 = await svc.sendNotification('u1', 'عنوان', 'نص', {
      idempotencyKey: 'k-amb',
    });
    expect(r1).toMatchObject({ ok: false, ambiguous: true });
    const r2 = await svc.sendNotification('u1', 'عنوان', 'نص', {
      idempotencyKey: 'k-amb',
    });
    expect(r2.skipped).toBe('duplicate');
    expect(sender).toHaveBeenCalledTimes(1);
  });

  it('OFF channel: skipped with zero durable metric writes', async () => {
    const { svc } = waSvc(
      () => Promise.resolve({ ok: true, status: 200 }),
      false,
    );
    for (let i = 0; i < 25; i++)
      expect((await svc.sendNotification('u1', 't', 'b')).skipped).toBe(
        'disabled',
      );
    const m = await svc.durableMetricsToday();
    expect(m).toMatchObject({ sent: 0, failed: 0, skipped: 0, available: true });
  });

  it('bounded queue: concurrency cap + drop beyond queue cap', async () => {
    process.env.WHATSAPP_MAX_CONCURRENT = '2';
    process.env.WHATSAPP_MAX_QUEUE = '3';
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { svc } = waSvc(async () => {
      await gate;
      return { ok: true, status: 200 };
    });
    const results = Array.from({ length: 8 }, (_, i) =>
      svc.enqueueNotification('u1', `t${i}`, 'b', {
        idempotencyKey: `k-q-${i}`,
      }),
    );
    // 2 running + 3 queued accepted, rest dropped loudly.
    expect(results.filter((r) => r.queued).length).toBeLessThanOrEqual(5);
    expect(results.some((r) => r.dropped)).toBe(true);
    expect(svc.queueState().running).toBeLessThanOrEqual(2);
    release();
    await new Promise((r) => setTimeout(r, 50));
    expect(svc.queueState().running).toBe(0);
  });

  it('caps: dedupe window floor + concurrency clamps', () => {
    process.env.WHATSAPP_DEDUPE_WINDOW_MS = '5';
    process.env.WHATSAPP_MAX_CONCURRENT = '999';
    const caps = whatsappCaps();
    expect(caps.dedupeWindowMs).toBe(60_000);
    expect(caps.maxConcurrent).toBe(20);
    delete process.env.WHATSAPP_DEDUPE_WINDOW_MS;
    delete process.env.WHATSAPP_MAX_CONCURRENT;
  });

  it('metrics DB failure reports available=false, not fake zeros', async () => {
    const { svc } = waSvc(() => Promise.resolve({ ok: true, status: 200 }));
    (svc as unknown as { ds: unknown }).ds = {
      query: () => Promise.reject(new Error('db down')),
    };
    const m = await svc.durableMetricsToday();
    expect(m.available).toBe(false);
  });
});

describe('P1-3/P2-4 mail ambiguous + partial reserve release', () => {
  it('classifies confirmed vs ambiguous', () => {
    expect(classifyMailFailure(new Error('Gmail API send failed: HTTP 400'))).toBe('confirmed');
    expect(classifyMailFailure(new Error('Gmail API send failed: HTTP 500'))).toBe('ambiguous');
    expect(classifyMailFailure(new Error('Gmail API request timed out after 15s'))).toBe('ambiguous');
    expect(
      classifyMailFailure(Object.assign(new Error('smtp'), { responseCode: 550 })),
    ).toBe('confirmed');
    expect(classifyMailFailure(new Error('ECONNRESET'))).toBe('ambiguous');
  });

  it('partial reserve failure releases taken steps; distinct claim is owner-conditional', async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    let call = 0;
    const ds = {
      query: jest.fn((sql: string, params: unknown[]) => {
        queries.push({ sql, params });
        call++;
        if (sql.includes('mail rate counter') && call >= 2)
          return Promise.reject(new Error('db blip'));
        return Promise.resolve([{ n: 1, key: params[0] }]);
      }),
    };
    const svc = new MailerService(ds as never);
    await expect(
      (
        svc as unknown as {
          reserveMailQuota: (e: string) => Promise<unknown>;
        }
      ).reserveMailQuota('a@example.com'),
    ).rejects.toMatchObject({ status: 503 });
    // hour bump taken, day bump threw => hour decrement issued.
    expect(
      queries.some((q) => q.sql.includes('GREATEST')),
    ).toBe(true);
    const mailer = read('mail/mailer.service.ts');
    expect(mailer).toContain("value->>'owner' = $2");
    expect(mailer).toContain('createHmac');
    expect(mailer).not.toContain("createHash('sha256').update(email");
  });
});

describe('P1-4/P2-5/P2-6 Excel undo + preview binding (source + behavior in product-excel spec)', () => {
  it('undo protects edited/linked, audit inside tx, records updated', () => {
    const catalog = read('catalog/catalog.module.ts');
    expect(catalog).toContain('productSnapshots');
    expect(catalog).toContain('المنتج اتعدل بعد الاستيراد');
    expect(catalog).toContain('targetType: \'product\'');
    expect(catalog).toContain('undoneProductIds');
    expect(catalog).toContain('importReplayResult');
    expect(catalog).not.toContain('التدقيق لا يكسر تراجعًا تم فعلًا');
    // preview bound to actor + valid rows, fail-closed
    expect(catalog).toContain('previewRecord.actorId !== ownerId');
    expect(catalog).toContain('validRows');
    expect(catalog).toContain('fail CLOSED without a repo');
  });
});

describe('P2-1/P2-2 translation manual preservation + proper-name shape', () => {
  it('manual EN preserved as stale lifecycle record after Arabic edit', () => {
    const recs = describeContentTranslations(
      'products',
      { id: VENDOR, nameAr: 'فراخ مشوية', nameEn: 'Grilled Chicken' },
      { nameAr: 'كفتة', nameEn: 'My Special Kofta' },
    );
    const en = recs.find((r) => r.field === 'nameEn');
    expect(en).toMatchObject({
      status: 'stale',
      manual: true,
      translatedText: 'My Special Kofta',
      failureReason: 'manual_translation_preserved_stale',
    });
  });
  it('all-unknown Arabic is incomplete at any short length; Titlecase EN names complete', () => {
    // Stage6 union resolution (2026-12-22): this pin predated the
    // depths P2-3 tightening. Arabic has no case signal, so a
    // short all-unknown Arabic text cannot be told apart from a
    // slogan — the stricter gate wins (original + language label,
    // never hidden), as already pinned in notify7-fix («depths
    // stricter AR gate wins over notify7 properNameOnly») and
    // i18n-extra (same 3 words = false). English Titlecase IS the
    // proper-name signal (i18n8 P2-8; translation-lifecycle pins
    // a 4-word Titlecase name complete), so EN names complete at
    // 3 and 4 words. Hassan's properNameOnly doubt stays open —
    // this aligns the stale pin to the deliberate gate, it does
    // not settle that doubt.
    expect(
      assessTranslationQuality('زعبوطي فلنكاتي برقوقي', 'en').complete,
    ).toBe(false);
    expect(
      assessTranslationQuality('زعبوطي فلنكاتي برقوقي طرطوقي', 'en').complete,
    ).toBe(false);
    expect(assessTranslationQuality('Ahmed Nagah Farag', 'ar').complete).toBe(
      true,
    );
    expect(
      assessTranslationQuality('Ahmed Nagah Farag Extra', 'ar').complete,
    ).toBe(true);
  });
});

describe('P2-3 mask $/k/dollars + over-mask guard', () => {
  it('masks currency-symbol and abbreviated amounts', () => {
    for (const t of [
      'total: $5,000',
      '5k EGP',
      '5000 dollars',
      '$5k',
      'five thousand dollars',
      'USD 900',
    ]) {
      const out = maskPrivateForPush(t);
      expect(out).not.toMatch(/5,000|5k|5000|five|900/);
    }
  });
  it('does not mask counts/years after soft labels', () => {
    expect(maskPrivateForPush('remaining 3 items')).toContain('3');
    expect(maskPrivateForPush('actual 2026')).toContain('2026');
    expect(maskPrivateForPush('paid 2')).toContain('2');
    expect(maskPrivateForPush('total 5000')).not.toContain('5000');
    expect(maskPrivateForPush('المتبقي 3 منتجات')).toContain('3');
  });
});

describe('P2-7/P2-9 push: WhatsApp survives push failure, in-flight coalescing', () => {
  it('dispatches WhatsApp even when direct push throws', async () => {
    const wa = { enqueueNotification: jest.fn(() => ({ queued: true })) };
    const svc = new PushService(
      {
        find: jest.fn(() => Promise.reject(new Error('subs db down'))),
        manager: { query: () => Promise.resolve([]) },
      } as never,
      undefined,
      undefined,
      undefined,
      wa as never,
    );
    process.env.VAPID_PUBLIC_KEY =
      'BJx' + 'A'.repeat(84);
    process.env.VAPID_PRIVATE_KEY = 'A'.repeat(43);
    process.env.VAPID_SUBJECT = 'mailto:test@example.invalid';
    await expect(
      svc.sendToUser('u1', { title: 'تنبيه', body: 'نص' }),
    ).rejects.toThrow();
    expect(wa.enqueueNotification).toHaveBeenCalledTimes(1);
  });

  it('concurrent preference reads share one fresh DB read, next read re-reads', async () => {
    let reads = 0;
    const ds = {
      query: jest.fn(async () => {
        reads++;
        await new Promise((r) => setTimeout(r, 10));
        return [{ value: { pushEnabled: true, whatsappEnabled: true } }];
      }),
    };
    const svc = new PushService(
      { find: jest.fn(() => Promise.resolve([])) } as never,
      undefined,
      undefined,
      ds as never,
    );
    await Promise.all([
      svc.getPreferences('u1'),
      svc.getPreferences('u1'),
      svc.getPreferences('u1'),
    ]);
    expect(reads).toBe(1);
    await svc.getPreferences('u1');
    expect(reads).toBe(2);
  });
});

describe('P2-10 assistant inherits mask/translation at the push choke point', () => {
  it('push masking is applied before queue/direct/WhatsApp fan-out', () => {
    const push = read('push/push.module.ts');
    expect(push).toContain('title: maskPrivateForPush(payload.title)');
    expect(push).toContain('enqueueNotification');
    // No assistant-specific improvement is claimed from notify8
    // beyond the shared mask/translation fixes above.
  });
});
