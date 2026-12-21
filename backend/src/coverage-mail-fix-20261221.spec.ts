// Coverage-mail fix (2026-12-21): mail/push/whatsapp audit P1×6+P2×14.
// No network, no DB — fake repos/senders only.
import * as fs from 'fs';
import * as path from 'path';
import { maskPrivateForPush } from './push/private-mask';
import { PushService, isValidPushKeys } from './push/push.module';
import {
  WhatsappService,
  sanitizeWhatsappParam,
} from './whatsapp/whatsapp.module';
import { isOwnerOnlyConfigKey } from './admin/admin.module';
import { MailerService } from './mail/mailer.service';
import * as webpush from 'web-push';

const read = (rel: string) =>
  fs.readFileSync(path.join(__dirname, rel), 'utf8');

describe('P1-5 lock-screen mask: finance names/amounts/links', () => {
  it('receivables debtor/creditor/amount masked', () => {
    const out = maskPrivateForPush(
      'تأخر مستحق بمبلغ 5000 جنيه — المدين: أحمد محمد، والدائن: سارة علي، وتاريخ الاستحقاق: غدًا',
    );
    expect(out).not.toContain('أحمد محمد');
    expect(out).not.toContain('سارة علي');
    expect(out).not.toContain('5000');
  });
  it('recurring salary label + amount masked, budget actual/planned masked', () => {
    expect(
      maskPrivateForPush('مصروف متكرر قرب موعده: رواتب — راتب أحمد'),
    ).not.toContain('أحمد');
    const b = maskPrivateForPush(
      'المصروف الفعلي 9000 جنيه من ميزانية 10000 جنيه',
    );
    expect(b).not.toContain('9000');
    expect(b).not.toContain('10000');
  });
  it('free-text links stripped (P2-2)', () => {
    const out = maskPrivateForPush(
      'ادخل https://evil.example/x أو www.evil.example',
    );
    expect(out).not.toContain('evil.example');
  });
  it('order code stays', () => {
    expect(maskPrivateForPush('طلب DN-12345 جاهز وكود 4821')).toContain(
      'DN-12345',
    );
  });
});

function waSvc(opts: {
  user?: Record<string, unknown>;
  pref?: unknown;
  prefThrows?: boolean;
  enabled?: boolean;
}) {
  const store = new Map<string, unknown>([
    [
      'whatsapp',
      {
        enabled: opts.enabled ?? true,
        senderNumber: '01000000000',
        verifyToken: 'wa-verify-x',
      },
    ],
  ]);
  if (opts.pref !== undefined) store.set('notif-pref:u1', opts.pref);
  const config = {
    findOne: jest.fn(({ where }: { where: { key: string } }) => {
      if (opts.prefThrows && where.key.startsWith('notif-pref:'))
        return Promise.reject(new Error('db down'));
      const v = store.get(where.key);
      return Promise.resolve(
        v === undefined ? null : { key: where.key, value: v },
      );
    }),
    create: jest.fn((d: unknown) => d),
    save: jest.fn((r: unknown) => Promise.resolve(r)),
  };
  const sender = jest.fn(() => Promise.resolve({ ok: true, status: 200 }));
  const user = opts.user ?? {
    id: 'u1',
    phone: '01091463109',
    status: 'active',
  };
  const svc = new WhatsappService(
    config as never,
    {
      create: (d: unknown) => d,
      save: (r: unknown) => Promise.resolve(r),
    } as never,
    { findOne: () => Promise.resolve(user) } as never,
    { getRepository: () => ({}) } as never,
    sender as never,
  );
  return { svc, sender };
}

