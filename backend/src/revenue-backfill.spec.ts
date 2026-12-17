// R65 reconciliation — unit tests for the one-time revenue-model backfill
// (backfillRevenueModels in seed.ts). The backfill runs at boot: vendors
// that were de facto accruing commission (stored % > 0 on a buy-online
// section) become 'both'; everything else stays 'subscription'. It must
// run ONCE ever — a later owner decision to set a vendor back to
// 'subscription' is never re-flipped by a reboot. Tested here with a
// fake DataSource (the SQL predicate is asserted by construction; the
// end-to-end behaviour is covered by the jest e2e spec).
import { backfillRevenueModels, REVENUE_MODEL_BACKFILL_KEY } from './seed';
import { ORDER_CATEGORY_SLUGS } from './commission';
import type { DataSource } from 'typeorm';

interface GuardRow {
  key: string;
  value: { flipped: number; doneAt?: string };
}

interface CategoryRow {
  id: string;
  slug: string;
}

interface VendorRow {
  id: string;
  revenueModel: string;
  commissionPercent: number;
}

interface MockQb {
  where: jest.Mock<MockQb, [string, Record<string, unknown>?]>;
  andWhere: jest.Mock<MockQb, [string, Record<string, unknown>?]>;
  getMany: jest.Mock<Promise<VendorRow[]>, []>;
}

interface MockRepos {
  AppConfig: {
    findOne: jest.Mock<Promise<GuardRow | null>, [unknown?]>;
    create: jest.Mock<GuardRow, [GuardRow]>;
    save: jest.Mock<Promise<GuardRow>, [GuardRow]>;
  };
  Category: {
    find: jest.Mock<Promise<CategoryRow[]>, [{ where: { slug: unknown } }]>;
  };
  Vendor: {
    createQueryBuilder: jest.Mock<MockQb, [string?]>;
    save: jest.Mock<Promise<VendorRow>, [VendorRow]>;
  };
}

function makeDs(opts: {
  guardExists: boolean;
  orderCats: CategoryRow[];
  vendors: VendorRow[];
}): {
  ds: DataSource;
  repos: MockRepos;
  qb: MockQb;
  savedVendors: VendorRow[];
  guard: GuardRow | null;
} {
  let savedGuard: GuardRow | null = opts.guardExists
    ? { key: REVENUE_MODEL_BACKFILL_KEY, value: { flipped: 1 } }
    : null;
  const savedVendors: VendorRow[] = [];
  const qb: MockQb = {
    where: jest.fn<MockQb, [string, Record<string, unknown>?]>(() => qb),
    andWhere: jest.fn<MockQb, [string, Record<string, unknown>?]>(() => qb),
    getMany: jest.fn(() => Promise.resolve(opts.vendors)),
  };
  const repos: MockRepos = {
    AppConfig: {
      findOne: jest.fn(() => Promise.resolve(savedGuard)),
      create: jest.fn((x: GuardRow) => ({ ...x })),
      save: jest.fn((x: GuardRow) => {
        savedGuard = x;
        return Promise.resolve(x);
      }),
    },
    Category: {
      find: jest.fn<Promise<CategoryRow[]>, [{ where: { slug: unknown } }]>(
        () => Promise.resolve(opts.orderCats),
      ),
    },
    Vendor: {
      createQueryBuilder: jest.fn(() => qb),
      save: jest.fn((v: VendorRow) => {
        savedVendors.push(v);
        return Promise.resolve(v);
      }),
    },
  };
  const ds = {
    getRepository: jest.fn(
      (e: { name: string }) => repos[e.name as keyof MockRepos],
    ),
  } as unknown as DataSource;
  return {
    ds,
    repos,
    qb,
    savedVendors,
    get guard() {
      return savedGuard;
    },
  };
}

const orderCats = [
  { id: 'cat-rest', slug: 'restaurants' },
  { id: 'cat-pharm', slug: 'pharmacies' },
];

describe('backfillRevenueModels', () => {
  it('flips the query rows to both and writes the guard', async () => {
    const v1: VendorRow = {
      id: 'v1',
      revenueModel: 'subscription',
      commissionPercent: 10,
    };
    const v2: VendorRow = {
      id: 'v2',
      revenueModel: 'subscription',
      commissionPercent: 12.5,
    };
    const f = makeDs({ guardExists: false, orderCats, vendors: [v1, v2] });
    const r = await backfillRevenueModels(f.ds);
    expect(r).toEqual({ backfilled: true, flipped: 2 });
    expect(v1.revenueModel).toBe('both');
    expect(v2.revenueModel).toBe('both');
    expect(f.savedVendors).toEqual([v1, v2]);
    // NOTE: read f.guard AFTER the call — destructuring the getter
    // snapshots its value (null) before the backfill writes it.
    expect(f.guard?.key).toBe(REVENUE_MODEL_BACKFILL_KEY);
    expect(f.guard?.value.flipped).toBe(2);
    // The predicate is the contract: subscription model + stored % > 0
    // + one of the six order sections (the real SQL runs at boot).
    expect(f.qb.where).toHaveBeenCalledWith('v.revenueModel = :m', {
      m: 'subscription',
    });
    expect(f.qb.andWhere).toHaveBeenCalledWith('v.commissionPercent > 0');
    expect(f.qb.andWhere).toHaveBeenCalledWith('v.categoryId IN (:...ids)', {
      ids: ['cat-rest', 'cat-pharm'],
    });
  });

  it('second run is a no-op (guard) and never re-flips an owner decision', async () => {
    const v1: VendorRow = {
      id: 'v1',
      revenueModel: 'subscription',
      commissionPercent: 10,
    };
    const f = makeDs({ guardExists: false, orderCats, vendors: [v1] });
    await backfillRevenueModels(f.ds);
    expect(v1.revenueModel).toBe('both');
    // The owner sets the vendor back to subscription-only.
    v1.revenueModel = 'subscription';
    const r2 = await backfillRevenueModels(f.ds);
    expect(r2).toEqual({
      backfilled: false,
      reason: 'already done',
      flipped: 0,
    });
    expect(v1.revenueModel).toBe('subscription');
    expect(f.repos.Vendor.save).toHaveBeenCalledTimes(1);
  });

  it('already-guarded at first call does nothing', async () => {
    const v1: VendorRow = {
      id: 'v1',
      revenueModel: 'subscription',
      commissionPercent: 10,
    };
    const f = makeDs({ guardExists: true, orderCats, vendors: [v1] });
    const r = await backfillRevenueModels(f.ds);
    expect(r).toEqual({
      backfilled: false,
      reason: 'already done',
      flipped: 0,
    });
    expect(v1.revenueModel).toBe('subscription');
    expect(f.repos.Vendor.save).not.toHaveBeenCalled();
  });

  it('no order categories still writes the guard (flipped 0)', async () => {
    const f = makeDs({ guardExists: false, orderCats: [], vendors: [] });
    const r = await backfillRevenueModels(f.ds);
    expect(r).toEqual({ backfilled: true, flipped: 0 });
    expect(f.guard?.value.flipped).toBe(0);
    expect(f.repos.Vendor.createQueryBuilder).not.toHaveBeenCalled();
  });

  it('looks up exactly the six order sections', async () => {
    const f = makeDs({ guardExists: false, orderCats, vendors: [] });
    await backfillRevenueModels(f.ds);
    const arg = f.repos.Category.find.mock.calls[0][0];
    expect(arg.where.slug).toBeDefined();
    expect(ORDER_CATEGORY_SLUGS).toEqual([
      'restaurants',
      'fashion',
      'mobiles',
      'pharmacies',
      'supermarkets',
      'shops',
    ]);
  });
});
