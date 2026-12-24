// Notify-extra adversarial fix (2026-12-21) — 4×P1 + 9×P2 from
// diarb-negm-adv-extra-notify-2026-12-21.md. Unit/source pins, no DB.
import * as fs from 'fs';
import * as path from 'path';
import * as webpush from 'web-push';
import {
  PushService,
  maskPrivateForPush,
  safePushUrl,
} from './push/push.module';
import { WhatsappService } from './whatsapp/whatsapp.module';
import { mirrorOwnersForWorkNotification } from './company-notify';
import { signBusEvent, verifyBusEvent, type BusEvent } from './scale/pubsub';
import { AdminService } from './admin/admin.module';
import { PeopleService } from './people/people.module';
import { AuthService } from './auth/auth.module';
import { BackupService } from './backup/backup.service';
import { StockWatchService } from './stock-watch/stock-watch.module';
import {
  Booking,
  CompanyTask,
  Courier,
  Delivery,
  DeliveryCompany,
  Order,
  ServiceRequest,
  Vendor,
  VendorTeamInvitation,
  VendorTeamMember,
} from './entities';
import type { DataSource } from 'typeorm';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);
const SW = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'sw.js'),
  'utf-8',
);
const COMMON = fs.readFileSync(path.join(__dirname, 'common.ts'), 'utf-8');

describe('P1-1/P2-7 lock-screen masking', () => {
  it('masks a quoted free-text span longer than 80 chars', () => {
    const secret =
      'أنا ساكن في شارع الجمهورية عمارة خمسة الدور التالت وعايز دوا الضغط والسكر يوصلوا قبل المغرب لو سمحت';
    expect(secret.length).toBeGreaterThan(80);
    const out = maskPrivateForPush(`طلب مفتوح: «${secret}»`);
    expect(out).not.toContain('الجمهورية');
    expect(out).not.toContain('الضغط');
    expect(out).toContain('«مخفي»');
  });
  it('masks the tail after an embedded » and an unclosed «', () => {
    expect(maskPrivateForPush('«تعليق»عنواني شارع البحر ٥»')).not.toContain(
      'البحر',
    );
    expect(
      maskPrivateForPush('رسالة: «اسمي أحمد وساكن في المنصورة'),
    ).not.toContain('المنصورة');
  });
  it('keeps allowlisted UI labels and order codes readable', () => {
    expect(maskPrivateForPush('اضغط «تم الاستلام» للطلب DN-12345')).toContain(
      '«تم الاستلام»',
    );
    expect(maskPrivateForPush('الطلب DN-12345 وكود 4821')).toContain('4821');
  });
  it('masks separator/zero-width phone spellings', () => {
    for (const s of [
      '+20 (101) 234 5678',
      '0101_234_5678',
      '0101\u200b2345678',
    ]) {
      expect(maskPrivateForPush(`اتصل ${s} دلوقتي`)).not.toMatch(/234/);
    }
  });
  it('masks secret-code and bare-account spellings', () => {
    expect(maskPrivateForPush('رمزك السري 4829')).not.toContain('4829');
    expect(maskPrivateForPush('Your code is 482913')).not.toContain('482913');
    expect(maskPrivateForPush('حساب 1234567890 للتحويل')).not.toContain(
      '1234567890',
    );
    // Coverage-mail P1-5: amounts are masked on lock screen.
    expect(maskPrivateForPush('مبلغ 1012345678 جنيه')).not.toContain(
      '1012345678',
    );
  });
});

describe('P2-4 push deep link', () => {
  it('accepts the constrained ./#notif shape, rejects the rest', () => {
    expect(safePushUrl('./#notif/order/abc-123')).toBe(
      './#notif/order/abc-123',
    );
    expect(safePushUrl('/#notif/booking/x1')).toBe('./#notif/booking/x1');
    expect(safePushUrl('./#notif/order/../../etc')).toBe('./'); // PWA P1-5: home is './', never '/'
    expect(safePushUrl('https://evil.example/#notif/order/x')).toBe('./');
    expect(safePushUrl('//evil.example/x')).toBe('./');
    expect(safePushUrl('/orders')).toBe('/orders');
  });
});