describe('WhatsApp gates/caps/dedupe (P1-2/P1-3/P1-6/P2-1/P2-5)', () => {
  const OLD = { ...process.env };
  beforeEach(() => {
    process.env.WHATSAPP_ACCESS_TOKEN = 'test-token';
    process.env.WHATSAPP_PHONE_NUMBER_ID = '123';
    process.env.WHATSAPP_APP_SECRET = 'test-secret';
    delete process.env.WHATSAPP_PER_USER_HOUR_CAP;
    delete process.env.WHATSAPP_GLOBAL_DAY_CAP;
  });
  afterEach(() => {
    process.env = { ...OLD };
  });

  it('secret mandatory at send: enabled+connected without secret = skip', async () => {
    delete process.env.WHATSAPP_APP_SECRET;
    const { svc, sender } = waSvc({});
    await expect(svc.sendNotification('u1', 't', 'b')).resolves.toMatchObject({
      skipped: 'app-secret-missing',
    });
    await expect(
      svc.sendTemplate('+201091463109', 'diarbnegm_update', ['t', 'b']),
    ).resolves.toMatchObject({ skipped: 'app-secret-missing' });
    expect(sender).not.toHaveBeenCalled();
  });

  it('sendTemplate itself is gated by enabled (P2-5)', async () => {
    const { svc, sender } = waSvc({ enabled: false });
    await expect(
      svc.sendTemplate('+201091463109', 'diarbnegm_update', ['t', 'b']),
    ).resolves.toMatchObject({ skipped: 'disabled' });
    expect(sender).not.toHaveBeenCalled();
  });

  it('mute read failure fails CLOSED (P1-6)', async () => {
    const { svc, sender } = waSvc({ prefThrows: true });
    await expect(svc.sendNotification('u1', 't', 'b')).resolves.toMatchObject({
      skipped: 'pref-read-failed',
    });
    expect(sender).not.toHaveBeenCalled();
  });

  it('same content deduped, explicit idempotency deduped, chat coalesced', async () => {
    const { svc, sender } = waSvc({});
    expect((await svc.sendNotification('u1', 'عنوان', 'نص')).ok).toBe(true);
    await expect(
      svc.sendNotification('u1', 'عنوان', 'نص'),
    ).resolves.toMatchObject({ skipped: 'duplicate' });
    expect(
      (await svc.sendNotification('u1', 'أ', 'ب', { idempotencyKey: 'k1' })).ok,
    ).toBe(true);
    await expect(
      svc.sendNotification('u1', 'ج', 'د', { idempotencyKey: 'k1' }),
    ).resolves.toMatchObject({ skipped: 'duplicate' });
    expect(
      (
        await svc.sendNotification('u1', 'شات', 'رسالة 1', {
          coalesceKey: 'order-chat-1',
        })
      ).ok,
    ).toBe(true);
    await expect(
      svc.sendNotification('u1', 'شات', 'رسالة 2', {
        coalesceKey: 'order-chat-1',
      }),
    ).resolves.toMatchObject({ skipped: 'coalesced' });
    expect(sender).toHaveBeenCalledTimes(3);
  });

  it('per-user hour cap enforced', async () => {
    process.env.WHATSAPP_PER_USER_HOUR_CAP = '2';
    const { svc, sender } = waSvc({});
    expect((await svc.sendNotification('u1', 't1', 'b1')).ok).toBe(true);
    expect((await svc.sendNotification('u1', 't2', 'b2')).ok).toBe(true);
    await expect(svc.sendNotification('u1', 't3', 'b3')).resolves.toMatchObject(
      { skipped: 'rate-limited-user-hour' },
    );
    expect(sender).toHaveBeenCalledTimes(2);
  });

  it('english-preference user gets en template + sanitized params', async () => {
    const { svc, sender } = waSvc({
      user: {
        id: 'u1',
        phone: '01091463109',
        status: 'active',
        preferredLang: 'en',
      },
    });
    const r = await svc.sendNotification('u1', 'عنوان\nجديد', 'نص\tهنا', {
      titleEn: 'New\ntitle',
      bodyEn: 'Body\there',
    });
    expect(r.ok).toBe(true);
    const body = (sender.mock.calls[0] as unknown[])[0] as {
      body: {
        template: {
          language: { code: string };
          components: Array<{ parameters: Array<{ text: string }> }>;
        };
      };
    };
    expect(body.body.template.language.code).toBe('en');
    expect(body.body.template.components[0].parameters[0].text).toBe(
      'New title',
    );
    expect(sanitizeWhatsappParam('a\n\n b\t c')).toBe('a b c');
  });

  it('owner-only config keys (P1-3)', () => {
    expect(isOwnerOnlyConfigKey('whatsapp')).toBe(true);
    expect(isOwnerOnlyConfigKey('notif-pref:u1')).toBe(true);
    expect(isOwnerOnlyConfigKey('wa-rate:g:d:2026-12-21')).toBe(true);
    expect(isOwnerOnlyConfigKey('loyalty')).toBe(false);
    const admin = read('admin/admin.module.ts');
    expect(admin).toContain("key.startsWith('notif-pref:')");
    const wa = read('whatsapp/whatsapp.module.ts');
    expect(wa).toContain('assertOwnerOrGranted(this.ds, user, [])');
    expect(wa).not.toContain("assertOwner(user, 'admin.config')");
  });
});

