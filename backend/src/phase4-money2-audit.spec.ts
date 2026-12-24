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
import type { AuthedUser } from './common';

type AdRow = {
  id: string;
  status: string;
  paidAmount: number;
  receiptNumber: string;
  paymentStatus: string;
  startsAt: string;
  endsAt: string;
  vendorId: string;
  titleAr: string;
  createdById: string;
};
type OpsSvc = Omit<
  OpsService,
  'ads' | 'adPayments' | 'ds' | 'vendors' | 'notify'
> & {
  ads: {
    findOne: () => Promise<AdRow>;
    find: () => Promise<AdRow[]>;
    update: jest.MockedFunction<
      (
        where: Record<string, unknown>,
        patch: Record<string, unknown>,
      ) => Promise<{ affected: number }>
    >;
    save: jest.MockedFunction<(x: unknown) => Promise<unknown>>;
  };
  adPayments: {
    find: jest.MockedFunction<
      (q: {
        where: { adId?: string };
      }) => Promise<Array<{ id: string; adId: string }>>
    >;
    create: (x: unknown) => unknown;
    save: jest.MockedFunction<(x: unknown) => Promise<unknown>>;
    remove: jest.MockedFunction<(rows: unknown[]) => Promise<undefined>>;
  };
  isFreeListing: () => Promise<boolean>;
  categories: {
    find: () => Promise<unknown[]>;
    findOne: () => Promise<null>;
  };
  users: { findOne: () => Promise<{ id: string; canAds: boolean }> };
  audit: {
    create: (x: unknown) => unknown;
    save: (x: unknown) => Promise<unknown>;
  };
  ds: unknown;
  log: () => Promise<undefined>;
  vendors: { findOne: () => Promise<null> };
  notify: () => Promise<undefined>;
  reviewAd: (
    id: string,
    user: AuthedUser,
    status: string,
    note?: unknown,
    ban?: boolean,
  ) => Promise<{ bannedSiblingIds?: string[] }>;
};
type PriorRow = {
  id: string;
  action: string;
  details: Record<string, unknown>;
};
type Qb<T> = {
  where: () => Qb<T>;
  andWhere: () => Qb<T>;
  orderBy: () => Qb<T>;
  getMany: () => Promise<T[]>;
};
type PeopleSvc = Omit<
  PeopleService,
  'companies' | 'audit' | 'companyPayments' | 'getDeliveryCompanyBilling'
> & {
  assertOwner: () => Promise<undefined>;
  companies: { findOne: () => Promise<Record<string, unknown>> };
  getDeliveryCompanyBilling: () => Promise<Record<string, unknown>>;
  audit: { createQueryBuilder: () => Qb<PriorRow> };
  companyPayments: {
    findOne: () => Promise<{ id: string; companyId: string; amount: number }>;
    create: (x: unknown) => unknown;
    save: jest.MockedFunction<(x: unknown) => Promise<unknown>>;
  };
  recordDeliveryCompanyPaymentLocked: (
    id: string,
    user: AuthedUser,
    opts: Record<string, unknown>,
  ) => Promise<{ id: string }>;
  priorIdempotentAudit: (
    action: string,
    key: string,
    details: Record<string, unknown>,
  ) => Promise<{ id: string } | null>;
};
type CostRow = {
  id?: string;
  date?: string;
  label?: string;
  amount?: number;
  categoryId?: string | null;
  receiptUrl?: string | null;
  [key: string]: unknown;
};
type AuditRow = {
  action?: string;
  actorId?: string;
  details?: { idempotencyKey?: string };
  [key: string]: unknown;
};
type FinanceSvc = Omit<FinanceService, 'ds' | 'users' | 'costs' | 'audit'> & {
  ds: undefined;
  users: { findOne: () => Promise<{ id: string; fullName: string }> };
  costs: {
    create: (x: CostRow) => CostRow;
    save: (x: CostRow) => Promise<CostRow>;
    findOne: (q: { where: { id: string } }) => Promise<CostRow | null>;
  };
  audit: {
    create: (x: AuditRow) => AuditRow;
    save: (x: AuditRow) => Promise<AuditRow>;
    createQueryBuilder: () => Qb<AuditRow>;
  };
  insertCostIdempotent: (
    user: AuthedUser,
    action: string,
    fields: CostRow,
    key: string | undefined,
  ) => Promise<{ replayed: boolean; row: CostRow }>;
};