describe('P1-2 WhatsApp full masking + mute/inactive gates', () => {
  function svc(user: Record<string, unknown>, pref?: unknown) {
    const store = new Map<string, unknown>([
      ['whatsapp', { enabled: true, senderNumber: '01000000000' }],
    ]);
    if (pref !== undefined) store.set('notif-pref:u1', pref);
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
    const sender = jest.fn(() => Promise.resolve({ ok: true, status: 200 }));
    const service = new WhatsappService(
      config as never,
      {
        create: (d: unknown) => d,
        save: (r: unknown) => Promise.resolve(r),
      } as never,
      { findOne: () => Promise.resolve(user) } as never,
      { getRepository: () => ({}) } as never,
      sender as never,
    );
    return { service, sender };
  }
  const OLD = { ...process.env };
  beforeEach(() => {
    process.env.WHATSAPP_ACCESS_TOKEN = 'test-token';
    process.env.WHATSAPP_PHONE_NUMBER_ID = '123';
    process.env.WHATSAPP_APP_SECRET = 'test-secret';
  });
  afterEach(() => {
    process.env = { ...OLD };
  });

  it('quoted names/codes/medicines never reach Meta', async () => {
    const { service, sender } = svc({
      id: 'u1',
      phone: '01091463109',
      status: 'active',
    });
    const r = await service.sendNotification(
      'u1',
      'طلب من «أحمد محمد»',
      'الدواء: أموكسيسيلين، كود التسليم: 4821، العنوان: شارع البحر عمارة 5',
    );
    expect(r.ok).toBe(true);
    const sent = JSON.stringify(sender.mock.calls);
    expect(sent).not.toContain('أحمد محمد');
    expect(sent).not.toContain('أموكسيسيلين');
    expect(sent).not.toContain('4821');
    expect(sent).not.toContain('البحر');
  });
  it('muted and suspended users are skipped', async () => {
    const muted = svc(
      { id: 'u1', phone: '01091463109', status: 'active' },
      { whatsappEnabled: false },
    );
    await expect(
      muted.service.sendNotification('u1', 't', 'b'),
    ).resolves.toMatchObject({ skipped: 'muted' });
    const suspended = svc({
      id: 'u1',
      phone: '01091463109',
      status: 'suspended',
    });
    await expect(
      suspended.service.sendNotification('u1', 't', 'b'),
    ).resolves.toMatchObject({ skipped: 'inactive' });
  });
});

describe('P1-3/P2-6/P2-8 PushService gates', () => {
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

  function svc(status: string, pref?: unknown) {
    const rows = [
      {
        id: 's1',
        userId: 'u1',
        endpoint: 'https://fcm.googleapis.com/fcm/send/x',
        p256dh: keys.publicKey,
        auth: Buffer.alloc(16, 3).toString('base64url'),
      },
    ];
    const repo = {
      find: jest.fn(() => Promise.resolve(rows)),
      delete: jest.fn(() => Promise.resolve({ affected: 1 })),
    };
    const sender = jest.fn(() => Promise.resolve({ statusCode: 201 }));
    const ds = {
      query: jest.fn((sql: string) => {
        if (sql.includes('FROM users'))
          return Promise.resolve([{ status, statusExpiresAt: null }]);
        if (sql.includes('FROM app_config'))
          return Promise.resolve(pref === undefined ? [] : [{ value: pref }]);
        return Promise.resolve([]);
      }),
    };
    return {
      service: new PushService(
        repo as never,
        sender as never,
        undefined,
        ds as never,
      ),
      sender,
    };
  }

  it('suspended account gets no push; security alert may override', async () => {
    const { service, sender } = svc('suspended');
    await expect(
      service.sendToUser('u1', { title: 't', body: 'b' }),
    ).resolves.toMatchObject({ sent: 0 });
    expect(sender).not.toHaveBeenCalled();
    await expect(
      service.sendToUser(
        'u1',
        { title: 't', body: 'b' },
        { allowInactive: true },
      ),
    ).resolves.toMatchObject({ sent: 1 });
  });
  it('muted preference stops push', async () => {
    const { service, sender } = svc('active', { pushEnabled: false });
    await expect(
      service.sendToUser('u1', { title: 't', body: 'b' }),
    ).resolves.toMatchObject({ sent: 0 });
    expect(sender).not.toHaveBeenCalled();
  });
  it('test push is cooled down per user', async () => {
    const { service } = svc('active');
    await service.sendTest('u1');
    expect(() => service.sendTest('u1')).toThrow(/دقيقة/);
  });
  it('logout detaches the device subscription (frontend pin)', () => {
    expect(HTML).toContain('function dnDetachPushOnLogout()');
    const logout = HTML.slice(HTML.indexOf('function doLogout(){'));
    expect(logout.slice(0, 600)).toContain('dnDetachPushOnLogout()');
    expect(SW).toContain('renotify: data.renotify !== false');
  });
});

