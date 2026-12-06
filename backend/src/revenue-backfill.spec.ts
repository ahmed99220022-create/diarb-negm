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

function makeDs(opts: { guardExists: boolean; orderCats: any[]; vendors: any[] }) {
  let savedGuard: any = opts.guardExists
    ? { key: REVENUE_MODEL_BACKFILL_KEY, value: { flipped: 1 } }
    : null;
  const savedVendors: any[] = [];
  const qb = {
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    getMany: jest.fn().mockResolvedValue(opts.vendors),
  };
  const repos: Record<string, any> = {
    AppConfig: {
      findOne: jest.fn().mockImplementation(async () => savedGuard),
      create: jest.fn().mockImplementation((x: any) => ({ ...x })),
      save: jest.fn().mockImplementation(async (x: any) => { savedGuard = x; return x; }),
    },
    Category: { find: jest.fn().mockResolvedValue(opts.orderCats) },
    Vendor: {
      createQueryBuilder: jest.fn().mockReturnValue(qb),
      save: jest.fn().mockImplementation(async (v: any) => { savedVendors.push(v); return v; }),
    },
  };
  const ds = { getRepository: jest.fn((e: any) => repos[e.name]) } as any;
  return { ds, repos, qb, savedVendors, get guard() { return savedGuard; } };
}

const orderCats = [
  { id: 'cat-rest', slug: 'restaurants' },
  { id: 'cat-pharm', slug: 'pharmacies' },
];

describe('backfillRevenueModels', () => {
  it('flips the query rows to both and writes the guard', async () => {
    const v1: any = { id: 'v1', revenueModel: 'subscription', commissionPercent: 10 };
    const v2: any = { id: 'v2', revenueModel: 'subscription', commissionPercent: 12.5 };
    const f = makeDs({ guardExists: false, orderCats, vendors: [v1, v2] });
    const r = await backfillRevenueModels(f.ds);
    expect(r).toEqual({ backfilled: true, flipped: 2 });
    expect(v1.revenueModel).toBe('both');
    expect(v2.revenueModel).toBe('both');
    expect(f.savedVendors).toEqual([v1, v2]);
    // NOTE: read f.guard AFTER the call — destructuring the getter
    // snapshots its value (null) before the backfill writes it.
    expect(f.guard.key).toBe(REVENUE_MODEL_BACKFILL_KEY);
    expect(f.guard.value.flipped).toBe(2);
    // The predicate is the contract: subscription model + stored % > 0
    // + one of the six order sections (the real SQL runs at boot).
    expect(f.qb.where).toHaveBeenCalledWith('v.revenueModel = :m', { m: 'subscription' });
    expect(f.qb.andWhere).toHaveBeenCalledWith('v.commissionPercent > 0');
    expect(f.qb.andWhere).toHaveBeenCalledWith('v.categoryId IN (:...ids)', { ids: ['cat-rest', 'cat-pharm'] });
  });

  it('second run is a no-op (guard) and never re-flips an owner decision', async () => {
    const v1: any = { id: 'v1', revenueModel: 'subscription', commissionPercent: 10 };
    const f = makeDs({ guardExists: false, orderCats, vendors: [v1] });
    await backfillRevenueModels(f.ds);
    expect(v1.revenueModel).toBe('both');
    // The owner sets the vendor back to subscription-only.
    v1.revenueModel = 'subscription';
    const r2 = await backfillRevenueModels(f.ds);
    expect(r2).toEqual({ backfilled: false, reason: 'already done', flipped: 0 });
    expect(v1.revenueModel).toBe('subscription');
    expect(f.repos.Vendor.save).toHaveBeenCalledTimes(1);
  });

  it('already-guarded at first call does nothing', async () => {
    const v1: any = { id: 'v1', revenueModel: 'subscription', commissionPercent: 10 };
    const f = makeDs({ guardExists: true, orderCats, vendors: [v1] });
    const r = await backfillRevenueModels(f.ds);
    expect(r).toEqual({ backfilled: false, reason: 'already done', flipped: 0 });
    expect(v1.revenueModel).toBe('subscription');
    expect(f.repos.Vendor.save).not.toHaveBeenCalled();
  });

  it('no order categories still writes the guard (flipped 0)', async () => {
    const f = makeDs({ guardExists: false, orderCats: [], vendors: [] });
    const r = await backfillRevenueModels(f.ds);
    expect(r).toEqual({ backfilled: true, flipped: 0 });
    expect(f.guard.value.flipped).toBe(0);
    expect(f.repos.Vendor.createQueryBuilder).not.toHaveBeenCalled();
  });

  it('looks up exactly the six order sections', async () => {
    const f = makeDs({ guardExists: false, orderCats, vendors: [] });
    await backfillRevenueModels(f.ds);
    const arg = f.repos.Category.find.mock.calls[0][0];
    expect(arg.where.slug).toBeDefined();
    expect(ORDER_CATEGORY_SLUGS).toEqual(['restaurants', 'fashion', 'mobiles', 'pharmacies', 'supermarkets', 'shops']);
  });
});
