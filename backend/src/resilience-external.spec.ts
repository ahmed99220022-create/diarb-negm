// Team O — external failure / graceful degradation (no network, no DB).
// Each external dependency is failed in isolation and the contract is:
// bounded time, retryable Arabic 502/503 (or silent skip for
// best-effort channels), and no data loss in the durable record.
import * as webpush from 'web-push';
import { HealthController } from './app.module';
import {
  LoggingExceptionFilter,
  isDbUnavailable,
} from './http-exception-filter';
import { MailerService, SMTP_TIMEOUTS } from './mail/mailer.service';
import { PushService } from './push/push.module';
import {
  UploadsService,
  STORAGE_FETCH_TIMEOUT_MS,
  type StorageFetchFn,
  type UploadedPhotoFile,
} from './uploads/uploads.module';
import {
  WhatsappService,
  type WhatsappSenderFn,
} from './whatsapp/whatsapp.module';
import type { ArgumentsHost } from '@nestjs/common';
import type { DataSource, Repository } from 'typeorm';
import type { AppConfig, AuditLog, PushSubscription, User } from './entities';

type HttpErr = {
  status: number;
  message: string;
  getResponse: () => unknown;
};

const OLD_ENV = { ...process.env };
afterEach(() => {
  process.env = { ...OLD_ENV };
  jest.restoreAllMocks();
});

function runFilter(exception: unknown) {
  interface FilterRes {
    statusCode: number;
    body: { message: string } | null;
    headers: Record<string, string>;
    setHeader: (k: string, v: string) => void;
    status: (c: number) => FilterRes;
    json: (b: { message: string }) => FilterRes;
  }
  const res: FilterRes = {
    statusCode: 0,
    body: null,
    headers: {},
    setHeader(this: FilterRes, k: string, v: string) {
      this.headers[k] = v;
    },
    status(this: FilterRes, c: number) {
      this.statusCode = c;
      return this;
    },
    json(this: FilterRes, b: { message: string }) {
      this.body = b;
      return this;
    },
  };
  const host = {
    switchToHttp: () => ({
      getResponse: () => res,
      getRequest: () => ({
        method: 'GET',
        path: '/products',
        requestId: 'req-test-1',
      }),
    }),
  };
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  new LoggingExceptionFilter().catch(
    exception,
    host as unknown as ArgumentsHost,
  );
  return res;
}

