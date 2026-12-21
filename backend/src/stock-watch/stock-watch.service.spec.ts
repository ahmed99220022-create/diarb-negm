// F32 DISCOVERY — StockWatchService unit tests (no network, no DB).
// The one-notification-per-restock-event rule is the core guarantee:
// a second restock without a new out-of-stock period notifies nobody,
// while a new sell-out re-arms every watcher.
import type { Repository } from 'typeorm';
import { StockWatchService } from './stock-watch.module';
import type { PushService } from '../push/push.module';
import type { AuthedUser } from '../common';
import type { Notification, Product, StockWatcher, Vendor } from '../entities';

const authed = (id: string, role: AuthedUser['role']): AuthedUser => ({
  id,
  sub: id,
  phone: null,
  role,
});

type Where = Record<string, unknown>;

function fakeRepo<T extends { id: string }>(initial: T[] = []) {
  const store: T[] = [...initial];
  const match = (row: T, where: Where | undefined): boolean =>
    Object.entries(where ?? {}).every(([k, v]) => {
      const cur = (row as Record<string, unknown>)[k];
      // TypeORM IsNull() operator (CAS claim) + Date equality.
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
    findOne: jest.fn(({ where }: { where?: Where }): Promise<T | null> =>
      Promise.resolve(store.find((r) => match(r, where)) ?? null),
    ),
    find: jest.fn(
      ({
        where,
        take,
        skip,
      }: { where?: Where; take?: number; skip?: number } = {}): Promise<
        T[]
      > => {
        const rows = store.filter((r) => match(r, where));
        return Promise.resolve(
          rows.slice(skip ?? 0, take ? (skip ?? 0) + take : undefined),
        );
      },
    ),
    create: jest.fn(
      (dto: Record<string, unknown>): T =>
        ({
          id: `row-${store.length + 1}`,
          createdAt: new Date(),
          ...dto,
        }) as unknown as T,
    ),
    save: jest.fn((row: T): Promise<T> => {
      const i = store.findIndex((r) => r.id === row.id);
      if (i >= 0) store[i] = row;
      else store.push(row);
      return Promise.resolve(row);
    }),
    count: jest.fn(({ where }: { where?: Where } = {}): Promise<number> =>
      Promise.resolve(store.filter((r) => match(r, where)).length),
    ),
    update: jest.fn(
      (where: Where, patch: Where): Promise<{ affected: number }> => {
        let n = 0;
        for (const r of store)
          if (match(r, where)) {
            Object.assign(r as Record<string, unknown>, patch);
            n++;
          }
        return Promise.resolve({ affected: n });
      },
    ),
    delete: jest.fn((where: Where): Promise<{ affected: number }> => {
      const before = store.length;
      for (let i = store.length - 1; i >= 0; i--)
        if (match(store[i], where)) store.splice(i, 1);
      return Promise.resolve({ affected: before - store.length });
    }),
  };
}

type WatcherRow = {
  id: string;
  userId: string;
  productId: string;
  [key: string]: unknown;
};
type ProductRow = {
  id: string;
  nameAr: string;
  stock: number;
  isAvailable: boolean;
  vendorId: string;
  lastStockoutAt: Date | null;
};
type NotificationRow = {
  id: string;
  type: string;
  data: { productId: string };
  [key: string]: unknown;
};
type VendorRow = {
  id: string;
  nameAr: string;
  status: string;
  categoryId: string;
};
type PushResult = {
  subscriptions: number;
  sent: number;
  failed: number;
  results: never[];
};
type PushPayload = {
  title: string;
  body: string;
  url: string;
  tag: string;
};

const CALLER = authed('cust-1', 'customer');
const ADMIN = authed('admin-1', 'admin');
const T1 = new Date('2026-12-08T10:00:00Z');
const T2 = new Date('2026-12-08T11:00:00Z');

describe('StockWatchService (F32 discovery)', () => {
  let watchers: ReturnType<typeof fakeRepo<WatcherRow>>;
  let products: ReturnType<typeof fakeRepo<ProductRow>>;
  let notifications: ReturnType<typeof fakeRepo<NotificationRow>>;
  let vendors: ReturnType<typeof fakeRepo<VendorRow>>;
  let push: {
    sendToUser: jest.Mock<Promise<PushResult>, [string, PushPayload]>;
  };
  let svc: StockWatchService;

  beforeEach(() => {
    watchers = fakeRepo<WatcherRow>();
    products = fakeRepo<ProductRow>([
      {
        id: '11111111-1111-4111-8111-111111111111',
        nameAr: 'دواء نافد',
        stock: 0,
        isAvailable: true,
        vendorId: '44444444-4444-4444-8444-444444444444',
        lastStockoutAt: null,
      },
      {
        id: '22222222-2222-4222-8222-222222222222',
        nameAr: 'دواء متوفر',
        stock: 5,
        isAvailable: true,
        vendorId: '44444444-4444-4444-8444-444444444444',
        lastStockoutAt: null,
      },
      {
        id: '33333333-3333-4333-8333-333333333333',
        nameAr: 'منتج معلق',
        stock: 0,
        isAvailable: true,
        vendorId: '55555555-5555-4555-8555-555555555555',
        lastStockoutAt: null,
      },
    ]);
    notifications = fakeRepo<NotificationRow>();
    vendors = fakeRepo<VendorRow>([
      {
        id: '44444444-4444-4444-8444-444444444444',
        nameAr: 'صيدلية النور',
        status: 'approved',
        categoryId: 'c1',
      },
      {
        id: '55555555-5555-4555-8555-555555555555',
        nameAr: 'محل معلق',
        status: 'pending',
        categoryId: 'c1',
      },
    ]);
    push = {
      sendToUser: jest
        .fn<Promise<PushResult>, [string, PushPayload]>()
        .mockImplementation(() =>
          Promise.resolve({
            subscriptions: 1,
            sent: 1,
            failed: 0,
            results: [],
          }),
        ),
    };
    svc = new StockWatchService(
      watchers as unknown as Repository<StockWatcher>,
      products as unknown as Repository<Product>,
      notifications as unknown as Repository<Notification>,
      vendors as unknown as Repository<Vendor>,
      push as unknown as PushService,
      fakeRepo([{ id: 'c1', slug: 'pharmacy', isActive: true }]) as never,
    );
  });

  const prod = (id: string): ProductRow =>
    products.store.find((p) => p.id === id)!;

  it('watch an out-of-stock product; idempotent; sets the stockout marker when missing', async () => {
    const r1 = await svc.watch(
      'cust-1',
      '11111111-1111-4111-8111-111111111111',
      CALLER,
    );
    expect(r1.watching).toBe(true);
    expect(r1.already).toBe(false);
    expect(
      prod('11111111-1111-4111-8111-111111111111').lastStockoutAt,
    ).toBeTruthy();
    const r2 = await svc.watch(
      'cust-1',
      '11111111-1111-4111-8111-111111111111',
      CALLER,
    );
    expect(r2.already).toBe(true);
    expect(watchers.store).toHaveLength(1);
    expect(
      await svc.isWatching('cust-1', '11111111-1111-4111-8111-111111111111'),
    ).toBe(true);
    expect(await svc.watchingIds('cust-1')).toEqual([
      '11111111-1111-4111-8111-111111111111',
    ]);
  });

  it('watch an in-stock product is a 400; unknown product / hidden product is a 404', async () => {
    await expect(
      svc.watch('cust-1', '22222222-2222-4222-8222-222222222222', CALLER),
    ).rejects.toThrow('المنتج متوفر أصلًا');
    await expect(svc.watch('cust-1', 'nope', CALLER)).rejects.toThrow(
      'المنتج غير موجود',
    );
    await expect(
      svc.watch('cust-1', '33333333-3333-4333-8333-333333333333', CALLER),
    ).rejects.toThrow('المنتج غير موجود');
    // The platform owner CAN watch a pending vendor's product.
    await expect(
      svc.watch('admin-1', '33333333-3333-4333-8333-333333333333', ADMIN),
    ).resolves.toMatchObject({ watching: true });
  });

  it('unwatch is idempotent', async () => {
    await svc.watch('cust-1', '11111111-1111-4111-8111-111111111111', CALLER);
    expect(
      (await svc.unwatch('cust-1', '11111111-1111-4111-8111-111111111111'))
        .removed,
    ).toBe(true);
    expect(
      (await svc.unwatch('cust-1', '11111111-1111-4111-8111-111111111111'))
        .removed,
    ).toBe(false);
    expect(
      await svc.isWatching('cust-1', '11111111-1111-4111-8111-111111111111'),
    ).toBe(false);
  });

  it('restock notifies once; a second restock without a new stockout notifies nobody', async () => {
    await svc.watch('cust-1', '11111111-1111-4111-8111-111111111111', CALLER);
    await svc.watch('cust-2', '11111111-1111-4111-8111-111111111111', CALLER);
    prod('11111111-1111-4111-8111-111111111111').lastStockoutAt = T1;
    prod('11111111-1111-4111-8111-111111111111').stock = 5;
    const r1 = await svc.noteStockChange(
      '11111111-1111-4111-8111-111111111111',
      0,
      true,
    );
    expect(r1).toEqual({ restocked: true, notified: 2, stockedOut: false });
    expect(notifications.store).toHaveLength(2);
    expect(notifications.store[0].type).toBe('back_in_stock');
    expect(notifications.store[0].data.productId).toBe(
      '11111111-1111-4111-8111-111111111111',
    );
    expect(push.sendToUser).toHaveBeenCalledTimes(2);
    expect(push.sendToUser.mock.calls[0][1].tag).toContain(
      'back-in-stock-11111111-1111-4111-8111-111111111111-',
    );
    // Restock again (5 -> 10) with no new out-of-stock period: silence.
    prod('11111111-1111-4111-8111-111111111111').stock = 10;
    const r2 = await svc.noteStockChange(
      '11111111-1111-4111-8111-111111111111',
      5,
      true,
    );
    expect(r2.notified).toBe(0);
    expect(notifications.store).toHaveLength(2);
    expect(push.sendToUser).toHaveBeenCalledTimes(2);
  });

  it('a new sell-out re-arms the watchers: the next restock notifies again', async () => {
    await svc.watch('cust-1', '11111111-1111-4111-8111-111111111111', CALLER);
    prod('11111111-1111-4111-8111-111111111111').lastStockoutAt = T1;
    prod('11111111-1111-4111-8111-111111111111').stock = 5;
    await svc.noteStockChange('11111111-1111-4111-8111-111111111111', 0, true);
    expect(notifications.store).toHaveLength(1);
    // Sell out again (5 -> 0): a NEW event.
    prod('11111111-1111-4111-8111-111111111111').stock = 0;
    const s = await svc.noteStockChange(
      '11111111-1111-4111-8111-111111111111',
      5,
      true,
    );
    expect(s.stockedOut).toBe(true);
    prod('11111111-1111-4111-8111-111111111111').lastStockoutAt = T2;
    // Restock: notified again (T2 != T1).
    prod('11111111-1111-4111-8111-111111111111').stock = 3;
    const r = await svc.noteStockChange(
      '11111111-1111-4111-8111-111111111111',
      0,
      true,
    );
    expect(r.notified).toBe(1);
    expect(notifications.store).toHaveLength(2);
  });

  it('a push failure never breaks the restock: the in-app row still exists, no throw', async () => {
    push.sendToUser.mockRejectedValueOnce(new Error('push service down'));
    await svc.watch('cust-1', '11111111-1111-4111-8111-111111111111', CALLER);
    prod('11111111-1111-4111-8111-111111111111').lastStockoutAt = T1;
    prod('11111111-1111-4111-8111-111111111111').stock = 5;
    const r = await svc.noteStockChange(
      '11111111-1111-4111-8111-111111111111',
      0,
      true,
    );
    expect(r).toEqual({ restocked: true, notified: 1, stockedOut: false });
    expect(notifications.store).toHaveLength(1);
  });

  it('no transition, no work: in-stock stays in-stock, out-of-stock stays out', async () => {
    const r1 = await svc.noteStockChange(
      '22222222-2222-4222-8222-222222222222',
      5,
      true,
    ); // 5 -> 5
    expect(r1).toEqual({ restocked: false, notified: 0, stockedOut: false });
    const r2 = await svc.noteStockChange(
      '11111111-1111-4111-8111-111111111111',
      0,
      true,
    ); // 0 -> 0
    expect(r2).toEqual({ restocked: false, notified: 0, stockedOut: false });
    expect(notifications.store).toHaveLength(0);
  });

  it('isAvailable false counts as out of stock; flipping it back on is a restock', async () => {
    prod('22222222-2222-4222-8222-222222222222').isAvailable = false;
    const w = await svc.watch(
      'cust-1',
      '22222222-2222-4222-8222-222222222222',
      CALLER,
    );
    expect(w.watching).toBe(true);
    prod('22222222-2222-4222-8222-222222222222').lastStockoutAt = T1;
    prod('22222222-2222-4222-8222-222222222222').isAvailable = true;
    const r = await svc.noteStockChange(
      '22222222-2222-4222-8222-222222222222',
      5,
      false,
    );
    expect(r.notified).toBe(1);
  });

  it('ultimate-db: concurrent watch losing the unique-index race (23505) is already:true, never 500', async () => {
    watchers.save.mockRejectedValueOnce(
      Object.assign(new Error('duplicate key'), { code: '23505' }),
    );
    const r = await svc.watch(
      'cust-1',
      '11111111-1111-4111-8111-111111111111',
      CALLER,
    );
    expect(r).toEqual({
      watching: true,
      already: true,
      productId: '11111111-1111-4111-8111-111111111111',
    });
    watchers.save.mockRejectedValueOnce(
      Object.assign(new Error('boom'), { code: 'XX000' }),
    );
    await expect(
      svc.watch('cust-1', '11111111-1111-4111-8111-111111111111', CALLER),
    ).rejects.toThrow('boom');
  });
});
