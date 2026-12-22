/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/prefer-promise-reject-errors -- vm sandboxes extract real frontend JS; its values are dynamic by construction */
// SFB P1 (2026-12-22) — search / favorites / banners adversarial
// proofs. Each test fails on stage7 a35370ee and passes with the
// unified public gate + mirror seq + banner window-in-SQL fix:
//  1) freeze/activation gate missing from comparePrices /
//     searchDrugs / favorites pin+listMine (and listVendorProducts)
//  2) frontend dnBizPublic weaker (missing section passed, no
//     freeze/activation), truncated mirror + categorical zero
//  3) banners listActivePage filtered the campaign window AFTER
//     take:201 (live banner starved), no id tie-breaker, frontend
//     drew expired banners from the mirror
//  4) favorites mirror had no seq: account switch / toggle+refresh
//     / add+remove could show another account's favorites or invert
//     the server; guest merge was unbounded Promise.all, silent fail
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';
import type { AuthedUser } from './common';
import { FavoritesService } from './favorites/favorites.module';
import { BannersService } from './banners/banners.module';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);
const CATALOG = fs.readFileSync(
  path.join(__dirname, 'catalog', 'catalog.module.ts'),
  'utf-8',
);
const TODAY = '2026-12-22';
const tick = () => new Promise<void>((r) => setTimeout(r, 0));

// ---------------------------------------------------------------- gate
describe('SFB P1-1 unified public product/vendor gate', () => {
  let gate: any = null;
  beforeAll(async () => {
    const p = './public-product-visibility';
    gate = await import(p).catch(() => null);
  });
  const vendor = (over: Record<string, unknown> = {}) => ({
    status: 'approved',
    categoryId: 'c1',
    activityFrozen: false,
    activationState: 'active',
    trialEndsAt: null,
    pendingTerms: null,
    ...over,
  });
  const cat = (over: Record<string, unknown> = {}) => ({
    slug: 'restaurants',
    isActive: true,
    ...over,
  });
  const prod = (over: Record<string, unknown> = {}) => ({
    categoryId: 'c1',
    ...over,
  });

  it('gate module exists', () => {
    expect(gate).not.toBeNull();
  });
  it('product matrix: frozen/paused/trial-expired/fee-pause/gov/disabled all hide', () => {
    const vis = (p: any, v: any, vc: any, pc: any) =>
      gate.publicProductVisible(p, v, vc, pc, TODAY);
    expect(vis(prod(), vendor(), cat(), cat())).toBe(true);
    expect(vis(prod(), vendor({ activityFrozen: true }), cat(), cat())).toBe(
      false,
    );
    expect(
      vis(prod(), vendor({ activationState: 'paused_terms' }), cat(), cat()),
    ).toBe(false);
    expect(
      vis(
        prod(),
        vendor({ activationState: 'trial', trialEndsAt: '2026-12-21' }),
        cat(),
        cat(),
      ),
    ).toBe(false);
    expect(
      vis(
        prod(),
        vendor({ activationState: 'trial', trialEndsAt: '2026-12-22' }),
        cat(),
        cat(),
      ),
    ).toBe(true);
    const fee = (over: Record<string, unknown>) => ({
      kind: 'fee_change',
      amountMonthly: 100,
      commissionPercent: 0,
      effectiveDate: '2026-12-20',
      agreedAt: null,
      paidConfirmedAt: null,
      ...over,
    });
    expect(vis(prod(), vendor({ pendingTerms: fee({}) }), cat(), cat())).toBe(
      false,
    );
    expect(
      vis(
        prod(),
        vendor({
          pendingTerms: fee({
            agreedAt: '2026-12-19',
            paidConfirmedAt: '2026-12-19',
          }),
        }),
        cat(),
        cat(),
      ),
    ).toBe(true);
    expect(
      vis(
        prod(),
        vendor({ pendingTerms: fee({ amountMonthly: 0 }) }),
        cat(),
        cat(),
      ),
    ).toBe(true);
    expect(vis(prod(), vendor(), cat({ slug: 'government' }), cat())).toBe(
      false,
    );
    expect(
      vis(prod({ categoryId: 'c2' }), vendor(), cat(), cat({ slug: 'news' })),
    ).toBe(false);
    expect(
      vis(
        prod({ categoryId: 'c2' }),
        vendor(),
        cat(),
        cat({ isActive: false }),
      ),
    ).toBe(false);
    expect(vis(prod({ categoryId: 'c2' }), vendor(), cat(), null)).toBe(false);
    expect(vis(prod(), vendor(), null, cat())).toBe(false);
    expect(vis(prod(), vendor({ status: 'pending' }), cat(), cat())).toBe(
      false,
    );
    // Legacy product without its own section: vendor section governs.
    expect(vis(prod({ categoryId: null }), vendor(), cat(), null)).toBe(true);
  });
  it('vendor matrix: directory sections pin-able, frozen/paused never', () => {
    const vis = (v: any, c: any, opts?: any) =>
      gate.publicVendorVisible(v, c, TODAY, opts);
    expect(vis(vendor(), cat({ slug: 'government' }))).toBe(true);
    expect(vis(vendor({ activityFrozen: true }), cat())).toBe(false);
    expect(vis(vendor({ activationState: 'pending_payment' }), cat())).toBe(
      false,
    );
    // SFB oracle: pending is never public, no opt-in surface.
    expect(vis(vendor({ status: 'pending' }), cat())).toBe(false);
    expect(
      vis(vendor({ status: 'pending', activityFrozen: true }), cat()),
    ).toBe(false);
    expect(vis(vendor(), null)).toBe(false);
  });
  it('SQL mirror carries every gate leg', () => {
    const sql: string = gate.publicProductVisibilitySql();
    for (const frag of [
      "v.status = 'approved'",
      'activityFrozen',
      'activationState',
      'trialEndsAt',
      'pendingTerms',
      'fee_change',
      "'government', 'news'",
      'pc.id::text = p."categoryId"::text',
      // Day boundary is Cairo (JS dayStr), not the DB session TZ.
      "AT TIME ZONE 'Africa/Cairo'",
    ])
      expect(sql).toContain(frag);
    expect(sql).not.toContain('>= CURRENT_DATE');
  });
  it('catalog paths all route through the one gate', () => {
    const slice = (from: string, to: string) => {
      const a = CATALOG.indexOf(from);
      expect(a).toBeGreaterThan(-1);
      const b = CATALOG.indexOf(to, a);
      expect(b).toBeGreaterThan(a);
      return CATALOG.slice(a, b);
    };
    expect(slice('async listVendorProducts(', 'async listProducts(')).toContain(
      'publicProductVisibilitySql()',
    );
    expect(slice('async listProducts(', 'async getProduct(')).toContain(
      'publicProductVisibilitySql()',
    );
    expect(slice('async getProduct(', 'async updateProduct(')).toContain(
      'publicProductVisible(',
    );
    expect(slice('async comparePrices(', 'async searchDrugs(')).toContain(
      'publicProductVisibilitySql()',
    );
    expect(slice('async searchDrugs(', 'cleanTrialText(')).toContain(
      'publicProductVisibilitySql()',
    );
  });
});

