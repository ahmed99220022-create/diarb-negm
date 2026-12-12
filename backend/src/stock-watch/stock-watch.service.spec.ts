// F32 DISCOVERY — StockWatchService unit tests (no network, no DB).
// The one-notification-per-restock-event rule is the core guarantee:
// a second restock without a new out-of-stock period notifies nobody,
// while a new sell-out re-arms every watcher.
import { StockWatchService } from './stock-watch.module';

function fakeRepo<T extends Record<string, any>>(initial: T[] = []) {
  const store: T[] = [...initial];
  const match = (row: T, where: any): boolean =>
    Object.entries(where ?? {}).every(([k, v]) => (row as any)[k] === v);
  return {
    store,
    findOne: jest.fn(async ({ where }: any) => store.find((r) => match(r, where)) ?? null),
    find: jest.fn(async ({ where }: any = {}) => store.filter((r) => match(r, where))),
    create: jest.fn((dto: any) => ({ id: `row-${store.length + 1}`, createdAt: new Date(), ...dto })),
    save: jest.fn(async (row: any) => {
      const i = store.findIndex((r) => (r as any).id === row.id);
      if (i >= 0) store[i] = row; else store.push(row);
      return row;
    }),
    delete: jest.fn(async (where: any) => {
      const before = store.length;
      for (let i = store.length - 1; i >= 0; i--) if (match(store[i], where)) store.splice(i, 1);
      return { affected: before - store.length };
    }),
  };
}

const CALLER = { id: 'cust-1', role: 'customer' } as any;
const ADMIN = { id: 'admin-1', role: 'admin' } as any;
const T1 = new Date('2026-12-08T10:00:00Z');
const T2 = new Date('2026-12-08T11:00:00Z');

