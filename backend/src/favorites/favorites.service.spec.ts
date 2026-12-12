// F32 DISCOVERY — FavoritesService unit tests (no network, no DB).
// The service is the server side of the pin/star mechanism whose
// frontend half mirrors S.favCats (toggleFavCat + «أقسامك المفضلة»).
import { FavoritesService } from './favorites.module';

function fakeRepo<T extends Record<string, any>>(initial: T[] = []) {
  const store: T[] = [...initial];
  const match = (row: T, where: any): boolean =>
    Object.entries(where ?? {}).every(([k, v]) => {
      if (Array.isArray(v)) return v.some((w) => match(row, w));
      return (row as any)[k] === v;
    });
  return {
    store,
    findOne: jest.fn(async ({ where }: any) => store.find((r) => match(r, where)) ?? null),
    find: jest.fn(async ({ where }: any = {}) => {
      // TypeORM OR: where: [{id}, {id}] matches rows matching ANY clause.
      if (Array.isArray(where)) return store.filter((r) => where.some((w) => match(r, w)));
      return store.filter((r) => match(r, where));
    }),
    create: jest.fn((dto: any) => ({ id: `fav-${store.length + 1}`, createdAt: new Date(), ...dto })),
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

describe('FavoritesService (F32 discovery)', () => {
  let favs: ReturnType<typeof fakeRepo>;
  let vendors: ReturnType<typeof fakeRepo>;
  let products: ReturnType<typeof fakeRepo>;
  let svc: FavoritesService;

  beforeEach(() => {
    favs = fakeRepo();
    vendors = fakeRepo([
      { id: 'v-approved', nameAr: 'مطعم', categoryId: 'c1', status: 'approved', area: 'وسط البلد' },
      { id: 'v-pending', nameAr: 'محل قيد المراجعة', categoryId: 'c1', status: 'pending', area: 'بهنيا' },
    ]);
    products = fakeRepo([
      { id: 'p-1', nameAr: 'كشري', price: 50, stock: 5, isAvailable: true, vendorId: 'v-approved' },
      { id: 'p-pending', nameAr: 'منتج معلق', price: 10, stock: 1, isAvailable: true, vendorId: 'v-pending' },
    ]);
    svc = new FavoritesService(favs as any, vendors as any, products as any);
  });

  it('pin a vendor then listMine returns it; pin again is idempotent', async () => {
    const r1 = await svc.pin('cust-1', { targetType: 'vendor', targetId: 'v-approved' }, CALLER);
    expect(r1.pinned).toBe(true);
    expect(r1.already).toBe(false);
    const r2 = await svc.pin('cust-1', { targetType: 'vendor', targetId: 'v-approved' }, CALLER);
    expect(r2.already).toBe(true);
    expect(favs.store).toHaveLength(1);
    const mine = await svc.listMine('cust-1');
    expect(mine.vendors.map((v) => v.id)).toEqual(['v-approved']);
    expect(mine.products).toEqual([]);
  });

  it('pin a product; unpin removes it; unpin again reports removed:false', async () => {
    await svc.pin('cust-1', { targetType: 'product', targetId: 'p-1' }, CALLER);
    expect(await svc.isFavorite('cust-1', 'product', 'p-1')).toBe(true);
    const u1 = await svc.unpin('cust-1', 'product', 'p-1');
    expect(u1.removed).toBe(true);
    expect(await svc.isFavorite('cust-1', 'product', 'p-1')).toBe(false);
    const u2 = await svc.unpin('cust-1', 'product', 'p-1');
    expect(u2.removed).toBe(false);
  });

  it('pin an unknown vendor/product 404s; bad targetType 400s', async () => {
    await expect(svc.pin('cust-1', { targetType: 'vendor', targetId: 'nope' }, CALLER))
      .rejects.toThrow('النشاط غير موجود');
    await expect(svc.pin('cust-1', { targetType: 'product', targetId: 'nope' }, CALLER))
      .rejects.toThrow('المنتج غير موجود');
    await expect(svc.pin('cust-1', { targetType: 'order' as any, targetId: 'x' }, CALLER))
      .rejects.toThrow('نوع الهدف لازم يكون نشاط أو منتج');
    await expect(svc.unpin('cust-1', 'order', 'x')).rejects.toThrow('نوع الهدف لازم يكون نشاط أو منتج');
  });

  it('a pending vendor CAN be pinned (surfaces once approved); its product cannot (404, same as getProduct)', async () => {
    const r = await svc.pin('cust-1', { targetType: 'vendor', targetId: 'v-pending' }, CALLER);
    expect(r.pinned).toBe(true);
    await expect(svc.pin('cust-1', { targetType: 'product', targetId: 'p-pending' }, CALLER))
      .rejects.toThrow('المنتج غير موجود');
    // ...unless the caller is the platform owner.
    const ok = await svc.pin('admin-1', { targetType: 'product', targetId: 'p-pending' }, ADMIN);
    expect(ok.pinned).toBe(true);
  });

  it('listMine skips targets deleted after pinning; favoriteIds splits by type', async () => {
    await svc.pin('cust-1', { targetType: 'vendor', targetId: 'v-approved' }, CALLER);
    await svc.pin('cust-1', { targetType: 'product', targetId: 'p-1' }, CALLER);
    // Delete the product row directly (vendor hard-delete path).
    products.store.splice(products.store.findIndex((p: any) => p.id === 'p-1'), 1);
    const mine = await svc.listMine('cust-1');
    expect(mine.vendors.map((v) => v.id)).toEqual(['v-approved']);
    expect(mine.products).toEqual([]);
    const ids = await svc.favoriteIds('cust-1');
    expect(ids).toEqual({ vendors: ['v-approved'], products: ['p-1'] });
  });

  it('favorites are per-customer: another user sees none', async () => {
    await svc.pin('cust-1', { targetType: 'vendor', targetId: 'v-approved' }, CALLER);
    expect(await svc.listMine('cust-2')).toEqual({ vendors: [], products: [] });
    expect(await svc.isFavorite('cust-2', 'vendor', 'v-approved')).toBe(false);
  });

  it('ultimate-db: concurrent pin losing the unique-index race (23505) is already:true, never 500', async () => {
    favs.save.mockRejectedValueOnce(Object.assign(new Error('duplicate key'), { code: '23505' }));
    const r = await svc.pin('cust-1', { targetType: 'vendor', targetId: 'v-approved' }, CALLER);
    expect(r).toEqual({ pinned: true, already: true, targetType: 'vendor', targetId: 'v-approved' });
    // A non-unique DB error still surfaces.
    favs.save.mockRejectedValueOnce(Object.assign(new Error('boom'), { code: 'XX000' }));
    await expect(svc.pin('cust-1', { targetType: 'vendor', targetId: 'v-approved' }, CALLER))
      .rejects.toThrow('boom');
  });
});
