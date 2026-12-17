// PHASE4-PERF (candidate 872c6a3) — vendor LIST must not load the
// historical Order/Booking/Refund/Wallet rows that exist only to
// accrue commission: enrichVendor never emits commissionAccrued/Owed
// or pendingRefundDeductions on the list shape, and standing derives
// from subs+payments+terms. Default (subscribers/dues/single) keeps
// the full commission math.
import { PeopleService } from './people/people.module';
import type { Vendor } from './entities';

interface MockRepo {
  find: () => Promise<unknown[]>;
  findOne: () => Promise<null>;
}
interface MockPeopleService {
  users: MockRepo;
  subs: MockRepo;
  payments: MockRepo;
  refunds: MockRepo;
  walletLedger: MockRepo;
  plans: MockRepo;
  priceHistory: MockRepo;
  vendorTermsHistory: MockRepo;
  appConfig: MockRepo;
  vendors: {
    manager: { getRepository: (e: { name: string }) => MockRepo };
  };
  subscriptionSummariesBatchWithContext: PeopleService['subscriptionSummariesBatchWithContext'];
}

function makeSvc() {
  const calls: Record<string, number> = {};
  const repo = (name: string, rows: unknown[] = []): MockRepo => ({
    find: () => {
      calls[name] = (calls[name] ?? 0) + 1;
      return Promise.resolve(rows);
    },
    findOne: () => {
      calls[name + 'One'] = (calls[name + 'One'] ?? 0) + 1;
      return Promise.resolve(null);
    },
  });
  const svc = Object.create(
    PeopleService.prototype,
  ) as unknown as MockPeopleService;
  svc.users = repo('users');
  svc.subs = repo('subs');
  svc.payments = repo('payments');
  svc.refunds = repo('refunds');
  svc.walletLedger = repo('wallet');
  svc.plans = repo('plans');
  svc.priceHistory = repo('priceHistory');
  svc.vendorTermsHistory = repo('terms');
  svc.appConfig = repo('appConfig');
  svc.vendors = {
    manager: {
      getRepository: (e: { name: string }) => repo(e.name),
    },
  };
  return { svc, calls };
}
type VendorRow = Pick<
  Vendor,
  | 'id'
  | 'ownerId'
  | 'categoryId'
  | 'status'
  | 'nameAr'
  | 'commissionPercent'
  | 'commissionExplicit'
  | 'revenueModel'
  | 'activationState'
  | 'trialEndsAt'
  | 'trialDays'
  | 'pendingTerms'
  | 'createdAt'
>;
const vendor: VendorRow = {
  id: 'v-1',
  ownerId: 'u-1',
  categoryId: 'c-1',
  status: 'approved',
  nameAr: 'نشاط',
  commissionPercent: 10,
  commissionExplicit: true,
  revenueModel: 'both',
  activationState: 'active',
  trialEndsAt: null,
  trialDays: null,
  pendingTerms: null,
  createdAt: new Date(),
};

describe('phase4-perf: list summaries skip commission loads', () => {
  it('commission:false touches no Order/Booking/Refund/Wallet repo', async () => {
    const { svc, calls } = makeSvc();
    const { rows } = await svc.subscriptionSummariesBatchWithContext(
      [vendor as unknown as Vendor],
      null,
      null,
      { commission: false },
    );
    expect(calls['Order'] ?? 0).toBe(0);
    expect(calls['Booking'] ?? 0).toBe(0);
    expect(calls['refunds'] ?? 0).toBe(0);
    expect(calls['wallet'] ?? 0).toBe(0);
    // Standing still computed from subs/payments (none => 'none').
    expect(rows[0].status).toBe('none');
    expect(rows[0].commissionAccrued).toBe(0);
  });

  it('default keeps full commission loads (finance surfaces)', async () => {
    const { svc, calls } = makeSvc();
    await svc.subscriptionSummariesBatchWithContext(
      [vendor as unknown as Vendor],
      null,
      null,
    );
    expect(calls['Order']).toBe(1);
    expect(calls['Booking']).toBe(1);
    expect(calls['refunds']).toBe(1);
    expect(calls['wallet']).toBe(1);
  });
});
