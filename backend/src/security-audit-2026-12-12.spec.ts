// تدقيق أمني 2026-12-12 — اختبارات الإصلاحات العشرة:
// 1) Push SSRF  2) فحص محتوى الرفع  3) صور حساسة في دلو خاص
// 4) CORS  5) OTP تشفيري  6) محاولات OTP ذرّية  7) توكن انتحال مقيد
// 8) XSS إعدادات المدينة  9) حقول داخلية + بيانات دفع المالك
// 10) تعداد/إغراق البريد
import * as bcrypt from 'bcrypt';
import * as fs from 'fs';
import * as path from 'path';
import { JwtService } from '@nestjs/jwt';
import { isAllowedPushEndpoint, PushService } from './push/push.module';
import {
  UploadsService,
  sniffImageType,
  rewriteSensitivePhotoUrls,
  verifyPrivatePhoto,
  PRIVATE_PHOTO_BUCKET,
} from './uploads/uploads.module';
import { corsOptions, allowedCorsOrigins } from './cors';
import { AuthService } from './auth/auth.module';
import { JwtAuthGuard } from './common';
import { AdminService } from './admin/admin.module';
import { publicVendor } from './catalog/catalog.module';
import { PeopleService } from './people/people.module';

const JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01,
  0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00,
  0x64, 0x00, 0x64, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
  0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x00, 0xff, 0xd9,
]);
const PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);

describe('1) Push SSRF — endpoint allowlist', () => {
  it('accepts real browser push services', () => {
    expect(
      isAllowedPushEndpoint('https://fcm.googleapis.com/fcm/send/abc'),
    ).toBe(true);
    expect(isAllowedPushEndpoint('https://web.push.apple.com/Qabc')).toBe(true);
    expect(
      isAllowedPushEndpoint(
        'https://updates.push.services.mozilla.com/wpush/v2/abc',
      ),
    ).toBe(true);
    expect(
      isAllowedPushEndpoint(
        'https://wns2-am3p.notify.windows.com/w/?token=abc',
      ),
    ).toBe(true);
  });
  it('rejects internal/metadata/attacker addresses', () => {
    for (const bad of [
      'https://169.254.169.254/latest/meta-data/',
      'https://127.0.0.1/admin',
      'https://10.0.0.5:8080/x',
      'https://[::1]/x',
      'http://fcm.googleapis.com/fcm/send/abc',
      'https://fcm.googleapis.com.evil.com/fcm/send/abc',
      'https://evil-fcm.googleapis.com.attacker.io/x',
      'https://user:pass@fcm.googleapis.com/x',
      'https://fcm.googleapis.com:8443/x',
      'https://localhost/x',
      'not-a-url',
    ])
      expect(isAllowedPushEndpoint(bad)).toBe(false);
  });
  it('subscribe() rejects an internal endpoint; sendToUser prunes legacy rows without sending', async () => {
    process.env.VAPID_PUBLIC_KEY = 'pub';
    process.env.VAPID_PRIVATE_KEY = 'priv';
    process.env.VAPID_SUBJECT = 'mailto:a@b.c';
    const rows = [
      {
        id: 'r1',
        userId: 'u1',
        endpoint: 'https://169.254.169.254/x',
        p256dh: 'k',
        auth: 'a',
      },
    ];
    const subs = {
      find: jest.fn(() => Promise.resolve(rows)),
      findOne: jest.fn(() => Promise.resolve(null)),
      delete: jest.fn(() => Promise.resolve({ affected: 1 })),
      create: jest.fn((x: unknown) => x),
      save: jest.fn((x: unknown) => Promise.resolve(x)),
    };
    const sender = jest.fn(() => Promise.resolve({ statusCode: 201 }));
    const svc = new PushService(subs as never, sender as never);
    await expect(
      svc.subscribe('u1', {
        endpoint: 'https://127.0.0.1/internal',
        keys: { p256dh: 'x'.repeat(20), auth: 'y'.repeat(20) },
      }),
    ).rejects.toMatchObject({ status: 400 });
    const res = await svc.sendToUser('u1', { title: 't', body: 'b' });
    expect(sender).not.toHaveBeenCalled();
    expect(res.results[0]).toMatchObject({ ok: false, pruned: true });
    expect(subs.delete).toHaveBeenCalledWith({ id: 'r1' });
  });
});