describe('P1-4 courier mirror scope', () => {
  type Row = Record<string, unknown>;
  function fakeDs(tables: Map<unknown, Row[]>) {
    return {
      getRepository(entity: unknown) {
        const rows = tables.get(entity) ?? [];
        const match = (row: Row, where: unknown) =>
          Object.entries((where ?? {}) as Record<string, unknown>).every(
            ([k, v]) => String(row[k]) === String(v),
          );
        return {
          findOne: ({ where }: { where?: unknown }) =>
            Promise.resolve(rows.find((r) => match(r, where)) ?? null),
          find: ({ where }: { where?: unknown }) => {
            const wheres = Array.isArray(where) ? where : [where];
            return Promise.resolve(
              rows.filter((r) => wheres.some((w) => match(r, w))),
            );
          },
        };
      },
    } as unknown as DataSource;
  }
  const tables = () =>
    new Map<unknown, Row[]>([
      [Vendor, [{ id: 'vendor-1', ownerId: 'vendor-owner' }]],
      [
        VendorTeamMember,
        [
          {
            id: 'tm-1',
            userId: 'courier-user',
            vendorId: 'vendor-1',
            status: 'active',
          },
        ],
      ],
      [
        Courier,
        [
          {
            id: 'courier-1',
            userId: 'courier-user',
            companyId: 'company-1',
            status: 'approved',
          },
        ],
      ],
      [DeliveryCompany, [{ id: 'company-1', ownerUserId: 'company-owner' }]],
      [Order, [{ id: 'order-1', userId: 'customer-1', status: 'confirmed' }]],
      [Booking, []],
      [ServiceRequest, []],
      [
        Delivery,
        [
          {
            id: 'delivery-1',
            orderId: 'order-1',
            courierId: 'courier-1',
            status: 'accepted',
          },
          {
            id: 'delivery-2',
            orderId: 'order-2',
            courierId: 'other-courier',
            status: 'accepted',
          },
        ],
      ],
      [VendorTeamInvitation, []],
      [CompanyTask, []],
    ]);

  it("another vendor's order/booking/review does not reach the company", async () => {
    const ds = fakeDs(tables());
    // Team-scoped copy goes to the vendor owner only.
    await expect(
      mirrorOwnersForWorkNotification(ds, 'courier-user', 'order', {
        orderId: 'order-1',
        customerId: 'customer-1',
        vendorId: 'vendor-1',
      }),
    ).resolves.toEqual(['vendor-owner']);
    await expect(
      mirrorOwnersForWorkNotification(ds, 'courier-user', 'review', {
        reviewId: 'r1',
        vendorId: 'vendor-1',
      }),
    ).resolves.not.toContain('company-owner');
    await expect(
      mirrorOwnersForWorkNotification(ds, 'courier-user', 'job', {
        jobId: 'j1',
      }),
    ).resolves.toEqual([]);
  });
  it('his own delivery / chat / affiliation still mirrors', async () => {
    const ds = fakeDs(tables());
    await expect(
      mirrorOwnersForWorkNotification(ds, 'courier-user', 'delivery', {
        deliveryId: 'delivery-1',
        orderId: 'order-1',
        customerId: 'customer-1',
      }),
    ).resolves.toContain('company-owner');
    await expect(
      mirrorOwnersForWorkNotification(ds, 'courier-user', 'delivery', {
        deliveryId: 'delivery-2',
        orderId: 'order-2',
        customerId: 'customer-1',
      }),
    ).resolves.not.toContain('company-owner');
    await expect(
      mirrorOwnersForWorkNotification(ds, 'courier-user', 'order_chat', {
        orderId: 'order-1',
      }),
    ).resolves.toContain('company-owner');
    await expect(
      mirrorOwnersForWorkNotification(ds, 'courier-user', 'courier', {
        courierId: 'courier-1',
      }),
    ).resolves.toContain('company-owner');
  });
});