// ------------------------------------------------------------ favorites
type Where = Record<string, unknown>;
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
    find: jest.fn(
      ({ where }: { where?: Where | Where[] } = {}): Promise<T[]> => {
        if (Array.isArray(where))
          return Promise.resolve(
            store.filter((r) => where.some((w) => match(r, w))),
          );
        return Promise.resolve(store.filter((r) => match(r, where)));
      },
    ),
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
const V = (n: number) =>
  `${String(n).padStart(8, '0')}-1111-4111-8111-111111111111`;

describe('SFB P1-1 favorites pin/listMine gate', () => {
  function build() {
    const favs = fakeRepo();
    const vendors = fakeRepo([
      {
        id: V(1),
        nameAr: 'مجمّد',
        categoryId: 'c1',
        status: 'approved',
        activityFrozen: true,
        activationState: 'active',
      },
      {
        id: V(2),
        nameAr: 'واقف',
        categoryId: 'c1',
        status: 'approved',
        activityFrozen: false,
        activationState: 'paused_terms',
      },
      {
        id: V(3),
        nameAr: 'حكومي',
        categoryId: 'cgov',
        status: 'approved',
        activityFrozen: false,
        activationState: 'active',
      },
      {
        id: V(4),
        nameAr: 'سليم',
        categoryId: 'c1',
        status: 'approved',
        activityFrozen: false,
        activationState: 'active',
        ownerId: 'owner-4',
      },
      {
        id: V(5),
        nameAr: 'معلق مجمد',
        categoryId: 'c1',
        status: 'pending',
        activityFrozen: true,
        activationState: 'active',
      },
    ]);
    const products = fakeRepo([
      {
        id: V(11),
        nameAr: 'منتج مجمد',
        price: 1,
        stock: 1,
        isAvailable: true,
        vendorId: V(1),
        categoryId: 'c1',
      },
      {
        id: V(12),
        nameAr: 'منتج واقف',
        price: 1,
        stock: 1,
        isAvailable: true,
        vendorId: V(2),
        categoryId: 'c1',
      },
      {
        id: V(13),
        nameAr: 'منتج حكومي',
        price: 1,
        stock: 1,
        isAvailable: true,
        vendorId: V(3),
        categoryId: 'cgov',
      },
      {
        id: V(14),
        nameAr: 'منتج قسم معطل',
        price: 1,
        stock: 1,
        isAvailable: true,
        vendorId: V(4),
        categoryId: 'coff',
      },
      {
        id: V(15),
        nameAr: 'منتج سليم',
        price: 1,
        stock: 1,
        isAvailable: true,
        vendorId: V(4),
        categoryId: 'c1',
      },
    ]);
    const cats = fakeRepo([
      { id: 'c1', slug: 'restaurants', isActive: true },
      { id: 'cgov', slug: 'government', isActive: true },
      { id: 'coff', slug: 'shops', isActive: false },
    ]);
    const svc = new FavoritesService(
      favs as never,
      vendors as never,
      products as never,
      cats as never,
    );
    return { svc, favs };
  }

  it('pin rejects frozen / paused / directory / disabled-section targets', async () => {
    const { svc } = build();
    for (const id of [V(11), V(12), V(13), V(14)])
      await expect(
        svc.pin('cust-1', { targetType: 'product', targetId: id }, CALLER),
      ).rejects.toThrow('المنتج غير موجود');
    for (const id of [V(1), V(2), V(5)])
      await expect(
        svc.pin('cust-1', { targetType: 'vendor', targetId: id }, CALLER),
      ).rejects.toThrow('النشاط غير موجود');
    // Directory vendor itself stays pin-able; healthy product pins.
    await expect(
      svc.pin('cust-1', { targetType: 'vendor', targetId: V(3) }, CALLER),
    ).resolves.toMatchObject({ pinned: true });
    await expect(
      svc.pin('cust-1', { targetType: 'product', targetId: V(15) }, CALLER),
    ).resolves.toMatchObject({ pinned: true });
    // Owner/admin exception.
    await expect(
      svc.pin('admin-1', { targetType: 'product', targetId: V(11) }, ADMIN),
    ).resolves.toMatchObject({ pinned: true });
  });

  it('listMine hides pins that later froze/paused/moved section', async () => {
    const { svc, favs } = build();
    for (const [targetType, targetId] of [
      ['vendor', V(1)],
      ['vendor', V(2)],
      ['vendor', V(4)],
      ['product', V(11)],
      ['product', V(12)],
      ['product', V(13)],
      ['product', V(14)],
      ['product', V(15)],
    ] as const)
      favs.store.push({
        id: `f-${targetId}`,
        userId: 'cust-1',
        targetType,
        targetId,
        createdAt: new Date(),
      });
    const mine = await svc.listMine('cust-1', CALLER);
    expect(mine.vendors.map((v) => v.id)).toEqual([V(4)]);
    expect(mine.products.map((p) => p.id)).toEqual([V(15)]);
    const adminMine = await svc.listMine('cust-1', ADMIN);
    expect(adminMine.vendors).toHaveLength(3);
    expect(adminMine.products).toHaveLength(5);
  });
});

