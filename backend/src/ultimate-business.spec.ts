// Ultimate business/commercial audit regressions (2026-12-12):
// ads phantom revenue, ad bump/review gates, cancelled-subscription
// terminal state, admin-report filters, employee-commission paid
// periods, vendor onboarding blank name. Mocked repos — no DB.
import { OpsService } from './ops/ops.module';
import { PeopleService } from './people/people.module';
import { AdminService } from './admin/admin.module';
import { CatalogService } from './catalog/catalog.module';
import type { AuthedUser } from './common';

const asUser = (u: { id: string; role?: string }) => u as AuthedUser;
type PeoplePriv = {
  recordSubscriptionPaymentLocked: (
    id: string,
    admin: AuthedUser,
    dto: { method: string },
  ) => Promise<unknown>;
  submitSubscriptionReceiptLocked: (
    user: AuthedUser,
    vendorId: string,
    dto: { method: string; amount: number; receiptNumber: string },
  ) => Promise<unknown>;
};
type AdminPriv = {
  reportFilterContext: (opts: {
    vendorId?: string;
    ownerId?: string;
    from?: string;
    to?: string;
  }) => Promise<{
    vendorFilterActive: boolean;
    allowedVendorIds: Set<string>;
    matchVendor: (id: string) => boolean;
  }>;
};

const UUID = '11111111-1111-4111-8111-111111111111';
const UUID2 = '22222222-2222-4222-8222-222222222222';
const mk = <T>(Cls: new (...args: never[]) => T): T =>
  Object.create(Cls.prototype as object) as T;

describe('ads: free listing cannot invent paid revenue', () => {
  it('stores paidAmount/receipt as null for a free estate ad', async () => {
    const svc = mk(OpsService);
    let saved:
      | {
          paidAmount: unknown;
          paidAt: unknown;
          receiptNumber: unknown;
          paymentStatus: string;
          [key: string]: unknown;
        }
      | undefined;
    Object.assign(svc, {
      users: {
        findOne: () =>
          Promise.resolve({ id: UUID, canAds: true, fullName: 'x' }),
      },
      vendors: {
        findOne: () =>
          Promise.resolve({
            id: UUID2,
            nameAr: 'نشاط عقاري',
            ownerId: UUID,
            categoryId: UUID,
            status: 'approved',
          }),
        find: () =>
          Promise.resolve([
            {
              id: UUID2,
              nameAr: 'نشاط عقاري',
              ownerId: UUID,
              categoryId: UUID,
              status: 'approved',
            },
          ]),
      },
      categories: {
        findOne: ({ where }: { where: { slug?: string; id?: string } }) =>
          Promise.resolve(
            where.slug === 'real-estate' || where.id === UUID
              ? { id: UUID, slug: 'real-estate', isActive: true }
              : null,
          ),
        find: ({ where }: { where?: unknown }) =>
          Promise.resolve(
            Array.isArray(where)
              ? []
              : [{ id: UUID, slug: 'real-estate', isActive: true }],
          ),
      },
      team: { findOne: () => Promise.resolve(null) },
      config: { findOne: () => Promise.resolve(null) },
      people: { assertFirstSubscriptionPaid: () => Promise.resolve(undefined) },
      vendorOrAdmin: () => Promise.resolve(undefined),
      notifyAdmins: () => Promise.resolve(undefined),
      ads: {
        find: () => Promise.resolve([]),
        findOne: () => Promise.resolve(null),
        create: <T>(x: T) => x,
        save: (x: NonNullable<typeof saved>) => {
          saved = x;
          return Promise.resolve({ ...x, id: UUID });
        },
      },
      adPayments: {
        create: <T>(x: T) => x,
        save: <T>(x: T) => Promise.resolve(x),
      },
    });
    await svc.createAd(asUser({ id: UUID, role: 'vendor' }), {
      vendorId: UUID2,
      package: 'monthly',
      titleAr: 'شقة',
      price: 0,
      paidAmount: 9999,
      receiptNumber: 'FAKE1',
      paymentMethod: 'instapay',
      kind: 'listing',
      itemPrice: 500000,
      adType: 'شقة للبيع',
    });
    expect(saved?.paidAmount).toBeNull();
    expect(saved?.paidAt).toBeNull();
    expect(saved?.receiptNumber).toBeNull();
    expect(saved?.paymentStatus).toBe('unpaid');
  });
});