describe('P2-1 broadcast idempotency', () => {
  function svc(existing: string[]) {
    const saved: Array<Record<string, unknown>> = [];
    const pushes: string[] = [];
    const repo = {
      create: (x: Record<string, unknown>) => x,
      save: (rows: Array<Record<string, unknown>>) => {
        saved.push(...rows);
        return Promise.resolve(rows);
      },
    };
    const service = Object.create(AdminService.prototype) as Record<
      string,
      unknown
    >;
    service.users = {
      find: () => Promise.resolve([{ id: 'u1' }, { id: 'u2' }]),
    };
    service.ds = {
      getRepository: () => repo,
      query: () => Promise.resolve(existing.map((userId) => ({ userId }))),
    };
    service.audit = {
      create: (x: unknown) => x,
      save: (x: unknown) => Promise.resolve(x),
    };
    service.push = {
      sendToUser: (id: string) => {
        pushes.push(id);
        return Promise.resolve();
      },
    };
    return { service: service as unknown as AdminService, saved, pushes };
  }
  it('explicit key resumes: already-sent recipients are skipped', async () => {
    const { service, saved, pushes } = svc(['u1']);
    const r = await service.broadcast(
      {
        titleAr: 'إعلان',
        bodyAr: 'نص',
        audience: 'customers',
        idempotencyKey: 'compose-1',
      },
      { id: 'owner' } as never,
    );
    expect(r.sent).toBe(1);
    expect(saved.map((x) => x.userId)).toEqual(['u2']);
    expect(pushes).toEqual(['u2']);
    expect(
      (saved[0].data as Record<string, unknown>).broadcastKey,
    ).toBeTruthy();
  });
});

describe('P2-2/P2-8 orphan sweep is bounded SQL + throttled', () => {
  it('anti-join batches, string refs only, lazy throttle', async () => {
    const queries: string[] = [];
    const service = Object.create(PeopleService.prototype) as Record<
      string,
      unknown
    >;
    service.assertOwner = () => Promise.resolve();
    service.ds = {
      query: (sql: string) => {
        queries.push(sql);
        return Promise.resolve([]);
      },
    };
    const svc = service as unknown as PeopleService;
    const first = await svc.cleanupOrphanNotifications({
      id: 'owner',
    } as never);
    expect(first.skipped).toBe(false);
    expect(queries).toHaveLength(4); // retention off by default
    for (const q of queries) {
      expect(q).toContain("jsonb_typeof(n2.data->$1) = 'string'");
      expect(q).toContain('LIMIT 1000');
      expect(q).toContain('NOT EXISTS');
    }
    const second = await svc.cleanupOrphanNotifications({
      id: 'owner',
    } as never);
    expect(second.skipped).toBe(true);
    const forced = await svc.cleanupOrphanNotifications(
      { id: 'owner' } as never,
      true,
    );
    expect(forced.skipped).toBe(false);
  });
});

