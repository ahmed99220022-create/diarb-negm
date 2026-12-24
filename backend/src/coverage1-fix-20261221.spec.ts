// Coverage1 fix team (2026-12-21) — targeted regression tests for
// banners/favorites/recurring/stock-watch/people audit items.
import { BannersService } from './banners/banners.module';
import { FavoritesService } from './favorites/favorites.module';
import { StockWatchService } from './stock-watch/stock-watch.module';
import { PeopleService } from './people/people.module';
import { SubscriptionSchedulerService } from './people/subscription-scheduler.service';
import { isSensitivePrivatePath } from './http-cache';
import { planGeneration } from './finance/recurring-expenses';

const U = (n: number) =>
  `${String(n).padStart(8, '0')}-1111-4111-8111-111111111111`;
const CUSTOMER = {
  id: 'cust-1',
  sub: 'cust-1',
  phone: null,
  role: 'customer',
} as never;
const ADMIN = {
  id: 'admin-1',
  sub: 'admin-1',
  phone: null,
  role: 'admin',
} as never;

function repo<T extends Record<string, unknown>>(initial: T[] = []) {
  const store: T[] = [...initial];
  const match = (row: T, where: Record<string, unknown> | undefined) =>
    Object.entries(where ?? {}).every(([k, v]) => {
      const cur = row[k];
      if (
        v &&
        typeof v === 'object' &&
        (v as { _type?: string })._type === 'isNull'
      )
        return cur === null || cur === undefined;
      if (cur instanceof Date && v instanceof Date)
        return cur.getTime() === v.getTime();
      return cur === v;
    });
  return {
    store,
    findOne: jest.fn(({ where }: { where?: Record<string, unknown> }) =>
      Promise.resolve(store.find((r) => match(r, where)) ?? null),
    ),
    find: jest.fn(
      ({
        where,
        take,
        skip,
      }: {
        where?: Record<string, unknown> | Record<string, unknown>[];
        take?: number;
        skip?: number;
      } = {}) => {
        const rows = Array.isArray(where)
          ? store.filter((r) => where.some((w) => match(r, w)))
          : store.filter((r) => match(r, where));
        return Promise.resolve(
          rows.slice(skip ?? 0, take ? (skip ?? 0) + take : undefined),
        );
      },
    ),
    count: jest.fn(({ where }: { where?: Record<string, unknown> } = {}) =>
      Promise.resolve(store.filter((r) => match(r, where)).length),
    ),
    create: jest.fn((dto: Record<string, unknown>) => ({
      id: U(store.length + 100),
      createdAt: new Date(),
      updatedAt: new Date(),
      ...dto,
    })),
    save: jest.fn((row: T) => {
      const i = store.findIndex((r) => r.id === row.id);
      if (i >= 0) store[i] = row;
      else store.push(row);
      return Promise.resolve(row);
    }),
    update: jest.fn(
      (where: Record<string, unknown>, patch: Record<string, unknown>) => {
        let n = 0;
        for (const r of store)
          if (match(r, where)) {
            Object.assign(r, patch);
            n++;
          }
        return Promise.resolve({ affected: n });
      },
    ),
    delete: jest.fn((where: Record<string, unknown>) => {
      const before = store.length;
      for (let i = store.length - 1; i >= 0; i--)
        if (match(store[i], where)) store.splice(i, 1);
      return Promise.resolve({ affected: before - store.length });
    }),
  };
}