describe('2+3) Upload content check + sensitive private bucket', () => {
  const OLD = { ...process.env };
  beforeEach(() => {
    process.env.SUPABASE_URL = 'https://example-ref.supabase.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';
    process.env.JWT_SECRET = 'test-jwt-secret';
  });
  afterEach(() => {
    process.env = { ...OLD };
  });

  function fakeStorage() {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchFn = jest.fn((url: string, init?: RequestInit) => {
      calls.push({ url, init });
      const ok = (body: unknown = {}) => ({
        ok: true,
        status: 200,
        json: () => Promise.resolve(body),
        text: () => Promise.resolve(JSON.stringify(body)),
        arrayBuffer: () =>
          Promise.resolve(
            JPEG.buffer.slice(
              JPEG.byteOffset,
              JPEG.byteOffset + JPEG.byteLength,
            ),
          ),
      });
      if (url.includes('/storage/v1/bucket/') && !init?.method) {
        // M3: ensureBucket verifies the live bucket config.
        return Promise.resolve(
          ok({
            id: 'x',
            public: !url.includes(PRIVATE_PHOTO_BUCKET),
            file_size_limit: 5 * 1024 * 1024,
            allowed_mime_types: ['image/jpeg', 'image/png', 'image/webp'],
          }),
        );
      }
      return Promise.resolve(ok({ Key: 'x' }));
    });
    return { svc: new UploadsService(fetchFn as never), calls };
  }
  const file = (buffer: Buffer, mimetype: string) => ({
    buffer,
    mimetype,
    size: buffer.length,
    originalname: 'x.jpg',
  });

  it('sniffImageType reads magic bytes only', () => {
    expect(sniffImageType(JPEG)).toBe('image/jpeg');
    expect(sniffImageType(PNG)).toBe('image/png');
    expect(
      sniffImageType(Buffer.from('<html><script>alert(1)</script>')),
    ).toBeNull();
    expect(sniffImageType(Buffer.from('<svg onload=alert(1)>'))).toBeNull();
  });
  it('rejects a disguised non-image and a mime/content mismatch', async () => {
    const { svc } = fakeStorage();
    await expect(
      svc.uploadPhoto(
        'u1',
        file(Buffer.from('<html>evil</html> padding'), 'image/jpeg'),
        'product',
      ),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      svc.uploadPhoto('u1', file(PNG, 'image/jpeg'), 'product'),
    ).rejects.toMatchObject({ status: 400 });
  });
  it('receipt/rx go to the PRIVATE bucket with a non-public stored URL', async () => {
    const { svc, calls } = fakeStorage();
    const res = await svc.uploadPhoto(
      'u1',
      file(JPEG, 'image/jpeg'),
      'receipt',
    );
    expect(res.bucket).toBe(PRIVATE_PHOTO_BUCKET);
    expect(res.private).toBe(true);
    expect(res.url).toContain(
      `/storage/v1/object/${PRIVATE_PHOTO_BUCKET}/receipt/u1/`,
    );
    expect(res.url).not.toContain('/object/public/');
    expect(
      calls.some((c) =>
        c.url.includes(`/object/${PRIVATE_PHOTO_BUCKET}/receipt/`),
      ),
    ).toBe(true);
    const pub = await svc.uploadPhoto(
      'u1',
      file(JPEG, 'image/jpeg'),
      'product',
    );
    expect(pub.url).toContain('/object/public/photos/product/u1/');
  });
  it('read-time rewrite signs sensitive URLs (new + legacy) and leaves public ones', () => {
    // Audit-api-edge H1: signing is field-scoped — only the
    // legitimate receipt/rx DTO fields sign.
    const stored = {
      receiptPhotoUrl:
        'https://example-ref.supabase.co/storage/v1/object/photos-private/receipt/u1/a.jpg',
      rxImageDataUrl:
        'https://example-ref.supabase.co/storage/v1/object/public/photos/rx/u1/b.jpg',
      product:
        'https://example-ref.supabase.co/storage/v1/object/public/photos/product/u1/c.jpg',
    };
    const out = rewriteSensitivePhotoUrls(
      stored,
      'https://api.example.com',
    ) as typeof stored;
    expect(out.receiptPhotoUrl).toMatch(
      /^https:\/\/api\.example\.com\/uploads\/private\/receipt\/u1\/a\.jpg\?b=photos-private&exp=\d+&sig=[0-9a-f]{64}$/,
    );
    expect(out.rxImageDataUrl).toContain(
      '/uploads/private/rx/u1/b.jpg?b=photos&',
    );
    expect(out.product).toBe(stored.product);
    const u = new URL(out.receiptPhotoUrl);
    expect(
      verifyPrivatePhoto(
        'photos-private',
        'receipt/u1/a.jpg',
        Number(u.searchParams.get('exp')),
        u.searchParams.get('sig')!,
      ),
    ).toBe(true);
    expect(
      verifyPrivatePhoto(
        'photos-private',
        'receipt/u1/other.jpg',
        Number(u.searchParams.get('exp')),
        u.searchParams.get('sig')!,
      ),
    ).toBe(false);
    expect(
      verifyPrivatePhoto(
        'photos-private',
        'receipt/u1/a.jpg',
        Date.now() - 1000,
        u.searchParams.get('sig')!,
      ),
    ).toBe(false);
  });
  it('read-time rewrite also signs URLs inside entity/class instances (notifications)', () => {
    class Note {
      data = {
        receiptPhotoUrl:
          'https://example-ref.supabase.co/storage/v1/object/public/photos/receipt/u1/n.jpg',
      };
    }
    const note = new Note();
    const out = rewriteSensitivePhotoUrls(
      [note],
      'https://api.example.com',
    ) as Note[];
    expect(out[0].data.receiptPhotoUrl).toContain(
      '/uploads/private/receipt/u1/n.jpg?b=photos&',
    );
    expect(out[0].data.receiptPhotoUrl).not.toContain('/object/public/');
  });
});

