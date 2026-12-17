// Ultimate business/commercial audit regressions (2026-12-12):
// ads phantom revenue, ad bump/review gates, cancelled-subscription
// terminal state, admin-report filters, employee-commission paid
// periods, vendor onboarding blank name. Mocked repos — no DB.
import { OpsService } from './ops/ops.module';
import { PeopleService } from './people/people.module';
import { AdminService } from './admin/admin.module';
import { CatalogService } from './catalog/catalog.module';

const UUID = '11111111-1111-4111-8111-111111111111';
const UUID2 = '22222222-2222-4222-8222-222222222222';
type Row = Record<string, unknown>;
type OpsApi = {
  users: unknown;
  vendors: unknown;
  categories: unknown;
  team: unknown;
  people: unknown;
  ads: unknown;
  adPayments: unknown;
  vendorOrAdmin: () => Promise<undefined>;
  notifyAdmins: () => Promise<undefined>;
  assertOwner: () => Promise<undefined>;
  requireActiveEmployee: () => Promise<{ id: string }>;
  empCommPayments: unknown;
  employeeDisplayName: () => Promise<string>;
  log: () => Promise<undefined>;
  createAd: (...args: unknown[]) => Promise<unknown>;
  bumpAd: (...args: unknown[]) => Promise<unknown>;
  reviewAd: (...args: unknown[]) => Promise<unknown>;
  markEmployeeCommissionPaid: (...args: unknown[]) => Promise<unknown>;
};
type PeopleApi = {
  assertOwner: () => Promise<undefined>;
  subs: unknown;
  vendors: unknown;
  vendorSubscription: () => Promise<Row>;
  audit: unknown;
  notify: () => Promise<undefined>;
  notifyTeamPaymentsView: () => Promise<undefined>;
  notifyAdmins: () => Promise<undefined>;
  recordSubscriptionPaymentLocked: (...args: unknown[]) => Promise<unknown>;
  submitSubscriptionReceiptLocked: (...args: unknown[]) => Promise<unknown>;
  suspendVendorInternal: (...args: unknown[]) => Promise<unknown>;
};
type AdminApi = {
  categories: unknown;
  ds: unknown;
  users: unknown;
  globalCommissionPercent: () => Promise<number>;
  resolveCategoryId: () => null;
  reportFilterContext: (q: unknown) => Promise<{
    vendorFilterActive: boolean;
    allowedVendorIds: Set<string>;
    matchVendor: (id: string) => boolean;
  }>;
};
type CatalogApi = {
  createVendor: (...args: unknown[]) => Promise<unknown>;
  createVendorByOwner: (...args: unknown[]) => Promise<unknown>;
};
const mk = <T>(Cls: { prototype: object }): T =>
  Object.create(Cls.prototype) as T;

describe('ads: free listing cannot invent paid revenue', () => {
  it('stores paidAmount/receipt as null for a free estate ad', async () => {
    const svc = mk<OpsApi>(OpsService);
    let saved: Row | undefined;
    svc.users = {
      findOne: () => Promise.resolve({ id: UUID, canAds: true, fullName: 'x' }),
    };
    svc.vendors = {
      findOne: () =>
        Promise.resolve({
          id: UUID2,
          nameAr: 'نشاط',
          ownerId: UUID,
          categoryId: UUID,
        }),
    };
    svc.categories = {
      findOne: () => Promise.resolve(null),
      find: () => Promise.resolve([]),
    };
    svc.team = { findOne: () => Promise.resolve(null) };
    svc.people = {
      assertFirstSubscriptionPaid: () => Promise.resolve(undefined),
    };
    svc.vendorOrAdmin = () => Promise.resolve(undefined);
    svc.notifyAdmins = () => Promise.resolve(undefined);
    svc.ads = {
      findOne: () => Promise.resolve(null),
      create: (x: Row) => x,
      save: (x: Row) => {
        saved = x;
        return Promise.resolve({ ...x, id: UUID });
      },
    };
    svc.adPayments = {
      create: (x: Row) => x,
      save: (x: Row) => Promise.resolve(x),
    };
    await svc.createAd(
      { id: UUID, role: 'vendor' },
      {
        vendorId: UUID2,
        package: 'monthly',
        titleAr: 'شقة',
        price: 0,
        paidAmount: 9999,
        receiptNumber: 'FAKE1',
        paymentMethod: 'instapay',
        kind: 'campaign',
        adType: 'شقة للبيع',
      },
    );
    expect(saved?.paidAmount).toBeNull();
    expect(saved?.paidAt).toBeNull();
    expect(saved?.receiptNumber).toBeNull();
    expect(saved?.paymentStatus).toBe('unpaid');
  });
});

describe('ads: bump + review gates', () => {
  it('bump rejects a pending ad and atomically increments an approved one', async () => {
    const svc = mk<OpsApi>(OpsService);
    let row = {
      id: UUID,
      status: 'pending',
      impressions: 5,
      clicks: 0,
      startsAt: null as string | null,
      endsAt: null as string | null,
    };
    svc.ads = {
      findOne: () => Promise.resolve(row),
      increment: (_w: unknown, field: string, n: number) => {
        row[field as 'impressions' | 'clicks'] += n;
        return Promise.resolve();
      },
    };
    await expect(svc.bumpAd(UUID, 'impressions')).rejects.toThrow();
    expect(row.impressions).toBe(5);
    row = { ...row, status: 'approved' };
    await expect(svc.bumpAd(UUID, 'impressions')).resolves.toEqual({
      id: UUID,
      impressions: 6,
    });
  });
  it('review rejects an arbitrary status string', async () => {
    const svc = mk<OpsApi>(OpsService);
    svc.ads = { findOne: () => Promise.resolve({ id: UUID }) };
    await expect(svc.reviewAd(UUID, { id: UUID }, 'garbage')).rejects.toThrow();
  });
});