// -------------------------------------------------------------- banners
describe('SFB P1-3 banners window before LIMIT + tie-breaker', () => {
  type BannerRow = Record<string, any>;
  function bannerRepo(rows: BannerRow[]) {
    const byKeys = (keys: string[]) => (a: BannerRow, b: BannerRow) => {
      for (const k of keys) {
        const av = a[k] instanceof Date ? a[k].getTime() : a[k];
        const bv = b[k] instanceof Date ? b[k].getTime() : b[k];
        if (av < bv) return -1;
        if (av > bv) return 1;
      }
      return 0;
    };
    return {
      find: jest.fn(({ where, order, take }: any): Promise<BannerRow[]> => {
        let out = rows.filter(
          (r) =>
            !where || where.active === undefined || r.active === where.active,
        );
        out = [...out].sort(byKeys(Object.keys(order ?? {})));
        return Promise.resolve(out.slice(0, take ?? out.length));
      }),
      createQueryBuilder: jest.fn(() => {
        const clauses: string[] = [];
        const params: Record<string, unknown> = {};
        const orderKeys: string[] = [];
        let takeN = rows.length;
        const qb: any = {
          where: (c: string, p?: any) => (
            clauses.push(c),
            Object.assign(params, p),
            qb
          ),
          andWhere: (c: string, p?: any) => (
            clauses.push(c),
            Object.assign(params, p),
            qb
          ),
          orderBy: (c: string) => (orderKeys.push(c), qb),
          addOrderBy: (c: string) => (orderKeys.push(c), qb),
          take: (n: number) => ((takeN = n), qb),
          limit: (n: number) => ((takeN = n), qb),
          getMany: (): Promise<BannerRow[]> => {
            const now = (params.now as Date) ?? new Date();
            let out = rows.filter((r) => r.active);
            // The fake DB honours the window only if SQL carries it.
            if (clauses.some((c) => c.includes('startsAt')))
              out = out.filter((r) => !r.startsAt || r.startsAt <= now);
            if (clauses.some((c) => c.includes('endsAt')))
              out = out.filter((r) => !r.endsAt || r.endsAt >= now);
            const keys = orderKeys.map((c) =>
              c.includes('sortOrder')
                ? 'sortOrder'
                : c.includes('createdAt')
                  ? 'createdAt'
                  : 'id',
            );
            out = [...out].sort(byKeys(keys));
            return Promise.resolve(out.slice(0, takeN));
          },
        };
        return qb;
      }),
    };
  }
  const mk = (id: string, over: BannerRow = {}): BannerRow => ({
    id,
    title: id,
    titleAr: id,
    text: id,
    textAr: id,
    color: '#000000',
    active: true,
    sortOrder: 0,
    startsAt: null,
    endsAt: null,
    linkUrl: null,
    createdAt: new Date('2026-12-01T00:00:00Z'),
    updatedAt: new Date('2026-12-01T00:00:00Z'),
    ...over,
  });

  it('a live banner behind 201 future banners is not starved', async () => {
    const now = new Date('2026-12-22T10:00:00Z');
    const rows: BannerRow[] = [];
    for (let i = 0; i < 201; i++)
      rows.push(
        mk(`future-${String(i).padStart(3, '0')}`, {
          sortOrder: i,
          startsAt: new Date('2027-01-01T00:00:00Z'),
        }),
      );
    rows.push(mk('live-1', { sortOrder: 500 }));
    rows.push(
      mk('expired-1', {
        sortOrder: 501,
        endsAt: new Date('2026-12-01T00:00:00Z'),
      }),
    );
    const svc = new BannersService(
      bannerRepo(rows) as never,
      {} as never,
      {} as never,
      undefined,
    );
    const page = await svc.listActivePage(now);
    expect(page.items.map((b: any) => b.id)).toEqual(['live-1']);
    expect(page.truncated).toBe(false);
  });

  it('equal sortOrder+createdAt orders by id', async () => {
    const rows = [mk('b-id'), mk('a-id')];
    const svc = new BannersService(
      bannerRepo(rows) as never,
      {} as never,
      {} as never,
      undefined,
    );
    const page = await svc.listActivePage(new Date('2026-12-22T10:00:00Z'));
    expect(page.items.map((b: any) => b.id)).toEqual(['a-id', 'b-id']);
  });
});