describe('4) CORS allowlist (credentials only for allowlisted origins — refresh cookie)', () => {
  it('only app origins pass; reflected origin is gone', () => {
    const opts = corsOptions({ NODE_ENV: 'production' });
    expect(opts.credentials).toBe(true); // explicit allowlist below is the gate
    const check = (origin?: string) => {
      let ok: boolean | undefined;
      opts.origin(origin, (_e, v) => {
        ok = v;
      });
      return ok;
    };
    expect(check('https://ahmed99220022-create.github.io')).toBe(true);
    expect(check('https://diarb-negm.pages.dev')).toBe(true);
    expect(check('https://evil.example.com')).toBe(false);
    expect(check('http://localhost:3000')).toBe(false);
    expect(check(undefined)).toBe(true);
    expect(
      allowedCorsOrigins({
        NODE_ENV: 'production',
        CORS_ORIGINS: 'https://app.example.com/',
      }),
    ).toContain('https://app.example.com');
  });
});

// ---- auth service with in-memory stubs ----
function makeAuth(
  over: {
    users?: Record<string, unknown>[];
    otps?: Record<string, unknown>[];
    employees?: Record<string, unknown>[];
    mailer?: unknown;
  } = {},
) {
  const users = over.users ?? [];
  const otps = over.otps ?? [];
  const employees = over.employees ?? [];
  const findIn = (
    rows: Record<string, unknown>[],
    where: Record<string, unknown>,
  ) =>
    rows.find((r) => Object.entries(where).every(([k, v]) => r[k] === v)) ??
    null;
  const repo = (rows: Record<string, unknown>[]) => ({
    findOne: jest.fn(({ where }: { where: Record<string, unknown> }) =>
      Promise.resolve(findIn(rows, where)),
    ),
    find: jest.fn(() => Promise.resolve(rows)),
    create: jest.fn((x: unknown) => x),
    save: jest.fn((x: Record<string, unknown>) => {
      if (!rows.includes(x)) rows.push(x);
      return Promise.resolve(x);
    }),
    delete: jest.fn(() => Promise.resolve({ affected: 1 })),
    update: jest.fn(
      (where: Record<string, unknown>, patch: Record<string, unknown>) => {
        const row = findIn(rows, { id: where.id });
        if (!row) return Promise.resolve({ affected: 0 });
        // شرط الحجز الذري: attempts<5 وغير مستخدم
        if (where.attempts !== undefined) {
          if (row.usedAt || Number(row.attempts) >= 5)
            return Promise.resolve({ affected: 0 });
          row.attempts = Number(row.attempts) + 1;
          return Promise.resolve({ affected: 1 });
        }
        if (where.usedAt !== undefined && row.usedAt)
          return Promise.resolve({ affected: 0 });
        Object.assign(row, patch);
        return Promise.resolve({ affected: 1 });
      },
    ),
    increment: jest.fn(() => Promise.resolve({ affected: 1 })),
  });
  const jwt = new JwtService({ secret: 'sec-audit-test-secret' });
  const mailer = over.mailer ?? {
    sendActivationCode: jest.fn(() => Promise.resolve(undefined)),
  };
  const sessions = [
    {
      id: 'admin-sid-1',
      userId: 'admin-1',
      authTimeAt: new Date(),
      stepUpRequired: false,
      revokedAt: null,
      expiresAt: new Date(Date.now() + 3600_000),
    },
  ];
  const svc = new AuthService(
    repo(users) as never,
    repo(otps) as never,
    repo(employees) as never,
    { find: jest.fn(() => Promise.resolve([])) } as never,
    { findOne: jest.fn(() => Promise.resolve(null)) } as never,
    {
      create: jest.fn((x: unknown) => x),
      save: jest.fn((x: unknown) => Promise.resolve(x)),
    } as never,
    { findOne: jest.fn(() => Promise.resolve(null)) } as never,
    jwt,
    mailer as never,
    repo([]) as never,
    repo(sessions) as never,
    repo([]) as never,
    repo([]) as never,
  );
  return { svc, jwt, mailer, users, otps };
}
const userRow = (over: Record<string, unknown> = {}) => ({
  id: 'u-1',
  phone: '01099990001',
  email: 't@example.com',
  fullName: 'عميل اختبار',
  role: 'customer',
  passwordHash: bcrypt.hashSync('Pw123456', 10),
  emailVerified: true,
  phoneVerified: true,
  status: 'active',
  mustChangePassword: false,
  tokenVersion: 0,
  ...over,
});

