// F32 DISCOVERY — FavoritesService unit tests (no network, no DB).
// The service is the server side of the pin/star mechanism whose
// frontend half mirrors S.favCats (toggleFavCat + «أقسامك المفضلة»).
import type { AuthedUser } from '../common';
import { FavoritesService } from './favorites.module';

type Where = Record<string, unknown>;
type WhereClause = Where | Where[];

function fakeRepo<T extends Record<string, unknown>>(initial: T[] = []) {
  const store: T[] = [...initial];
  const match = (row: T, where: Where | undefined): boolean =>
    Object.entries(where ?? {}).every(([k, v]) => {
      if (Array.isArray(v))
        return v.some(
          (w: unknown) =>
            typeof w === 'object' && w !== null && match(row, w as Where),
        );
      return row[k] === v;
    });
  return {
    store,
    findOne: jest.fn(
      ({ where }: { where: Where }): Promise<T | null> =>
        Promise.resolve(store.find((r) => match(r, where)) ?? null),
    ),
    find: jest.fn(({ where }: { where?: WhereClause } = {}): Promise<T[]> => {
      // TypeORM OR: where: [{id}, {id}] matches rows matching ANY clause.
      if (Array.isArray(where))
        return Promise.resolve(
          store.filter((r) => where.some((w) => match(r, w))),
        );
      return Promise.resolve(store.filter((r) => match(r, where)));
    }),
    create: jest.fn((dto: Where) => ({
      id: `fav-${store.length + 1}`,
      createdAt: new Date(),
      ...dto,
    })),
    save: jest.fn((row: T): Promise<T> => {
      const i = store.findIndex((r) => r.id === row.id);
      if (i >= 0) store[i] = row;
      else store.push(row);
      return Promise.resolve(row);
    }),
    count: jest.fn(
      ({ where }: { where?: Where } = {}): Promise<number> =>
        Promise.resolve(store.filter((r) => match(r, where)).length),
    ),
    delete: jest.fn((where: Where): Promise<{ affected: number }> => {
      const before = store.length;
      for (let i = store.length - 1; i >= 0; i--)
        if (match(store[i], where)) store.splice(i, 1);
      return Promise.resolve({ affected: before - store.length });
    }),
  };
}

const CALLER: AuthedUser = {
  id: 'cust-1',
  sub: 'cust-1',
  phone: null,
  role: 'customer',
};
const ADMIN: AuthedUser = {
  id: 'admin-1',
  sub: 'admin-1',
  phone: null,
  role: 'admin',
};