describe('Coverage1 favorites/stock gates + caps', () => {
  it('suspended vendor and disabled-category vendor pin 404; listMine hides them', async () => {
    const favs = repo([
      {
        id: U(1),
        userId: 'cust-1',
        targetType: 'vendor',
        targetId: U(2),
        createdAt: new Date(),
      },
    ]);
    const vendors = repo([
      { id: U(2), nameAr: 'موقوف', status: 'suspended', categoryId: 'c1' },
      { id: U(3), nameAr: 'قسم معطل', status: 'approved', categoryId: 'c2' },
    ]);
    const cats = repo([
      { id: 'c1', slug: 'a', isActive: true },
      { id: 'c2', slug: 'b', isActive: false },
    ]);
    const svc = new FavoritesService(
      favs as never,
      vendors as never,
      repo() as never,
      cats as never,
    );
    await expect(
      svc.pin('cust-1', { targetType: 'vendor', targetId: U(2) }, CUSTOMER),
    ).rejects.toThrow('النشاط غير موجود');
    await expect(
      svc.pin('cust-1', { targetType: 'vendor', targetId: U(3) }, CUSTOMER),
    ).rejects.toThrow('النشاط غير موجود');
    expect((await svc.listMine('cust-1', CUSTOMER)).vendors).toEqual([]);
    await expect(
      svc.pin('cust-1', { targetType: 'vendor', targetId: 'x' }, CUSTOMER),
    ).rejects.toThrow('النشاط غير موجود');
    expect(await svc.unpin('cust-1', 'vendor', 'x')).toMatchObject({
      removed: false,
    });
  });

  it('stock watch disabled category 404; restock suppressed when category disabled; EN saved', async () => {
    const product = {
      id: U(10),
      nameAr: 'دواء',
      stock: 0,
      isAvailable: true,
      vendorId: U(11),
      lastStockoutAt: new Date('2026-12-21T10:00:00Z'),
    };
    const vendor = {
      id: U(11),
      nameAr: 'صيدلية',
      status: 'approved',
      categoryId: 'c2',
    };
    const cats = repo([{ id: 'c2', slug: 'pharmacy', isActive: false }]);
    const watchers = repo([
      {
        id: U(12),
        userId: 'cust-1',
        productId: U(10),
        lastNotifiedStockoutAt: null,
        createdAt: new Date(),
      },
    ]);
    const notifications = repo();
    const svc = new StockWatchService(
      watchers as never,
      repo([product]) as never,
      notifications as never,
      repo([vendor]) as never,
      { sendToUser: jest.fn().mockResolvedValue({}) } as never,
      cats as never,
    );
    await expect(svc.watch('cust-1', U(10), CUSTOMER)).rejects.toThrow(
      'المنتج غير موجود',
    );
    product.stock = 5;
    const r = await svc.noteStockChange(U(10), 0, true);
    expect(r).toMatchObject({ restocked: true, notified: 0, suppressed: true });
    expect(notifications.store).toHaveLength(0);
    // Re-enable: notification carries EN fields.
    cats.store[0].isActive = true;
    const r2 = await svc.noteStockChange(U(10), 0, true);
    expect(r2.notified).toBe(1);
    expect(notifications.store[0].titleEn).toBeTruthy();
    expect(notifications.store[0].bodyEn).toBeTruthy();
  });

  it('stock fan-out pages beyond 1000 watchers', async () => {
    const product = {
      id: U(20),
      nameAr: 'دواء',
      stock: 5,
      isAvailable: true,
      vendorId: U(21),
      lastStockoutAt: new Date('2026-12-21T10:00:00Z'),
    };
    const watchers = repo(
      Array.from({ length: 1200 }, (_, i) => ({
        id: U(1000 + i),
        userId: `u${i}`,
        productId: U(20),
        lastNotifiedStockoutAt: null,
        createdAt: new Date(Date.now() + i),
      })),
    );
    const notifications = repo();
    const svc = new StockWatchService(
      watchers as never,
      repo([product]) as never,
      notifications as never,
      repo([
        { id: U(21), nameAr: 'صيدلية', status: 'approved', categoryId: 'c1' },
      ]) as never,
      { sendToUser: jest.fn().mockResolvedValue({}) } as never,
      repo([{ id: 'c1', slug: 'pharmacy', isActive: true }]) as never,
    );
    const r = await svc.noteStockChange(U(20), 0, true);
    expect(r.notified).toBe(1200);
    expect(notifications.store).toHaveLength(1200);
  });
});