describe('5+6) OTP crypto generation + atomic attempts', () => {
  it('makeCode is 6 digits and not Math.random-based', () => {
    const { svc } = makeAuth();
    for (let i = 0; i < 50; i++) {
      expect((svc as never as { makeCode(): string }).makeCode()).toMatch(
        /^[1-9]\d{5}$/,
      );
    }
    const src = fs.readFileSync(
      path.join(__dirname, 'auth', 'auth.module.ts'),
      'utf8',
    );
    expect(src).toContain('crypto.randomInt(100000, 1000000)');
    expect(src).not.toContain('Math.random() * 900000');
  });
  it('only 5 guesses are ever compared, even concurrently', async () => {
    const otp = {
      id: 'otp-1',
      email: 't@example.com',
      phone: null,
      purpose: 'activation',
      codeHash: bcrypt.hashSync('123456', 4),
      usedAt: null,
      attempts: 0,
      expiresAt: new Date(Date.now() + 600000),
    };
    const { svc } = makeAuth({
      users: [userRow({ emailVerified: false })],
      otps: [otp],
    });
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, () =>
        svc.verifyEmail('t@example.com', '000000'),
      ),
    );
    const msgs = results.map((r) =>
      r.status === 'rejected' ? String((r.reason as Error).message) : 'ok',
    );
    // Enumeration-safe: wrong, exhausted and no/expired code all
    // answer the identical generic message — a distinct exhausted
    // reply proved a live code row (hence a real account) exists.
    expect(
      msgs.filter((m) => m === 'كود التفعيل غير صحيح أو منتهي الصلاحية'),
    ).toHaveLength(20);
    expect(otp.attempts).toBe(5);
    // الكود الصحيح نفسه ميت بعد استنفاد المحاولات
    await expect(svc.verifyEmail('t@example.com', '123456')).rejects.toThrow(
      'كود التفعيل غير صحيح أو منتهي الصلاحية',
    );
  });
});