describe('P2-3 security + backup alerts push', () => {
  it('auth notifySecurity writes bell AND pushes', async () => {
    const pushes: unknown[] = [];
    const service = Object.create(AuthService.prototype) as Record<
      string,
      unknown
    >;
    service.notifications = {
      create: (x: unknown) => x,
      save: (x: unknown) => Promise.resolve(x),
    };
    service.push = {
      sendToUser: (...a: unknown[]) => {
        pushes.push(a);
        return Promise.resolve({ sent: 1 });
      },
    };
    await (
      service as unknown as {
        notifySecurity: (u: string, t: string, b: string) => Promise<void>;
      }
    ).notifySecurity('u1', 'دخول جديد', 'من جهاز جديد');
    expect(pushes).toHaveLength(1);
    expect(pushes[0]).toMatchObject([
      'u1',
      { tag: 'account-security' },
      { allowInactive: true },
    ]);
  });
  it('backup notifyOwner pushes to the owner', async () => {
    const pushes: unknown[] = [];
    const ds = {
      query: jest.fn((sql: string) => {
        if (sql.includes("role = 'admin'"))
          return Promise.resolve([{ id: 'owner-1' }]);
        if (sql.includes('INSERT INTO notifications'))
          return Promise.resolve([{ id: 'n1' }]);
        return Promise.resolve([]);
      }),
    };
    const svc = new BackupService(
      ds as never,
      {
        sendToUser: (...a: unknown[]) => {
          pushes.push(a);
          return Promise.resolve({ sent: 1 });
        },
      } as never,
    );
    await (
      svc as unknown as {
        notifyOwner: (
          t: string,
          a: string,
          b: string,
          d: string,
        ) => Promise<void>;
      }
    ).notifyOwner('backup_failed', 'فشل النسخ', 'راجع النسخ', 'fail-1');
    expect(pushes).toHaveLength(1);
  });
});

describe('P2-5 impersonation deny-list pin', () => {
  it('covers push subscriptions, preferences and bell mutations', () => {
    expect(COMMON).toContain("['GET', '/push/subscriptions']");
    expect(COMMON).toContain("['DELETE', '/notifications']");
    expect(COMMON).toContain("['POST', '/notifications/read-all']");
    expect(COMMON).toContain("path.startsWith('/notifications/')");
  });
});

describe('P2-6 stock-watch cooldown', () => {
  it('rapid out->in toggling does not re-notify within 10min', async () => {
    const t0 = new Date('2026-12-21T10:00:00Z');
    const product = {
      id: '11111111-1111-4111-8111-111111111111',
      nameAr: 'دواء',
      stock: 5,
      isAvailable: true,
      vendorId: '22222222-2222-4222-8222-222222222222',
      quantityType: null,
      lastStockoutAt: new Date(t0.getTime() + 60_000),
    };
    const watcher = {
      id: 'w1',
      userId: 'u1',
      productId: '11111111-1111-4111-8111-111111111111',
      lastNotifiedStockoutAt: t0,
      createdAt: t0,
    };
    const notifications = {
      create: (x: unknown) => x,
      save: jest.fn((x: unknown) => Promise.resolve(x)),
    };
    const svc = new StockWatchService(
      {
        find: () => Promise.resolve([watcher]),
        save: (x: unknown) => Promise.resolve(x),
        update: () => Promise.resolve({ affected: 1 }),
      } as never,
      {
        findOne: () => Promise.resolve(product),
        save: (x: unknown) => Promise.resolve(x),
      } as never,
      notifications as never,
      {
        findOne: () =>
          Promise.resolve({
            nameAr: 'صيدلية',
            status: 'approved',
            categoryId: 'c1',
          }),
      } as never,
      { sendToUser: jest.fn(() => Promise.resolve()) } as never,
      {
        findOne: () =>
          Promise.resolve({ id: 'c1', slug: 'pharmacy', isActive: true }),
      } as never,
    );
    const r = await svc.noteStockChange(
      '11111111-1111-4111-8111-111111111111',
      0,
      true,
    );
    expect(r).toMatchObject({ restocked: true, notified: 0 });
    expect(notifications.save).not.toHaveBeenCalled();
  });
});

describe('P2-9 bus HMAC', () => {
  const base: BusEvent = {
    userId: 'u1',
    kind: '__revoke',
    tag: 'logout',
    at: Date.now(),
    origin: 'inst-1',
  };
  it('unsigned/forged control kinds are rejected, signed pass', () => {
    expect(verifyBusEvent(base, 'secret')).toBe(false);
    expect(verifyBusEvent({ ...base, sig: 'deadbeef' }, 'secret')).toBe(false);
    expect(
      verifyBusEvent({ ...base, sig: signBusEvent(base, 'secret') }, 'secret'),
    ).toBe(true);
    expect(
      verifyBusEvent({ ...base, sig: signBusEvent(base, 'secret') }, null),
    ).toBe(false);
    // Ordinary signals stay accepted (hint only).
    expect(verifyBusEvent({ ...base, kind: 'notification' }, null)).toBe(true);
  });
});