describe('employee commission mark-paid', () => {
  const setup = (prior: Array<{ fromDate: string; toDate: string }>) => {
    const svc = mk<OpsApi>(OpsService);
    svc.assertOwner = () => Promise.resolve(undefined);
    svc.requireActiveEmployee = () => Promise.resolve({ id: UUID });
    svc.empCommPayments = {
      find: () => Promise.resolve(prior),
      create: (x: Row) => x,
      save: (x: Row) => Promise.resolve(x),
    };
    svc.employeeDisplayName = () => Promise.resolve('emp');
    svc.log = () => Promise.resolve(undefined);
    return svc;
  };
  it('rejects an impossible calendar date', async () => {
    await expect(
      setup([]).markEmployeeCommissionPaid(UUID, '2026-02-30', '2026-03-01', {
        id: UUID2,
      }),
    ).rejects.toThrow();
  });
  it('rejects an overlapping paid period', async () => {
    const svc = setup([{ fromDate: '2026-01-01', toDate: '2026-01-31' }]);
    await expect(
      svc.markEmployeeCommissionPaid(UUID, '2026-01-15', '2026-02-15', {
        id: UUID2,
      }),
    ).rejects.toThrow();
  });
  it('accepts a disjoint period', async () => {
    const svc = setup([{ fromDate: '2026-01-01', toDate: '2026-01-31' }]);
    await expect(
      svc.markEmployeeCommissionPaid(UUID, '2026-02-01', '2026-02-28', {
        id: UUID2,
      }),
    ).resolves.toMatchObject({ fromDate: '2026-02-01' });
  });
});

describe('cancelled subscription is terminal', () => {
  it('record-payment 409s instead of reviving it', async () => {
    const svc = mk<PeopleApi>(PeopleService);
    svc.assertOwner = () => Promise.resolve(undefined);
    svc.subs = {
      findOne: () =>
        Promise.resolve({
          id: UUID,
          vendorId: UUID2,
          planId: UUID,
          status: 'cancelled',
        }),
    };
    await expect(
      svc.recordSubscriptionPaymentLocked(
        UUID,
        { id: UUID2 },
        { method: 'cash' },
      ),
    ).rejects.toThrow();
  });
  it('submit-receipt 409s for a cancelled subscription', async () => {
    const svc = mk<PeopleApi>(PeopleService);
    svc.vendors = {
      findOne: () =>
        Promise.resolve({ id: UUID2, ownerId: UUID, pendingTerms: null }),
    };
    svc.vendorSubscription = () =>
      Promise.resolve({
        id: UUID,
        status: 'cancelled',
        amountMonthly: 100,
      });
    await expect(
      svc.submitSubscriptionReceiptLocked({ id: UUID, role: 'vendor' }, UUID2, {
        method: 'cash',
        amount: 100,
        receiptNumber: 'R1',
      }),
    ).rejects.toThrow();
  });
  it('suspend does not overwrite cancelled back to suspended', async () => {
    const svc = mk<PeopleApi>(PeopleService);
    const sub = { id: UUID, status: 'cancelled' };
    let subSaved = false;
    svc.vendors = {
      findOne: () =>
        Promise.resolve({
          id: UUID2,
          ownerId: UUID,
          nameAr: 'نشاط',
          status: 'approved',
        }),
      save: (x: Row) => Promise.resolve(x),
    };
    svc.vendorSubscription = () => Promise.resolve(sub);
    svc.subs = {
      save: () => {
        subSaved = true;
        return Promise.resolve();
      },
    };
    svc.audit = {
      create: (x: Row) => x,
      save: (x: Row) => Promise.resolve(x),
    };
    svc.notify = () => Promise.resolve(undefined);
    svc.notifyTeamPaymentsView = () => Promise.resolve(undefined);
    svc.notifyAdmins = () => Promise.resolve(undefined);
    await svc.suspendVendorInternal(UUID2, 'manual', UUID);
    expect(sub.status).toBe('cancelled');
    expect(subSaved).toBe(false);
  });
});

describe('admin reports filters', () => {
  const setup = () => {
    const svc = mk<AdminApi>(AdminService);
    svc.categories = { find: () => Promise.resolve([]) };
    svc.ds = {
      getRepository: () => ({
        find: () =>
          Promise.resolve([
            { id: 'v1', ownerId: 'o1', categoryId: 'c1' },
            { id: 'v2', ownerId: 'o2', categoryId: 'c1' },
          ]),
      }),
    };
    svc.users = { find: () => Promise.resolve([]) };
    svc.globalCommissionPercent = () => Promise.resolve(10);
    svc.resolveCategoryId = () => null;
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
    const svc = mk<CatalogApi>(CatalogService);
    await expect(
      svc.createVendor(UUID, { nameAr: '   ', categoryId: UUID2 }),
    ).rejects.toThrow();
    await expect(
      svc.createVendorByOwner(
        { id: UUID },
        { nameAr: '  ', categoryId: UUID2, ownerId: UUID },
      ),
    ).rejects.toThrow();
  });
});