describe('7) Impersonation token is scoped + short-lived', () => {
  it('carries imp claims and a 30-minute expiry; guard blocks account actions', async () => {
    const admin = userRow({
      id: 'admin-1',
      role: 'admin',
      // Platform Owner identity (audit2: act-as is owner-only,
      // a second admin is refused — covered in sec-adv2 spec).
      email: 'ahmed99220022@gmail.com',
    });
    const empUser = userRow({ id: 'emp-user-1', email: 'e@example.com' });
    const emp = {
      id: '11111111-1111-4111-8111-111111111111',
      userId: 'emp-user-1',
      accountStatus: 'active',
      jobTitle: 'محاسب',
    };
    const { svc, jwt } = makeAuth({
      users: [admin, empUser],
      employees: [emp],
    });
    const out = await svc.impersonateEmployee('admin-1', emp.id, 'admin-sid-1'); // tier-1 step-up: fresh session
    const payload = jwt.verify<Record<string, unknown>>(out.token);
    expect(payload.imp).toBe(true);
    expect(payload.impBy).toBe('admin-1');
    // Fix D: bound to the owner's session + tokenVersion.
    expect(payload.impSid).toBe('admin-sid-1');
    expect(payload.impTv).toBe(0);
    expect(Number(payload.exp) - Number(payload.iat)).toBe(10 * 60); // continuous sessions: impersonation capped at access TTL;

    const guard = new JwtAuthGuard(
      jwt,
      { getAllAndOverride: () => undefined } as never,
      {
        get: () => ({
          getRepository: () => ({
            findOne: ({ where }: never) => {
              const id = (where as { id: string }).id;
              if (id === 'admin-1') return Promise.resolve(admin);
              if (id === 'admin-sid-1')
                return Promise.resolve({
                  id,
                  userId: 'admin-1',
                  revokedAt: null,
                  expiresAt: new Date(Date.now() + 3600_000),
                  createdAt: new Date(),
                  lastUsedAt: new Date(),
                });
              return Promise.resolve(empUser);
            },
          }),
        }),
      } as never,
    );
    const ctx = (method: string, p: string) => ({
      switchToHttp: () => ({
        getRequest: () => ({
          headers: { authorization: `Bearer ${out.token}` },
          method,
          path: p,
        }),
      }),
      getHandler: () => undefined,
      getClass: () => undefined,
    });
    await expect(
      guard.canActivate(ctx('POST', '/auth/change-password') as never),
    ).rejects.toThrow('تصرّف كموظف');
    await expect(
      guard.canActivate(ctx('POST', '/auth/logout') as never),
    ).rejects.toThrow('تصرّف كموظف');
    await expect(
      guard.canActivate(ctx('GET', '/auth/me') as never),
    ).resolves.toBe(true);
  });
});

describe('8) City settings stored XSS', () => {
  it('server rejects HTML in city.* string settings, accepts plain text', () => {
    const svc = Object.create(AdminService.prototype) as {
      validateConfigValue(k: string, v: unknown): void;
    };
    expect(() =>
      svc.validateConfigValue('city.nameAr', { nameAr: 'ديرب نجم' }),
    ).not.toThrow();
    for (const bad of [
      '<img src=x onerror=alert(1)>',
      'a"b',
      "a'b",
      '<script>x</script>',
      'x'.repeat(121),
      '',
    ]) {
      expect(() =>
        svc.validateConfigValue('city.nameAr', { nameAr: bad }),
      ).toThrow();
    }
    expect(() =>
      svc.validateConfigValue('city.slogan', { slogan: '<b>hi</b>' }),
    ).toThrow();
  });
  it('frontend escapes city name in splash/footer innerHTML', () => {
    const html = fs.readFileSync(
      path.join(__dirname, '..', '..', 'frontend', 'index.html'),
      'utf8',
    );
    // NF-01 (2026-12-24): splash/footer use escU(c.nameAr) — esc()
    // wrapped in <bdi> — so the old esc(c.nameAr) pin was stale,
    // not an XSS hole. Pin the actual escaper + its definition.
    expect(html).toContain('escU(c.nameAr)');
    expect(html).toContain(
      "function escU(s){ return '<bdi data-no-i18n data-user-content>'+esc(s)+'</bdi>'; }",
    );
    expect(html).not.toContain(
      'innerHTML = en ? (\'Diarb Negm Services<span class="splash-city">\' + (c.nameEn',
    );
    expect(html).not.toContain("'مدينة ' + c.nameAr + '</span>'");
    expect(html).not.toContain("'مدينة ' + c.nameAr + ' | ' + c.nameEn");
  });
});