// ------------------------------------------------------------- frontend
function htmlSlice(from: string, to: string): string {
  const a = HTML.indexOf(from);
  expect(a).toBeGreaterThan(-1);
  const b = HTML.indexOf(to, a);
  expect(b).toBeGreaterThan(a);
  return HTML.slice(a, b);
}

describe('SFB P1-2 frontend search gate', () => {
  it('dnBizPublic/dnCatOn fail closed: missing section, frozen, activation off', () => {
    const src =
      htmlSlice('var dnBizPublic =', 'var bizRes =') +
      '\nthis.__gate = { dnBizPublic, dnCatOn };';
    const cats: Record<string, any> = {
      food: { id: 'food', enabled: true },
      off: { id: 'off', enabled: false },
    };
    const sandbox: any = {
      catOf: (id: string) => cats[id] ?? null,
      dateISO: () => TODAY,
    };
    vm.createContext(sandbox);
    vm.runInContext(src, sandbox);
    const { dnBizPublic, dnCatOn } = sandbox.__gate;
    const biz = (over: Record<string, unknown> = {}) => ({
      active: true,
      reviewStatus: 'approved',
      cat: 'food',
      ...over,
    });
    expect(dnBizPublic(biz())).toBe(true);
    expect(dnBizPublic(biz({ cat: 'missing' }))).toBe(false);
    expect(dnBizPublic(biz({ cat: 'off' }))).toBe(false);
    expect(dnBizPublic(biz({ activityFrozen: true }))).toBe(false);
    expect(dnBizPublic(biz({ activationPowersOn: false }))).toBe(false);
    expect(dnBizPublic(biz({ activationState: 'paused_terms' }))).toBe(false);
    expect(
      dnBizPublic(biz({ activationState: 'trial', trialEndsAt: '2026-12-21' })),
    ).toBe(false);
    expect(dnCatOn('food')).toBe(true);
    expect(dnCatOn('missing')).toBe(false);
    expect(dnCatOn('off')).toBe(false);
  });

  it('server fallback exists; zero is non-categorical while mirror incomplete; one renderSearchPage', () => {
    expect(HTML).toContain('function dnSearchServerFallback(q)');
    expect(HTML).toContain("/vendors?q='");
    expect(HTML).toContain("/products/compare?nameAr='");
    expect(HTML.split('function renderSearchPage(){').length - 1).toBe(1);
    const search = htmlSlice(
      'function renderSearchPage(){',
      '/* ================= Phase 5',
    );
    expect(search).toContain('dnSearchServerFallback(q)');
    expect(search).toContain('النتائج ممكن تكون ناقصة');
  });

  it('home banners respect the campaign window at render', () => {
    const m = HTML.split('\n').find((l) =>
      l.includes('var activeBanners = S.banners'),
    );
    expect(m).toBeTruthy();
    const now = Date.now();
    const sandbox: any = {
      S: {
        banners: [
          {
            id: 'expired',
            active: true,
            sortOrder: 0,
            endsAt: new Date(now - 1000).toISOString(),
          },
          {
            id: 'future',
            active: true,
            sortOrder: 0,
            startsAt: new Date(now + 86400000).toISOString(),
          },
          { id: 'live', active: true, sortOrder: 0 },
          { id: 'off', active: false, sortOrder: 0 },
        ],
      },
    };
    vm.createContext(sandbox);
    vm.runInContext(m! + '\nthis.__out = activeBanners;', sandbox);
    expect(sandbox.__out.map((b: any) => b.id)).toEqual(['live']);
  });
});