describe('Coverage1 banners', () => {
  function bannersSvc(rows: Record<string, unknown>[] = []) {
    const banners = repo(rows);
    const audit = repo();
    const svc = new BannersService(
      banners as never,
      repo([{ id: 'admin-1', role: 'admin', email: 'a@b.c' }]) as never,
      audit as never,
    );
    return { svc, banners, audit };
  }
  it('whitespace title, fractional sortOrder and http link reject', async () => {
    const { svc } = bannersSvc();
    await expect(
      svc.create({ title: '   ', text: 'نص' }, ADMIN),
    ).rejects.toThrow();
    await expect(
      svc.create({ title: 'عنوان', text: 'نص', sortOrder: 1.5 }, ADMIN),
    ).rejects.toThrow();
    await expect(
      svc.create(
        { title: 'عنوان', text: 'نص', linkUrl: 'http://x.example' },
        ADMIN,
      ),
    ).rejects.toThrow();
  });
  it('idempotent create returns already; campaign window filters list', async () => {
    const { svc, banners } = bannersSvc();
    const dto = {
      title: 'عنوان',
      text: 'نص',
      idempotencyKey: 'k-1',
    } as never;
    const a = await svc.create(dto, ADMIN);
    const b = await svc.create(dto, ADMIN);
    expect(b).toMatchObject({ already: true });
    expect(banners.store).toHaveLength(1);
    expect(a).toBeTruthy();
    banners.store.push({
      id: U(50),
      titleAr: 'مستقبلي',
      textAr: 'نص',
      active: true,
      sortOrder: 0,
      startsAt: new Date(Date.now() + 86400000),
      endsAt: null,
      createdAt: new Date(),
    });
    const page = await svc.listActivePage();
    expect(page.items).toHaveLength(1);
  });
  it('expectedUpdatedAt mismatch conflicts', async () => {
    const row = {
      id: U(60),
      titleAr: 'عنوان',
      textAr: 'نص',
      active: true,
      sortOrder: 0,
      createdAt: new Date(),
      updatedAt: new Date('2026-12-21T10:00:00Z'),
    };
    const { svc } = bannersSvc([row]);
    await expect(
      svc.update(
        U(60),
        {
          title: 'جديد',
          expectedUpdatedAt: '2026-12-20T10:00:00.000Z',
        },
        ADMIN,
      ),
    ).rejects.toThrow();
  });
});

describe('Coverage1 people guards', () => {
  function people() {
    const svc = Object.create(PeopleService.prototype) as Record<
      string,
      unknown
    >;
    return svc;
  }
  it('setCategoryTiers: empty rejects, unknown slug rejects, guard called', async () => {
    const svc = people();
    const guard = jest.fn().mockResolvedValue(undefined);
    svc.assertOwner = guard;
    // step-up runs before validation now: fresh session row + sid
    svc.ds = {
      query: jest.fn().mockResolvedValue([
        {
          authTimeAt: new Date(),
          stepUpRequired: false,
          revokedAt: null,
          expiresAt: null,
          createdAt: new Date(),
          lastUsedAt: new Date(),
          userRole: 'admin',
        },
      ]),
    };
    await expect(
      (svc as unknown as PeopleService).setCategoryTiers([], {
        ...(ADMIN as object),
        sid: 'sid-1',
      } as never),
    ).rejects.toThrow('فاضية');
    expect(guard).toHaveBeenCalledWith(
      { ...(ADMIN as object), sid: 'sid-1' },
      'subscriptions.manage',
    );
  });
  it('setCategoryTiers: empty + confirmEmpty clears the table (owner+step-up)', async () => {
    const svc = people();
    svc.assertOwner = jest.fn().mockResolvedValue(undefined);
    svc.ds = {
      query: jest.fn().mockResolvedValue([
        {
          authTimeAt: new Date(),
          stepUpRequired: false,
          revokedAt: null,
          expiresAt: new Date(Date.now() + 3600_000),
          createdAt: new Date(),
          lastUsedAt: new Date(),
          userRole: 'admin',
        },
      ]),
    };
    const existing = {
      value: [{ category: 'food', size: 'standard', amount: 100 }],
    };
    const configSave = jest.fn().mockResolvedValue(existing);
    svc.config = {
      findOne: jest.fn().mockResolvedValue(existing),
      save: configSave,
      create: (x: unknown) => x,
    };
    svc.audit = {
      create: (x: unknown) => x,
      save: jest.fn().mockResolvedValue({}),
    };
    const admin = { ...(ADMIN as object), sid: 'sess-1' } as never;
    const r = await (svc as unknown as PeopleService).setCategoryTiers(
      [],
      admin,
      { confirmEmpty: true },
    );
    expect(r).toEqual([]);
    expect(existing.value).toEqual([]);
    expect(configSave).toHaveBeenCalledTimes(1);
  });
  it('cleanup: platform-owner guard (no codes) + audit row', async () => {
    const svc = people();
    const guard = jest.fn().mockResolvedValue(undefined);
    svc.assertOwner = guard;
    svc.ds = { query: jest.fn().mockResolvedValue([]) };
    const auditSave = jest.fn().mockResolvedValue({});
    svc.audit = { create: (x: unknown) => x, save: auditSave };
    const r = await (
      svc as unknown as PeopleService
    ).cleanupOrphanNotifications(ADMIN, true);
    expect(guard).toHaveBeenCalledWith(ADMIN);
    expect(r.deleted).toBe(0);
    expect(auditSave).toHaveBeenCalledTimes(1);
    expect(
      ((auditSave.mock.calls as unknown[][])[0][0] as { action: string })
        .action,
    ).toBe('notifications.orphans_cleaned');
  });
  it('notifications: invalid beforeId 400; markRead CAS 404', async () => {
    const svc = people();
    svc.users = { findOne: jest.fn().mockResolvedValue(null) };
    svc.notifications = {
      createQueryBuilder: jest.fn(),
      update: jest.fn().mockResolvedValue({ affected: 0 }),
      findOne: jest.fn().mockResolvedValue(null),
    };
    await expect(
      (svc as unknown as PeopleService).listNotifications(CUSTOMER, {
        beforeId: 'nope',
      }),
    ).rejects.toThrow('beforeId');
    await expect(
      (svc as unknown as PeopleService).markRead('cust-1', U(70)),
    ).rejects.toThrow('الإشعار غير موجود');
  });
  it('owner payment: bad wallet format rejects; clear needs confirm', async () => {
    const svc = people();
    svc.assertOwner = jest.fn().mockResolvedValue(undefined);
    svc.ds = {
      query: jest.fn().mockResolvedValue([
        {
          authTimeAt: new Date(),
          stepUpRequired: false,
          revokedAt: null,
          expiresAt: null,
          createdAt: new Date(),
          lastUsedAt: new Date(),
          userRole: 'admin',
        },
      ]),
    };
    svc.appConfig = {
      findOne: jest.fn().mockResolvedValue({
        key: 'owner_payment_details',
        value: { bankAccount: '12345678' },
      }),
      create: (x: unknown) => x,
      save: jest.fn((x: unknown) => Promise.resolve(x)),
    };
    svc.audit = {
      create: (x: unknown) => x,
      save: jest.fn().mockResolvedValue({}),
    };
    const adminSid = { ...(ADMIN as object), sid: U(71) } as never;
    await expect(
      (svc as unknown as PeopleService).setOwnerPaymentDetails(adminSid, {
        wallets: { vodafone: '123' },
      }),
    ).rejects.toThrow('المحفظة');
    await expect(
      (svc as unknown as PeopleService).setOwnerPaymentDetails(adminSid, {}),
    ).rejects.toThrow('confirmClear');
  });
});