describe('DB down', () => {
  it.each([
    Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), {
      code: 'ECONNREFUSED',
    }),
    Object.assign(new Error('getaddrinfo EAI_AGAIN pooler'), {
      code: 'EAI_AGAIN',
    }),
    {
      driverError: {
        code: '57P03',
        message: 'the database system is starting up',
      },
    },
    {
      driverError: {
        code: '53300',
        message: 'sorry, too many clients already',
      },
    },
    new Error('FATAL: EMAXCONNSESSION max client connections reached'),
    new AggregateError([
      Object.assign(new Error('connect ECONNREFUSED'), {
        code: 'ECONNREFUSED',
      }),
    ]),
  ])('classifies connection failure as unavailable: %s', (e) => {
    expect(isDbUnavailable(e)).toBe(true);
    const res = runFilter(e);
    expect(res.statusCode).toBe(503);
    expect(res.headers['Retry-After']).toBe('5');
    expect(res.body?.message).toContain('قاعدة البيانات');
  });

  it('does not mask client errors or genuine bugs as an outage', () => {
    expect(
      isDbUnavailable({
        driverError: { code: '23505', message: 'duplicate key' },
      }),
    ).toBe(false);
    expect(isDbUnavailable(new Error('column x does not exist'))).toBe(false);
    expect(runFilter(new Error('boom')).statusCode).toBe(500);
    expect(
      runFilter({ driverError: { code: '22P02', message: 'invalid uuid' } })
        .statusCode,
    ).toBe(404);
  });

  it('readiness 503s when the DB ping rejects, liveness stays ok', async () => {
    const ctrl = new HealthController({
      query: jest.fn(() => {
        return Promise.reject(new Error('down'));
      }),
    } as unknown as DataSource);
    await expect(ctrl.ready()).rejects.toMatchObject({ status: 503 });
    expect(ctrl.health().status).toBe('ok');
  });

  it('readiness 503s within its 2s budget when the DB hangs', async () => {
    jest.useFakeTimers();
    try {
      const ctrl = new HealthController({
        query: jest.fn(() => new Promise(() => undefined)),
      } as unknown as DataSource);
      const p = ctrl.ready();
      const assertion = expect(p).rejects.toMatchObject({ status: 503 });
      await jest.advanceTimersByTimeAsync(2500); // caller backstop race (DB ping itself is 2s server-side)
      await assertion;
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('SMTP / mail down', () => {
  it('SMTP transport timeouts are bounded well under nodemailer defaults', () => {
    expect(SMTP_TIMEOUTS.connectionTimeout).toBeLessThanOrEqual(10_000);
    expect(SMTP_TIMEOUTS.greetingTimeout).toBeLessThanOrEqual(10_000);
    expect(SMTP_TIMEOUTS.socketTimeout).toBeLessThanOrEqual(20_000);
  });

  it('unreachable SMTP fails as retryable 503, never a hang or a code leak', async () => {
    process.env.MAIL_HOST = '127.0.0.1';
    process.env.MAIL_PORT = '1'; // closed port: refused immediately
    delete process.env.GMAIL_CLIENT_ID;
    delete process.env.GMAIL_CLIENT_SECRET;
    delete process.env.GMAIL_REFRESH_TOKEN;
    const svc = new MailerService();
    const err = (await svc
      .sendActivationCode('user@example.com', '123456', 'Test')
      .catch((e: unknown) => e)) as HttpErr;
    expect(err.status).toBe(503);
    expect(String(err.message)).not.toContain('123456');
    await expect(svc.checkTransport()).resolves.toMatchObject({
      transport: 'smtp',
      reachable: false,
      stage: 'smtp-connect',
    });
  });
});

describe('push down / unconfigured', () => {
  type PushRow = {
    id: string;
    userId: string;
    endpoint: string;
    p256dh: string;
    auth: string;
  };
  function repo(rows: PushRow[]) {
    return {
      find: jest.fn(() => Promise.resolve(rows)),
      findOne: jest.fn(() => Promise.resolve(null)),
      create: jest.fn((d: unknown) => d),
      save: jest.fn((r: unknown) => Promise.resolve(r)),
      delete: jest.fn(() => Promise.resolve({ affected: 1 })),
    } as unknown as Repository<PushSubscription>;
  }
  const row = (i: number) => ({
    id: `s${i}`,
    userId: 'u1',
    endpoint: `https://fcm.googleapis.com/fcm/send/ep-${i}`,
    p256dh: webpush.generateVAPIDKeys().publicKey,
    auth: 'tBHItJI5svbpez7KI4CCXg',
  });

  it('unconfigured VAPID: sendToUser 503s (callers swallow; bell row is durable)', async () => {
    delete process.env.VAPID_PUBLIC_KEY;
    delete process.env.VAPID_PRIVATE_KEY;
    delete process.env.VAPID_SUBJECT;
    const svc = new PushService(repo([row(1)]), jest.fn());
    await expect(
      svc.sendToUser('u1', { title: 't', body: 'b' }),
    ).rejects.toMatchObject({ status: 503 });
  });

  it('stalled endpoints: 10s timeout option + parallel fan-out, failures isolated', async () => {
    const keys = webpush.generateVAPIDKeys();
    process.env.VAPID_PUBLIC_KEY = keys.publicKey;
    process.env.VAPID_PRIVATE_KEY = keys.privateKey;
    process.env.VAPID_SUBJECT = 'mailto:test@example.invalid';
    const seenOptions: Array<webpush.RequestOptions | undefined> = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const sender = jest.fn(
      async (
        sub: webpush.PushSubscription,
        _body: string,
        options?: webpush.RequestOptions,
      ) => {
        seenOptions.push(options);
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 60));
        inFlight--;
        if (sub.endpoint.endsWith('ep-2'))
          throw Object.assign(new Error('gone'), { statusCode: 410 });
        return { statusCode: 201 } as webpush.SendResult;
      },
    );
    const svc = new PushService(repo([row(1), row(2), row(3)]), sender);
    const t0 = Date.now();
    const res = await svc.sendToUser('u1', { title: 't', body: 'b' });
    expect(Date.now() - t0).toBeLessThan(170); // parallel, not 3x60 sequential
    expect(maxInFlight).toBe(3);
    expect(seenOptions.every((o) => o?.timeout === 10_000)).toBe(true);
    expect(res).toMatchObject({ subscriptions: 3, sent: 2, failed: 1 });
    expect(res.results[1]).toMatchObject({
      ok: false,
      pruned: true,
      statusCode: 410,
    });
  });
});

describe('storage down', () => {
  const JPEG = Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
    0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11,
    0x08, 0x00, 0x64, 0x00, 0x64, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01,
    0x03, 0x11, 0x01, 0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f,
    0x00, 0x00, 0xff, 0xd9,
  ]);
  const file = {
    buffer: JPEG,
    mimetype: 'image/jpeg',
    size: JPEG.length,
    originalname: 'x.jpg',
  } as UploadedPhotoFile;
  beforeEach(() => {
    process.env.SUPABASE_URL = 'https://example-ref.supabase.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';
  });

  it('network rejection on upload maps to 502 photo-storage-error with an AbortSignal', async () => {
    const signals: unknown[] = [];
    const fetchFn = jest.fn((_url: string, init?: RequestInit) => {
      signals.push(init?.signal);
      return Promise.reject(new TypeError('fetch failed'));
    });
    const svc = new UploadsService(fetchFn);
    const err = (await svc
      .uploadPhoto('u1', file, 'product')
      .catch((e: unknown) => e)) as HttpErr;
    expect(err.status).toBe(502);
    expect(err.getResponse()).toMatchObject({ code: 'photo-storage-error' });
    expect(signals[0]).toBeInstanceOf(AbortSignal);
    expect(STORAGE_FETCH_TIMEOUT_MS).toBe(20_000);
  });

  it('network rejection on delete/list is 502, and removeObjects reports per-path failure', async () => {
    const svc = new UploadsService(() => {
      return Promise.reject(new TypeError('fetch failed'));
    });
    await expect(
      svc.removeObject(
        'product/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222.jpg',
      ),
    ).rejects.toMatchObject({ status: 502 });
    await expect(svc.listObjects('product/')).rejects.toMatchObject({
      status: 502,
    });
    const res = await svc.removeObjects([
      'product/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222.jpg',
    ]);
    expect(res.deleted).toBe(0);
    expect(res.failed).toHaveLength(1);
    expect(res.failed[0].reason).not.toContain('fetch failed');
  });

  it('private download: storage 5xx is 502 (outage), not 404 (missing photo)', async () => {
    const svc = new UploadsService((() =>
      Promise.resolve({
        ok: false,
        status: 503,
        text: () => Promise.resolve('down'),
        json: () => Promise.resolve({}),
      })) as unknown as StorageFetchFn);
    await expect(
      svc.downloadPrivate(
        'photos-private',
        'receipt/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222.jpg',
      ),
    ).rejects.toMatchObject({ status: 502 });
  });

  it('unconfigured storage stays 503 photo-storage-not-configured', async () => {
    delete process.env.SUPABASE_URL;
    const svc = new UploadsService(() => {
      return Promise.reject(new Error('must not fetch'));
    });
    await expect(svc.uploadPhoto('u1', file, 'product')).rejects.toMatchObject({
      status: 503,
    });
  });
});

