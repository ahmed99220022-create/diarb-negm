// Dynamic synthetic catalog/guest audit (2026-12-23): frozen or
// activation-paused vendor products must not reach guest/customer on
// ANY public read path (listVendorProducts, listProducts, getProduct,
// comparePrices, searchDrugs); price contract; default image;
// pagination bounds + invalid-page rejection consistent across the
// public catalog reads; no internal fields in guest rows.
// Fake repositories + a clause-interpreting fake QueryBuilder that
// applies exactly the SQL predicates the service emits (synthetic DB).
import { CatalogService } from './catalog/catalog.module';

const FROZEN_V = '11111111-1111-4111-8111-111111111111';
const NORMAL_V = '22222222-2222-4222-8222-222222222222';
const PAUSED_V = '33333333-3333-4333-8333-333333333333';
const PHARM_FROZEN_V = '44444444-4444-4444-8444-444444444444';
const PHARM_PAUSED_V = '66666666-6666-4666-8666-666666666666';
const PHARM_EXPIRED_V = '77777777-7777-4777-8777-777777777777';
const EXPIRED_V = '88888888-8888-4888-8888-888888888888';
const PHARM_NORMAL_V = '99999999-9999-4999-8999-999999999999';
const pid = (n: number) =>
  `55555555-5555-4555-8555-${String(n).padStart(12, '0')}`;

type Row = Record<string, unknown>;
type FindOpts = {
  where?: { id?: string; slug?: string; vendorId?: string };
  skip?: number;
  take?: number;
};

