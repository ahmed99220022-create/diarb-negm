// Dynamic synthetic proof (2026-12-23): comparePrices is a public
// read, so a frozen / activation-paused vendor must not headline
// there — the same liveness predicate listProducts applies to
// guests. Fake QueryBuilder interprets exactly the vendor-liveness
// clauses the service emits, like the DB would; every fixture row
// satisfies the other clauses (approved, available, in stock,
// active non-directory category, matching name).
import { CatalogService } from './catalog/catalog.module';

type Row = Record<string, unknown>;
type ProductRow = Row & { vendor: Row; price: number };
const vid = (n: number) =>
  `11111111-1111-4111-8111-${String(n).padStart(12, '0')}`;
const pid = (n: number) =>
  `22222222-2222-4222-8222-${String(n).padStart(12, '0')}`;

function makeService() {
  const today = new Date().toISOString().slice(0, 10);
  const vendors: Row[] = [
    // 1: live (active, not frozen) — must appear
    {
      id: vid(1),
      nameAr: 'شغال',
      nameEn: null,
      status: 'approved',
      categoryId: 'cat-1',
      activityFrozen: false,
      activationState: 'active',
      trialEndsAt: null,
    },
    // 2: frozen — must NOT appear (cheapest, would headline)
    {
      id: vid(2),
      nameAr: 'مجمد',
      nameEn: null,
      status: 'approved',
      categoryId: 'cat-1',
      activityFrozen: true,
      activationState: 'active',
      trialEndsAt: null,
    },
    // 3: activation paused (non-active, non-trial) — must NOT appear
    {
      id: vid(3),
      nameAr: 'موقوف التفعيل',
      nameEn: null,
      status: 'approved',
      categoryId: 'cat-1',
      activityFrozen: false,
      activationState: 'paused_terms',
      trialEndsAt: null,
    },
    // 4: trial expired yesterday — must NOT appear
    {
      id: vid(4),
      nameAr: 'تجريبي منتهي',
      nameEn: null,
      status: 'approved',
      categoryId: 'cat-1',
      activityFrozen: false,
      activationState: 'trial',
      trialEndsAt: '2000-01-01',
    },
    // 5: trial still running — must appear
    {
      id: vid(5),
      nameAr: 'تجريبي شغال',
      nameEn: null,
      status: 'approved',
      categoryId: 'cat-1',
      activityFrozen: false,
      activationState: 'trial',
      trialEndsAt: '2999-01-01',
    },
    // 6: legacy NULL activationState, not frozen — must appear
    {
      id: vid(6),
      nameAr: 'قديم',
      nameEn: null,
      status: 'approved',
      categoryId: 'cat-1',
      activityFrozen: null,
      activationState: null,
      trialEndsAt: null,
    },
    // 7: frozen AND trial-running — frozen wins, must NOT appear
    {
      id: vid(7),
      nameAr: 'مجمد تجريبي',
      nameEn: null,
      status: 'approved',
      categoryId: 'cat-1',
      activityFrozen: true,
      activationState: 'trial',
      trialEndsAt: '2999-01-01',
    },
  ];
  void today;
  const products: ProductRow[] = vendors.map((v, i) => ({
    id: pid(i + 1),
    vendorId: v.id,
    nameAr: 'منتج مشترك للمقارنة',
    nameEn: null,
    description: 'وصف',
    descriptionEn: null,
    descriptionAr: null,
    price: 10 + i, // frozen vendor (i=1) is near-cheapest
    isAvailable: true,
    quantityType: 'limited',
    stock: 5,
    vendor: v,
  }));
  const clauses: string[] = [];
  const productsRepo = {
    createQueryBuilder: () => {
      let takeN = 100;
      let skipN = 0;
      interface Qb {
        leftJoinAndSelect: () => Qb;
        orderBy: () => Qb;
        addOrderBy: () => Qb;
        where: (c: string) => Qb;
        andWhere: (c: string) => Qb;
        take: (n: number) => Qb;
        skip: (n: number) => Qb;
        getMany: () => Promise<ProductRow[]>;
      }
      const self = {} as Qb;
      const chain = () => self;
      self.leftJoinAndSelect = chain;
      self.orderBy = chain;
      self.addOrderBy = chain;
      self.where = (c: string) => {
        clauses.push(c);
        return self;
      };
      self.andWhere = self.where;
      self.take = (n: number) => {
        takeN = n;
        return self;
      };
      self.skip = (n: number) => {
        skipN = n;
        return self;
      };
      self.getMany = () => {
        const all = clauses.join('\n');
        let rows = [...products];
        if (all.includes('v.status'))
          rows = rows.filter((r) => r.vendor.status === 'approved');
        // Apply ONLY the liveness predicates actually emitted.
        if (all.includes('activityFrozen'))
          rows = rows.filter((r) => !r.vendor.activityFrozen);
        if (all.includes('activationState'))
          rows = rows.filter((r) => {
            const s = r.vendor.activationState;
            if (s == null || s === 'active') return true;
            if (s === 'trial')
              return (
                typeof r.vendor.trialEndsAt === 'string' &&
                r.vendor.trialEndsAt >= new Date().toISOString().slice(0, 10)
              );
            return false;
          });
        rows.sort((a, b) => a.price - b.price);
        return Promise.resolve(rows.slice(skipN, skipN + takeN));
      };
      return self;
    },
  };
  const dummy: Row = {};
  const args: unknown[] = Array.from({ length: 15 }, () => dummy);
  args[3] = productsRepo; // products repository (constructor order)
  const svc = new (
    CatalogService as unknown as new (...a: unknown[]) => CatalogService
  )(...args);
  return { svc, clauses };
}

describe('comparePrices frozen/non-activated vendor guard (dynamic)', () => {
  it('excludes frozen, paused and expired-trial vendors; keeps live ones', async () => {
    const { svc } = makeService();
    const out = await svc.comparePrices('منتج مشترك');
    const vendorIds = out.map((r) => r.vendorId).sort();
    expect(vendorIds).toEqual([vid(1), vid(5), vid(6)].sort());
  });

  it('emits the listProducts liveness predicate verbatim in SQL', async () => {
    const { svc, clauses } = makeService();
    await svc.comparePrices('منتج مشترك');
    const all = clauses.join('\n');
    expect(all).toContain('COALESCE(v."activityFrozen", false) = false');
    expect(all).toContain('v."activationState" IS NULL');
    expect(all).toContain('v."activationState" = \'active\'');
    expect(all).toContain('v."activationState" = \'trial\'');
    expect(all).toContain('v."trialEndsAt" >= CURRENT_DATE');
  });
});