describe('WhatsApp off / down', () => {
  function svc(sender: WhatsappSenderFn, enabled: boolean) {
    const store = new Map<string, unknown>([
      ['whatsapp', { enabled, senderNumber: '01000000000' }],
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
    const audit = {
      create: jest.fn((d: unknown) => d),
      save: jest.fn((r: unknown) => Promise.resolve(r)),
    };
    const users = {
      findOne: jest.fn(() =>
        Promise.resolve({ id: 'u1', phone: '01091463109' }),
      ),
    };
    return new WhatsappService(
      config as unknown as Repository<AppConfig>,
      audit as unknown as Repository<AuditLog>,
      users as unknown as Repository<User>,
      { getRepository: () => users } as unknown as DataSource,
      sender,
    );
  }

  it('disabled: silent skip, sender never called', async () => {
    const sender = jest.fn(() => Promise.resolve({ ok: true, status: 200 }));
    await expect(
      svc(sender, false).sendNotification('u1', 't', 'b'),
    ).resolves.toMatchObject({ ok: false, skipped: 'disabled' });
    expect(sender).not.toHaveBeenCalled();
  });

  it('enabled but Meta down: returns failure, never throws into the caller', async () => {
    process.env.WHATSAPP_ACCESS_TOKEN = 'test-token';
    process.env.WHATSAPP_PHONE_NUMBER_ID = '123';
    process.env.WHATSAPP_APP_SECRET = 'test-secret';
    const sender = jest.fn(() => {
      return Promise.reject(new Error('network down'));
    });
    await expect(
      svc(sender, true).sendNotification('u1', 't', 'b'),
    ).resolves.toMatchObject({ ok: false, error: 'send-failed' });
  });
});
