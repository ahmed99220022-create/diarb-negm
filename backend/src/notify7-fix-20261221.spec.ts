// Notify7 fix (2026-12-21): adv7 notify/assistant/AI/Excel
// P1x3 + P2x10. No network, no DB, no real provider — fakes only.
import * as fs from 'fs';
import * as path from 'path';
import {
  aiImageModerationMode,
  aiPromptBlocked,
  buildAiImagePrompt,
} from './ai-product-image';
import {
  assessTranslationQuality,
  resolveBilingualUpdate,
} from './content-i18n';
import { maskPrivateForPush } from './push/private-mask';
import { PushService } from './push/push.module';
import { WhatsappService } from './whatsapp/whatsapp.module';
import { isOwnerOnlyConfigKey } from './admin/admin.module';
import { mailGlobalCaps } from './mail/mailer.service';
import { ImportOptionsBodyDto } from './body-dtos';
import { ValidationPipe } from '@nestjs/common';
import * as webpush from 'web-push';

const read = (rel: string) =>
  fs.readFileSync(path.join(__dirname, rel), 'utf8');
const html = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf8',
);

describe('P1-1 AI image: blacklist + explicit moderation limit', () => {
  it('synonyms/model/described brands blocked, device model allowed', () => {
    for (const t of [
      'فستان فتاة',
      'أنثى شابة',
      'موديل عروسة',
      'سيدة هانم',
      'model in a dress',
      'models posing',
      'حذاء swoosh',
      'shoes with three stripes',
      'jumpman shirt',
    ])
      expect(aiPromptBlocked(t)).toBe(true);
    expect(aiPromptBlocked('phone model 2026 case')).toBe(false);
    expect(aiPromptBlocked('ست قطع صابون')).toBe(false);
    expect(buildAiImagePrompt({ nameAr: 'عطر مسك' })).toContain('No people');
  });
  it('self-attestation publishing needs explicit owner approval env', () => {
    expect(aiImageModerationMode({})).toBe('blocked-no-vision-moderator');
    expect(
      aiImageModerationMode({
        AI_IMAGE_OWNER_APPROVED_SELF_ATTESTATION: 'yes',
      }),
    ).toBe('blocked-no-vision-moderator');
    // Notify8 P1-1: bare true is no longer enough — the recorded
    // governance bundle (who/when/scope) is required.
    expect(
      aiImageModerationMode({
        AI_IMAGE_OWNER_APPROVED_SELF_ATTESTATION: 'true',
      }),
    ).toBe('blocked-no-vision-moderator');
    expect(
      aiImageModerationMode(
        {
          AI_IMAGE_OWNER_APPROVED_SELF_ATTESTATION: 'true',
          AI_IMAGE_ATTESTATION_APPROVED_BY: 'platform-owner',
          AI_IMAGE_ATTESTATION_APPROVED_AT: '2026-12-20T00:00:00Z',
          AI_IMAGE_ATTESTATION_SCOPE: 'all',
        },
        '11111111-1111-4111-8111-111111111111',
      ),
    ).toBe('owner-approved-self-attestation');
    const catalog = read('catalog/catalog.module.ts');
    expect(catalog).toContain('aiImageModerationMode(process.env, vendorId)');
    // audit row inside all-or-nothing publish, not swallowed after
    expect(catalog).not.toContain('التدقيق لا يكسر النشر بعد نجاحه');
    expect(catalog).toContain(
      "moderationMode: 'owner-approved-self-attestation'",
    );
  });
});

describe('P1-2/P2-7/P2-8 translation stale + label + proper names', () => {
  it('source edit regenerates twin (generated and manual)', () => {
    const a = resolveBilingualUpdate(
      'فراخ مشوية',
      'Grilled Chicken',
      'فراخ مشوية',
      'Spicy Grilled Chicken',
    );
    expect(a.en).toBe('Spicy Grilled Chicken');
    expect(a.ar).not.toBe('فراخ مشوية');
    const b = resolveBilingualUpdate('كفتة', 'My Kofta', 'فراخ', 'My Kofta');
    expect(b.en).not.toBe('My Kofta');
    // Notify8 P2-1: the erased manual twin is preserved
    // recoverably in the translation lifecycle (see notify8 spec).
  });
  it('manual translation edit keeps manual original', () => {
    expect(
      resolveBilingualUpdate(
        'عاوز موظف شاطر',
        'Employee Wanted',
        'عاوز موظف شاطر',
        'Senior Employee Wanted',
      ),
    ).toEqual({ ar: 'عاوز موظف شاطر', en: 'Senior Employee Wanted' });
  });
  it('three-word proper names complete both directions', () => {
    // Stage5 union: depths stricter AR gate wins over notify7
    // properNameOnly — short all-unknown Arabic is incomplete
    // (original + language label). Semantic doubt for Hassan:
    // invented Arabic product names vs translation-must-succeed.
    expect(
      assessTranslationQuality('زعبوطي فلنكاتي برقوقي', 'en').complete,
    ).toBe(false);
    expect(assessTranslationQuality('Ahmed Nagah Farag', 'ar').complete).toBe(
      true,
    );
  });
  it('frontend: single original-language label, tie not Arabic', () => {
    expect(html).toContain("esc(dnLang()==='en' ? shownEn : shownAr)");
    expect(html).not.toContain('esc(dnPickContent(shownAr,shownEn))');
    expect(html).not.toContain('a>=e');
  });
});