function makeService() {
  const cats: Row[] = [
    { id: 'cat-1', slug: 'restaurants', nameAr: 'مطاعم', isActive: true },
    { id: 'cat-pharm', slug: 'pharmacies', nameAr: 'صيدليات', isActive: true },
  ];
  const vendors: Row[] = [
    {
      id: FROZEN_V,
      ownerId: 'owner-frozen',
      categoryId: 'cat-1',
      status: 'approved',
      activityFrozen: true,
      activationState: 'active',
      trialEndsAt: null,
      pendingTerms: null,
      nameAr: 'مجمد',
    },
    {
      id: NORMAL_V,
      ownerId: 'owner-normal',
      categoryId: 'cat-1',
      status: 'approved',
      activityFrozen: false,
      activationState: 'active',
      trialEndsAt: null,
      pendingTerms: null,
      nameAr: 'شغال',
    },
    {
      id: PAUSED_V,
      ownerId: 'owner-paused',
      categoryId: 'cat-1',
      status: 'approved',
      activityFrozen: false,
      activationState: 'paused_terms',
      trialEndsAt: null,
      pendingTerms: null,
      nameAr: 'موقوف التفعيل',
    },
    {
      id: PHARM_FROZEN_V,
      ownerId: 'owner-pharm',
      categoryId: 'cat-pharm',
      status: 'approved',
      activityFrozen: true,
      activationState: 'active',
      trialEndsAt: null,
      pendingTerms: null,
      nameAr: 'صيدلية مجمدة',
    },
    {
      id: PHARM_PAUSED_V,
      ownerId: 'owner-pharm-paused',
      categoryId: 'cat-pharm',
      status: 'approved',
      activityFrozen: false,
      activationState: 'paused_terms',
      trialEndsAt: null,
      pendingTerms: null,
      nameAr: 'صيدلية موقوفة التفعيل',
    },
    {
      id: PHARM_EXPIRED_V,
      ownerId: 'owner-pharm-expired',
      categoryId: 'cat-pharm',
      status: 'approved',
      activityFrozen: false,
      activationState: 'trial',
      trialEndsAt: '2000-01-01',
      pendingTerms: null,
      nameAr: 'صيدلية تجريبية منتهية',
    },
    {
      id: EXPIRED_V,
      ownerId: 'owner-expired',
      categoryId: 'cat-1',
      status: 'approved',
      activityFrozen: false,
      activationState: 'trial',
      trialEndsAt: '2000-01-01',
      pendingTerms: null,
      nameAr: 'تجريبي منتهي',
    },
    {
      id: PHARM_NORMAL_V,
      ownerId: 'owner-pharm-normal',
      categoryId: 'cat-pharm',
      status: 'approved',
      activityFrozen: false,
      activationState: 'active',
      trialEndsAt: null,
      pendingTerms: null,
      nameAr: 'صيدلية شغالة',
    },
  ];
  const mkProduct = (n: number, vendorId: string, categoryId: string): Row => ({
    id: pid(n),
    vendorId,
    categoryId,
    nameAr: 'منتج تجريبي مشترك',
    nameEn: null,
    description: 'وصف',
    descriptionEn: null,
    descriptionAr: null,
    price: 50,
    oldPrice: null,
    imageUrl: 'https://example.com/p.jpg',
    imageAiGenerated: false,
    unit: 'piece',
    menuSection: null,
    menuSectionEn: null,
    sizePrices: null,
    extras: null,
    quantityType: 'limited',
    isAvailable: true,
    sizes: null,
    sizesEn: null,
    kind: 'product',
    serviceDurationMinutes: null,
    depositAmount: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    // internal fields that must never reach a guest row:
    stock: 5000,
    batchCode: 'SECRET-BATCH',
    expiryDate: '2030-01-01',
    sortOrder: 7,
    lastStockoutAt: new Date(),
    isDemo: true,
    costPrice: 11,
  });
  const products: Row[] = [
    mkProduct(1, FROZEN_V, 'cat-1'),
    mkProduct(2, NORMAL_V, 'cat-1'),
    mkProduct(3, PAUSED_V, 'cat-1'),
    mkProduct(4, PHARM_FROZEN_V, 'cat-pharm'),
    mkProduct(5, PHARM_PAUSED_V, 'cat-pharm'),
    mkProduct(6, PHARM_EXPIRED_V, 'cat-pharm'),
    mkProduct(7, EXPIRED_V, 'cat-1'),
    mkProduct(8, PHARM_NORMAL_V, 'cat-pharm'),
  ];
  const saved: Row[] = [];
  const findCalls: Row[] = [];

  // Fake QueryBuilder: applies only predicates actually present in
  // the emitted SQL clauses, like the real DB would.
  const qb = () => {
    const clauses: string[] = [];
    const params: Row = {};
    let takeN: number | undefined;
    let skipN = 0;
    interface Qb {
      leftJoin: () => Qb;
      leftJoinAndSelect: () => Qb;
      orderBy: () => Qb;
      addOrderBy: () => Qb;
      where: (c: string, p?: Row) => Qb;
      andWhere: (c: string, p?: Row) => Qb;
      setParameter: (k: string, v: unknown) => Qb;
      limit: (n: number) => Qb;
      take: (n: number) => Qb;
      offset: (n: number) => Qb;
      skip: (n: number) => Qb;
      getMany: () => Promise<Array<Row & { vendor: Row | undefined }>>;
    }
    const self = {} as Qb;
    const chain = () => self;
    self.leftJoin = chain;
    self.leftJoinAndSelect = chain;
    self.orderBy = chain;
    self.addOrderBy = chain;
    self.where = (c: string, p?: Row) => {
      clauses.push(c);
      Object.assign(params, p ?? {});
      return self;
    };
    self.andWhere = self.where;
    self.setParameter = (k: string, v: unknown) => {
      params[k] = v;
      return self;
    };
    self.limit = (n: number) => {
      takeN = n;
      return self;
    };
    self.take = self.limit;
    self.offset = (n: number) => {
      skipN = n;
      return self;
    };
    self.skip = self.offset;
    self.getMany = () => {
      const all = clauses.join('\n');
      let rows = products.map((p) => ({
        ...p,
        vendor: vendors.find((v) => v.id === p.vendorId),
      }));
      if (all.includes('v.status'))
        rows = rows.filter((r) => r.vendor?.status === 'approved');
      if (all.includes('activityFrozen'))
        rows = rows.filter((r) => !r.vendor?.activityFrozen);
      if (all.includes('activationState')) {
        rows = rows.filter((r) => {
          const s = r.vendor?.activationState;
          if (s == null || s === 'active') return true;
          if (s === 'trial')
            return (
              typeof r.vendor?.trialEndsAt === 'string' &&
              r.vendor.trialEndsAt >= new Date().toISOString().slice(0, 10)
            );
          return false;
        });
      }
      if (params.vendorId)
        rows = rows.filter((r) => r.vendorId === params.vendorId);
      if (params.pharmCat)
        rows = rows.filter((r) => r.vendor?.categoryId === params.pharmCat);
      if (all.includes('p.isAvailable'))
        rows = rows.filter((r) => r.isAvailable);
      return Promise.resolve(
        rows.slice(skipN, takeN == null ? undefined : skipN + takeN),
      );
    };
    return self;
  };

  const emptyRepo = {
    findOne: () => Promise.resolve(null),
    find: () => Promise.resolve([]),
    count: () => Promise.resolve(0),
    create: (x: Row) => x,
    save: (x: Row) => Promise.resolve(x),
  };
  const ds = {
    isInitialized: false,
    query: (sql: string) =>
      Promise.resolve(
        sql.includes('AS av') ? [{ av: 0, sv: 0, ac: 0, sc: 0 }] : [],
      ),
    getRepository: () => ({
      ...emptyRepo,
      findOne: (o: FindOpts) =>
        Promise.resolve(
          o?.where?.id === 'cust-1'
            ? {
                id: 'cust-1',
                role: 'customer',
                status: 'active',
                customRoleId: null,
                scopeVendorId: null,
              }
            : null,
        ),
    }),
    transaction: (cb: (tx: Row) => Promise<unknown>) =>
      cb({ query: () => Promise.resolve([]), getRepository: () => emptyRepo }),
  };
  const svc = new CatalogService(
    {} as never,
    {
      findOne: (o: FindOpts) =>
        Promise.resolve(
          cats.find((c) =>
            o?.where?.slug ? c.slug === o.where.slug : c.id === o?.where?.id,
          ) ?? null,
        ),
      find: () => Promise.resolve(cats),
    } as never,
    {
      findOne: (o: FindOpts) =>
        Promise.resolve(vendors.find((v) => v.id === o?.where?.id) ?? null),
    } as never,
    {
      findOne: (o: FindOpts) =>
        Promise.resolve(products.find((p) => p.id === o?.where?.id) ?? null),
      find: (o: FindOpts) => {
        findCalls.push(o);
        const rows = products.filter((p) => p.vendorId === o?.where?.vendorId);
        return Promise.resolve(
          rows.slice(o?.skip ?? 0, (o?.skip ?? 0) + (o?.take ?? rows.length)),
        );
      },
      create: (x: Row) => x,
      save: (x: Row) => {
        const row = { id: pid(99), ...x };
        saved.push(row);
        return Promise.resolve(row);
      },
      createQueryBuilder: qb,
    } as never,
    emptyRepo as never,
    emptyRepo as never,
    emptyRepo as never,
    emptyRepo as never,
    emptyRepo as never,
    emptyRepo as never,
    ds as never,
    { assertFirstSubscriptionPaid: () => Promise.resolve(undefined) } as never,
    {} as never,
    { favoriteIds: () => Promise.resolve({ products: [] }) } as never,
    { watchingIds: () => Promise.resolve([]) } as never,
  );
  return { svc, saved, findCalls, vendors, products };
}

