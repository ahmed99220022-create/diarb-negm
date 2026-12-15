// Phase4 money2 audit (2026-12-14, base a6733bd / unified d86706a):
// money-integrity defects found beyond the merged moneywf audit —
// ad-review approve/reject race vs the ad-revenue ledger, delivery-
// company payment replay blocked by the due caps, silent piastre
// rounding + impossible period dates there, expense/cost creation
// with no idempotency (duplicate salary/rent in P&L), subscription
// cash-paid key scope missing months/amount, settlement snapshots
// with refunds > sales. All synthetic, in-memory mocks only.
import * as fs from 'fs';
import * as path from 'path';
import { OpsService } from './ops/ops.module';
import { PeopleService } from './people/people.module';
import { FinanceService } from './finance/finance.module';
import { SettlementsService } from './settlements/settlements.module';

const UUID = '11111111-1111-4111-8111-111111111111';
const UUID2 = '22222222-2222-4222-8222-222222222222';
const admin: any = { id: 'owner-1', role: 'admin' };

function adSvc(updateImpl: (where: any, patch: any) => Promise<any>) {
  const svc: any = Object.create(OpsService.prototype);
  const ad: any = {
    id: UUID, status: 'pending', paidAmount: 100, receiptNumber: 'R1',
    paymentStatus: 'receipt_submitted', startsAt: '2026-12-01',
    endsAt: '2026-12-31', vendorId: 'v1', titleAr: 'إعلان', createdById: 'u9',
  };
  svc.ads = {
    findOne: async () => ({ ...ad }),
    find: async () => [{ ...ad }, { ...ad, id: UUID2, status: 'approved' }],
    update: jest.fn(updateImpl),
    save: jest.fn(async (x: any) => x),
  };
  svc.adPayments = {
    find: jest.fn(async () => []),
    create: (x: any) => x,
    save: jest.fn(async (x: any) => x),
    remove: jest.fn(async () => undefined),
  };
  svc.isFreeListing = async () => false;
  // reviewAd service gate (owner-control wiring): DB-role owner.
  svc.ds = { getRepository: () => ({ findOne: async () => ({ id: 'owner-1', role: 'admin' }) }) };
  svc.log = async () => undefined;
  svc.vendors = { findOne: async () => null };
  svc.notify = async () => undefined;
  return svc;
}

describe('money2: ad review CAS vs revenue ledger', () => {
  it('concurrent approve/reject loser 409s and writes no ledger row', async () => {
    const svc = adSvc(async () => ({ affected: 0 }));
    await expect(svc.reviewAd(UUID, admin, 'approved')).rejects.toThrow(/اتغيرت في نفس اللحظة/);
    expect(svc.adPayments.save).not.toHaveBeenCalled();
    expect(svc.ads.save).not.toHaveBeenCalled();
  });

  it('winner approve claims by prior status and writes exactly one ledger row', async () => {
    const svc = adSvc(async () => ({ affected: 1 }));
    await svc.reviewAd(UUID, admin, 'approved');
    expect(svc.ads.update).toHaveBeenCalledWith(
      { id: UUID, status: 'pending' }, expect.objectContaining({ status: 'approved' }));
    expect(svc.adPayments.save).toHaveBeenCalledTimes(1);
    // paymentStatus flip is a conditional update, never a full-row
    // save that could resurrect a concurrently-changed status.
    expect(svc.ads.save).not.toHaveBeenCalled();
  });

  it('banning the advertiser removes sibling ads revenue rows too', async () => {
    const svc = adSvc(async () => ({ affected: 1 }));
    svc.adPayments.find = jest.fn(async ({ where }: any) =>
      where.adId === UUID2 ? [{ id: 'pay-sib', adId: UUID2 }] : []);
    const out = await svc.reviewAd(UUID, admin, 'banned', undefined, true);
    expect(svc.adPayments.remove).toHaveBeenCalledWith([{ id: 'pay-sib', adId: UUID2 }]);
    expect(out.bannedSiblingIds ?? out).toBeTruthy();
  });
});

function peopleSvc(priorRows: any[]) {
  const svc: any = Object.create(PeopleService.prototype);
  svc.assertOwner = async () => undefined;
  svc.companies = { findOne: async () => ({ id: UUID, name: 'شركة', vendorId: null, subscriptionAmountMonthly: 100 }) };
  svc.getDeliveryCompanyBilling = async () => ({
    billable: true,
    subscription: { totalDue: 0, months: [{ month: '2026-12', due: 0 }] },
    commission: { balance: 0 },
  });
  svc.audit = {
    createQueryBuilder: () => {
      const qb: any = {
        where: () => qb, andWhere: () => qb, orderBy: () => qb,
        getMany: async () => priorRows,
      };
      return qb;
    },
  };
  svc.companyPayments = {
    findOne: async () => ({ id: 'pay-1', companyId: UUID, amount: 100 }),
    create: (x: any) => x,
    save: jest.fn(async (x: any) => x),
  };
  return svc;
}