const UUID = '11111111-1111-4111-8111-111111111111';
const UUID2 = '22222222-2222-4222-8222-222222222222';
const admin = { id: 'owner-1', role: 'admin' } as AuthedUser;

function adSvc(
  updateImpl: (
    where: Record<string, unknown>,
    patch: Record<string, unknown>,
  ) => Promise<{ affected: number }>,
): OpsSvc {
  const svc = Object.create(OpsService.prototype) as OpsSvc;
  const ad: AdRow = {
    id: UUID,
    status: 'pending',
    paidAmount: 100,
    receiptNumber: 'R1',
    paymentStatus: 'receipt_submitted',
    startsAt: '2026-12-01',
    endsAt: '2026-12-31',
    vendorId: 'v1',
    titleAr: 'إعلان',
    createdById: 'u9',
  };
  svc.ads = {
    findOne: () => Promise.resolve({ ...ad }),
    find: () =>
      Promise.resolve([{ ...ad }, { ...ad, id: UUID2, status: 'approved' }]),
    update: jest.fn(updateImpl),
    save: jest.fn((x: unknown) => Promise.resolve(x)),
  };
  svc.adPayments = {
    find: jest.fn<
      Promise<Array<{ id: string; adId: string }>>,
      [q: { where: { adId?: string } }]
    >(() => Promise.resolve([])),
    create: (x: unknown) => x,
    save: jest.fn((x: unknown) => Promise.resolve(x)),
    remove: jest.fn<Promise<undefined>, [rows: unknown[]]>(() =>
      Promise.resolve(undefined),
    ),
  };
  svc.isFreeListing = () => Promise.resolve(false);
  // reviewAd service gate (owner-control wiring): DB-role owner.
  svc.ds = {
    getRepository: () => ({
      findOne: () => Promise.resolve({ id: 'owner-1', role: 'admin' }),
    }),
  };
  svc.log = () => Promise.resolve(undefined);
  // reviewAd now reads categories (dead-section gate + free-two
  // marker), creator canAds, and writes audit rows in the ad tx.
  svc.categories = {
    find: () => Promise.resolve([]),
    findOne: () => Promise.resolve(null),
  };
  svc.users = {
    findOne: () => Promise.resolve({ id: 'u9', canAds: true }),
  };
  svc.audit = {
    create: (x: unknown) => x,
    save: (x: unknown) => Promise.resolve(x),
  };
  svc.vendors = { findOne: () => Promise.resolve(null) };
  svc.notify = () => Promise.resolve(undefined);
  return svc;
}

describe('money2: ad review CAS vs revenue ledger', () => {
  it('concurrent approve/reject loser 409s and writes no ledger row', async () => {
    const svc = adSvc(() => Promise.resolve({ affected: 0 }));
    await expect(svc.reviewAd(UUID, admin, 'approved')).rejects.toThrow(
      /اتغيرت في نفس اللحظة/,
    );
    expect(svc.adPayments.save).not.toHaveBeenCalled();
    expect(svc.ads.save).not.toHaveBeenCalled();
  });

  it('winner approve claims by prior status and writes exactly one ledger row', async () => {
    const svc = adSvc(() => Promise.resolve({ affected: 1 }));
    await svc.reviewAd(UUID, admin, 'approved');
    expect(svc.ads.update).toHaveBeenCalledWith(
      { id: UUID, status: 'pending' },
      expect.objectContaining({ status: 'approved' }),
    );
    expect(svc.adPayments.save).toHaveBeenCalledTimes(1);
    // paymentStatus flip is a conditional update, never a full-row
    // save that could resurrect a concurrently-changed status.
    expect(svc.ads.save).not.toHaveBeenCalled();
  });

  it('banning the advertiser removes sibling ads revenue rows too', async () => {
    const svc = adSvc(() => Promise.resolve({ affected: 1 }));
    svc.adPayments.find = jest.fn(({ where }: { where: { adId?: string } }) =>
      Promise.resolve(
        where.adId === UUID2 ? [{ id: 'pay-sib', adId: UUID2 }] : [],
      ),
    );
    const out = await svc.reviewAd(UUID, admin, 'banned', undefined, true);
    expect(svc.adPayments.remove).toHaveBeenCalledWith([
      { id: 'pay-sib', adId: UUID2 },
    ]);
    expect(out.bannedSiblingIds ?? out).toBeTruthy();
  });
});