const GUEST = undefined;
const CUSTOMER = { id: 'cust-1', role: 'customer' } as never;
const INTERNAL = [
  'batchCode',
  'stock',
  'expiryDate',
  'sortOrder',
  'lastStockoutAt',
  'isDemo',
  'costPrice',
];

describe('catalog guest dynamic synthetic', () => {
  it('frozen vendor products hidden from guest+customer on listVendorProducts; owner still sees', async () => {
    const { svc } = makeService();
    expect(await svc.listVendorProducts(FROZEN_V, GUEST)).toEqual([]);
    expect(await svc.listVendorProducts(FROZEN_V, CUSTOMER)).toEqual([]);
    const own = await svc.listVendorProducts(FROZEN_V, {
      id: 'owner-frozen',
      role: 'vendor',
    } as never);
    expect(own).toHaveLength(1);
  });

  it('activation-paused vendor products hidden on listVendorProducts', async () => {
    const { svc } = makeService();
    expect(await svc.listVendorProducts(PAUSED_V, GUEST)).toEqual([]);
    expect(await svc.listVendorProducts(PAUSED_V, CUSTOMER)).toEqual([]);
    expect(await svc.listVendorProducts(EXPIRED_V, GUEST)).toEqual([]);
    expect(await svc.listVendorProducts(EXPIRED_V, CUSTOMER)).toEqual([]);
  });

  it('normal vendor visible; guest row carries no internal fields, stock capped', async () => {
    const { svc } = makeService();
    const rows = (await svc.listVendorProducts(NORMAL_V, GUEST)) as Row[];
    expect(rows).toHaveLength(1);
    for (const f of INTERNAL) expect(rows[0]).not.toHaveProperty(f);
    expect(rows[0].stockAvailable).toBe(999);
  });

  it('listProducts guest: only normal vendor, no internal fields', async () => {
    const { svc } = makeService();
    const rows = (await svc.listProducts(undefined, GUEST)) as Row[];
    expect(rows.map((r) => r.vendorId)).toEqual([NORMAL_V, PHARM_NORMAL_V]);
    for (const f of INTERNAL) expect(rows[0]).not.toHaveProperty(f);
  });

  it('getProduct frozen/paused 404 for guest+customer, normal ok', async () => {
    const { svc } = makeService();
    await expect(svc.getProduct(pid(1), GUEST)).rejects.toThrow();
    await expect(svc.getProduct(pid(1), CUSTOMER)).rejects.toThrow();
    await expect(svc.getProduct(pid(3), GUEST)).rejects.toThrow();
    const ok = (await svc.getProduct(pid(2), GUEST)) as Row;
    for (const f of INTERNAL) expect(ok).not.toHaveProperty(f);
  });

  it('comparePrices excludes frozen + paused + expired-trial vendors', async () => {
    const { svc } = makeService();
    const rows = (await svc.comparePrices('منتج')) as Row[];
    expect(rows.map((r) => r.vendorId)).toEqual([NORMAL_V, PHARM_NORMAL_V]);
  });

  it('searchDrugs excludes frozen + paused + expired-trial pharmacies, keeps live', async () => {
    const { svc } = makeService();
    const rows = (await svc.searchDrugs('منتج')) as Row[];
    expect(rows.map((r) => r.vendorId)).toEqual([PHARM_NORMAL_V]);
  });

  it('price zero/negative/tiny/NaN rejected on create; no row saved', async () => {
    const { svc, saved } = makeService();
    for (const price of [0, -1, -0.5, 0.001, NaN]) {
      await expect(
        svc.createProduct(NORMAL_V, 'owner-normal', {
          nameAr: 'منتج',
          categoryId: 'cat-1',
          price,
          stock: 1,
        }),
      ).rejects.toThrow(/أكبر من صفر/);
    }
    expect(saved).toHaveLength(0);
  });

  it('missing image auto-assigned default on create; owner https kept', async () => {
    const { svc } = makeService();
    const a = (await svc.createProduct(NORMAL_V, 'owner-normal', {
      nameAr: 'منتج بلا صورة',
      categoryId: 'cat-1',
      price: 10,
      stock: 1,
    })) as Row;
    expect(typeof a.imageUrl === 'string' ? a.imageUrl : '').toContain(
      'data:image/svg+xml',
    );
    const b = (await svc.createProduct(NORMAL_V, 'owner-normal', {
      nameAr: 'منتج بصورة',
      categoryId: 'cat-1',
      price: 10,
      stock: 1,
      imageUrl: 'https://example.com/own.jpg',
    })) as Row;
    expect(b.imageUrl).toBe('https://example.com/own.jpg');
  });

  it('pagination bounds capped consistently (limit>max, page math)', async () => {
    const { svc, findCalls } = makeService();
    await svc.listVendorProducts(NORMAL_V, GUEST, { limit: '99999' });
    expect(findCalls.at(-1)?.take).toBe(500);
    await svc.listVendorProducts(NORMAL_V, GUEST, { limit: '2', page: '3' });
    expect(findCalls.at(-1)).toMatchObject({ take: 2, skip: 4 });
    await svc.listVendorProducts(NORMAL_V, GUEST, { limit: '2', offset: '5' });
    expect(findCalls.at(-1)).toMatchObject({ take: 2, skip: 5 });
  });

  it('invalid pagination rejected consistently on every public catalog read', async () => {
    const { svc } = makeService();
    for (const bad of [
      { limit: '0' },
      { limit: '-1' },
      { limit: 'abc' },
      { offset: '-5' },
      { page: '0' },
    ]) {
      await expect(svc.listProducts(undefined, GUEST, bad)).rejects.toThrow(
        /الترقيم/,
      );
      await expect(
        svc.listVendorProducts(NORMAL_V, GUEST, bad),
      ).rejects.toThrow(/الترقيم/);
      await expect(svc.comparePrices('منتج', bad)).rejects.toThrow(/الترقيم/);
      await expect(svc.searchDrugs('منتج', bad)).rejects.toThrow(/الترقيم/);
    }
  });
});