describe('FavoritesService (F32 discovery)', () => {
  let favs: ReturnType<typeof fakeRepo>;
  let vendors: ReturnType<typeof fakeRepo>;
  let products: ReturnType<typeof fakeRepo>;
  let svc: FavoritesService;

  beforeEach(() => {
    favs = fakeRepo();
    vendors = fakeRepo([
      {
        id: '11111111-1111-4111-8111-111111111111',
        nameAr: 'مطعم',
        categoryId: 'c1',
        status: 'approved',
        area: 'وسط البلد',
      },
      {
        id: '22222222-2222-4222-8222-222222222222',
        nameAr: 'محل قيد المراجعة',
        categoryId: 'c1',
        status: 'pending',
        area: 'بهنيا',
      },
    ]);
    products = fakeRepo([
      {
        id: '33333333-3333-4333-8333-333333333333',
        nameAr: 'كشري',
        price: 50,
        stock: 5,
        isAvailable: true,
        vendorId: '11111111-1111-4111-8111-111111111111',
      },
      {
        id: '44444444-4444-4444-8444-444444444444',
        nameAr: 'منتج معلق',
        price: 10,
        stock: 1,
        isAvailable: true,
        vendorId: '22222222-2222-4222-8222-222222222222',
      },
    ]);
    const cats = fakeRepo([{ id: 'c1', slug: 'restaurants', isActive: true }]);
    svc = new FavoritesService(
      favs as never,
      vendors as never,
      products as never,
      cats as never,
    );
  });

  it('pin a vendor then listMine returns it; pin again is idempotent', async () => {
    const r1 = await svc.pin(
      'cust-1',
      {
        targetType: 'vendor',
        targetId: '11111111-1111-4111-8111-111111111111',
      },
      CALLER,
    );
    expect(r1.pinned).toBe(true);
    expect(r1.already).toBe(false);
    const r2 = await svc.pin(
      'cust-1',
      {
        targetType: 'vendor',
        targetId: '11111111-1111-4111-8111-111111111111',
      },
      CALLER,
    );
    expect(r2.already).toBe(true);
    expect(favs.store).toHaveLength(1);
    const mine = await svc.listMine('cust-1');
    expect(mine.vendors.map((v) => v.id)).toEqual([
      '11111111-1111-4111-8111-111111111111',
    ]);
    expect(mine.products).toEqual([]);
  });

  it('pin a product; unpin removes it; unpin again reports removed:false', async () => {
    await svc.pin(
      'cust-1',
      {
        targetType: 'product',
        targetId: '33333333-3333-4333-8333-333333333333',
      },
      CALLER,
    );
    expect(
      await svc.isFavorite(
        'cust-1',
        'product',
        '33333333-3333-4333-8333-333333333333',
      ),
    ).toBe(true);
    const u1 = await svc.unpin(
      'cust-1',
      'product',
      '33333333-3333-4333-8333-333333333333',
    );
    expect(u1.removed).toBe(true);
    expect(
      await svc.isFavorite(
        'cust-1',
        'product',
        '33333333-3333-4333-8333-333333333333',
      ),
    ).toBe(false);
    const u2 = await svc.unpin(
      'cust-1',
      'product',
      '33333333-3333-4333-8333-333333333333',
    );
    expect(u2.removed).toBe(false);
  });

  it('pin an unknown vendor/product 404s; bad targetType 400s', async () => {
    await expect(
      svc.pin('cust-1', { targetType: 'vendor', targetId: 'nope' }, CALLER),
    ).rejects.toThrow('النشاط غير موجود');
    await expect(
      svc.pin('cust-1', { targetType: 'product', targetId: 'nope' }, CALLER),
    ).rejects.toThrow('المنتج غير موجود');
    await expect(
      svc.pin(
        'cust-1',
        { targetType: 'order' as never, targetId: 'x' },
        CALLER,
      ),
    ).rejects.toThrow('نوع الهدف لازم يكون نشاط أو منتج');
    await expect(svc.unpin('cust-1', 'order', 'x')).rejects.toThrow(
      'نوع الهدف لازم يكون نشاط أو منتج',
    );
  });

  it('a pending vendor CANNOT be pinned by a stranger (oracle closed); its product cannot either (404, same as getProduct)', async () => {
    // SFB oracle 2026-12-22: success here distinguished a pending
    // business from a suspended/nonexistent one (both 404).
    await expect(
      svc.pin(
        'cust-1',
        {
          targetType: 'vendor',
          targetId: '22222222-2222-4222-8222-222222222222',
        },
        CALLER,
      ),
    ).rejects.toThrow('النشاط غير موجود');
    expect((await svc.listMine('cust-1', CALLER)).vendors).toEqual([]);
    // The platform owner still can pin it (panel visibility).
    const adm = await svc.pin(
      'admin-1',
      {
        targetType: 'vendor',
        targetId: '22222222-2222-4222-8222-222222222222',
      },
      ADMIN,
    );
    expect(adm.pinned).toBe(true);
    await expect(
      svc.pin(
        'cust-1',
        {
          targetType: 'product',
          targetId: '44444444-4444-4444-8444-444444444444',
        },
        CALLER,
      ),
    ).rejects.toThrow('المنتج غير موجود');
    // ...unless the caller is the platform owner.
    const ok = await svc.pin(
      'admin-1',
      {
        targetType: 'product',
        targetId: '44444444-4444-4444-8444-444444444444',
      },
      ADMIN,
    );
    expect(ok.pinned).toBe(true);
  });

  it('listMine skips targets deleted after pinning; favoriteIds splits by type', async () => {
    await svc.pin(
      'cust-1',
      {
        targetType: 'vendor',
        targetId: '11111111-1111-4111-8111-111111111111',
      },
      CALLER,
    );
    await svc.pin(
      'cust-1',
      {
        targetType: 'product',
        targetId: '33333333-3333-4333-8333-333333333333',
      },
      CALLER,
    );
    // Delete the product row directly (vendor hard-delete path).
    products.store.splice(
      products.store.findIndex(
        (p) => p.id === '33333333-3333-4333-8333-333333333333',
      ),
      1,
    );
    const mine = await svc.listMine('cust-1');
    expect(mine.vendors.map((v) => v.id)).toEqual([
      '11111111-1111-4111-8111-111111111111',
    ]);
    expect(mine.products).toEqual([]);
    const ids = await svc.favoriteIds('cust-1');
    expect(ids).toEqual({
      vendors: ['11111111-1111-4111-8111-111111111111'],
      products: ['33333333-3333-4333-8333-333333333333'],
    });
  });

  it('favorites are per-customer: another user sees none', async () => {
    await svc.pin(
      'cust-1',
      {
        targetType: 'vendor',
        targetId: '11111111-1111-4111-8111-111111111111',
      },
      CALLER,
    );
    expect(await svc.listMine('cust-2')).toEqual({ vendors: [], products: [] });
    expect(
      await svc.isFavorite(
        'cust-2',
        'vendor',
        '11111111-1111-4111-8111-111111111111',
      ),
    ).toBe(false);
  });

  it('ultimate-db: concurrent pin losing the unique-index race (23505) is already:true, never 500', async () => {
    favs.save.mockRejectedValueOnce(
      Object.assign(new Error('duplicate key'), { code: '23505' }),
    );
    const r = await svc.pin(
      'cust-1',
      {
        targetType: 'vendor',
        targetId: '11111111-1111-4111-8111-111111111111',
      },
      CALLER,
    );
    expect(r).toEqual({
      pinned: true,
      already: true,
      targetType: 'vendor',
      targetId: '11111111-1111-4111-8111-111111111111',
    });
    // A non-unique DB error still surfaces.
    favs.save.mockRejectedValueOnce(
      Object.assign(new Error('boom'), { code: 'XX000' }),
    );
    await expect(
      svc.pin(
        'cust-1',
        {
          targetType: 'vendor',
          targetId: '11111111-1111-4111-8111-111111111111',
        },
        CALLER,
      ),
    ).rejects.toThrow('boom');
  });
});