describe('money2: delivery-company payment replay + piastre', () => {
  it('same-key retry replays even after the month due hit zero (no 409)', async () => {
    const svc = peopleSvc([{
      id: 'a1', action: 'delivery_company.payment_recorded',
      details: {
        companyId: UUID, amount: 100, method: 'cash', kind: 'subscription',
        periodStart: '2026-12-01', paymentId: 'pay-1', idempotencyKey: 'k1',
      },
    }]);
    const out = await svc.recordDeliveryCompanyPaymentLocked(UUID, admin, {
      kind: 'subscription', amount: 100, method: 'cash',
      periodStart: '2026-12-15', idempotencyKey: 'k1',
    });
    expect(out.id).toBe('pay-1');
    expect(svc.companyPayments.save).not.toHaveBeenCalled();
  });

  it('sub-piastre amount is rejected, never silently rounded into the ledger', async () => {
    const svc = peopleSvc([]);
    await expect(svc.recordDeliveryCompanyPaymentLocked(UUID, admin, {
      kind: 'commission', amount: 10.005, method: 'cash',
    })).rejects.toThrow(/بالقرش/);
    expect(svc.companyPayments.save).not.toHaveBeenCalled();
  });

  it('impossible period date 2026-02-31 is rejected (no March rollover)', async () => {
    const svc = peopleSvc([]);
    await expect(svc.recordDeliveryCompanyPaymentLocked(UUID, admin, {
      kind: 'subscription', amount: 100, method: 'cash', periodStart: '2026-02-31',
    })).rejects.toThrow(/تاريخًا صحيحًا/);
  });

  it('subscription cash-paid key scope: different monthsCount does not replay, legacy row does', async () => {
    const row = (details: any) => ({
      id: 'a1', action: 'subscription.cash_paid',
      details: { vendorId: 'v1', method: 'cash', idempotencyKey: 'k9', ...details },
    });
    const svc = peopleSvc([row({ monthsCount: 1 })]);
    expect(await svc.priorIdempotentAudit('subscription.cash_paid', 'k9',
      { vendorId: 'v1', method: 'cash', monthsCount: 3 })).toBeNull();
    expect((await svc.priorIdempotentAudit('subscription.cash_paid', 'k9',
      { vendorId: 'v1', method: 'cash', monthsCount: 1 }))?.id).toBe('a1');
    const legacy = peopleSvc([row({})]);
    expect((await legacy.priorIdempotentAudit('subscription.cash_paid', 'k9',
      { vendorId: 'v1', method: 'cash', monthsCount: 3 }))?.id).toBe('a1');
  });
});

describe('money2: expense/cost creation idempotency', () => {
  function financeSvc() {
    const svc: any = Object.create(FinanceService.prototype);
    svc.ds = undefined;
    svc.users = { findOne: async () => ({ id: 'owner-1', fullName: 'المالك' }) };
    const store: any[] = [];
    const auditRows: any[] = [];
    svc.costs = {
      create: (x: any) => x,
      save: async (x: any) => { const row = { ...x, id: `cost-${store.length + 1}` }; store.push(row); return row; },
      findOne: async ({ where }: any) => store.find((r) => r.id === where.id) ?? null,
    };
    svc.audit = {
      create: (x: any) => x,
      save: async (x: any) => { auditRows.push(x); return x; },
      createQueryBuilder: () => {
        const qb: any = {
          where: () => qb, andWhere: () => qb, orderBy: () => qb,
          getMany: async () => auditRows,
        };
        return qb;
      },
    };
    return { svc, store, auditRows };
  }
  const fields = {
    date: '2026-12-01', label: 'راتب موظف', amount: 5000,
    categoryId: null, receiptUrl: null,
  };

  it('same key + same intent replays one row; audit carries the key', async () => {
    const { svc, store, auditRows } = financeSvc();
    const first = await svc.insertCostIdempotent(admin, 'expense.created', fields, 'exp-k1');
    const retry = await svc.insertCostIdempotent(admin, 'expense.created', fields, 'exp-k1');
    expect(first.replayed).toBe(false);
    expect(retry.replayed).toBe(true);
    expect(retry.row.id).toBe(first.row.id);
    expect(store).toHaveLength(1);
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0].details.idempotencyKey).toBe('exp-k1');
  });

  it('same key + different amount is a new legitimate expense, not suppressed', async () => {
    const { svc, store } = financeSvc();
    await svc.insertCostIdempotent(admin, 'expense.created', fields, 'exp-k1');
    const second = await svc.insertCostIdempotent(
      admin, 'expense.created', { ...fields, amount: 6000 }, 'exp-k1');
    expect(second.replayed).toBe(false);
    expect(store).toHaveLength(2);
  });

  it('cost.created writes an audit row (was: P&L cost with no actor trail)', async () => {
    const { svc, auditRows } = financeSvc();
    await svc.insertCostIdempotent(admin, 'cost.created', fields, undefined);
    expect(auditRows[0].action).toBe('cost.created');
    expect(auditRows[0].actorId).toBe('owner-1');
  });
});

describe('money2: settlement snapshot consistency', () => {
  it('refunds greater than stated sales are rejected', async () => {
    const svc: any = Object.create(SettlementsService.prototype);
    svc.vendors = { findOne: async () => ({ id: UUID, nameAr: 'نشاط' }) };
    svc.ds = {
      getRepository: () => ({
        findOne: async () => ({ id: 'owner-1', role: 'admin', status: 'active' }),
      }),
    };
    await expect(svc.create(admin, {
      vendorId: UUID, period: '2026-12', sales: 100, refundsAmt: 500, net: 50,
    })).rejects.toThrow(/أكبر من مبلغ المبيعات/);
  });
});

describe('money2: frontend wiring pins', () => {
  it('cost form has submit lock + persisted key; expense form sends a key', () => {
    const html = fs.readFileSync(
      path.join(__dirname, '..', '..', 'frontend', 'index.html'), 'utf-8');
    expect(html).toContain("dnSubmitLock('wfin-cost')");
    expect(html).toContain("dnIdemKey('cost-create'");
    expect(html).toContain("dnIdemKey('expense-create'");
  });
});