describe('ads: bump + review gates', () => {
  it('bump rejects a pending ad and atomically increments an approved one', async () => {
    const svc = mk(OpsService);
    let row = {
      id: UUID,
      status: 'pending',
      impressions: 5,
      clicks: 0,
      price: 0,
      kind: 'listing',
      vendorId: null,
      startsAt: new Date(Date.now() - 86400000),
      endsAt: new Date(Date.now() + 86400000),
    };
    Object.assign(svc, {
      categories: {
        find: () =>
          Promise.resolve([{ id: UUID2, slug: 'classifieds', isActive: true }]),
      },
      vendors: { findOne: () => Promise.resolve(null) },
      users: { findOne: () => Promise.resolve(null) },
      ads: {
        findOne: () => Promise.resolve(row),
        increment: (
          _w: unknown,
          field: 'impressions' | 'clicks',
          n: number,
        ) => {
          row[field] += n;
          return Promise.resolve();
        },
      },
    });
    await expect(svc.bumpAd(UUID, 'impressions')).rejects.toThrow();
    expect(row.impressions).toBe(5);
    row = { ...row, status: 'approved' };
    await expect(svc.bumpAd(UUID, 'impressions')).resolves.toEqual({
      id: UUID,
      impressions: 6,
    });
  });
  it('review rejects an arbitrary status string', async () => {
    const svc = mk(OpsService);
    Object.assign(svc, {
      ads: { findOne: () => Promise.resolve({ id: UUID }) },
    });
    await expect(
      svc.reviewAd(
        UUID,
        asUser({ id: UUID }),
        'garbage' as Parameters<OpsService['reviewAd']>[2],
      ),
    ).rejects.toThrow();
  });
});

describe('employee commission mark-paid', () => {
  const setup = (prior: Array<{ fromDate: string; toDate: string }>) => {
    const svc = mk(OpsService);
    Object.assign(svc, {
      assertOwner: () => Promise.resolve(undefined),
      requireActiveEmployee: () => Promise.resolve({ id: UUID }),
      requireEmployeeAnyStatus: () =>
        Promise.resolve({ id: UUID, userId: UUID }),
      ds: {
        getRepository: () => ({
          findOne: () =>
            Promise.resolve({ id: UUID2, role: 'admin', email: 'o@x.test' }),
        }),
        query: () => Promise.resolve([]),
      },
      empCommPayments: {
        find: () => Promise.resolve(prior),
        create: <T>(x: T) => x,
        save: <T>(x: T) => Promise.resolve(x),
      },
      employeeDisplayName: () => Promise.resolve('emp'),
      log: () => Promise.resolve(undefined),
    });
    return svc;
  };
  it('rejects an impossible calendar date', async () => {
    await expect(
      setup([]).markEmployeeCommissionPaid(
        UUID,
        '2026-02-30',
        '2026-03-01',
        asUser({ id: UUID2 }),
      ),
    ).rejects.toThrow();
  });
  it('rejects an overlapping paid period', async () => {
    const svc = setup([{ fromDate: '2026-01-01', toDate: '2026-01-31' }]);
    await expect(
      svc.markEmployeeCommissionPaid(
        UUID,
        '2026-01-15',
        '2026-02-15',
        asUser({ id: UUID2 }),
      ),
    ).rejects.toThrow();
  });
  it('accepts a disjoint period', async () => {
    const svc = setup([{ fromDate: '2026-01-01', toDate: '2026-01-31' }]);
    await expect(
      svc.markEmployeeCommissionPaid(
        UUID,
        '2026-02-01',
        '2026-02-28',
        asUser({ id: UUID2 }),
      ),
    ).resolves.toMatchObject({ fromDate: '2026-02-01' });
  });
});