function peopleSvc(priorRows: PriorRow[]): PeopleSvc {
  const svc = Object.create(PeopleService.prototype) as PeopleSvc;
  svc.assertOwner = () => Promise.resolve(undefined);
  svc.companies = {
    findOne: () =>
      Promise.resolve({
        id: UUID,
        name: 'شركة',
        vendorId: null,
        subscriptionAmountMonthly: 100,
      }),
  };
  svc.getDeliveryCompanyBilling = () =>
    Promise.resolve({
      billable: true,
      subscription: { totalDue: 0, months: [{ month: '2026-12', due: 0 }] },
      commission: { balance: 0 },
    });
  svc.audit = {
    createQueryBuilder: () => {
      const qb: Qb<PriorRow> = {
        where: () => qb,
        andWhere: () => qb,
        orderBy: () => qb,
        getMany: () => Promise.resolve(priorRows),
      };
      return qb;
    },
  };
  svc.companyPayments = {
    findOne: () =>
      Promise.resolve({ id: 'pay-1', companyId: UUID, amount: 100 }),
    create: (x: unknown) => x,
    save: jest.fn((x: unknown) => Promise.resolve(x)),
  };
  return svc;
}

describe('money2: delivery-company payment replay + piastre', () => {
  it('same-key retry replays even after the month due hit zero (no 409)', async () => {
    const svc = peopleSvc([
      {
        id: 'a1',
        actorId: 'owner-1',
        action: 'delivery_company.payment_recorded',
        details: {
          companyId: UUID,
          amount: 100,
          method: 'cash',
          kind: 'subscription',
          periodStart: '2026-12-01',
          paymentId: 'pay-1',
          idempotencyKey: 'k1',
        },
      },
    ]);
    const out = await svc.recordDeliveryCompanyPaymentLocked(UUID, admin, {
      kind: 'subscription',
      amount: 100,
      method: 'cash',
      periodStart: '2026-12-15',
      idempotencyKey: 'k1',
    });
    expect(out.id).toBe('pay-1');
    expect(svc.companyPayments.save).not.toHaveBeenCalled();
  });

  it('sub-piastre amount is rejected, never silently rounded into the ledger', async () => {
    const svc = peopleSvc([]);
    await expect(
      svc.recordDeliveryCompanyPaymentLocked(UUID, admin, {
        kind: 'commission',
        amount: 10.005,
        method: 'cash',
      }),
    ).rejects.toThrow(/بالقرش/);
    expect(svc.companyPayments.save).not.toHaveBeenCalled();
  });

  it('impossible period date 2026-02-31 is rejected (no March rollover)', async () => {
    const svc = peopleSvc([]);
    await expect(
      svc.recordDeliveryCompanyPaymentLocked(UUID, admin, {
        kind: 'subscription',
        amount: 100,
        method: 'cash',
        periodStart: '2026-02-31',
      }),
    ).rejects.toThrow(/تاريخًا صحيحًا/);
  });

  it('subscription cash-paid key scope: different monthsCount does not replay, legacy row does', async () => {
    const row = (details: Record<string, unknown>) => ({
      id: 'a1',
      action: 'subscription.cash_paid',
      details: {
        vendorId: 'v1',
        method: 'cash',
        idempotencyKey: 'k9',
        ...details,
      },
    });
    const svc = peopleSvc([row({ monthsCount: 1 })]);
    // O3: reused key + different intent 409s, never proceeds silently.
    await expect(
      svc.priorIdempotentAudit('subscription.cash_paid', 'k9', {
        vendorId: 'v1',
        method: 'cash',
        monthsCount: 3,
      }),
    ).rejects.toThrow(/بمحتوى مختلف/);
    expect(
      (
        await svc.priorIdempotentAudit('subscription.cash_paid', 'k9', {
          vendorId: 'v1',
          method: 'cash',
          monthsCount: 1,
        })
      )?.id,
    ).toBe('a1');
    const legacy = peopleSvc([row({})]);
    expect(
      (
        await legacy.priorIdempotentAudit('subscription.cash_paid', 'k9', {
          vendorId: 'v1',
          method: 'cash',
          monthsCount: 3,
        })
      )?.id,
    ).toBe('a1');
  });
});