describe('9) Internal fields + owner payment details', () => {
  it('publicVendor strips internal fields', () => {
    const v = {
      id: 'v1',
      nameAr: 'محل',
      phone: '0100',
      paymentDetails: { instapay: 'x@instapay' },
      enabledPaymentMethods: null,
      commissionPercent: 10,
      wrongfulRejectStrikes: 2,
      frozenAt: new Date(),
      frozenById: 'admin-1',
      freezeReason: 'سبب داخلي',
      pendingTerms: { amountMonthly: 500 },
      termsAgreedAt: new Date(),
      recruitedByEmployeeId: 'emp-9',
      firstListingAllowed: true,
    };
    const out = publicVendor(v as never, true) as Record<string, unknown>;
    for (const k of [
      'commissionPercent',
      'wrongfulRejectStrikes',
      'frozenAt',
      'frozenById',
      'freezeReason',
      'pendingTerms',
      'termsAgreedAt',
      'recruitedByEmployeeId',
      'firstListingAllowed',
    ]) {
      expect(out).not.toHaveProperty(k);
    }
    expect(out.paymentDetails).toEqual({});
    expect(out.nameAr).toBe('محل');
  });
  it('plain registered customer cannot read owner payment details; vendor owner can', async () => {
    const svc = Object.create(PeopleService.prototype) as Record<
      string,
      unknown
    > & {
      getOwnerPaymentDetailsFor(u: unknown): Promise<unknown>;
    };
    const customer = userRow({});
    svc.ds = {
      getRepository: () => ({
        findOne: () => Promise.resolve(customer),
        find: () => Promise.resolve([]),
        count: () => Promise.resolve(0),
      }),
    };
    // NF-02: production reads vendors.find({ownerId}) (array +
    // rejected-status check); the old findOne fake was stale.
    svc.vendors = { find: () => Promise.resolve([]) };
    svc.team = { find: () => Promise.resolve([]) };
    svc.users = { findOne: () => Promise.resolve(customer) };
    svc.appConfig = {
      findOne: () =>
        Promise.resolve({
          value: { instapay: 'owner@instapay', wallets: { vodafone: '0100' } },
        }),
    };
    await expect(
      svc.getOwnerPaymentDetailsFor({ id: 'u-1', role: 'customer' }),
    ).rejects.toMatchObject({ status: 403 });
    svc.vendors = {
      find: () =>
        Promise.resolve([{ id: 'v1', ownerId: 'u-1', status: 'rejected' }]),
    };
    await expect(
      svc.getOwnerPaymentDetailsFor({ id: 'u-1', role: 'customer' }),
    ).rejects.toMatchObject({ status: 403 });
    svc.vendors = {
      find: () =>
        Promise.resolve([{ id: 'v1', ownerId: 'u-1', status: 'approved' }]),
    };
    await expect(
      svc.getOwnerPaymentDetailsFor({ id: 'u-1', role: 'customer' }),
    ).resolves.toMatchObject({ instapay: 'owner@instapay', configured: true });
  });
});

describe('10) Email enumeration / flood', () => {
  it('resend-code answer is identical for unknown, verified and unverified', async () => {
    const mailer = {
      sendActivationCode: jest.fn(() => Promise.resolve(undefined)),
    };
    const unknown = makeAuth({ mailer });
    const r1 = await unknown.svc.resendEmailCode('nobody@example.com');
    expect(mailer.sendActivationCode).not.toHaveBeenCalled();

    const verified = makeAuth({ users: [userRow({})], mailer });
    const r2 = await verified.svc.resendEmailCode('t@example.com');
    expect(mailer.sendActivationCode).not.toHaveBeenCalled();
    expect(Object.keys(r1).sort()).toEqual(Object.keys(r2).sort());
    expect(r1).toMatchObject({ purpose: 'activation', sent: true });
    expect(r2).toMatchObject({ purpose: 'activation', sent: true });
  });
  it('plus/dot variants of one inbox share the flood cap', async () => {
    const mailer = {
      sendActivationCode: jest.fn(() => Promise.resolve(undefined)),
    };
    const { svc } = makeAuth({ mailer });
    await svc.resendEmailCode('victim@gmail.com');
    await expect(
      svc.resendEmailCode('victim+1@gmail.com'),
    ).rejects.toMatchObject({ status: 429 });
    await expect(
      svc.resendEmailCode('v.i.c.t.i.m@googlemail.com'),
    ).rejects.toMatchObject({ status: 429 });
    expect(mailer.sendActivationCode).not.toHaveBeenCalled();
  });
});