describe('cancelled subscription is terminal', () => {
  it('record-payment 409s instead of reviving it', async () => {
    const svc = mk(PeopleService) as unknown as PeoplePriv;
    Object.assign(svc, {
      assertOwner: () => Promise.resolve(undefined),
      subs: {
        findOne: () =>
          Promise.resolve({
            id: UUID,
            vendorId: UUID2,
            planId: UUID,
            status: 'cancelled',
          }),
      },
    });
    await expect(
      svc.recordSubscriptionPaymentLocked(UUID, asUser({ id: UUID2 }), {
        method: 'cash',
      }),
    ).rejects.toThrow();
  });
  it('submit-receipt 409s for a cancelled subscription', async () => {
    const svc = mk(PeopleService) as unknown as PeoplePriv;
    Object.assign(svc, {
      vendors: {
        findOne: () =>
          Promise.resolve({ id: UUID2, ownerId: UUID, pendingTerms: null }),
      },
      vendorSubscription: () =>
        Promise.resolve({
          id: UUID,
          status: 'cancelled',
          amountMonthly: 100,
        }),
    });
    await expect(
      svc.submitSubscriptionReceiptLocked(
        asUser({ id: UUID, role: 'vendor' }),
        UUID2,
        {
          method: 'cash',
          amount: 100,
          receiptNumber: 'R1',
        },
      ),
    ).rejects.toThrow();
  });
  it('suspend does not overwrite cancelled back to suspended', async () => {
    const svc = mk(PeopleService);
    const sub = { id: UUID, status: 'cancelled' };
    let subSaved = false;
    Object.assign(svc, {
      vendors: {
        findOne: () =>
          Promise.resolve({
            id: UUID2,
            ownerId: UUID,
            nameAr: 'نشاط',
            status: 'approved',
          }),
        save: <T>(x: T) => Promise.resolve(x),
      },
      vendorSubscription: () => Promise.resolve(sub),
      subs: {
        save: () => {
          subSaved = true;
          return Promise.resolve();
        },
      },
      audit: {
        create: <T>(x: T) => x,
        save: <T>(x: T) => Promise.resolve(x),
      },
      notify: () => Promise.resolve(undefined),
      notifyTeamPaymentsView: () => Promise.resolve(undefined),
      notifyAdmins: () => Promise.resolve(undefined),
    });
    await svc.suspendVendorInternal(UUID2, 'manual', UUID);
    expect(sub.status).toBe('cancelled');
    expect(subSaved).toBe(false);
  });
});

describe('admin reports filters', () => {
  const setup = () => {
    const svc = mk(AdminService) as unknown as AdminPriv;
    Object.assign(svc, {
      categories: { find: () => Promise.resolve([]) },
      ds: {
        getRepository: () => ({
          find: () =>
            Promise.resolve([
              { id: 'v1', ownerId: 'o1', categoryId: 'c1' },
              { id: 'v2', ownerId: 'o2', categoryId: 'c1' },
            ]),
        }),
      },
      users: { find: () => Promise.resolve([]) },
      globalCommissionPercent: () => Promise.resolve(10),
      resolveCategoryId: () => null,
    });
    return svc;
  };
  it('unknown vendorId matches nothing, not everybody', async () => {
    const ctx = await setup().reportFilterContext({ vendorId: 'nope' });
    expect(ctx.vendorFilterActive).toBe(true);
    expect(ctx.allowedVendorIds.size).toBe(0);
    expect(ctx.matchVendor('v1')).toBe(false);
  });
  it('vendorId + ownerId intersect', async () => {
    const ctx = await setup().reportFilterContext({
      vendorId: 'v1',
      ownerId: 'o2',
    });
    expect(ctx.allowedVendorIds.size).toBe(0);
    const ctx2 = await setup().reportFilterContext({
      vendorId: 'v1',
      ownerId: 'o1',
    });
    expect([...ctx2.allowedVendorIds]).toEqual(['v1']);
  });
  it('invalid report date is a 400, not a SQL cast 500', async () => {
    await expect(
      setup().reportFilterContext({ from: '2026-02-30' }),
    ).rejects.toThrow();
    await expect(
      setup().reportFilterContext({ from: '2026-03-01', to: '2026-02-01' }),
    ).rejects.toThrow();
  });
});

describe('vendor onboarding name', () => {
  it('whitespace-only business name is rejected on both create paths', async () => {
    const svc = mk(CatalogService);
    await expect(
      svc.createVendor(UUID, {
        nameAr: '   ',
        categoryId: UUID2,
      } as Parameters<CatalogService['createVendor']>[1]),
    ).rejects.toThrow();
    await expect(
      svc.createVendorByOwner(asUser({ id: UUID }), {
        nameAr: '  ',
        categoryId: UUID2,
        ownerId: UUID,
      } as Parameters<CatalogService['createVendorByOwner']>[1]),
    ).rejects.toThrow();
  });
});