describe('money2: expense/cost creation idempotency', () => {
  function financeSvc() {
    const svc = Object.create(FinanceService.prototype) as FinanceSvc;
    svc.ds = undefined;
    svc.users = {
      findOne: () => Promise.resolve({ id: 'owner-1', fullName: 'المالك' }),
    };
    const store: CostRow[] = [];
    const auditRows: AuditRow[] = [];
    svc.costs = {
      create: (x: CostRow) => x,
      save: (x: CostRow) => {
        const row = { ...x, id: `cost-${store.length + 1}` };
        store.push(row);
        return Promise.resolve(row);
      },
      findOne: ({ where }: { where: { id: string } }) =>
        Promise.resolve(store.find((r) => r.id === where.id) ?? null),
    };
    svc.audit = {
      create: (x: AuditRow) => x,
      save: (x: AuditRow) => {
        auditRows.push(x);
        return Promise.resolve(x);
      },
      createQueryBuilder: () => {
        const qb: Qb<AuditRow> = {
          where: () => qb,
          andWhere: () => qb,
          orderBy: () => qb,
          getMany: () => Promise.resolve(auditRows),
        };
        return qb;
      },
    };
    return { svc, store, auditRows };
  }
  const fields = {
    date: '2026-12-01',
    label: 'راتب موظف',
    amount: 5000,
    categoryId: null,
    receiptUrl: null,
  };

  it('same key + same intent replays one row; audit carries the key', async () => {
    const { svc, store, auditRows } = financeSvc();
    const first = await svc.insertCostIdempotent(
      admin,
      'expense.created',
      fields,
      'exp-k1',
    );
    const retry = await svc.insertCostIdempotent(
      admin,
      'expense.created',
      fields,
      'exp-k1',
    );
    expect(first.replayed).toBe(false);
    expect(retry.replayed).toBe(true);
    expect(retry.row.id).toBe(first.row.id);
    expect(store).toHaveLength(1);
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0].details?.idempotencyKey).toBe('exp-k1');
  });

  it('same key + different amount is a new legitimate expense, not suppressed', async () => {
    const { svc, store } = financeSvc();
    await svc.insertCostIdempotent(admin, 'expense.created', fields, 'exp-k1');
    const second = await svc.insertCostIdempotent(
      admin,
      'expense.created',
      { ...fields, amount: 6000 },
      'exp-k1',
    );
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

describe('money2: settlement snapshot consistency (RC-F1)', () => {
  it('inconsistent client snapshot is ignored; computed net <= 0 is rejected', async () => {
    // RC-F1 supersedes the old snapshot check: sales 100 / refunds
    // 500 / net 50 from the client no longer poison anything because
    // none of it is stored — with no source rows the recomputed net
    // is 0 and creation is rejected in Arabic.
    const svc = Object.create(SettlementsService.prototype) as Omit<
      SettlementsService,
      'vendors' | 'ds' | 'create' | 'notifyVendorOwner'
    > & {
      vendors: { findOne: () => Promise<{ id: string; nameAr: string }> };
      ds: unknown;
      notifyVendorOwner: () => Promise<void>;
      create: (
        user: AuthedUser,
        dto: Record<string, unknown>,
      ) => Promise<unknown>;
    };
    svc.vendors = {
      findOne: () => Promise.resolve({ id: UUID, nameAr: 'نشاط' }),
    };
    svc.notifyVendorOwner = () => Promise.resolve(undefined);
    const repo = () => ({
      findOne: () =>
        Promise.resolve({ id: 'owner-1', role: 'admin', status: 'active' }),
      find: () => Promise.resolve([]),
      create: (x: Record<string, unknown>) => x,
      save: (x: unknown) => Promise.resolve(x),
    });
    svc.ds = {
      getRepository: repo,
      transaction: (fn: (tx: unknown) => Promise<unknown>) =>
        fn({ query: () => Promise.resolve([]), getRepository: repo }),
    };
    await expect(
      svc.create(admin, {
        vendorId: UUID,
        period: '2026-12',
        sales: 100,
        refundsAmt: 500,
        net: 50,
      }),
    ).rejects.toThrow(/مفيش مبلغ محصّل لدى المنصة/);
  });
});

describe('money2: frontend wiring pins', () => {
  it('cost form has submit lock + persisted key; expense form sends a key', () => {
    const html = fs.readFileSync(
      path.join(__dirname, '..', '..', 'frontend', 'index.html'),
      'utf-8',
    );
    expect(html).toContain("dnSubmitLock('wfin-cost')");
    expect(html).toContain("dnIdemKey('cost-create'");
    expect(html).toContain("dnIdemKey('expense-create'");
  });
});
