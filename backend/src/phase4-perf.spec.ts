// PHASE4-PERF (candidate 872c6a3) — vendor LIST must not load the
// historical Order/Booking/Refund/Wallet rows that exist only to
// accrue commission: enrichVendor never emits commissionAccrued/Owed
// or pendingRefundDeductions on the list shape, and standing derives
// from subs+payments+terms. Default (subscribers/dues/single) keeps
// the full commission math.
import { PeopleService } from './people/people.module';

function makeSvc() {
  const calls: Record<string, number> = {};
  const repo = (name: string, rows: any[] = []) => ({
    find: async () => { calls[name] = (calls[name] ?? 0) + 1; return rows; },
    findOne: async () => { calls[name + 'One'] = (calls[name + 'One'] ?? 0) + 1; return null; },
  });
  const svc: any = Object.create(PeopleService.prototype);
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
      getRepository: (e: any) => repo(e.name),
    },
  };
  return { svc, calls };
}
const vendor: any = {
  id: 'v-1', ownerId: 'u-1', categoryId: 'c-1', status: 'approved',
  nameAr: 'نشاط', commissionPercent: 10, commissionExplicit: true,
  revenueModel: 'both', activationState: 'active', trialEndsAt: null,
  trialDays: null, pendingTerms: null, createdAt: new Date(),
};

describe('phase4-perf: list summaries skip commission loads', () => {
  it('commission:false touches no Order/Booking/Refund/Wallet repo', async () => {
    const { svc, calls } = makeSvc();
    const { rows } = await svc.subscriptionSummariesBatchWithContext(
      [vendor], null, null, { commission: false });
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
    await svc.subscriptionSummariesBatchWithContext([vendor], null, null);
    expect(calls['Order']).toBe(1);
    expect(calls['Booking']).toBe(1);
    expect(calls['refunds']).toBe(1);
    expect(calls['wallet']).toBe(1);
  });
});
