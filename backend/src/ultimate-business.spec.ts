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
const mk = (Cls: any) => Object.create(Cls.prototype);

describe('ads: free listing cannot invent paid revenue', () => {
  it('stores paidAmount/receipt as null for a free estate ad', async () => {
    const svc: any = mk(OpsService);
    let saved: any;
    svc.users = {
      findOne: async () => ({ id: UUID, canAds: true, fullName: 'x' }),
    };
    svc.vendors = {
      findOne: async () => ({
        id: UUID2,
        nameAr: 'نشاط',
        ownerId: UUID,
        categoryId: UUID,
      }),
    };
    svc.categories = { findOne: async () => null, find: async () => [] };
    svc.team = { findOne: async () => null };
    svc.people = { assertFirstSubscriptionPaid: async () => undefined };
    svc.vendorOrAdmin = async () => undefined;
    svc.notifyAdmins = async () => undefined;
    svc.ads = {
      findOne: async () => null,
      create: (x: any) => x,
      save: async (x: any) => {
        saved = x;
        return { ...x, id: UUID };
      },
    };
    svc.adPayments = { create: (x: any) => x, save: async (x: any) => x };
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
    expect(saved.paidAmount).toBeNull();
    expect(saved.paidAt).toBeNull();
    expect(saved.receiptNumber).toBeNull();
    expect(saved.paymentStatus).toBe('unpaid');
  });
});

describe('ads: bump + review gates', () => {
  it('bump rejects a pending ad and atomically increments an approved one', async () => {
    const svc: any = mk(OpsService);
    let row: any = {
      id: UUID,
      status: 'pending',
      impressions: 5,
      clicks: 0,
      price: 0,
      startsAt: new Date(Date.now() - 86400000),
      endsAt: new Date(Date.now() + 86400000),
    };
    svc.ads = {
      findOne: async () => row,
      increment: async (_w: any, field: string, n: number) => {
        row[field] += n;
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
    const svc: any = mk(OpsService);
    svc.ads = { findOne: async () => ({ id: UUID }) };
    await expect(svc.reviewAd(UUID, { id: UUID }, 'garbage')).rejects.toThrow();
  });
});

describe('employee commission mark-paid', () => {
  const setup = (prior: any[]) => {
    const svc: any = mk(OpsService);
    svc.assertOwner = async () => undefined;
    svc.requireActiveEmployee = async () => ({ id: UUID });
    svc.empCommPayments = {
      find: async () => prior,
      create: (x: any) => x,
      save: async (x: any) => x,
    };
    svc.employeeDisplayName = async () => 'emp';
    svc.log = async () => undefined;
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
    const svc: any = mk(PeopleService);
    svc.assertOwner = async () => undefined;
    svc.subs = {
      findOne: async () => ({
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
    const svc: any = mk(PeopleService);
    svc.vendors = {
      findOne: async () => ({ id: UUID2, ownerId: UUID, pendingTerms: null }),
    };
    svc.vendorSubscription = async () => ({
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
    const svc: any = mk(PeopleService);
    const sub: any = { id: UUID, status: 'cancelled' };
    let subSaved = false;
    svc.vendors = {
      findOne: async () => ({
        id: UUID2,
        ownerId: UUID,
        nameAr: 'نشاط',
        status: 'approved',
      }),
      save: async (x: any) => x,
    };
    svc.vendorSubscription = async () => sub;
    svc.subs = {
      save: async () => {
        subSaved = true;
      },
    };
    svc.audit = { create: (x: any) => x, save: async (x: any) => x };
    svc.notify = async () => undefined;
    svc.notifyTeamPaymentsView = async () => undefined;
    svc.notifyAdmins = async () => undefined;
    await svc.suspendVendorInternal(UUID2, 'manual', UUID);
    expect(sub.status).toBe('cancelled');
    expect(subSaved).toBe(false);
  });
});

describe('admin reports filters', () => {
  const setup = () => {
    const svc: any = mk(AdminService);
    svc.categories = { find: async () => [] };
    svc.ds = {
      getRepository: () => ({
        find: async () => [
          { id: 'v1', ownerId: 'o1', categoryId: 'c1' },
          { id: 'v2', ownerId: 'o2', categoryId: 'c1' },
        ],
      }),
    };
    svc.users = { find: async () => [] };
    svc.globalCommissionPercent = async () => 10;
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
    const svc: any = mk(CatalogService);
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