describe('Push fan-out + fail-closed prefs + key shape (P1-1/P1-6/P2-13)', () => {
  const OLD = { ...process.env };
  const keys = webpush.generateVAPIDKeys();
  beforeEach(() => {
    process.env.VAPID_PUBLIC_KEY = keys.publicKey;
    process.env.VAPID_PRIVATE_KEY = keys.privateKey;
    process.env.VAPID_SUBJECT = 'mailto:test@example.invalid';
    delete process.env.SCALE_QUEUE_ENABLED;
  });
  afterEach(() => {
    process.env = { ...OLD };
  });

  it('sendToUser fans out to WhatsApp for any module; skipWhatsapp opts out', async () => {
    const wa = {
      sendNotification: jest.fn(() => Promise.resolve({ ok: true })),
    };
    const repo = {
      find: jest.fn(() => Promise.resolve([])),
      manager: undefined,
    };
    const svc = new PushService(
      repo as never,
      undefined,
      undefined,
      undefined,
      wa as never,
    );
    await svc.sendToUser('u1', { title: 'تنبيه مالي', body: 'بمبلغ 100 جنيه' });
    expect(wa.sendNotification).toHaveBeenCalledTimes(1);
    // masked before WhatsApp too
    expect(JSON.stringify(wa.sendNotification.mock.calls)).not.toContain('100');
    await svc.sendToUser(
      'u1',
      { title: 'إعلان', body: 'نص' },
      { skipWhatsapp: true },
    );
    expect(wa.sendNotification).toHaveBeenCalledTimes(1);
  });

  it('preference DB error = muted (fail closed), not cached', async () => {
    let fail = true;
    const ds = {
      query: jest.fn(() =>
        fail
          ? Promise.reject(new Error('db down'))
          : Promise.resolve([{ value: { pushEnabled: true } }]),
      ),
    };
    const svc = new PushService(
      { find: jest.fn(() => Promise.resolve([])) } as never,
      undefined,
      undefined,
      ds as never,
    );
    await expect(svc.getPreferences('u1')).resolves.toEqual({
      pushEnabled: false,
      whatsappEnabled: false,
    });
    fail = false;
    await expect(svc.getPreferences('u1')).resolves.toMatchObject({
      pushEnabled: true,
    });
  });

  it('subscription key shape validation', () => {
    const good = webpush.generateVAPIDKeys();
    // auth secret is 16 random bytes base64url
    const auth = Buffer.alloc(16, 7).toString('base64url');
    expect(isValidPushKeys(good.publicKey, auth)).toBe(true);
    expect(isValidPushKeys('short', auth)).toBe(false);
    expect(isValidPushKeys(good.publicKey, 'short')).toBe(false);
  });
});

describe('Mail hardening (P1-4/P2-10/P2-11)', () => {
  it('requireTLS set on plain SMTP port', () => {
    expect(read('mail/mailer.service.ts')).toContain('requireTLS:');
    expect(read('mail/mailer.service.ts')).toContain('127.0.0.1');
  });
  it('Gmail raw headers strip CRLF injection', () => {
    const m = new MailerService() as unknown as {
      buildGmailRaw: (to: string, s: string, t: string, h: string) => string;
    };
    const raw = Buffer.from(
      m.buildGmailRaw('a@b.com\r\nBcc: evil@x.com', 's', 't', 'h'),
      'base64url',
    ).toString('utf8');
    expect(raw).not.toMatch(/^Bcc:/m);
    expect(raw).toContain('To: a@b.com Bcc: evil@x.com');
  });
  it('checkTransport cached (no forced refresh per call)', async () => {
    const m = new MailerService();
    const a = await m.checkTransport();
    const b = await m.checkTransport();
    expect(b).toBe(a);
  });
});

describe('Source-level closures', () => {
  it('commerce no longer calls WhatsApp directly (central fan-out)', () => {
    expect(read('commerce/commerce.module.ts')).not.toContain(
      'whatsapp.sendNotification',
    );
    expect(read('push/push.module.ts')).toContain(
      '.sendNotification(userId, whatsappJob.title',
    );
  });
  it('broadcast: fail-closed dedupe + rate limit + no WhatsApp', () => {
    const admin = read('admin/admin.module.ts');
    expect(admin).toContain('skipWhatsapp: true');
    expect(admin).toContain('admin.broadcast');
    expect(admin).not.toContain('dedupe read failure: fall through');
  });
  it('company mirror: advisory lock + targeted lookup', () => {
    const c = read('company-notify.ts');
    expect(c).toContain('pg_advisory_xact_lock');
    expect(c).toContain("data->>'mirrorEventKey'");
  });
  it('finance checks scheduled', () => {
    expect(read('main.ts')).toContain('finance-reminder-checks');
    expect(read('finance/finance.module.ts')).toContain(
      'runScheduledFinanceChecks',
    );
  });
  it('frontend: independent mutes + honest WhatsApp copy', () => {
    const html = fs.readFileSync(
      path.join(__dirname, '..', '..', 'frontend', 'index.html'),
      'utf8',
    );
    expect(html).toContain("togglePushMute(\\'whatsapp\\')");
    expect(html).toContain("togglePushMute(\\'push\\')");
    expect(html).toContain('ما عدا إعلانات البث الجماعي');
    expect(html).not.toContain('كل طرف يتنبّه على واتساب بكل ما يخصه');
  });
});