function waSvc(senderImpl: () => Promise<{ ok: boolean; status: number }>) {
  const store = new Map<string, unknown>([
    [
      'whatsapp',
      { enabled: true, senderNumber: '01000000000', verifyToken: 'x' },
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

describe('P1-3/P2-1/P2-10 WhatsApp background, claim release, metrics', () => {
  const OLD = { ...process.env };
  beforeEach(() => {
    process.env.WHATSAPP_ACCESS_TOKEN = 't';
    process.env.WHATSAPP_PHONE_NUMBER_ID = '123';
    process.env.WHATSAPP_APP_SECRET = 's';
    delete process.env.WHATSAPP_PER_USER_HOUR_CAP;
    delete process.env.WHATSAPP_GLOBAL_DAY_CAP;
    delete process.env.SCALE_QUEUE_ENABLED;
  });
  afterEach(() => {
    process.env = { ...OLD };
  });

  it('Meta confirmed failure releases claim+counters; retry succeeds', async () => {
    let fail = true;
    const { svc, sender } = waSvc(() =>
      Promise.resolve(
        // Notify8 P1-3: 4xx = confirmed refusal (releasable);
        // 5xx is ambiguous and keeps the claim (notify8 spec).
        fail ? { ok: false, status: 400 } : { ok: true, status: 200 },
      ),
    );
    const r1 = await svc.sendNotification('u1', 'عنوان', 'نص', {
      idempotencyKey: 'k-retry',
    });
    expect(r1.ok).toBe(false);
    fail = false;
    const r2 = await svc.sendNotification('u1', 'عنوان', 'نص', {
      idempotencyKey: 'k-retry',
    });
    expect(r2.ok).toBe(true);
    expect(sender).toHaveBeenCalledTimes(2);
    // durable (in-memory fallback here) metrics recorded
    const m = await svc.durableMetricsToday();
    expect(m.sent).toBe(1);
    expect(m.failed).toBe(1);
  });

  it('cap refusal releases claim and does not burn later counters', async () => {
    process.env.WHATSAPP_PER_USER_HOUR_CAP = '1';
    const { svc } = waSvc(() => Promise.resolve({ ok: true, status: 200 }));
    expect((await svc.sendNotification('u1', 't1', 'b1')).ok).toBe(true);
    const refused = await svc.sendNotification('u1', 't2', 'b2', {
      idempotencyKey: 'k-cap',
    });
    expect(refused.skipped).toBe('rate-limited-user-hour');
    const counters = (svc as unknown as { memCounters: Map<string, number> })
      .memCounters;
    const dayCount = [...counters.entries()]
      .filter(([k]) => k.includes(':d:') && k.startsWith('wa-rate:u:'))
      .reduce((a, [, v]) => a + v, 0);
    expect(dayCount).toBe(1);
  });

  it('sendToUser does not await WhatsApp (hanging Meta)', async () => {
    const keys = webpush.generateVAPIDKeys();
    process.env.VAPID_PUBLIC_KEY = keys.publicKey;
    process.env.VAPID_PRIVATE_KEY = keys.privateKey;
    process.env.VAPID_SUBJECT = 'mailto:test@example.invalid';
    const wa = {
      sendNotification: jest.fn(() => new Promise(() => undefined)),
    };
    const svc = new PushService(
      { find: jest.fn(() => Promise.resolve([])) } as never,
      undefined,
      undefined,
      undefined,
      wa as never,
    );
    const r = await Promise.race([
      svc.sendToUser('u1', { title: 'تنبيه', body: 'نص' }),
      new Promise((_, rej) =>
        setTimeout(() => rej(new Error('awaited whatsapp')), 2000),
      ),
    ]);
    expect(r).toMatchObject({ subscriptions: 0 });
    expect(wa.sendNotification).toHaveBeenCalledTimes(1);
  });

  it('P2-9 push preferences are read fresh (no 60s cache)', async () => {
    let muted = false;
    const ds = {
      query: jest.fn(() =>
        Promise.resolve([
          { value: { pushEnabled: !muted, whatsappEnabled: !muted } },
        ]),
      ),
    };
    const svc = new PushService(
      { find: jest.fn(() => Promise.resolve([])) } as never,
      undefined,
      undefined,
      ds as never,
    );
    expect((await svc.getPreferences('u1')).pushEnabled).toBe(true);
    muted = true;
    expect((await svc.getPreferences('u1')).pushEnabled).toBe(false);
    expect(read('push/push.module.ts')).not.toContain('prefCache');
  });
});

describe('P2-2/P2-3/P2-4 mask, mail caps, config keys', () => {
  it('EN labels, bare owing and spelled amounts masked', () => {
    for (const t of [
      'total 5000',
      'salary: 9000',
      'rent is 3000',
      'balance 12345',
      'عليك 5000',
      'خمسة آلاف جنيه',
      'five thousand pounds',
    ]) {
      const out = maskPrivateForPush(t);
      expect(out).not.toMatch(/5000|9000|3000|12345|خمسة|five/);
    }
    expect(maskPrivateForPush('طلب DN-12345 جاهز')).toContain('DN-12345');
  });
  it('mail caps clamped', () => {
    expect(mailGlobalCaps({})).toEqual({ hourCap: 200, dayCap: 450 });
    expect(
      mailGlobalCaps({
        MAIL_GLOBAL_HOUR_CAP: '1000000000',
        MAIL_GLOBAL_DAY_CAP: '-5',
      }),
    ).toEqual({ hourCap: 200, dayCap: 450 });
    expect(
      mailGlobalCaps({
        MAIL_GLOBAL_HOUR_CAP: '50',
        MAIL_GLOBAL_DAY_CAP: '100',
      }),
    ).toEqual({ hourCap: 50, dayCap: 100 });
    const mailer = read('mail/mailer.service.ts');
    expect(mailer).toContain('reserveMailQuota');
    expect(mailer).toContain('mail-rate:');
  });
  it('excel/whatsapp-metrics/mail-rate config keys owner-only', () => {
    expect(isOwnerOnlyConfigKey('product-import-batch:x')).toBe(true);
    expect(isOwnerOnlyConfigKey('product-import-idem:v:k')).toBe(true);
    expect(isOwnerOnlyConfigKey('product-import-preview:v:f')).toBe(true);
    expect(isOwnerOnlyConfigKey('wa-metrics:2026-12-21:sent')).toBe(true);
    expect(isOwnerOnlyConfigKey('mail-rate:d:2026-12-21')).toBe(true);
    expect(isOwnerOnlyConfigKey('loyalty')).toBe(false);
  });
});

describe('P2-5/P2-6 Excel proof/locks + AI partial update (source)', () => {
  it('preview record required, undo locks fail closed, batch read propagates', () => {
    const catalog = read('catalog/catalog.module.ts');
    expect(catalog).toContain('storeImportPreviewRecord');
    expect(catalog).toContain('hasImportPreviewRecord');
    expect(catalog).toContain('locks fail CLOSED');
    expect(catalog).not.toContain(
      "pg_advisory_xact_lock(hashtext($1))', [\n          `product-import:${vendorId}`,\n        ])\n        .catch",
    );
    // partial product update, no whole-entity save on approve
    expect(catalog).toContain('{ imageUrl: up.url, imageAiGenerated: true }');
    expect(catalog).not.toContain('p.imageUrl = up.url;');
  });
});

describe('Notify7 proof live defects (DB/HTTP 2026-12-21)', () => {
  it('Excel confirm idempotencyKey survives the whitelist pipe', async () => {
    const pipe = new ValidationPipe({ whitelist: true, transform: true });
    const out = (await pipe.transform(
      { fingerprint: 'a'.repeat(64), idempotencyKey: 'proof-import-2' },
      { type: 'body', metatype: ImportOptionsBodyDto },
    )) as Record<string, unknown>;
    expect(out.idempotencyKey).toBe('proof-import-2');
    expect(out.fingerprint).toBe('a'.repeat(64));
  });
  it('manual EN translation edit never corrupts Arabic original into mixed script', () => {
    expect(
      resolveBilingualUpdate(
        'كفتة مشوية',
        'Grilled Kofta',
        'كفتة مشوية',
        'My Special Kofta',
      ),
    ).toEqual({ ar: 'كفتة مشوية', en: 'My Special Kofta' });
  });
});