describe('SFB P1-4 favorites mirror seq', () => {
  function favSandbox() {
    const calls = {
      posts: [] as any[],
      deletes: [] as string[],
      toasts: [] as string[],
      maxConcurrent: 0,
    };
    let concurrent = 0;
    const deferred: Array<{
      resolve: (v: any) => void;
      reject: (e: any) => void;
    }> = [];
    const sandbox: any = {
      console,
      setTimeout,
      Promise,
      S: {
        account: { customerId: 'A' },
        currentCustomerId: 'A',
        favVendors: [],
        favProducts: [],
        stockWatch: [],
        favOwnerId: 'A',
      },
      accountActive: () => true,
      saveState: () => undefined,
      render: () => undefined,
      toast: (m: string) => calls.toasts.push(m),
      bizOf: (id: string) => ({ id, name: id }),
      prodOf: (id: string) => ({ id, name: id }),
      apiPost: (url: string, body: any) => {
        calls.posts.push({ url, body });
        concurrent++;
        calls.maxConcurrent = Math.max(calls.maxConcurrent, concurrent);
        return new Promise((resolve, reject) => {
          deferred.push({
            resolve: (v: any) => (concurrent--, resolve(v)),
            reject: (e: any) => (concurrent--, reject(e)),
          });
        });
      },
      apiDelete: (url: string) => {
        calls.deletes.push(url);
        return Promise.resolve({});
      },
      apiGet: () => Promise.resolve({ vendors: [], products: [] }),
    };
    const chainAt = HTML.indexOf('var __favChain');
    const toggleAt = HTML.indexOf('function toggleFavVendor(id){');
    const start = chainAt > -1 && chainAt < toggleAt ? chainAt : toggleAt;
    const toggles = HTML.slice(
      start,
      HTML.indexOf('function favVendorsHTML(){', toggleAt),
    );
    const refresh = htmlSlice(
      'var __favUuidRe',
      '/* ---- F32 DISCOVERY: back-in-stock',
    );
    vm.createContext(sandbox);
    vm.runInContext(
      toggles +
        '\n' +
        refresh +
        '\nthis.__fav = { toggleFavVendor, toggleFavProduct, refreshMyFavorites };',
      sandbox,
    );
    return { sandbox, calls, deferred };
  }
  const uuid = (n: number) =>
    `${String(n).padStart(8, '0')}-1111-4111-8111-111111111111`;

  it('refresh resolving after an account switch never applies the old account', async () => {
    const { sandbox } = favSandbox();
    let resolveGet: (v: any) => void = () => undefined;
    sandbox.apiGet = () =>
      new Promise((r) => {
        resolveGet = r;
      });
    const p = sandbox.__fav.refreshMyFavorites();
    // Switch to account B (logout/login clears the mirror).
    sandbox.S.account.customerId = 'B';
    sandbox.S.currentCustomerId = 'B';
    sandbox.S.favVendors = [];
    sandbox.S.favProducts = [];
    sandbox.S.favOwnerId = null;
    resolveGet({
      vendors: [{ id: uuid(1) }],
      products: [{ id: uuid(2) }],
    });
    await p;
    await tick();
    expect(sandbox.S.favVendors).toEqual([]);
    expect(sandbox.S.favProducts).toEqual([]);
    expect(sandbox.S.favOwnerId).not.toBe('A');
  });

  it('rapid add+remove on one target serializes instead of double-adding', async () => {
    const { sandbox, calls, deferred } = favSandbox();
    const id = uuid(7);
    const p1 = sandbox.__fav.toggleFavVendor(id);
    const p2 = sandbox.__fav.toggleFavVendor(id);
    await tick();
    expect(calls.posts).toHaveLength(1);
    deferred[0].resolve({});
    await tick();
    await tick();
    expect(calls.deletes).toEqual([`/favorites/vendor/${id}`]);
    await Promise.all([p1, p2]);
    expect(sandbox.S.favVendors).toEqual([]);
  });

  it('toggle resolving after an account switch does not pin into the new account', async () => {
    const { sandbox, deferred } = favSandbox();
    const id = uuid(8);
    const p = sandbox.__fav.toggleFavVendor(id);
    await tick();
    sandbox.S.account.customerId = 'B';
    sandbox.S.currentCustomerId = 'B';
    sandbox.S.favVendors = [];
    sandbox.S.favOwnerId = 'B';
    deferred[0].resolve({});
    await p;
    await tick();
    expect(sandbox.S.favVendors).toEqual([]);
  });

  it('guest merge is capped at 500, batched, and failures are reported', async () => {
    const { sandbox, calls, deferred } = favSandbox();
    sandbox.S.favOwnerId = null;
    sandbox.S.favVendors = Array.from({ length: 600 }, (_, i) => uuid(i + 1));
    sandbox.S.favProducts = [];
    sandbox.apiGet = () => Promise.resolve({ vendors: [], products: [] });
    const p = sandbox.__fav.refreshMyFavorites();
    // Drain batches: resolve all but the first post (one failure).
    let first = true;
    for (let guard = 0; guard < 100; guard++) {
      await tick();
      if (!deferred.length) break;
      const batch = deferred.splice(0, deferred.length);
      for (const d of batch) {
        if (first) {
          first = false;
          d.reject(new Error('boom'));
        } else d.resolve({});
      }
    }
    await p;
    expect(calls.posts.length).toBeLessThanOrEqual(500);
    expect(calls.maxConcurrent).toBeLessThanOrEqual(20);
    expect(calls.toasts.length).toBeGreaterThan(0);
    expect(sandbox.S.favVendors.length).toBeLessThanOrEqual(500);
  });
});