describe('StockWatchService (F32 discovery)', () => {
  let watchers: ReturnType<typeof fakeRepo>;
  let products: ReturnType<typeof fakeRepo>;
  let notifications: ReturnType<typeof fakeRepo>;
  let vendors: ReturnType<typeof fakeRepo>;
  let push: { sendToUser: jest.Mock };
  let svc: StockWatchService;

  beforeEach(() => {
    watchers = fakeRepo();
    products = fakeRepo([
      { id: 'p-out', nameAr: 'دواء نافد', stock: 0, isAvailable: true, vendorId: 'v-1', lastStockoutAt: null },
      { id: 'p-in', nameAr: 'دواء متوفر', stock: 5, isAvailable: true, vendorId: 'v-1', lastStockoutAt: null },
      { id: 'p-hidden', nameAr: 'منتج معلق', stock: 0, isAvailable: true, vendorId: 'v-pending', lastStockoutAt: null },
    ]);
    notifications = fakeRepo();
    vendors = fakeRepo([
      { id: 'v-1', nameAr: 'صيدلية النور', status: 'approved' },
      { id: 'v-pending', nameAr: 'محل معلق', status: 'pending' },
    ]);
    push = { sendToUser: jest.fn(async () => ({ subscriptions: 1, sent: 1, failed: 0, results: [] })) };
    svc = new StockWatchService(watchers as any, products as any, notifications as any, vendors as any, push as any);
  });

  const prod = (id: string) => products.store.find((p: any) => p.id === id)!;

  it('watch an out-of-stock product; idempotent; sets the stockout marker when missing', async () => {
    const r1 = await svc.watch('cust-1', 'p-out', CALLER);
    expect(r1.watching).toBe(true);
    expect(r1.already).toBe(false);
    expect(prod('p-out').lastStockoutAt).toBeTruthy();
    const r2 = await svc.watch('cust-1', 'p-out', CALLER);
    expect(r2.already).toBe(true);
    expect(watchers.store).toHaveLength(1);
    expect(await svc.isWatching('cust-1', 'p-out')).toBe(true);
    expect(await svc.watchingIds('cust-1')).toEqual(['p-out']);
  });

  it('watch an in-stock product is a 400; unknown product / hidden product is a 404', async () => {
    await expect(svc.watch('cust-1', 'p-in', CALLER)).rejects.toThrow('المنتج متوفر أصلًا');
    await expect(svc.watch('cust-1', 'nope', CALLER)).rejects.toThrow('المنتج غير موجود');
    await expect(svc.watch('cust-1', 'p-hidden', CALLER)).rejects.toThrow('المنتج غير موجود');
    // The platform owner CAN watch a pending vendor's product.
    await expect(svc.watch('admin-1', 'p-hidden', ADMIN)).resolves.toMatchObject({ watching: true });
  });

  it('unwatch is idempotent', async () => {
    await svc.watch('cust-1', 'p-out', CALLER);
    expect((await svc.unwatch('cust-1', 'p-out')).removed).toBe(true);
    expect((await svc.unwatch('cust-1', 'p-out')).removed).toBe(false);
    expect(await svc.isWatching('cust-1', 'p-out')).toBe(false);
  });

  it('restock notifies once; a second restock without a new stockout notifies nobody', async () => {
    await svc.watch('cust-1', 'p-out', CALLER);
    await svc.watch('cust-2', 'p-out', CALLER);
    prod('p-out').lastStockoutAt = T1;
    prod('p-out').stock = 5;
    const r1 = await svc.noteStockChange('p-out', 0, true);
    expect(r1).toEqual({ restocked: true, notified: 2, stockedOut: false });
    expect(notifications.store).toHaveLength(2);
    expect(notifications.store[0]!.type).toBe('back_in_stock');
    expect(notifications.store[0]!.data.productId).toBe('p-out');
    expect(push.sendToUser).toHaveBeenCalledTimes(2);
    expect(push.sendToUser.mock.calls[0]![1]!.tag).toContain('back-in-stock-p-out-');
    // Restock again (5 -> 10) with no new out-of-stock period: silence.
    prod('p-out').stock = 10;
    const r2 = await svc.noteStockChange('p-out', 5, true);
    expect(r2.notified).toBe(0);
    expect(notifications.store).toHaveLength(2);
    expect(push.sendToUser).toHaveBeenCalledTimes(2);
  });

  it('a new sell-out re-arms the watchers: the next restock notifies again', async () => {
    await svc.watch('cust-1', 'p-out', CALLER);
    prod('p-out').lastStockoutAt = T1;
    prod('p-out').stock = 5;
    await svc.noteStockChange('p-out', 0, true);
    expect(notifications.store).toHaveLength(1);
    // Sell out again (5 -> 0): a NEW event.
    prod('p-out').stock = 0;
    const s = await svc.noteStockChange('p-out', 5, true);
    expect(s.stockedOut).toBe(true);
    prod('p-out').lastStockoutAt = T2;
    // Restock: notified again (T2 != T1).
    prod('p-out').stock = 3;
    const r = await svc.noteStockChange('p-out', 0, true);
    expect(r.notified).toBe(1);
    expect(notifications.store).toHaveLength(2);
  });

  it('a push failure never breaks the restock: the in-app row still exists, no throw', async () => {
    push.sendToUser.mockRejectedValueOnce(new Error('push service down'));
    await svc.watch('cust-1', 'p-out', CALLER);
    prod('p-out').lastStockoutAt = T1;
    prod('p-out').stock = 5;
    const r = await svc.noteStockChange('p-out', 0, true);
    expect(r).toEqual({ restocked: true, notified: 1, stockedOut: false });
    expect(notifications.store).toHaveLength(1);
  });

  it('no transition, no work: in-stock stays in-stock, out-of-stock stays out', async () => {
    const r1 = await svc.noteStockChange('p-in', 5, true); // 5 -> 5
    expect(r1).toEqual({ restocked: false, notified: 0, stockedOut: false });
    const r2 = await svc.noteStockChange('p-out', 0, true); // 0 -> 0
    expect(r2).toEqual({ restocked: false, notified: 0, stockedOut: false });
    expect(notifications.store).toHaveLength(0);
  });

  it('isAvailable false counts as out of stock; flipping it back on is a restock', async () => {
    prod('p-in').isAvailable = false;
    const w = await svc.watch('cust-1', 'p-in', CALLER);
    expect(w.watching).toBe(true);
    prod('p-in').lastStockoutAt = T1;
    prod('p-in').isAvailable = true;
    const r = await svc.noteStockChange('p-in', 5, false);
    expect(r.notified).toBe(1);
  });

  it('ultimate-db: concurrent watch losing the unique-index race (23505) is already:true, never 500', async () => {
    watchers.save.mockRejectedValueOnce(Object.assign(new Error('duplicate key'), { code: '23505' }));
    const r = await svc.watch('cust-1', 'p-out', CALLER);
    expect(r).toEqual({ watching: true, already: true, productId: 'p-out' });
    watchers.save.mockRejectedValueOnce(Object.assign(new Error('boom'), { code: 'XX000' }));
    await expect(svc.watch('cust-1', 'p-out', CALLER)).rejects.toThrow('boom');
  });
});