describe('Coverage1 scheduler/http-cache/finance', () => {
  it('sensitive prefixes cover recurring/stock/team/join', () => {
    for (const p of [
      '/recurring-orders/mine',
      '/stock-watch/mine',
      '/team-invitations',
      '/join-requests',
    ])
      expect(isSensitivePrivatePath(p)).toBe(true);
    expect(isSensitivePrivatePath('/banners')).toBe(false);
  });
  it('planGeneration future month never generates', () => {
    const out = planGeneration(
      [
        {
          id: 'r1',
          label: 'إيجار',
          amount: 100,
          dayOfMonth: 1,
          isActive: true,
        } as never,
      ],
      '2027-01',
      '2026-12-21',
      new Set(),
    );
    expect(out[0].action).toBe('future_month');
  });
  it('scheduler duplicate registration keeps first; invalid interval throws', () => {
    const svc = Object.create(
      SubscriptionSchedulerService.prototype,
    ) as unknown as SubscriptionSchedulerService & Record<string, unknown>;
    svc.tasks = new Map();
    svc.intervalTasks = new Map();
    svc.intervalTimers = new Map();
    svc.started = false;
    const first = jest.fn().mockResolvedValue(undefined);
    const second = jest.fn().mockResolvedValue(undefined);
    svc.registerDailyTask('x', first);
    svc.registerDailyTask('x', second);
    expect((svc.tasks as Map<string, { fn: unknown }>).get('x')?.fn).toBe(
      first,
    );
    expect(() => svc.registerIntervalTask('y', first, 5)).toThrow('intervalMs');
    expect(() => svc.registerIntervalTask('y', first, NaN)).toThrow(
      'intervalMs',
    );
  });
});
